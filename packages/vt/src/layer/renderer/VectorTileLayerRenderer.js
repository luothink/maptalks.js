import * as maptalks from 'maptalks';
import { mat4, vec3, GroundPainter, CanvasCompatible } from '@maptalks/gl';
import WorkerConnection from './worker/WorkerConnection';
import { EMPTY_VECTOR_TILE } from '../core/Constant';
import DebugPainter from './utils/DebugPainter';
import TileStencilRenderer from './stencil/TileStencilRenderer';
import { extend, pushIn, getCentiMeterScale, isNil, isFunction, isNumber, wrapVTFeatureGeometryInfo } from '../../common/Util';
import { default as convertToPainterFeatures, oldPropsKey, clearStringPool } from './utils/convert_to_painter_features';
import { createLazyPainterFeatures, mergeLazyFeatures } from './utils/lazy_painter_features';
import { installLazyGeometries } from '../../common/BinaryGeometryStore';
import { installLazyProperties, estimatePropsStoreBytes } from '../../common/ColumnarFeatureProps';
import { createLazyFeatureShells, estimateFeatureShellStoreBytes } from '../../common/ColumnarCompactStore';
import { isFunctionDefinition } from '@maptalks/function-type';
import { meterToPoint } from '../plugins/Util';
import { getVectorPacker } from '../../packer/inject';

const { TileLayerRendererable, LayerAbstractRenderer } = maptalks.renderer;

const { FilterUtil } = getVectorPacker();

// const DEFAULT_PLUGIN_ORDERS = ['native-point', 'native-line', 'fill'];
// 待解析队列上限：限制多 Worker 集中回传时主线程持有的解析数据峰值（内存有界）
const MAX_PENDING_PARSE = 128;
// 主线程每帧瓦片解析时间预算（ms）兜底值：GlobalConfig.maxTileParseTimePerFrame 未配置时使用。
// 相比数量配额，时间配额直接限制大瓦片/多瓦片集中回传时单帧 CPU 峰值，
// 把解析工作摊平到后续帧，避免 rAF/事件处理超时掉帧。
const DEFAULT_PARSE_TIME_BUDGET_PER_FRAME = 8;
// 单个 url 的解析分片超时保护（ms）：正常情况下 _processParseBatch（slot 阶段）与
// _processTileBatch（per-tile 阶段）每次调用都至少推进一步，分片必然收敛；该阈值仅作为
// 最后兜底，避免因异常导致分片永久无法完成——此时 partial.parsing 恒为 true，
// 暂存的点要素永不合并，且反复 setToRedraw 使渲染循环无法收敛。
const PARSING_TILE_TIMEOUT_MS = 10000;
// 交互（拖拽/缩放/旋转）期间主线程每帧解析瓦片的时间上限（ms）。
// 解析（_parseTileData / convertToPainterFeatures / onTileLoad 几何构建）全部发生在主线程，
// 会与交互渲染争夺同一帧的预算；（瓦片解析在 worker、主线程只做 GPU 上传），交互帧把预算优先留给渲染，空闲后再全速解析补齐瓦片，
// 从而避免拖拽/缩放时因单帧解析超时导致掉帧、卡顿。
const INTERACTION_PARSE_TIME_BUDGET_MS = 3;
// 【孤儿 pointOnly 条目】最长等待（ms）：pointOnly 先于 partial 到达时暂存，
// 超过该时长且对应 url 已无在途请求 / partial 缓存 / 解析分片，判定 partial 不会
// 再到达（请求取消、瓦片淘汰、过期回传被丢弃），由 _expireOrphanPendingPoint 清理。
const PENDING_POINT_TTL_MS = 10000;
const EMPTY_ARRAY = [];

/**
 * 统计对象自有可枚举键数量，但不分配临时数组。
 * Counts own enumerable keys without allocating an intermediate array.
 *
 * 背景：`Object.keys(obj).length` 在每帧热路径（瓦片渲染主循环）会被调用多次，
 * 每次都会新建一个键数组（视口瓦片 / 加载中瓦片可达数十~上百项），
 * 造成持续的 GC 压力。（热路径避免分配），
 * 改用 for-in 直接计数。
 */
function countKeys(obj) {
    if (!obj) {
        return 0;
    }
    let count = 0;
    for (const k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) {
            count++;
        }
    }
    return count;
}

/**
 * 键序无关的稳定 JSON 序列化（用于 plugin 签名：同一配置对象不同键序应视为相同签名）。
 * 仅处理 plain object / array / 原始值；undefined 与函数被忽略（配置对象中不应出现）。
 */
function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return '[' + value.map(stableStringify).join(',') + ']';
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (let i = 0; i < keys.length; i++) {
        const v = value[keys[i]];
        if (v === undefined || typeof v === 'function') {
            continue;
        }
        parts.push(JSON.stringify(keys[i]) + ':' + stableStringify(v));
    }
    return '{' + parts.join(',') + '}';
}
// 是否存在任一自有键（早退）：替代 countKeys===0 的"全量计数再比较"——
// 判断"有没有瓦片"只需命中第一个键即可返回，无需遍历整张表。
// Whether any own key exists (early return): replaces countKeys===0 style "count all
// then compare". Deciding "are there any tiles" only needs the first key, no full scan.
function hasTiles(tiles) {
    for (const id in tiles) {
        if (Object.prototype.hasOwnProperty.call(tiles, id)) return true;
    }
    return false;
}
const CLEAR_COLOR = [0, 0, 0, 0];
const TILE_POINT = new maptalks.Point(0, 0);
const MINMAX = [];

const TERRAIN_CLEAR = {
    color: CLEAR_COLOR,
    depth: 1,
    stencil: 0
};

const terrainSkinFilter = plugin => {
    return plugin.isTerrainSkin();
}

const terrainVectorFilter = plugin => {
    return plugin.isTerrainVector();
}

/**
 * 粗略估算一个矢量瓦片数据在渲染器（主线程）中的真实内存占用（字节）。
 * 构成：
 *  1. worker 传输来的 attribute ArrayBuffer（tileData.buffers）
 *  2. 解析出的 feature 对象数组（属性 + 坐标数组）
 *  3. 各 layer 的 painter feature wrapper
 * 该值被写入 tileData._memSize，供主线程 tileCache 的 LRU 内存预算驱逐使用。
 */
function estimateTileDataMemory(tileData) {
    let size = 4096; // 对象/数组基础开销
    const buffers = tileData.buffers;
    if (buffers) {
        for (let i = 0; i < buffers.length; i++) {
            const b = buffers[i];
            if (b && b.byteLength) {
                size += b.byteLength;
            }
        }
    }
    const features = tileData.features;
    if (features && features.__shellCount !== undefined) {
        // 【§23】壳列式容器：真实驻留是 featureShellStore 的 typed array +
        // 按需构建/缓存的少量壳对象，不能再按 512B/要素估算（8 万壳会被
        // 高估 40MB，触发 LRU 过早驱逐 / 重复加载）。
        size += estimateFeatureShellStoreBytes(tileData.featureShellStore) + features.__shellCount * 16;
    } else if (features) {
        // 每个 feature 对象（geometry 坐标数组 + properties）的粗略估算
        // 惰性容器（解析下沉·阶段一）没有 length，用 styledCount（登记的包装数）；
        // 【§19-B5】worker 回传的 allFeas 已是 Array（length 可用）；遗留的普通
        // 对象形态用 countKeys 兜底，避免 count 为 undefined 时污染成 NaN。
        const count = features.styledCount != null ? features.styledCount :
            (features.length != null ? features.length : countKeys(features));
        size += count * 512;
    }
    const dataArr = tileData.data;
    if (dataArr && dataArr.length) {
        for (let i = 0; i < dataArr.length; i++) {
            const d = dataArr[i];
            if (d && d.features) {
                // 【解析下沉·阶段一收尾 A3】惰性模式下 d.features 是 Proxy 容器，
                // Object.keys 会触发 ownKeys 陷阱，强制构建 O(N) keyMap（Map +
                // Array.from 双重分配），把"解析阶段 O(slot) 登记"的目标整个
                // 抵消掉。惰性容器自带 styledCount（登记的包装数，O(1) 读），
                // 直接使用；普通对象（lazyPainterFeatures=false 回退路径）或
                // 数组用 countKeys 免分配计数（稀疏数组的 for-in 与
                // Object.keys 一样跳过空洞，语义等价）。
                const feas = d.features;
                const count = feas.styledCount != null ? feas.styledCount : countKeys(feas);
                size += 256 * count; // painter feature wrapper
            }
        }
    }
    return size;
}

/**
 * 【内存记账校准】估算一个矢量瓦片在"几何构建完成后的稳态"下于主线程的
 * 真实驻留内存（字节）。
 *
 * 背景：estimateTileDataMemory 是解析时点的保守快照（每要素包装 512/768B），
 * 但 geometry 化后解析产物会被释放：data slots 替换为 'geometry created'
 * 占位符（_createOneTile L2624-2633）、合并 features 容器被清空
 * （consumeTile）。稳态下瓦片真正持有的只有：
 *  1. wire/packed 数据（tileData.byteLength，即 worker 传输来的打包缓冲）；
 *  2. 瓦片自有 mesh（tileData.cache[k].meshes）的几何属性缓冲
 *     （geometry.data / indices / _reglData 等 typed arrays）。
 *     注意 cache[k].plugin._meshCache 与共享模板 geometry 跨瓦片共享
 *     （真机实测 164 个 geometry 中 141 个跨瓦片共享），不能按瓦片重复计入。
 * 真机实测稳态记账约为解析快照的 1/3 ~ 1/9，校准后同一 128MB LRU 内存
 * 预算可容纳约 3 倍数量的瓦片，显著减少过早驱逐带来的重复请求/解码。
 */
function _typedArrayBytes(v) {
    if (!v) {
        return 0;
    }
    if (ArrayBuffer.isView(v)) {
        return v.byteLength;
    }
    if (typeof v === 'object' && typeof v.byteLength === 'number') {
        return v.byteLength;
    }
    return 0;
}

function _geometryBytes(geometry) {
    let size = 0;
    const data = geometry.data;
    if (data) {
        if (data.byteLength) {
            size += data.byteLength;
        } else if (typeof data === 'object') {
            for (const k in data) {
                size += _typedArrayBytes(data[k]);
            }
        }
    }
    const indices = geometry.indices || geometry.elements;
    size += _typedArrayBytes(indices);
    if (indices && indices.array) {
        size += indices.array.byteLength;
    }
    size += _typedArrayBytes(geometry._reglData);
    return size;
}

function estimateSteadyStateTileMemory(tileData) {
    let size = 4096; // 对象/数组基础开销
    // wire/packed 数据：worker 传输来的打包缓冲在主线程的驻留（保守按
    // byteLength 全额计入，即使部分缓冲已转移到 worker 侧也只高估不低估）
    size += tileData.byteLength || 0;
    // 真机量化（§22 B4 前置审计）：withBuffers=0，稳态下 tileData.buffers 恒为
    // 空/不存在——buffers 仅在 worker→主线程 transfer 的瞬间非空，transfer 完成
    // 后主线程侧的 data.buffers 数组已不被消费路径保留。此循环保留作兜底，
    // 属保守防御代码（不产生双重计数：geometryStore/propsStore 字节与其
    // 来源 buffer 是同一内存，二者只会有一个出现在 tileData 上）。
    const buffers = tileData.buffers;
    if (buffers) {
        for (let i = 0; i < buffers.length; i++) {
            const b = buffers[i];
            if (b && b.byteLength) {
                size += b.byteLength;
            }
        }
    }
    // 【§20.4】二进制几何 store（4 个 typed array）随瓦片驻留主线程，
    // 计入稳态预算避免低估（repeatWorld 多瓦片共享同一 store 时保守高估）。
    const geometryStore = tileData.geometryStore;
    if (geometryStore) {
        const fields = ['featureRings', 'ringOffsets', 'ringSizes', 'coords'];
        for (let i = 0; i < fields.length; i++) {
            const arr = geometryStore[fields[i]];
            if (arr && arr.byteLength) {
                size += arr.byteLength;
            }
        }
    }
    // 【§22 B3/B4】列式 properties store 与 features 壳的稳态驻留。
    // 旧记账只算 wire + mesh 几何，漏掉这两项导致瓦片内存被低估
    //（features 壳 Array 每 shell 保守按 64B 估算，属性值主体在
    // propsStore 的 typed array / 字符串表中，由 estimatePropsStoreBytes 计入）。
    const propsStore = tileData.propsStore;
    if (propsStore) {
        size += estimatePropsStoreBytes(propsStore);
    }
    // 【§23】壳列式化：features 是惰性 Proxy（非 Array），按 store 的
    // typed array + 字符串表记账；已消费的壳对象由 Array.isArray 分支按
    // 64B/壳估算（旧克隆路径保持原语义）。
    const shellStore = tileData.featureShellStore;
    if (shellStore) {
        size += estimateFeatureShellStoreBytes(shellStore);
    }
    const tileFeatures = tileData.features;
    if (Array.isArray(tileFeatures)) {
        size += tileFeatures.length * 64;
    }
    // 瓦片自有 mesh 的几何属性缓冲（不共享、随瓦片生死）
    const cache = tileData.cache;
    if (cache) {
        for (const k in cache) {
            const p = cache[k];
            if (!p || !Array.isArray(p.meshes)) {
                continue;
            }
            for (let i = 0; i < p.meshes.length; i++) {
                const m = p.meshes[i];
                if (m && m.geometry) {
                    size += _geometryBytes(m.geometry);
                }
            }
        }
    }
    return size;
}

class VectorTileLayerRenderer extends CanvasCompatible(TileLayerRendererable(LayerAbstractRenderer)) {

    supportRenderMode() {
        return true;
    }

    constructor(layer) {
        super(layer);
        this._workerCacheIndex = 0;
        this.ready = false;
        this._styleCounter = 1;
        this._styles = [];
        this._requestingMVT = {};
        // 多 Worker 并行解码时，解码结果可能短时间集中回传主线程；
        // 解析（_parseTileData/_compileStyle/feature 转换）是主线程 CPU 大头，
        // 通过每帧解析配额（_drainParseQueue）平滑负载，避免单帧解析过多瓦片导致 FPS 下降。
        // 上屏侧已有 _consumeTileQueue 的每帧配额，这里补齐入队前的解析侧。
        this._pendingParseQueue = [];
        this._pendingParseSet = new Set();
        this._parseBudget = 0;
        // 按要素类型拆分回传（Worker 端 point/native-point 慢组补充）：
        // _partialTileData: url -> { data, tiles, features }，第一阶段 partial 缓存
        // _pendingPointData: url -> data，pointOnly 早于 partial 到达时的暂存
        this._partialTileData = {};
        this._pendingPointData = {};
        // 【§27】URL-MVT 空瓦片（200 + 0 字节 / 0 要素）自愈：按 url 记录有限重试
        // 次数，避免瞬时取消/竞态把瓦片永久缓存成 _empty 后再不请求（建筑白模
        // 出现规则矩形空洞）。耗尽后保留占位，由更精细子瓦片补位。
        this._emptyTileRetries = new Map();
        // 【§27】空瓦片 z+1 子瓦片补位登记：parentId -> { nodes, ids, spawned, attempts, depth }
        // 这些子瓦片不在当前瓦片网格中，需要 markTiles() 每帧重新标 current，
        // 否则 retireTiles() 会把它们当成离屏请求 abort 掉。
        this._emptyTileChildren = new Map();
        // 复用对象，避免 drawTile 每帧每个瓦片分配 renderContext
        this._tileRenderContext = {
            regl: null,
            layer: null,
            gl: null,
            sceneConfig: null,
            pluginIndex: null,
            tileCache: null,
            tileData: null,
            tileTransform: null,
            tileVectorTransform: null,
            tileTranslationMatrix: null,
            tileExtent: null,
            timestamp: 0,
            tileInfo: null,
            tileZoom: 0,
            bloom: false,
            isRenderingTerrain: false,
            isRenderingTerrainSkin: null,
            renderTarget: null,
            tileOpacity: 1.0
        };
        this._plugins = {};
        this._featurePlugins = {};
        // For features:'id' mode: tileId → tileInfo lookup so
        // pick/identify can resolve tile metadata without relying on
        // feature.tile (which is lost when features are sent as strings).
        this._tileByIdMap = new Map();
        // featureId → tileInfo mapping for features:'id' lazy fetch.
        // Populated in _onReceiveMVTData, used by fillFeatureProperties.
        this._featureTileMap = new Map();
        this.init();
    }

    getTileLevelValue(tileInfo, currentTileZoom) {
        if (!this.isBackTile(tileInfo.id)) {
            return 0;
        } else {
            const z = tileInfo.z;
            const maxChildDepth = 5;
            // 如果瓦片zoom比currentTileZoom大，则设为0-5之间的值，瓦片zoom越大，值越小
            // 如果瓦片zoom比currentTileZoom小，则设为5以上的值，越接近，值越小
            return (z - currentTileZoom >= 0) ? (currentTileZoom + maxChildDepth - z) : (maxChildDepth + (currentTileZoom - z));
        }
    }

    getWorkerConnection() {
        return this._workerConn;
    }

    getStyleCounter() {
        return this._styleCounter;
    }

    _shouldRequestFullFeatureJSON() {
        // full 模式才主动向 worker 请求额外的 featuresTypeArray。
        // 其他模式直接使用运行时 feature 数据，避免每个 tile 再复制一份完整 JSON。
        return this.layer.options.features === 'full';
    }

    clearData() {
        this.clear();
        this._tileByIdMap.clear();
        this._featureTileMap.clear();
        if (!this._workerConn) {
            this.layer.fire('cleardata');
            return;
        }
        this._workersyncing = true;
        this._workerConn.clearData(() => {
            this._workersyncing = false;
            this._needRetire = true;
            this.setToRedraw();

            this.layer.fire('cleardata');
        });
    }

    clear() {
        this.clearTileCaches();
        super.clear();
    }

    // 【§27】clear / forceReload / 切换数据源后，旧的占位重试与子瓦片登记必须一起失效，
    // 否则 setTimeout 回调会按旧 tileInfo 重新发起一批已经不属于当前视图的请求。
    clearTileCaches() {
        if (this._emptyTileRetries) {
            this._emptyTileRetries.clear();
        }
        if (this._emptyTileChildren) {
            this._emptyTileChildren.clear();
        }
        return super.clearTileCaches();
    }

    setStyle(styles, onLoad) {
        if (this._groundPainter) {
            this._groundPainter.update();
        }
        if (this._workerConn) {
            if (this._workerUpdateTimeout) {
                clearTimeout(this._workerUpdateTimeout);
            }
            this._styles[this._styleCounter] = this.layer._getComputedStyle();
            this._styleCounter++;
            this._preservePrevTiles();
            if (onLoad) {
                onLoad();
                if (this._groundPainter) {
                    this._groundPainter.update();
                }
            }
            this._styles[this._styleCounter] = this.layer._getComputedStyle();
            this._needRetire = true;
            // 裁剪过期的样式版本缓存，防止频繁 setStyle 时 _styles 数组无限增长导致主进程内存泄漏
            this._trimStyles();
            // this.clear();
            // this._clearPlugin();
            this._initPlugins();
            this.setToRedraw();
            this.layer.fire('refreshstyle');
        } else {
            if (onLoad) {
                onLoad();
                if (this._groundPainter) {
                    this._groundPainter.update();
                }
            }
            this._initPlugins();
        }
    }

    getStyleByCounter(styleCounter) {
        let style = this._styles[styleCounter];
        if (!style) {
            // 该版本样式尚未生成，或已被 _trimStyles 裁剪（瓦片加载窗口已过）。
            // 裁剪后的版本退回当前样式，避免 worker 侧编译样式失败；
            // 对应瓦片数据到达主进程时也会因 styleCounter 不匹配而被丢弃。
            style = styleCounter === this._styleCounter ? this.layer._getComputedStyle() : this._styles[this._styleCounter];
            if (!style) {
                style = this.layer._getComputedStyle();
            }
            if (styleCounter === this._styleCounter) {
                this._styles[styleCounter] = style;
            }
        }
        return JSON.parse(JSON.stringify(style));
    }

    // 裁剪过期的样式版本缓存：仅保留最近 MAX_STYLE_VERSIONS 个版本。
    // 每个版本是完整计算样式（可能几十 KB），若无限保留会随 setStyle 次数
    // 线性增长，造成主进程内存泄漏。旧版本仅服务于仍在加载的瓦片，
    // 超过窗口后对应的瓦片数据到达时会被 styleCounter 校验丢弃，样式不再被使用。
    _trimStyles() {
        const MAX_STYLE_VERSIONS = 8;
        const oldestToKeep = this._styleCounter - MAX_STYLE_VERSIONS + 1;
        if (oldestToKeep <= 1) {
            return;
        }
        for (let i = 1; i < oldestToKeep; i++) {
            delete this._styles[i];
        }
    }

    // 为了解决阴影更新的闪烁问题，保留之前的绘制，当前数据载入后再删除
    _preservePrevTiles() {
        // if (this._prevTilesInView) {
        //     for (const p in this._prevTilesInView) {
        //         const tile = this._prevTilesInView[p];
        //         if (tile) {
        //             this.deleteTile(tile);
        //         }
        //     }
        // }
        // this._prevTilesInView = this.tilesInView;
        const tileCache = this.tileCache;
        // for (const p in this._prevTilesInView) {
        //     const tile = this._prevTilesInView[p];
        //     if (tile && tile.info) {
        //         tileCache.getAndRemove(tile.info.id);
        //     }
        // }
        tileCache.reset();
        this.tilesInView = {};
        this.tilesLoading = {};
        // 如果这里不清空 requestingMVT，updateStyle后的loadTile方法中，requestingMVT中会留有上次请求的缓存，导致不会调用worker的loadTile方法请求瓦片
        this._requestingMVT = {};
        this._partialTileData = {};
        this._pendingPointData = {};
        this['_parentTiles'] = [];
        this['_childTiles'] = [];
        // 让 currentTilesFirst 起作用
        this['_tileZoom'] = undefined;
    }

    updateOptions(conf) {
        if (this._workerConn) {
            this._workerConn.updateOptions(this.layer.getWorkerOptions(), err => {
                if (err) throw new Error(err);
                //需要重新生成瓦片的设置
                if (conf && (conf['features'] || conf['pickingGeometry'] || conf['altitudeProperty'])) {
                    this.clear();
                    this._clearPlugin();
                    this._initPlugins();
                }
                this.setToRedraw();
            });
        }
    }

    updateSceneConfig(type, idx, sceneConfig) {
        const plugins = type === 0 ? this._getStylePlugins() : this._getFeaturePlugins();
        if (!plugins || !plugins[idx]) {
            return;
        }
        this._needRetire = true;
        const allStyles = this.layer._getComputedStyle();
        const styles = this.layer._getTargetStyle(type, allStyles);
        plugins[idx].config = styles[idx].renderPlugin;
        plugins[idx].updateSceneConfig({
            sceneConfig: sceneConfig
        });
        this.setToRedraw();
    }

    updateDataConfig(type, idx, dataConfig, old) {
        const plugins = type === 0 ? this._getStylePlugins() : this._getFeaturePlugins();
        if (!plugins || !plugins[idx]) {
            return;
        }
        this._needRetire = true;
        if (plugins[idx].updateDataConfig(dataConfig, old)) {
            this.setStyle();
        } else {
            this.setToRedraw();
        }
    }

    updateSymbol(type, idx, symbol) {
        const plugins = type === 0 ? this._getStylePlugins() : this._getFeaturePlugins();
        if (!plugins || !plugins[idx]) {
            return false;
        }
        const allStyles = this.layer._getComputedStyle();
        const styles = this.layer._getTargetStyle(type, allStyles);
        // const symbol = styles[idx].symbol;
        const plugin = plugins[idx];
        plugin.style = styles[idx];
        // 共享 plugin（同签名规则合并）：painter.symbolDef 为紧凑数组（顺序同 __ruleIndices），
        // 单规则 symbol 更新需放到该规则在数组中的位置——构造等长数组，仅该位置有值。
        // painter.updateSymbol 对数组按 index 逐项 _updateChildSymbol，其它位置自动跳过。
        let needRefresh;
        if (plugin.__ruleIndices) {
            const slot = plugin.__ruleIndices.indexOf(idx);
            if (slot < 0) {
                return false;
            }
            const arr = [];
            arr[slot] = symbol;
            const allArr = [];
            allArr[slot] = styles[idx].symbol;
            needRefresh = plugin.updateSymbol(arr, allArr);
        } else {
            needRefresh = plugin.updateSymbol(symbol, styles[idx].symbol);
        }
        if (!needRefresh && needRefreshStyle(symbol)) {
            this.setStyle();
        }
        this.setToRedraw();
        return needRefresh;
    }

    //always redraw when map is interacting
    testIfNeedRedraw() {
        // 惰性判定"瓦片集合是否未落定"：只有真正遇到 line/text/icon 插件时才计算一次，
        // 之后的同类插件复用结果，避免对无动画插件的图层白白遍历 tilesInView/tilesLoading。
        // Lazily decide whether the tile set is unsettled: computed once only when a
        // line/text/icon plugin is actually encountered, then reused by later plugins of
        // the same kind, avoiding needless scans for layers without animated plugins.
        let unsettled;
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            if (plugins[i] && plugins[i].needToRedraw()) {
                const pluginType = plugins[i] && plugins[i].config && plugins[i].config.type;
                if (pluginType === 'line' || pluginType === 'text' || pluginType === 'icon') {
                    if (unsettled === undefined) unsettled = !hasTiles(this.tilesInView) || hasTiles(this.tilesLoading);
                    if (unsettled) continue;
                }
                return true;
            }
        }
        return super.testIfNeedRedraw();
    }

    needRetireFrames() {
        if (this._needRetire) {
            return true;
        }
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            if (plugins[i] && plugins[i].needToRetireFrames()) {
                return true;
            }
        }
        return false;
    }

    getCurrentTiles() {
        return this._vtCurrentTiles;
    }

    isAnimating() {
        // maptalks/issues#712
        // 当highlight更新时，在当前帧（通过frametimestamp来识别）一直返回animating为true，让所有瓦片渲染时都能正确的渲染更新
        const mapRenderer = this.getMap().getRenderer();
        // 老版本核心库的mapRenderer上没有定义getFrameTimestamp
        const timestamp = mapRenderer.getFrameTimestamp && mapRenderer.getFrameTimestamp() || mapRenderer['_frameTimestamp'];
        if (this._highlightUpdated) {
            this._highlightFrametime = timestamp;
            delete this._highlightUpdated;
        }
        if (this._highlightFrametime === timestamp) {
            return true;
        }
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            if (plugins[i] && plugins[i].isAnimating()) {
                return true;
            }
        }
        return false;
    }

    needToRefreshTerrainTileOnZooming() {
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            if (plugins[i] && plugins[i].needToRefreshTerrainTileOnZooming()) {
                return true;
            }
        }
        return false;
    }

    initContext() {
        super.initContext();
        const { regl, device, reglGL } = this.context;
        const graphics = regl || device;
        this.regl = regl;
        this.gl = reglGL;
        this.device = device || regl;

        const isWebGPU = !!this.device.wpu;
        const fboOptions = {
            colorFormat: isWebGPU ? 'bgra8unorm' : 'rgba',
            depthStencil: true,
            width: this.canvas.width,
            height: this.canvas.height
        };
        this.canvas.pickingFBO = this.canvas.pickingFBO || graphics.framebuffer(fboOptions);
        this.pickingFBO = this.canvas.pickingFBO;
        this._debugPainter = new DebugPainter(graphics, this.getMap());
        this._prepareWorker();
        this._groundPainter = new GroundPainter(graphics, this.layer);
        this.layer.fire('contextcreate', { regl, device });
    }

    _prepareWorker() {
        if (!this._workerConn) {
            this._workerConn = new WorkerConnection('@maptalks/vt', this.layer);
        }
        const workerConn = this._workerConn;
        //setTimeout in case layer's style is set to layer after layer's creating.
        workerConn.addLayer((err, params) => {
            if (!this.layer) return;
            this.ready = true;
            this.layer.onWorkerReady(err, params);
            this.layer.fire('workerready');
            this.setToRedraw();
        });
    }

    _incrWorkerCacheIndex() {
        this._workerCacheIndex++;
        // 【§22 URL-MVT】forceReload 后主动通知各 worker 清理旧版本字节缓存
        // 条目（此前只有 VectorTileLayerWorker 命中分支的惰性清理，旧条目会
        // 一直占用字节预算直到被 LRU 挤出）。异步执行，不阻塞 forceReload。
        if (this._workerConn && this._workerConn.expireTileCache) {
            this._workerConn.expireTileCache(this._workerCacheIndex);
        }
    }

    isDrawable() {
        return true;
    }

    checkResources() {
        const result = EMPTY_ARRAY;
        return result;
    }

    _drawTiles(tiles, parentTiles, childTiles, placeholders, context) {
        // 每帧修剪淡入登记：已不在瓦片缓存中的瓦片（平移/缩放出视图、被淘汰）
        // 清除其淡入系数，避免登记表随时间无限增长。
        if (this._tileFadeOpacity) {
            for (const id in this._tileFadeOpacity) {
                if (!this.tileCache.has(id)) {
                    delete this._tileFadeOpacity[id];
                }
            }
        }
        // 【§27】空瓦片占位用已加载的 z+1 子瓦片替换后再交给基类绘制
        super['_drawTiles'](this._replaceNoDataTilesWithChildren(tiles), parentTiles, childTiles, placeholders, context);
        if (this._prevTilesInView) {
            if (!Object.keys(this._prevTilesInView).length) {
                this._deletePrevPlugins();
                delete this._prevTilesInView;
            } else {
                for (const p in this._prevTilesInView) {
                    const tile = this._prevTilesInView[p];
                    if (tile && tile.info && tile.info.id && !this.tileCache.has(tile.info.id)) {
                        this['_drawTile'](tile.info, tile.image, context);
                    }
                }
            }
        }
    }

    _deletePrevPlugins() {
        const styleCounter = this._styleCounter;
        const retired = [];
        const retiredFeaPlulgin = [];
        for (const p in this._plugins) {
            if (+p !== styleCounter) {
                retired.push(p);
                const oldPlugins = this._getStylePlugins(p);
                oldPlugins.forEach(plugin => {
                    plugin.remove();
                });
            }
        }
        for (const p in this._featurePlugins) {
            if (+p !== styleCounter) {
                retiredFeaPlulgin.push(p);
                const oldFeaturePlugins = this._getFeaturePlugins(p);
                oldFeaturePlugins.forEach(plugin => {
                    plugin.remove();
                });
            }
        }
        for (let i = 0; i < retired.length; i++) {
            delete this._plugins[retired[i]];
        }
        for (let i = 0; i < retiredFeaPlulgin.length; i++) {
            delete this._featurePlugins[retiredFeaPlulgin[i]];
        }
    }

    draw(timestamp, parentContext) {
        const layer = this.layer;
        this.prepareCanvas();
        // 【§30·F3】worker addLayer 往返期间（真机 ~4.5s，与 worker blob 顶层执行
        // 串行）旧代码直接 return，瓦片队列完全不跑：金字塔父级与本机瓦片的网络
        // 请求被压到 ready 之后才开始,改为：仅 !this.ready（worker 初始化中）且样式已就绪时，
        // 执行「只入队不绘制」的预取——走基类的覆盖计算 + loadTileQueue（fetch
        // 与 worker boot 并行；数据回传由 _onReceiveMVTData→_parseMVTData 正常
        // 入缓存，ready 后首帧直接命中）。!layer.ready（样式未就绪）仍整帧跳过。
        // GlobalConfig.vtPrefetchBeforeWorkerReady === false 回退旧行为。
        if (!this.ready && !layer.ready) {
            return;
        }
        if (!this.ready && maptalks.GlobalConfig.vtPrefetchBeforeWorkerReady !== false) {
            if (!this._frameTiles || this._frameTiles.timestamp !== timestamp) {
                const currentTiles = this._getTilesInCurrentFrame();
                if (currentTiles) {
                    this._frameTiles = currentTiles;
                    this._frameTiles.timestamp = timestamp;
                    if (currentTiles.loadingCount) {
                        this.loadTileQueue(currentTiles.tileQueue);
                    }
                }
            }
            return;
        }
        if (this._currentTimestamp !== timestamp) {
            this._needRetire = false;
            this._setPluginIndex();
        }
        const { plugins, featurePlugins } = this._preparePlugins();

        if (!layer.isDefaultRender() && (!plugins.length && !featurePlugins.length)) {
            this.completeRender();
            return;
        }
        if (layer.options['collision']) {
            layer.clearCollisionIndex();
            // layer.clearBackgroundCollisionIndex();
        }
        this._frameTime = timestamp;
        this._zScale = this._getCentiMeterScale(this.getMap().getGLRes()); // scale to convert centi-meter to gl point
        this._parentContext = parentContext || {};
        this._startFrame(timestamp);
        super.draw(timestamp);
        if (this._currentTimestamp !== timestamp) {
            // 每帧按配额解析待处理瓦片，平滑多 Worker 集中回传带来的主线程解析峰值
            this._drainParseQueue();
            this._prepareRender(timestamp);
        }

        this._endFrame(timestamp);
        // this.completeRender();
        this._currentTimestamp = timestamp;
    }

    _preparePlugins() {
        let plugins = this._plugins[this._styleCounter];
        if (!plugins) {
            this._initPlugins();
            this._setPluginIndex();
            plugins = this._getStylePlugins();
        }
        const featurePlugins = this._getFeaturePlugins();
        return { plugins, featurePlugins };
    }

    _setPluginIndex() {
        const plugins = this._getFramePlugins();
        //按照plugin顺序更新collision索引
        plugins.forEach((plugin, idx) => {
            if (!plugin) {
                return;
            }
            plugin.renderIndex = idx;
        });
    }

    _prepareRender() {
        const plugins = this._getFramePlugins();
        this._pluginOffsets = this._pluginOffsets || [];
        let polygonOffsetIndex = 0;
        const len = plugins.length;
        for (let i = len - 1; i >= 0; i--) {
            const plugin = plugins[i];
            if (!plugin.isVisible() || !plugin.hasMesh()) {
                continue;
            }
            this._pluginOffsets[i] = polygonOffsetIndex;
            if (plugin.needPolygonOffset()) {
                polygonOffsetIndex++;
            }
        }
        if (this._groundPainter.isEnable()) {
            polygonOffsetIndex++;
        }
        this._polygonOffsetIndex = polygonOffsetIndex;
    }

    getFrameTimestamp() {
        return this._frameTime;
    }

    drawOnInteracting(event, timestamp, parentContext) {
        this.draw(timestamp, parentContext);
    }

    drawOutline(fbo) {
        if (!this._outline && !this._outlineAll) {
            return;
        }
        if (this._outlineAll) {
            this.paintOutlineAll(fbo);
            return;
        }
        this._outline.forEach(outline => {
            this[outline[0]](fbo, ...outline[1]);
        });
    }

    getAnalysisMeshes() {
        return this.getShadowMeshes();
    }

    getShadowMeshes() {
        const meshes = [];
        const plugins = this._getAllPlugins();
        plugins.forEach((plugin) => {
            if (!plugin) {
                return;
            }
            const visible = this._isVisible(plugin);
            if (!visible) {
                return;
            }
            const shadowMeshes = plugin.getShadowMeshes();
            if (Array.isArray(shadowMeshes)) {
                for (let i = 0; i < shadowMeshes.length; i++) {
                    meshes.push(shadowMeshes[i]);
                }
            }
        });
        return meshes;
    }

    isForeground(mesh) {
        return !!(this._vtCurrentTiles && this._vtCurrentTiles[mesh.properties.tile.id]);
    }

    _getTileZoomDiff(mesh) {
        const layer = this.layer;
        const map = this.getMap();
        const cache = maptalks.MapStateCache[map.id];

        let zoom = layer['_getTileZoom'](cache ? cache.zoom : map.getZoom());
        const minZoom = layer.getMinZoom(),
            maxZoom = layer.getMaxZoom();
        zoom = maptalks.Util.clamp(zoom, minZoom, maxZoom);
        const gap = zoom - mesh.properties.tile.z;
        return gap;
    }

    isTileNearCamera(mesh) {
        const gap = this._getTileZoomDiff(mesh);
        return gap <= 1;
    }

    isBackTile(id) {
        return !!(this._vtBgTiles && this._vtBgTiles[id]);
    }

    loadTileQueue(tileQueue) {
        // worker与主线程同步期间，不再请求瓦片，避免出现瓦片与样式不同步的问题
        if (this._workersyncing) {
            return;
        }
        super.loadTileQueue(tileQueue);
    }



    loadTile(tileInfo) {
        const { url } = tileInfo;
        const cached = this._requestingMVT[url];
        if (!cached) {
            const map = this.getMap();
            const tilePoint = TILE_POINT.set(tileInfo.extent2d.xmin, tileInfo.extent2d.ymax);
            const tileCoord = map.pointAtResToCoord(new maptalks.Point(tilePoint), tileInfo.res);
            const centimeterToPoint = [meterToPoint(map, 1, tileCoord, tileInfo.res) / 100, meterToPoint(map, 1, tileCoord, tileInfo.res, 1) / 100];
            const verticalCentimeterToPoint = this.getCentimeterToPoint(tileInfo.z);
            // const centimeterToPoint = this.getCentimeterToPoint(tileInfo.z);
            // console.log(centimeterToPoint, centimeterToPoint1);
            const glScale = this.getTileGLScale(tileInfo.z);
            this._requestingMVT[url] = {
                keys: {},
                // 一个url可能对应了好几个tile，例如 repeatWorld 时
                tiles: [tileInfo]
            };
            this._requestingMVT[url].keys[tileInfo.id] = 1;

            if (this.layer._dataExtent && this.layer._getTileBBox) {
                const tileBBOX = this.layer._getTileBBox(tileInfo);
                const dataBBOX = this.layer._dataExtent.toBBOX();
                const bboxIntersect = maptalks.BBOXUtil.bboxIntersect;
                //when data extent and tile extent not Intersect,return empty
                if (tileBBOX && dataBBOX && !bboxIntersect(tileBBOX, dataBBOX)) {
                    this._onReceiveMVTData(url, null, null);
                    return { _empty: true };
                }
            }

            const fetchOptions = this.layer.options['fetchOptions'];
            const referrer = window && window.location.href;
            const altitudePropertyName = this.layer.options['altitudePropertyName'];
            const disableAltitudeWarning = this.layer.options['disableAltitudeWarning'];
            const loadTileErrorLog = this.layer.options.loadTileErrorLog;
            const loadTileErrorLogIgnoreCodes = this.layer.options.loadTileErrorLogIgnoreCodes;
            const loadTileCachMaxSize = this.layer.options.loadTileCachMaxSize;
            const loadTileCacheLog = this.layer.options.loadTileCacheLog;
            const requireFullFeatureJSON = this._shouldRequestFullFeatureJSON();
            const loadTileOpitons = {
                tileInfo: {
                    res: tileInfo.res,
                    x: tileInfo.x,
                    y: tileInfo.y,
                    z: tileInfo.z,
                    url: getTileAbsoluteUrl(tileInfo),
                    id: tileInfo.id,
                    extent2d: tileInfo.extent2d,
                },
                glScale,
                disableAltitudeWarning,
                loadTileErrorLog,
                loadTileErrorLogIgnoreCodes,
                loadTileCachMaxSize,
                loadTileCacheLog,
                altitudePropertyName,
                zScale: this._zScale,
                centimeterToPoint,
                verticalCentimeterToPoint,
                fetchOptions,
                referrer,
                requireFullFeatureJSON,
                styleCounter: this._styleCounter,
                workerCacheIndex: this._workerCacheIndex,
                command: 'loadTile'
            }
            //user custom ,data can from indexedDB
            if (this.loadTileArrayBuffer && isFunction(this.loadTileArrayBuffer)) {
                this.loadTileArrayBuffer(loadTileOpitons.tileInfo.url, tileInfo, (err, data) => {
                    //fail
                    if (err) {
                        this._onReceiveMVTData(url, err)
                    } else if (data && data instanceof ArrayBuffer) {
                        loadTileOpitons.tileArrayBuffer = data;
                        this._workerConn.loadTile(loadTileOpitons, this._onReceiveMVTData.bind(this, url));
                    } else {
                        console.error(`loadTileArrayBuffer return data is not ArrayBuffer:`, data);
                    }
                }, loadTileOpitons)
            } else {
                this._workerConn.loadTile(loadTileOpitons, this._onReceiveMVTData.bind(this, url));
            }
        } else if (!cached.keys[tileInfo.id]) {
            cached.tiles.push(tileInfo);
            cached.keys[tileInfo.id] = 1;
        }
        return {};
    }

    getTileGLScale(z) {
        const map = this.getMap();
        const sr = this.layer.getSpatialReference();
        return sr.getResolution(z) / map.getGLRes();
    }

    getCentimeterToPoint(z) {
        const map = this.getMap();
        const sr = this.layer.getSpatialReference();
        const res = sr.getResolution(z);
        return getCentiMeterScale(res, map);
    }

    getRenderedFeatures() {
        const keys = this.tileCache.keys();
        return this._getFeaturesByKeys(keys);
    }

    getCurrentRenderedFeatures() {
        const keys = this._vtCurrentTiles && Object.keys(this._vtCurrentTiles);
        return this._getFeaturesByKeys(keys);
    }

    _getFeaturesByKeys(keys) {
        const renderedFeatures = [];
        for (let i = 0; i < keys.length; i++) {
            const cache = this.tileCache.get(keys[i]);
            if (!cache || !cache.info || !cache.image) {
                continue;
            }
            const { info, image } = cache;
            const features = findFeatures(this.layer, image);
            renderedFeatures.push({
                tile: { id: info.id, x: info.x, y: info.y, z: info.z, url: info.url },
                current: !!this.tilesInView[info.id],
                features
            });
        }
        return renderedFeatures;
    }

    _onReceiveMVTData(url, err, data) {
        if (data && data.pointOnly) {
            // 按要素类型拆分回传的第二阶段：仅点要素 slot。
            // 第一阶段（partial）的 _requestingMVT[url] 已被删除，这里直接走合并：
            // 若 partial 已解析则立即合并，否则暂存 _pendingPointData 待 partial 解析后合并。
            this._mergePointData(url, data);
            this.setToRedraw();
            return;
        }
        // 被丢弃/无效的回传不再触发重绘：加载高峰期大量过期（取消/样式已切换/无对应
        // 加载批次）的回传若每次都请求重绘，会把渲染循环持续维持在"每帧重绘"状态，
        // 叠加其他图层的每帧开销后放大掉帧。
        if (!this._requestingMVT[url]) {
            return;
        }
        if (data && data.canceled) {
            return;
        }
        if (data && data.styleCounter !== this._styleCounter) {
            //返回的是上一个style的tileData
            return;
        }
        // 【§23】features:true 壳列式化：worker 不再回传 features 数组，
        // 主线程挂 Array-like 惰性容器（length/索引/for-in/KEY_IDX 等价），
        // 壳对象只在真正被消费时按需构建。必须在解析入队前安装。
        if (data && data.featureShellStore && !data.features) {
            data.features = createLazyFeatureShells(data.featureShellStore);
        }
        // 【§20.4】二进制几何回传：给被编码的 feature 挂惰性 geometry getter，
        // identify/pick 首次读取时按 MVT 点对象数组重建；渲染主流程零开销。
        // 必须在 _parseMVTData / 入队之前完成（解析阶段会消费 features）。
        // 【CPU 拾取】默认模式（features:true）的壳容器非数组，installLazyGeometries
        // 不适用；geometryStore 随 data 带到 tileData，由 Painter.cpuPick 按
        // feature.__fea_idx 直接 reconstructGeometry（零物化）。
        if (data && data.geometryStore && data.features) {
            installLazyGeometries(data.features, data.geometryStore);
        }
        // 【§22 B3】列式 properties 回传：给被编码的 feature 挂惰性 properties
        // getter，identify/pick/colorSymbol/fn-type 首次读取时按列重建普通对象；
        // 渲染主流程零开销。必须在 _parseMVTData / 入队之前完成。
        if (data && data.propsStore && data.features) {
            installLazyProperties(data.features, data.propsStore);
        }
        this.setToRedraw();
        if (this._parseBudget <= 0 || this._parsingTile) {
            // 本帧解析配额已用完，或已有解析分片在途（_parsingTile 被占用）时：
            // 先把数据挂入待解析队列，由 _drainParseQueue 在后续帧按每帧配额解析，
            // 把主线程 CPU 峰值摊平到多帧（多 Worker 并行解码时回传集中，
            // 若每帧都立即解析会撑爆单帧主线程负载导致 FPS 下降）。
            // 排队期间 _requestingMVT[url] 保留占用，同 url 的后续 tile（repeatWorld 等）
            // 仍会合并到同一批解析。
            // Enqueue when the per-frame parse budget is exhausted OR a parse slice is
            // already in flight (_parsingTile taken): the data waits in the queue and
            // _drainParseQueue parses it on later frames under the same per-frame budget,
            // spreading the main-thread CPU spike across frames (otherwise a burst of
            // parallel worker decodes would overload a single frame and drop FPS).
            // While queued, _requestingMVT[url] stays reserved so later same-url tiles
            // (repeatWorld etc.) merge into the same batch.
            this._enqueuePendingParse(url, err, data);
            return;
        }
        this._parseBudget--;
        this._parseMVTData(url, err, data, performance.now(), this._getParseTimeBudget());
    }

    /**
     * 把待解析瓦片挂入有界等待队列（同 url 去重替换、超限丢弃最旧）。
     * 由两条路径共用：本帧配额耗尽（_onReceiveMVTData）与已有解析分片在途（_parseMVTData
     * 重入保护）。解析下沉后分片可跨帧，若不入队而是直接覆盖 _parsingTile 会丢失旧 entry
     * 剩余 slot/tile；统一入队并复用同一上限，避免在途数据（含 transferred ArrayBuffer）
     * 无界堆积。
     */
    _enqueuePendingParse(url, err, data) {
        const queue = this._pendingParseQueue;
        // 先做同 url 去重替换，再判队列上限：命中已有条目时是"原位覆盖"，
        // 不新增条目、不该触发超限淘汰；若放到上限判断之后，
        // 队列已满时会先丢弃一块无关瓦片，白白牺牲一帧背景兜底。
        // Deduplicate-and-replace for the same url BEFORE the capacity check: a hit is an
        // in-place overwrite that adds no entry and must not trigger eviction. Doing the
        // capacity check first would, when the queue is full, drop an unrelated tile for
        // nothing and lose a frame's worth of fallback.
        if (this._pendingParseSet.has(url)) {
            for (let i = queue.length - 1; i >= 0; i--) {
                if (queue[i].url === url) {
                    queue[i].err = err;
                    queue[i].data = data;
                    return;
                }
            }
        }
        if (queue.length >= MAX_PENDING_PARSE) {
            // 队列有界，超限丢弃最旧（该瓦片保持"简化显示"背景兜底）
            const dropped = queue.shift();
            this._pendingParseSet.delete(dropped.url);
            // 【修复】被丢弃的数据不再解析，必须同步清除其 _requestingMVT 条目；
            // 否则残留条目会让同 url 的后续 tile 被合并进已丢弃的加载批次而不再
            // 发起请求，该瓦片永久停留在未上屏/缺数据状态。
            if (dropped.url !== url) {
                delete this._requestingMVT[dropped.url];
            }
            if (this._pointMergePriority) {
                delete this._pointMergePriority[dropped.url];
            }
        }
        this._pendingParseSet.add(url);
        queue.push({ url, err, data });
    }

    _getParseTimeBudget() {
        // 主线程每帧瓦片解析时间预算（ms）：图层配置优先，其次全局配置，最后兜底常量。
        let budget = this.layer.options['tileParseTimePerFrame'];
        if (budget == null) {
            budget = maptalks.GlobalConfig.maxTileParseTimePerFrame;
        }
        if (budget == null || budget <= 0) {
            budget = DEFAULT_PARSE_TIME_BUDGET_PER_FRAME;
        }
        return Math.max(1, budget);
    }

    _drainParseQueue() {
        this._pruneMergedPartials();
        // 每帧重置解析配额：图层配置优先，其次全局 maxTileParsePerFrame。
        // 【性能】交互期间不再放大解析配额，且收紧主线程解析时间预算：
        // 解析是主线程 CPU 工作，交互帧只保留很小的时间片用于解析，
        // 把帧预算优先留给渲染（"worker 解析 + 主线程上传" 的策略）；
        // 交互结束后（空闲/宽限期）再全速解析，尽快把积压瓦片补齐。
        let baseLimit = Math.max(1,
            this.layer.options['tileParseLimitPerFrame'] != null
                ? this.layer.options['tileParseLimitPerFrame']
                : maptalks.GlobalConfig.maxTileParsePerFrame
        );
        const map = this.map || this.getMap();
        const interacting = !!(map && map.isInteracting && map.isInteracting());
        if (!interacting && baseLimit > 1) {
            // 空闲期适度放大配额，尽快消化解析队列（不影响交互流畅度）。
            baseLimit = Math.ceil(baseLimit * Math.max(maptalks.GlobalConfig.panLoadLimitMultiplier || 1, 1));
        }
        this._parseBudget = baseLimit;
        // 时间预算：每帧解析主线程总耗时上限（ms）。数量配额无法约束"单瓦片/多瓦片
        // 集中回传"时单次解析本身耗时过长的问题（一次 postMessage 解析可达数百 ms），
        // 时间配额把 per-tile 工作切到后续帧，保证单帧 CPU 峰值有界。
        const timeStart = performance.now();
        let timeBudget = this._getParseTimeBudget();
        if (interacting) {
            // 交互期严格限制主线程解析耗时，确保 rAF 回调在帧预算内完成，
            // 避免拖拽/缩放时单帧被解析占满导致掉帧、卡顿。
            timeBudget = Math.min(timeBudget, INTERACTION_PARSE_TIME_BUDGET_MS);
        }
        // 超时兜底：单个 url 的分片长时间未完成时强制收尾，避免永久阻塞与渲染循环无法收敛。
        if (this._parsingTile && this._parsingTile.startTime &&
            timeStart - this._parsingTile.startTime > PARSING_TILE_TIMEOUT_MS) {
            this._finalizeTimedOutParsingTile();
        }
        // 【分片】先消化上一帧未完成的瓦片几何构建（按 plugin 分片），与解析共用本帧时间预算。
        // 未完成时 setToRedraw 保证地图静止时也能逐帧收敛。
        const slicesPending = this._drainTileSliceQueue(timeStart, timeBudget);
        if (slicesPending) {
            this.setToRedraw();
        }
        // 优先恢复上一帧未完成的解析分片。解析入口 _parseMVTData 现为两阶段分片：
        //  阶段一（slot）：data.data（原生几何）/ data.featureData（插件）各 slot 的
        //    转换（convertToPainterFeatures + 属性驻留），逐 slot 推进；
        //  阶段二（tile）：copyTileData + onTileLoad 几何构建（repeatWorld 多瓦片场景）。
        // 两阶段都由 _processParseBatch 按同一时间预算跨帧推进。
        if (this._parsingTile) {
            this._processParseBatch(this._parsingTile, timeStart, timeBudget);
        }
        const queue = this._pendingParseQueue;
        // 【点线同步提速】点要素 pointOnly 已到达但其 partial 仍压在队头之后时，
        // 允许每帧最多 2 个「点合并等待中」的 partial 突破数量/时间预算先行解析。
        // 交互期解析预算只有 3ms/帧，若无此通道，当前视口瓦片的图标要排在整条
        // 队列尾部逐帧消化（秒级延迟）；突破数有硬上限（≤2 片/帧），不会失控。
        let priorityBoostCount = 0;
        // 每轮先检查 _parsingTile：_parseMVTData 可能在本轮开启一个新的跨帧解析分片
        // （_parsingTile 被占用），此时必须立即停止继续出队——否则下一轮会在分片未完成时
        // 覆盖 _parsingTile，导致上一 entry 剩余的 slot/tile 永久丢失（瓦片不上屏）。
        // Check _parsingTile each iteration: _parseMVTData may start a new cross-frame slice
        // this round (taking _parsingTile), so the loop must stop dequeuing immediately;
        // otherwise the next iteration overwrites _parsingTile mid-slice and the previous
        // entry's remaining slots/tiles are lost forever (tiles never show up).
        while (!this._parsingTile && queue.length && this._parseBudget > 0 &&
            ((performance.now() - timeStart) < timeBudget ||
                (priorityBoostCount < 2 && this._pointMergePriority && this._pointMergePriority[queue[0].url]))) {
            const { url, err, data } = queue.shift();
            this._pendingParseSet.delete(url);
            this._parseBudget--;
            if ((performance.now() - timeStart) >= timeBudget) {
                priorityBoostCount++;
            }
            this._parseMVTData(url, err, data, timeStart, timeBudget);
        }
    }

    /**
     * 【§27】URL-MVT 空瓦片（worker 无 data 回传 / 服务 200 + 0 字节）自愈。
     * 旧实现直接 consumeTile({_empty:true}) 把瓦片永久写进 tileCache，而基类
     * isTileComplete() 恒为 true：该瓦片既不会重新请求，也不会让已缓存的更精细
     * 子瓦片补位，缩放/平移后表现为规则矩形区域建筑白模消失（layer.clear()
     * 重载后立刻恢复）。这里：① 先写占位缓存阻止每帧重复请求；② 按 url 做 2 次
     * 指数退避重新加载，处理瞬时取消/竞态；③ 重试窗口过后仍无数据时（服务端该
     * 层级确实没有瓦片，实测 z13 恒 200+0 字节而 z14 全部有数据），主动构造并
     * 加载 z+1 的 4 个子瓦片，由 _findChildTiles 放大补位。
     */
    _healEmptyTile(url, tileInfo) {
        const tileId = tileInfo.id;
        const retries = (this._emptyTileRetries.get(url) || 0) + 1;
        this.consumeTile({ _empty: true, _emptyNoData: true }, tileInfo);
        this._scheduleEmptyTileChildren(tileInfo);
        if (retries > 2) {
            this._emptyTileRetries.delete(url);
            return;
        }
        this._emptyTileRetries.set(url, retries);
        setTimeout(() => {
            if (!this.layer || !this.getMap() || !this._emptyTileRetries.has(url)) {
                return;
            }
            // 让瓦片重新成为「缺失」：清掉占位缓存与视野引用，重新走一次加载
            this.tileCache.remove(tileId);
            if (this.tilesInView && this.tilesInView[tileId]) {
                delete this.tilesInView[tileId];
            }
            this.loadTileQueue([tileInfo]);
            this.setToRedraw();
        }, 400 * Math.pow(2, retries - 1));
    }

    _getEmptyTileChildFallbackMaxDepth() {
        const value = maptalks.GlobalConfig.vtEmptyTileChildFallbackMaxDepth;
        return typeof value === 'number' && value >= 1 ? Math.floor(value) : 2;
    }

    /**
     * 为占位瓦片登记 4 个 z+1 子瓦片节点。不直接发请求：先等第一次重试（400ms）
     * 的结果，重试成功会由 consumeTile 撤销登记，避免为瞬时竞态多发 4 个请求。
     * 子瓦片节点经 TileLayer._createChildNode 构造，x/y/idx/idy/res/extent2d/url
     * 与金字塔正常分裂出的节点完全一致（zoomOffset 只改 URL z、不改网格 x/y，
     * 不能用来做这件事）。
     */
    _scheduleEmptyTileChildren(tileInfo) {
        const cfg = maptalks.GlobalConfig;
        if (cfg.vtEmptyTileHeal === false || cfg.vtEmptyTileChildFallback === false) {
            return;
        }
        const layer = this.layer;
        const tileId = tileInfo.id;
        const depth = (tileInfo._emptyOverzoomDepth || 0) + 1;
        if (depth > this._getEmptyTileChildFallbackMaxDepth() ||
            this._emptyTileChildren.has(tileId) ||
            !layer || !layer._createChildNode || !tileInfo.extent2d ||
            !isFinite(tileInfo.res) || tileInfo.z + 1 > layer.getMaxZoom()) {
            return;
        }
        // 【请求风暴治理（仅对当前帧真实需要的瓦片补位）】
        // 子瓦片补位只对"当前帧真实需要的瓦片"有价值：
        //  1) 仅当空瓦片层级 >= 当前渲染 zoom - 1（视口本级或父级背景）时触发。
        //     过渡期大量低层级空瓦片（z8/z9）各自拉 4^depth 个子瓦片会指数级放大，
        //     实测切 2D 后 6 秒仍在加载 179 片（视口仅需 16 片），加载永追不上淘汰，
        //     直接造成"静止时持续重绘 + 简化图形暂留 + CPU 居高不下"。
        //  2) 自愈请求受"自愈并发预算"约束：全局同时 in-flight 的自愈瓦片数有上限，
        //     且视口内常规瓦片加载优先，避免自愈流量挤占真实视口带宽。
        //  3) 瓦片离开视口（非 current 且不在 tilesInView）时撤销未发出的自愈。
        const map = this.getMap();
        if (!map) {
            return;
        }
        const currentZoom = this.getCurrentTileZoom();
        if (typeof currentZoom === 'number' && tileInfo.z < currentZoom - 1) {
            return;
        }
        if (map.isZooming && map.isZooming()) {
            // 缩放动画期间不派发自愈：目标层级未定，等缩放结束后由 markTiles 续标时再触发
            return;
        }
        // 自愈并发预算：in-flight 自愈瓦片数上限（视口瓦片数的 1 倍，至少 8，至多 32）
        const budget = Math.max(8, Math.min(32, (this.tilesInView ? countKeys(this.tilesInView) : 0) || 8));
        let inflightHeal = 0;
        const tilesLoading = this.tilesLoading;
        for (const id in tilesLoading) {
            if (inflightHeal >= budget) {
                break;
            }
            const loading = tilesLoading[id];
            if (loading && loading.info && loading.info._emptyOverzoomDepth) {
                inflightHeal++;
            }
        }
        if (inflightHeal >= budget) {
            // 预算已满：本次不登记，延迟后重新评估（在途自愈瓦片完成即释放预算）
            tileInfo._healRetryCount = (tileInfo._healRetryCount || 0) + 1;
            if (tileInfo._healRetryCount <= 12) {
                setTimeout(() => {
                    if (this.layer && this.getMap() && this._isNoDataTile(tileId)) {
                        this._scheduleEmptyTileChildren(tileInfo);
                    }
                }, 600);
            }
            return;
        }
        // TileLayer.tileInfoCache 只在 _getPyramidTiles 里惰性创建，非金字塔模式下
        // 直接调 _createChildNode 会因其末尾的 tileInfoCache.add 抛错；用临时占位
        // 兜底并在结束后还原，避免污染后续金字塔流程自己创建的真实 LRUCache。
        const tempCache = !layer.tileInfoCache;
        if (tempCache) {
            layer.tileInfoCache = { add() {}, get() { return null; } };
        }
        const nodes = [];
        try {
            for (let dy = 0; dy < 2; dy++) {
                for (let dx = 0; dx < 2; dx++) {
                    const child = layer._createChildNode(tileInfo, dx, dy);
                    child._emptyOverzoomDepth = depth;
                    nodes.push(child);
                }
            }
        } catch (e) {
            // 自定义 spatialReference / tileSystem 下分裂失败时安静回退到旧行为，
            // 不能让一次空瓦片自愈打断整个 _parseMVTData 回调。
            return;
        } finally {
            if (tempCache) {
                delete layer.tileInfoCache;
            }
        }
        if (nodes.length !== 4) {
            return;
        }
        this._emptyTileChildren.set(tileId, {
            nodes,
            ids: nodes.map(n => n.id),
            spawned: false,
            attempts: 0
        });
        setTimeout(() => this._spawnEmptyTileChildren(tileId), 520);
    }

    _spawnEmptyTileChildren(tileId) {
        const record = this._emptyTileChildren.get(tileId);
        if (!record || record.spawned) {
            return;
        }
        if (!this.layer || !this.getMap() || !this.tileCache || !this.tilesLoading) {
            this._emptyTileChildren.delete(tileId);
            return;
        }
        if (this._workersyncing) {
            // 样式/worker 同步期间 loadTileQueue 整体被跳过，限次数延后重试
            if (++record.attempts > 12) {
                this._emptyTileChildren.delete(tileId);
                return;
            }
            setTimeout(() => this._spawnEmptyTileChildren(tileId), 200);
            return;
        }
        const pending = [];
        for (let i = 0; i < record.nodes.length; i++) {
            const node = record.nodes[i];
            if (this._isLoadingTile(node.id) || this.tileCache.get(node.id) ||
                (this.tilesInView && this.tilesInView[node.id])) {
                continue;
            }
            pending.push(node);
        }
        record.spawned = true;
        if (!pending.length) {
            return;
        }
        this.loadTileQueue(pending);
        // 这些子瓦片不在当前瓦片网格中，基类不会替它们标 current；
        // loadTileQueue 登记时已是 current: true，这里再保险一次，
        // 之后每帧由 markTiles() 续标，避免帧末 retireTiles() 误 abort。
        for (let i = 0; i < pending.length; i++) {
            const loading = this.tilesLoading[pending[i].id];
            if (loading) {
                this.markCurrent(loading, true);
            }
        }
        this.setToRedraw();
    }

    markTiles() {
        const counts = super.markTiles();
        if (maptalks.GlobalConfig.vtEmptyTileHeal !== false &&
            this._emptyTileChildren && this._emptyTileChildren.size) {
            const currentZoom = this.getCurrentTileZoom();
            const map = this.getMap();
            const zooming = !!(map && map.isZooming && map.isZooming());
            for (const [parentId, record] of this._emptyTileChildren) {
                let hasLoadingChild = false;
                // 【请求风暴治理】父瓦片已离开视口（不在 tilesInView）或层级已
                // 远低于当前渲染 zoom（缩放后遗留的低层级自愈）时，撤销在途自愈：
                // 停止为其续标 current，使基类 retireTiles 正常 abort，释放加载槽位
                // 与带宽给当前视口瓦片。
                const parentTile = this.tilesInView && this.tilesInView[parentId];
                const parentInfo = record.nodes && record.nodes[0] ? record.nodes[0] : null;
                const parentZ = parentInfo ? parentInfo.z - 1 : (parentTile && parentTile.info ? parentTile.info.z : null);
                const orphan = (!parentTile && !zooming) ||
                    (typeof currentZoom === 'number' && typeof parentZ === 'number' && parentZ < currentZoom - 1);
                for (let i = 0; i < record.ids.length; i++) {
                    const loading = this.tilesLoading && this.tilesLoading[record.ids[i]];
                    if (loading) {
                        if (orphan) {
                            // 撤销：置为非 current，由 retireTiles 在帧末 abort
                            this.markCurrent(loading, false);
                        } else {
                            this.markCurrent(loading, true);
                            hasLoadingChild = true;
                        }
                    }
                }
                if (orphan) {
                    this._emptyTileChildren.delete(parentId);
                } else if (!hasLoadingChild) {
                    // 无在途子瓦片的稳态记录：降频复核（每 30 帧），避免每帧对每个
                    // 记录调用 _isNoDataTile → tileCache.get()（LRU 重排 + 内存估算）。
                    record.checkCount = (record.checkCount || 0) + 1;
                    if (record.checkCount % 30 === 0 && !this._isNoDataTile(parentId)) {
                        this._emptyTileChildren.delete(parentId);
                    }
                }
            }
        }
        return counts;
    }

    _isNoDataTile(tileId) {
        let tile = this.tilesInView && this.tilesInView[tileId];
        if (!tile && this.tileCache) {
            tile = this.tileCache.get(tileId);
        }
        return !!(tile && tile.image && tile.image._emptyNoData);
    }

    /**
     * 【§27】把当前帧 tiles 中的 `_emptyNoData` 占位瓦片替换成已缓存的 z+1 子瓦片。
     * 不复用基类的 childTiles 通道：基类在渲染器 settle（loading=false）时会清空
     * `_childTiles`，把补位瓦片放进 childTiles 会在稳定帧被整体抹掉；这里直接
     * 作为当前瓦片替换进 tiles，既保持完整瓦片语义（可正常 completeRender），
     * 也让 stencil / _vtCurrentTiles / 淡入都按当前层级处理。
     */
    _replaceNoDataTilesWithChildren(tiles) {
        if (!tiles || !tiles.length || maptalks.GlobalConfig.vtEmptyTileHeal === false) {
            return tiles;
        }
        let replaced = null;
        for (let i = 0; i < tiles.length; i++) {
            const tile = tiles[i];
            if (!tile || !tile.info || !tile.image || !tile.image._emptyNoData) {
                if (replaced) {
                    replaced.push(tile);
                }
                continue;
            }
            if (!replaced) {
                replaced = tiles.slice(0, i);
            }
            const children = this._collectHealChildTiles(tile.info, 0);
            for (let j = 0; j < children.length; j++) {
                replaced.push(children[j]);
            }
        }
        return replaced || tiles;
    }

    _collectHealChildTiles(info, depth) {
        if (depth >= this._getEmptyTileChildFallbackMaxDepth()) {
            return [];
        }
        const layer = this._getLayerOfTile(info.layer) || this.layer;
        const bx = typeof info.idx === 'number' ? info.idx : info.x;
        const by = typeof info.idy === 'number' ? info.idy : info.y;
        const cz = info.z + 1;
        const children = [];
        for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
                const id = layer._getTileId(bx * 2 + dx, by * 2 + dy, cz, info.layer);
                const tile = this._getReusableBackgroundTile(id);
                if (!tile || !tile.info || !tile.image) {
                    continue;
                }
                if (tile.image._emptyNoData) {
                    // 子层级同样无数据时继续向下找，深度由 GlobalConfig 限制
                    const grandChildren = this._collectHealChildTiles(tile.info, depth + 1);
                    for (let i = 0; i < grandChildren.length; i++) {
                        children.push(grandChildren[i]);
                    }
                } else {
                    children.push(tile);
                }
            }
        }
        return children;
    }

    _parseMVTData(url, err, data, timeStart, timeBudget) {
        if (timeStart == null) {
            timeStart = performance.now();
        }
        if (timeBudget == null) {
            timeBudget = this._getParseTimeBudget();
        }
        // 出队解析时瓦片可能已被取消/移除（平移/缩放触发 abort），重新校验
        if (!this._requestingMVT[url]) {
            return;
        }
        // 新瓦片数据就绪，非交互渲染时会通过 _collisionTimestamp 机制触发碰撞更新，无需额外标记
        const layer = this.layer;
        const useDefault = layer.isDefaultRender();
        if (this._parsingTile) {
            // 已有解析分片在途时必须保留 _requestingMVT[url] 与其 tiles（含 repeat-world
            // 的多个瓦片 id），仅把新数据挂入有界等待队列，待当前分片完成后由
            // _drainParseQueue 出队重新解析。若无保护直接覆盖 _parsingTile，旧 entry
            // 剩余的 slot/tile 会永久丢失（瓦片不上屏）。
            // When a parse slice is in flight, keep _requestingMVT[url] and its tiles
            // (including the repeat-world tile ids) — only enqueue the new data into the
            // bounded wait queue; _drainParseQueue re-parses it after the current slice
            // finishes. Overwriting _parsingTile without this guard would lose the previous
            // entry's remaining slots/tiles forever (tiles never show up).
            this._enqueuePendingParse(url, err, data);
            return;
        }
        const { tiles } = this._requestingMVT[url];
        delete this._requestingMVT[url];
        if (err) {
            // tile.state = 'errored'：此前非 404/204 的错误
            // （5xx、断网、超时等）被 return 静默吞掉——瓦片永久停留在
            // tilesLoading，不进 errored 缓存，既没有父级垫底也没有退避重试，
            // 区域露底且无法恢复。现统一走 onTileError：进入 errored 缓存
            // （loadTime === 0）→ 基类指数退避自动重试（GlobalConfig.
            // maxErrorTileRetries）+ fade/失败瓦片父级垫底，与栅格/terrain 对齐。
            // Previously only 404/204 reached onTileError; other errors left the
            // tile stuck in tilesLoading forever with no parent fallback and no
            // retry. Route all errors through onTileError to enter the errored
            // cache and inherit the base-class retry + parent-underlay behavior.
            const status = err.status;
            const isTileMissing = status === 404 || status === 204;
            for (let i = 0; i < tiles.length; i++) {
                // 每个失败瓦片使用独立对象，避免共享 EMPTY_VECTOR_TILE 导致
                // loadTime/_errorRetryCount 状态互相污染（影响基类退避重试计数）。
                // Use a per-tile object so loadTime / retry-count bookkeeping
                // isn't shared across concurrently errored tiles.
                const tileInfo = tiles[i];
                this.onTileError(isTileMissing ? EMPTY_VECTOR_TILE : { _empty: true }, tileInfo);
            }
            return;
        }
        if (!data) {
            for (let i = 0; i < tiles.length; i++) {
                const tileInfo = tiles[i];
                if (maptalks.GlobalConfig.vtEmptyTileHeal !== false) {
                    this._healEmptyTile(url, tileInfo);
                } else {
                    this.consumeTile({ _empty: true }, tileInfo);
                }
            }
            return;
        }

        // 【性能·架构】解析下沉：原先在此处的两个同步 for 循环（data.data 原生几何 slot /
        // data.featureData 插件 slot）整块执行，单个 postMessage 回调内不可中断，海量要素
        // 时一次可达数百 ms（对应火焰图 t2.receive → _parseMVTData 的自耗时）。现改为
        // 「跨帧可恢复的两阶段分片」：slot 解析（阶段一）与 per-tile 处理（阶段二）共用同一
        // entry 与 _drainParseQueue 的时间预算，逐 slot / 逐 tile 推进，避免长任务。
        this._parsingTile = {
            phase: 0,
            url,
            data,
            tiles,
            useDefault,
            // features 是 data.features 的引用：slot 解析阶段用它做 convertToPainterFeatures，
            // 收尾（_finalizeParsedSlots）时 delete data.features，故需提前持有引用。
            parsedFeatures: data.features,
            // 阶段一的游标：0 ~ (data.data.length + data.featureData.length)
            slotIndex: 0,
            layers: [],
            needCompile: false,
            // 阶段二的游标
            tileIndex: 0,
            // 记录分片开始时间，供 _drainParseQueue 的超时兜底判断
            startTime: performance.now()
        };
        this._processParseBatch(this._parsingTile, timeStart, timeBudget);
    }

    /**
     * 解析分片推进器：把 _parseMVTData 的同步解析块拆成跨帧可恢复的两阶段。
     *
     * 阶段一（entry.phase === 0，slot 解析）：逐 slot 对 data.data（原生几何）与
     *   data.featureData（插件）调用 _parseTileData（内部 convertToPainterFeatures +
     *   属性驻留），每帧在时间预算内处理若干 slot，剩余下帧继续；slot 全部完成后
     *   调用 _finalizeParsedSlots 收尾并转入阶段二。
     * 阶段二（entry.phase === 1，per-tile）：复用已有的 _processTileBatch 时间片。
     *
     * 收敛保证：每次调用至少处理一个 slot（或完成「slot 处理完→阶段切换」，或由
     * _processTileBatch 保证至少一个 tile），与 _processTileBatch 的 processedInCall
     * 语义一致，避免时间预算耗尽时空转导致 partial.parsing 长期为 true。
     */
    _processParseBatch(entry, timeStart, timeBudget) {
        if (!entry) {
            return;
        }
        const data = entry.data;
        const features = entry.parsedFeatures;
        if (entry.phase === 0) {
            // 把 data.data（原生几何）与 data.featureData（插件）两个数组视作一段连续的
            // slot 序列，用 slotIndex 统一推进：slotIndex < nativeCount 落在 data.data，
            // 否则落在 data.featureData。这样既保持了原实现"先全部原生几何、再全部插件"
            // 的处理顺序与每个 _parseTileData 的 (styleType, i) 取值，又避免了不可中断的
            // 整块循环。
            const nativeCount = data.data.length;
            const total = nativeCount + data.featureData.length;
            let processedInCall = 0;
            while (entry.slotIndex < total) {
                if (processedInCall > 0 && timeBudget > 0 && performance.now() - timeStart >= timeBudget) {
                    // 本帧时间预算耗尽：保留 entry 状态（slotIndex 已推进），
                    // 下帧由 _drainParseQueue 继续；主动唤醒下一帧以免地图静止时无法收敛。
                    this.setToRedraw();
                    return;
                }
                const s = entry.slotIndex++;
                processedInCall++;
                const styleType = s < nativeCount ? 0 : 1;
                const i = styleType === 0 ? s : s - nativeCount;
                const pluginData = styleType === 0 ? data.data[i] : data.featureData[i]; // { data, featureIndex }
                if (!pluginData || !pluginData.data || !pluginData.styledFeatures.length) {
                    continue;
                }
                if (styleType === 0) {
                    const { isUpdated, layer } = this._parseTileData(0, i, pluginData, features, data.compactStore);
                    if (layer) {
                        entry.layers.push(layer);
                    }
                    if (isUpdated) {
                        entry.needCompile = true;
                    }
                } else {
                    // 与原实现一致：featureData（插件）slot 的返回值不参与 needCompile/layers 累积。
                    this._parseTileData(1, i, pluginData, features, data.compactStore);
                }
            }
            // slot 全部解析完成：收尾（与旧实现 slot 循环之后的逻辑逐行等价）并转入阶段二
            this._finalizeParsedSlots(entry);
            entry.phase = 1;
        }
        // 阶段二：per-tile 处理（copyTileData 深拷贝 + features wrapper 遍历 + onTileLoad
        // 几何构建），单个 url 可能对应多个 tile（repeatWorld），由 _processTileBatch 分片。
        this._processTileBatch(timeStart, timeBudget);
    }

    /**
     * slot 解析阶段收尾：与旧 _parseMVTData 在 slot 循环之后、_parsingTile 创建之前的
     * 逻辑逐行等价，保证 partial / _pendingPointData / data.layers 的时序约定不变：
     *  - needCompile → layer._compileStyle()；
     *  - schema / _memSize / partial 登记；
     *  - data.layers 必须先于 _mergePointData 赋值；
     *  - partial 阶段不做 compaction（点 slot 未到达，避免索引错位）；
     *  - delete data.features 前 features 已被 slot 解析使用完毕。
     */
    _finalizeParsedSlots(entry) {
        const { url, data, tiles, layers, needCompile, useDefault } = entry;
        const layer = this.layer;
        if (needCompile) {
            layer._compileStyle();
        }

        const tileZoom = tiles[0].z;
        const schema = layer.getDataSchema(tileZoom);
        this._updateSchema(schema, data.schema);

        // 标注瓦片真实内存占用（transferred buffers + parsed features），
        // 供主线程 tileCache 的 LRU 内存预算驱逐使用。若不标注，LRUCache 会按
        // 256x256 RGBA(~263KB) 估算，而真实 VT 瓦片常达数 MB，导致 96MB 内存
        // 预算无法触发驱逐，拖动/缩放时缓存无限堆积、内存持续上升。
        data._memSize = estimateTileDataMemory(data);

        // 按要素类型拆分回传的第一阶段（partial）：保留 data 引用与 features，
        // 等 pointOnly 阶段（点要素 slot）到达后合并，见 _mergePointData。
        // 注意 features 在下一行被 delete，需在此前缓存引用。
        if (data.partial) {
            // tileDatas 收集该 url 下所有 copyTileData 出的独立 tileData 引用，
            // 供 _mergePointData 在 pointOnly 到达后把点要素 slot 同步到所有瓦片。
            // tileInfos 收集对应的 tileInfo 引用，供 _mergePointData 重调
            // _createOneTile 初始化点插件 cache 和 geometry。
            // parsing 标记：per-tile 分片尚未全部完成时置 true，_mergePointData 见该标记
            // 会把 pointOnly 数据暂存 _pendingPointData，待 _processTileBatch 全部完成后
            // 再合并，避免 merge 只同步到已处理的瓦片而漏掉后续瓦片。
            this._partialTileData[url] = { data, tiles, features: entry.parsedFeatures, tileDatas: [], tileInfos: [], parsing: true };
        }
        // data.features会在_parseTileData方法中被转化为 { [key_idx]: fea, .... } 的形式
        delete data.features;
        if (useDefault && data.data.length !== layers.length) {
            //因为默认绘制时，renderPlugin是以tileData中的图层顺序初始化的
            //当某个图层data为空时，需要将它从tileData中剔除，否则layer的renderPlugin就无法对应到数据
            // 【重要】partial 分阶段回传时，点要素 slot 尚未到达，不能在此 compaction，
            // 否则 _mergePointData 中的 mainData.data[i] = pluginData 会因为索引
            // 移位而写入错误位置。compact 工作推迟到 _mergePointData 完成所有
            // slot 合并后统一处理。
            if (!data.partial) {
                const oldData = data.data;
                data.data = [];
                for (let i = 0; i < oldData.length; i++) {
                    if (!oldData[i] || !oldData[i].features) {
                        continue;
                    }
                    data.data.push(oldData[i]);
                }
            }
        }
        // data.layers 必须在 _mergePointData 之前赋值，否则 _mergePointData
        // 内部以 mainData.layers 起步时拿不到 partial 阶段的图层信息，
        // 合并后会丢失线面图层。
        data.layers = layers;
        // 点要素补充（pointOnly）若在 partial 解析前到达（解析队列挤压场景），
        // 暂存于 _pendingPointData，partial 解析完成后在此合并。
        const pendingPoint = this._pendingPointData[url];
        if (pendingPoint) {
            delete this._pendingPointData[url];
            this._mergePointData(url, pendingPoint);
        }
    }

    // 超时兜底：强制结束长时间未完成的分片，解除 partial.parsing 并合并暂存的点要素，
    // 避免永久阻塞（正常路径下 _processParseBatch / _processTileBatch 的收敛保证不会走到这里）。
    _finalizeTimedOutParsingTile() {
        const entry = this._parsingTile;
        if (!entry) {
            return;
        }
        // 时间预算置 0：_processParseBatch / _processTileBatch 的中断条件（timeBudget > 0）
        // 恒为假，于是把剩余 slot 与剩余 tile 全部一次性处理完，保证 partial.parsing 解除、
        // 暂存点要素合并、_parsingTile 清空，渲染循环收敛。作为最后兜底（正常路径不会触发）。
        this._processParseBatch(entry, performance.now(), 0);
    }

    _processTileBatch(timeStart, timeBudget) {
        const entry = this._parsingTile;
        if (!entry) {
            return;
        }
        const { url, data, tiles, parsedFeatures } = entry;
        const layer = this.layer;
        const debugTileData = layer.options['debugTileData'];
        // 收敛保证：每次调用至少处理一个 tile（即使进入时时间预算已被同帧内更早的
        // 解析工作耗尽）。否则分片可能在"时间预算耗尽→setToRedraw→下帧预算又耗尽"
        // 之间空转，使 partial.parsing 长期为 true、渲染循环无法收敛。
        let processedInCall = 0;
        while (entry.tileIndex < tiles.length) {
            if (processedInCall > 0 && timeBudget > 0 && performance.now() - timeStart >= timeBudget) {
                // 本帧时间预算耗尽，保留 entry 状态（tileIndex 已推进），
                // 下帧由 _drainParseQueue 继续处理
                // 【修复】地图静止时渲染循环可能停止，若不主动唤醒下一帧，
                // per-tile 分片将永远无法完成：partial.parsing 恒为 true，
                // pointOnly 阶段数据被 _mergePointData 暂存后永不合并，
                // 表现为部分点要素不显示（放大触发渲染后才恢复）。
                this.setToRedraw();
                return;
            }
            const i = entry.tileIndex++;
            processedInCall++;
            const tileInfo = tiles[i];
            if (i === 0) {
                if (debugTileData) {
                    const { x, y, z } = tileInfo;
                    if (debugTileData === true || debugTileData.x === x && debugTileData.y === y && debugTileData.z === z) {
                        console.log('tile', {
                            'layerId': layer.getId(),
                            x,
                            y,
                            z,
                            layers: groupFeatures(Object.values(parsedFeatures))
                        });
                    }
                }
            }
            const tileData = i === 0 ? data : copyTileData(data);
            // 收集所有瓦片引用（第一个瓦片用原始 data，后续用 copyTileData 创建的独立数组），
            // 后续 _mergePointData 需要遍历它们把点要素 slot 同步到每个瓦片。
            if (data.partial) {
                const partial = this._partialTileData[url];
                if (partial && partial.tileDatas) {
                    partial.tileDatas.push(tileData);
                    partial.tileInfos.push(tileInfo);
                }
            }
            // Keep tileId→tileInfo mapping for features:'id' lazy property fetch
            if (tileInfo && tileInfo.id) {
                this._tileByIdMap.set(tileInfo.id, tileInfo);
                // GC: keep at most 512 entries
                if (this._tileByIdMap.size > 512) {
                    const oldest = this._tileByIdMap.keys().next().value;
                    this._tileByIdMap.delete(oldest);
                }
            }
            for (let j = 0; j < tileData.data.length; j++) {
                if (!tileData.data[j]) {
                    continue;
                }
                const feas = tileData.data[j].features;
                if (feas && feas.setTile) {
                    // 【解析下沉·阶段一】惰性容器：仅登记瓦片引用（O(slot)），
                    // wrapper.tile 注入与 features:'id' 的 featureId→tileInfo 登记
                    // 推迟到首次访问包装时执行（见 _registerFeatureTile）。
                    feas.setTile(tileInfo);
                } else if (feas) {
                    for (const p in feas) {
                        const wrapper = feas[p];
                        // Store tile reference on the painter feature wrapper.
                        // In features:'id' mode, wrapper.feature is a string; otherwise it's
                        // a full feature object.  The tile is needed by pick → identifyAsync.
                        wrapper.tile = tileInfo;
                        // Build featureId→tileInfo index only in features:'id' mode (lazy property fetch).
                        // Normal mode pick → identifyAsync reads wrapper.tile directly, so keeping a
                        // 65K-entry Map per tile here is pure overhead (Map.set + batch cleanup).
                        if (layer.options['features'] === 'id' && tileInfo && tileInfo.id) {
                            const inner = wrapper.feature;
                            const fid = (typeof inner === 'string') ? inner : (inner && inner.id);
                            if (fid) {
                                this._featureTileMap.set(fid, tileInfo);
                                if (this._featureTileMap.size > 65536) {
                                    // Iterator-based batch cleanup to avoid full keys array
                                    // allocation (~512KB for 65K entries). Map iterator gives
                                    // insertion-order traversal (oldest first).
                                    const iter = this._featureTileMap.keys();
                                    const removeCount = Math.floor(this._featureTileMap.size * 0.25);
                                    for (let k = 0; k < removeCount; k++) {
                                        this._featureTileMap.delete(iter.next().value);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            tileInfo.extent = tileData.extent;
            if (!this._receivedTileExtent) {
                this._receivedTileExtent = tileInfo.extent;
            }
            // In features:'id' mode, the worker only sends feature ID strings, so
            // `features` is an array of strings.  For picking we need the wrapper
            // objects built by convertToPainterFeatures (keyed by original feature
            // index), which already contain {feature, symbol}.  Normal mode keeps
            // the full feature objects from the worker payload.
            if (layer.options['features'] === 'id') {
                const slotFeas = [];
                for (let k = 0; k < tileData.data.length; k++) {
                    const pluginFeas = tileData.data[k] && tileData.data[k].features;
                    if (pluginFeas) {
                        slotFeas.push(pluginFeas);
                    }
                }
                if (maptalks.GlobalConfig.lazyPainterFeatures !== false) {
                    // 惰性复合容器：跨 slot 按 key 取第一个命中的包装，保持按需构建
                    tileData.features = mergeLazyFeatures(slotFeas);
                } else {
                    const mergedFeatures = {};
                    for (let k = 0; k < slotFeas.length; k++) {
                        const pluginFeas = slotFeas[k];
                        for (const key in pluginFeas) {
                            mergedFeatures[key] = pluginFeas[key];
                        }
                    }
                    tileData.features = mergedFeatures;
                }
            } else if (parsedFeatures && parsedFeatures.__shellCount !== undefined) {
                // 【§23】壳列式惰性容器：直接引用，Object.values 会强制全量物化
                // n 个壳对象并复制成数组，把省下的反序列化成本搬回主线程。
                tileData.features = parsedFeatures;
            } else {
                // 【§19-B5】worker 端 allFeas 已是 Array：稠密时直接引用（免
                // Object.values 的 O(N) 复制，多个 repeatWorld 瓦片共享同一数组，
                // 消费侧均为只读）；稀疏时 Object.values 压缩语义与旧版一致。
                tileData.features = Array.isArray(parsedFeatures) ? parsedFeatures : Object.values(parsedFeatures);
            }
            tileData.styleCounter = data.styleCounter;
            this.onTileLoad(tileData, tileInfo)
        }
        // 该 url 所有 tile 处理完成
        this._parsingTile = null;
        const partial = this._partialTileData[url];
        if (partial) {
            // per-tile 分片完成，解除 parsing 标记，允许 pointOnly 合并
            partial.parsing = false;
        }
        // 若 pointOnly 在分片期间到达（被 _mergePointData 暂存），此时一并合并
        const pendingPoint = this._pendingPointData[url];
        if (pendingPoint) {
            delete this._pendingPointData[url];
            this._mergePointData(url, pendingPoint);
        }
        layer.fire('datareceived', { url });
    }

    /**
     * 【点线同步提速】把与 pointOnly 配对的 partial 待解析条目移到解析队列头。
     * 背景：worker 两段回传下，线/面随 partial 第一段立即上屏，点要素（icon/text）
     * 要等第二段 pointOnly。pointOnly 到达时若其 partial 还压在 _pendingParseQueue
     * 深处（zoom>14 大数据下队列深度几十、按帧预算消化），图标会比线慢几秒——
     * 这是「图标渲染慢几秒」的主因。将配对 partial 提到队头后，当前视口瓦片的
     * 图标在 1-2 帧内即可解析合并，与线基本同步出现。
     */
    _prioritizeQueuedPartial(url) {
        if (!this._pointMergePriority) {
            this._pointMergePriority = {};
        }
        this._pointMergePriority[url] = true;
        const queue = this._pendingParseQueue;
        for (let i = queue.length - 1; i > 0; i--) {
            if (queue[i].url === url) {
                queue.unshift(queue.splice(i, 1)[0]);
                break;
            }
        }
    }

    // 按要素类型拆分回传的第二阶段（pointOnly）合并：把点要素 slot 并入第一阶段
    // （partial）已解析的 data，首个 tile 直接引用该 data，重绘后点要素即时上屏。
    // 若 partial 尚未解析（解析队列挤压），则暂存 _pendingPointData，由
    // _parseMVTData 在 partial 解析完成后调用本方法。
    _mergePointData(url, data) {
        if (!data || data.styleCounter !== this._styleCounter) {
            delete this._pendingPointData[url];
            if (this._pointMergePriority) {
                delete this._pointMergePriority[url];
            }
            return;
        }
        const partial = this._partialTileData[url];
        if (!partial) {
            // 【点线同步提速】partial 尚未收到/尚未解析：登记优先标记并把已入队
            // 的 partial 提到解析队列头，使该瓦片的图标不必排在整条解析队列尾部。
            // 【孤儿条目治理】记录入队时刻并挂一次性定时器：若 partial 因请求取消/
            // 瓦片淘汰/过期回传被丢弃而永不到达，条目没人合并也没人清理
            // （实测 z11→13.6 缩放后 _pendingPointData 卡 2 个条目 20 秒以上）。
            // 该状态不触发重绘，静止后 _drainParseQueue 不再执行，帧内的 TTL 清理
            // 跑不到，因此必须由定时器兜底。
            this._pendingPointData[url] = data;
            this._prioritizeQueuedPartial(url);
            setTimeout(() => this._expireOrphanPendingPoint(url, data), PENDING_POINT_TTL_MS);
            return;
        }
        if (partial.parsing) {
            // partial 阶段仍在 per-tile 分片处理中（_processTileBatch 未完成）：
            // 此时 tileDatas 只收集了已处理的瓦片，立即合并会漏掉后续瓦片。
            // 暂存 _pendingPointData，待 _processTileBatch 全部完成后统一合并。
            this._pendingPointData[url] = data;
            this._prioritizeQueuedPartial(url);
            // 【修复】确保分片在后续帧持续推进（配合 _processTileBatch
            // 时间预算耗尽的 setToRedraw），避免地图静止时点要素永远滞留暂存。
            this.setToRedraw();
            return;
        }
        // 【迟到 pointOnly 修复】不再立即删除 partial 条目：glyph/icon 加载慢时
        // pointOnly 可能晚于 partial 合并数秒才回传，旧实现删除后走 `!partial`
        // 分支把 pointOnly 永久暂存（同 url 不会再发请求）→ 图标永不渲染
        // （真机 z11→14 缩放后实测 _pendingPointData 卡 6 个 15 秒不清空）。
        // 保留条目并标记 merged：mainData/tileDatas 的引用本就由 tileCache
        // 持有，保留引用无额外内存；迟到的 pointOnly 可直接增量合并。
        const wasMerged = partial.merged === true;
        partial.merged = true;
        partial.mergedAt = Date.now();
        delete this._pendingPointData[url];
        if (this._pointMergePriority) {
            delete this._pointMergePriority[url];
        }
        const mainData = partial.data;
        // 兜底：若 mainData.data/featureData 为 null（极端竞态：deleteTile 已释放
        // 但 _partialTileData 条目仍存），按 pointOnly 数据长度重新初始化为空数组，
        // 避免下方 mainData.data[i] = pluginData 抛 "Cannot set properties of null"。
        // 线面 slot 已丢失但点 slot 仍能正常合并上屏。
        if (mainData.data == null) {
            mainData.data = new Array(data.data.length);
        }
        if (mainData.featureData == null) {
            mainData.featureData = new Array(data.featureData.length);
        }
        const layer = this.layer;
        const features = partial.features;
        const layers = mainData.layers || [];
        let needCompile = false;
        for (let i = 0; i < data.data.length; i++) {
            const pluginData = data.data[i];
            if (!pluginData || !pluginData.data || !pluginData.styledFeatures.length) {
                continue;
            }
            mainData.data[i] = pluginData;
            // 【渲染提速】pluginData 合并缓存失效：data 数组被就地写入点 slot，
            // drawTile 缓存的合并数组必须重建，否则点要素不会进入绘制循环。
            delete mainData._pluginData;
            const { isUpdated, layer: parsedLayer } = this._parseTileData(0, i, pluginData, features, mainData.compactStore);
            if (parsedLayer) {
                layers.push(parsedLayer);
            }
            if (isUpdated) {
                needCompile = isUpdated;
            }
        }
        for (let i = 0; i < data.featureData.length; i++) {
            const pluginData = data.featureData[i];
            if (!pluginData || !pluginData.data || !pluginData.styledFeatures.length) {
                continue;
            }
            mainData.featureData[i] = pluginData;
            const { isUpdated } = this._parseTileData(1, i, pluginData, features, mainData.compactStore);
            if (isUpdated) {
                needCompile = isUpdated;
            }
        }
        if (needCompile) {
            layer._compileStyle();
        }
        // 【关键】本函数通过 _parseTileData 新增了点/文本插件（就地写入
        // _plugins[styleCounter] / _featurePlugins[styleCounter]），而
        // _getFramePlugins / _getAllPlugins 的按 styleCounter 缓存（存在 feature
        // 插件时 _framePluginsCache 是 slice 副本，_allPluginsCache 恒为副本数组）
        // 不含新插件。若不失效，下面重调 _createOneTile 时点插件 cache 不会被创建，
        // 绘制/碰撞遍历也拿不到点插件，导致点要素与文本永不渲染。
        // _updatePluginIfNecessary 新增插件时已清一次，这里再清一次兜底。
        this._framePluginsCache = null;
        this._allPluginsCache = null;
        // 因为 _parseMVTData partial 阶段跳过了 compaction（避免点 slot
        // 被移除导致后续索引错位），所以现在所有 slot（线/面/点）都齐全后，
        // 需要执行 compaction 让 data 数组对齐 layers 数组，确保
        // _getFramePlugins → plugins 的 idx 与 pluginData[idx] 一致。
        // compaction 仅用于 default render（与 _parseMVTData 中 useDefault
        // 分支一致）：default 模式下 renderPlugin 以 tileData 中的图层顺序
        // 初始化，需剔除空 slot 保证索引对齐。拆分回传（非 default）模式下
        // data.data 按 style 插件索引存储，绝对不能 compaction，否则与
        // _getStylePlugins 返回的插件数组索引错位，点插件永远拿不到数据。
        // 【关键】partial 阶段 _createOneTile 已把线面 slot 替换为
        // 'geometry created' 占位符字符串（代表该 slot 已完成 geometry 化），
        // compaction 必须保留它，否则会误删线面数据导致同样的索引错位。
        mainData.layers = layers;
        const useDefault = layer.isDefaultRender();
        if (useDefault) {
            const compactedData = [];
            for (let i = 0; i < mainData.data.length; i++) {
                const d = mainData.data[i];
                if (d === 'geometry created' || (d && d.features)) {
                    compactedData.push(d);
                }
            }
            mainData.data = compactedData;
        }
        // 慢组（点要素）slot 合并后重新估算瓦片真实内存占用，
        // 供主线程 tileCache 的 LRU 内存预算驱逐使用
        mainData._memSize = estimateTileDataMemory(mainData);
        // 点要素 slot 合并到 mainData 后，需要同步到所有 copyTileData 创建
        // 的独立瓦片数组。否则 i>0 瓦片（repeatWorld 多世界场景）渲染时
        // tileData.data[i] 仍为 undefined，导致点要素丢失。
        // copy tiles 也需要 compaction 和 layers 同步。
        if (partial.tileDatas) {
            for (let ti = 1; ti < partial.tileDatas.length; ti++) {
                const copyData = partial.tileDatas[ti];
                if (!copyData) continue;
                // 先同步原始数据
                for (let i = 0; i < data.data.length; i++) {
                    const slot = data.data[i];
                    if (slot && slot.data) {
                        copyData.data[i] = slot;
                    }
                }
                for (let i = 0; i < data.featureData.length; i++) {
                    const slot = data.featureData[i];
                    if (slot && slot.data) {
                        copyData.featureData[i] = slot;
                    }
                }
                // compact copyData.data 对齐 layers（与 mainData 相同的规则：
                // 仅 default render 时执行，且必须保留 'geometry created' 占位符）
                if (useDefault) {
                    const copyCompacted = [];
                    for (let i = 0; i < copyData.data.length; i++) {
                        const d = copyData.data[i];
                        if (d === 'geometry created' || (d && d.features)) {
                            copyCompacted.push(d);
                        }
                    }
                    copyData.data = copyCompacted;
                }
                // 【渲染提速】pluginData 合并缓存失效
                delete copyData._pluginData;
                // 同步 layers：copyData 也需要包含点插件图层信息，
                // 否则 _getFramePlugins(tileData) 不会返回点插件，
                // drawTile 也无法渲染点要素。
                copyData.layers = layers;
            }
        }
        // 点要素数据已合并到各瓦片 data 数组中，但 _createOneTile 在
        // partial 阶段因 point slot 为空（!pluginData[idx]）跳过了
        // tileData.cache[idx] 的初始化。drawTile 依赖 cache 存在，
        // 因此需要为已有 cache 的瓦片重调 _createOneTile 以初始化
        // 点插件的 cache 条目并调用 createTile 创建 geometry。
        // _createOneTile 内 createTile 对已有 geometry 的插件会
        // 直接返回（idempotent），不会重建非点插件的 geometry。
        if (partial.tileDatas && partial.tileInfos) {
            for (let ti = 0; ti < partial.tileDatas.length; ti++) {
                const tileData = partial.tileDatas[ti];
                const tileInfo = partial.tileInfos[ti];
                // tileData.cache 存在说明 _createOneTile 已在
                // partial 阶段执行过，需要补建点插件 cache。
                if (!tileData || !tileInfo || !tileData.cache) continue;
                // 分片续算（与 onTileLoad 同一队列），避免补建点插件时单瓦片阻塞
                const nextIdx = this._createOneTile(tileInfo, tileData, 0, this._getParseTimeBudget());
                if (nextIdx >= 0) {
                    (this._tileSliceQueue || (this._tileSliceQueue = [])).push({ tileInfo, tileData, next: nextIdx });
                }
            }
        }
        if (wasMerged) {
            // 迟到的 pointOnly 已被吸收进已合并瓦片，释放保留的条目
            delete this._partialTileData[url];
        }
        this.setToRedraw();
    }

    // 【迟到 pointOnly 配套】清理已合并但再无 pointOnly 到达的 partial 条目
    // （纯线/面瓦片或 pointOnly 丢失场景），防止保留的引用长期驻留。
    // 由 _drainParseQueue 每帧调用，条目字典很小，开销可忽略。
    _pruneMergedPartials() {
        const partials = this._partialTileData;
        if (!partials) {
            return;
        }
        const nowMs = Date.now();
        for (const url in partials) {
            const p = partials[url];
            if (p && p.merged && nowMs - (p.mergedAt || 0) > 60000) {
                delete partials[url];
            }
        }
    }

    /**
     * 【孤儿 pointOnly 条目】定时器兜底清理（见 _mergePointData 的 !partial 分支）。
     * 仅当暂存的仍是同一个数据对象、且对应 url 已无在途请求 / partial 缓存 /
     * 解析分片时才删除——partial 正常到达并合并后条目已被消费，此处自然空转。
     */
    _expireOrphanPendingPoint(url, data) {
        if (!this.layer || !this._pendingPointData) {
            return;
        }
        if (this._pendingPointData[url] !== data) {
            return;
        }
        const partial = this._partialTileData && this._partialTileData[url];
        const requesting = this._requestingMVT && this._requestingMVT[url];
        const parsing = this._parsingTile && this._parsingTile.url === url;
        if (partial || requesting || parsing) {
            // partial 仍在途：再等一个周期，由到达后的正常合并消费
            setTimeout(() => this._expireOrphanPendingPoint(url, data), PENDING_POINT_TTL_MS);
            return;
        }
        delete this._pendingPointData[url];
        if (this._pointMergePriority) {
            delete this._pointMergePriority[url];
        }
    }

    _parseTileData(styleType, i, pluginData, features, dataCompactStore) {
        const { style, isUpdated } = this._updatePluginIfNecessary(styleType, i, pluginData.data);

        const layer = this.layer;
        const useDefault = layer.isDefaultRender();

        const symbol = style.symbol;
        const feaIndexes = pluginData.styledFeatures;
        //pFeatures是一个和features相同容量的数组，只存放有样式的feature数据，其他为undefined
        //这样featureIndexes中的序号能从pFeatures取得正确的数据
        // GeoJSONVectorTileLayer上的features需要复制，以保留原有的数据
        // layer.getData() 在同一样式批次内结果稳定，缓存布尔值避免每瓦片每插件重复调用
        if (this._hasGetData === undefined) {
            this._hasGetData = !!(layer.getData && layer.getData());
        }
        if (maptalks.GlobalConfig.lazyPainterFeatures !== false) {
            // 【解析下沉·阶段一】惰性 painter-feature 容器：
            // worker 已完成过滤（styledFeatures）、列式属性驻留（compactStore）与几何打包，
            // 主线程解析阶段的 O(要素) 大头只剩 convertToPainterFeatures 的逐要素包装构建
            // （proxyFea 的复制 + Proxy 创建 + 字符串驻留）。改为惰性容器：
            // 此处仅 O(1) 登记引用，包装对象推迟到 pick/colorSymbol/fn-type 等
            // 真正逐要素读取的路径按需构建并缓存；普通 fill/line/extrusion 绘制
            // 只引用传递（geometry.properties.features），完全不触发构建。
            // GlobalConfig.lazyPainterFeatures = false 可回退旧行为。
            pluginData.features = createLazyPainterFeatures({
                features,
                feaIndexes,
                layerId: i,
                symbol,
                layer,
                copy: this._hasGetData,
                compactStore: dataCompactStore,
                isTileLayer: layer instanceof maptalks.TileLayer,
                onFeatureResolved: (keyIdx, wrapper) => this._registerFeatureTile(keyIdx, wrapper)
            });
        } else {
            const pluginFeas = convertToPainterFeatures(features, feaIndexes, i, symbol, layer, this._hasGetData, dataCompactStore);
            pluginData.features = pluginFeas;
        }
        delete pluginData.styledFeatures;
        let data = pluginData.data;
        if (Array.isArray(data)) {
            // 多symbol返回的数据
            data = data[0];
        }
        return {
            isUpdated,
            layer: useDefault ? { layer: data.layer, type: data.type } : null
        };
    }

    /**
     * features:'id' 模式的 featureId → tileInfo 登记（惰性化版本）。
     * 原逻辑在 _processTileBatch 的逐 wrapper 循环中即时登记；解析下沉后包装
     * 对象按需构建，登记推迟到首次访问包装时执行（容器 onFeatureResolved 回调）。
     * pick → identifyAsync 主路径读 wrapper.tile（惰性构建时已注入），
     * 本方法仅作为 batch fetch 的兜底索引，与旧行为等价。
     */
    _registerFeatureTile(keyIdx, wrapper) {
        const layer = this.layer;
        if (!layer || layer.options['features'] !== 'id') {
            return;
        }
        const tileInfo = wrapper && wrapper.tile;
        if (!tileInfo || !tileInfo.id) {
            return;
        }
        const inner = wrapper.feature;
        const fid = (typeof inner === 'string') ? inner : (inner && inner.id);
        if (!fid) {
            return;
        }
        this._featureTileMap.set(fid, tileInfo);
        if (this._featureTileMap.size > 65536) {
            // Iterator-based batch cleanup to avoid full keys array
            // allocation (~512KB for 65K entries). Map iterator gives
            // insertion-order traversal (oldest first).
            const iter = this._featureTileMap.keys();
            const removeCount = Math.floor(this._featureTileMap.size * 0.25);
            for (let k = 0; k < removeCount; k++) {
                this._featureTileMap.delete(iter.next().value);
            }
        }
    }

    _updateSchema(target, source) {
        // const useDefault = this.layer.isDefaultRender();
        for (const layer in source) {
            if (!target[layer]) {
                target[layer] = {
                    types: source[layer].types,
                    properties: {}
                };
                // if (useDefault && this._layerPlugins) {
                //     target[layer].symbol = this._layerPlugins[layer].symbol;
                // }
            }
            const srcProps = source[layer].properties;
            const targetProps = target[layer].properties;
            for (const type in srcProps) {
                if (!targetProps[type] ||
                    //之前的瓦片里，target[layer][type]的值是null或undefined时，类型被判断为object
                    targetProps[type] && srcProps[type] !== 'object' && targetProps[type] === 'object') {
                    targetProps[type] = srcProps[type];
                }
            }
        }
    }

    _updatePluginIfNecessary(styleType, i, data) {
        if (Array.isArray(data)) {
            // 是个多symbol数据
            data = data[0];
        }
        const layer = this.layer;
        let isUpdated = false;
        let style;
        const useDefault = layer.isDefaultRender();
        if (useDefault && styleType === 0) {
            let layerPlugins = this._layerPlugins;
            if (!layerPlugins) {
                layerPlugins = this._layerPlugins = {};
            }
            //没有定义任何图层，采用图层默认的plugin渲染
            const layerId = data.layer;
            const type = data.type;
            if (!layerPlugins[layerId]) {
                layerPlugins[layerId] = [];
            }
            const pluginTypeName = ('plugin_' + type).trim();
            if (!layerPlugins[layerId][pluginTypeName]) {
                style = this._getDefaultRenderPlugin(type);
                style.filter = data.filter;
                layerPlugins[layerId].push(style);
                layerPlugins[layerId][pluginTypeName] = style;
                isUpdated = true;
                // 新增插件后同样需要使 _getFramePlugins/_getAllPlugins 的缓存失效
                this._framePluginsCache = null;
                this._allPluginsCache = null;
                // layerStyles.push(style);
            } else {
                style = layerPlugins[layerId][pluginTypeName];
            }
        } else {
            // 同一样式批次内（styleCounter 未变，不匹配的瓦片已在到达时被丢弃）样式配置稳定，
            // 缓存 _getTargetStyle 的结果，避免每瓦片每插件重复构建 styles 数组
            let styleInfo = this._styleInfoCache;
            if (
                !styleInfo ||
                styleInfo.styleCounter !== this._styleCounter ||
                styleInfo.styleType !== styleType
            ) {
                const allStyles = layer._getComputedStyle();
                styleInfo = this._styleInfoCache = {
                    styleCounter: this._styleCounter,
                    styleType,
                    styles: layer._getTargetStyle(styleType, allStyles)
                };
            }
            const styles = styleInfo.styles;
            const plugins = this._getStylePlugins();
            style = styles[i];
            if (!style.renderPlugin) {
                isUpdated = true;
                const { plugin, symbol, renderPlugin } = this._getDefaultRenderPlugin(data.type);
                plugins[i] = plugin;
                style.symbol = symbol;
                style.renderPlugin = renderPlugin;
                // 新增插件后，_getFramePlugins / _getAllPlugins 的按 styleCounter 缓存
                // 可能不含新插件（_framePluginsCache 在存在 feature 插件时是 slice 副本，
                // _allPluginsCache 恒为副本数组），必须失效，否则点/文本要素永不渲染。
                this._framePluginsCache = null;
                this._allPluginsCache = null;
            }
        }
        return { style, isUpdated };
    }

    _getFramePlugins(tileData) {
        // 无参调用（testIfNeedRedraw/_setPluginIndex/_prepareRender等）使用当前 styleCounter，
        // 与携带 tileData 的调用（_prepareTile/_drawTile）在非 default render 下结果一致，
        // 统一 key 避免无参(key=-1)/有参(key=styleCounter)交替导致缓存每帧失效重建数组。
        // default render 且携带 tileData 时拼装结果依赖 tileData.layers（各瓦片可能不同），不能缓存。
        if (!this.layer) {
            return [];
        }
        const styleCounter = tileData && !isNil(tileData.styleCounter) ? tileData.styleCounter : this._styleCounter;
        const isDefaultWithData = this.layer.isDefaultRender() && tileData;
        if (!isDefaultWithData && this._framePluginsCache && this._framePluginsCache[0] === styleCounter) {
            return this._framePluginsCache[1];
        }
        let plugins = this._getStylePlugins(styleCounter) || [];
        if (this.layer.isDefaultRender() && this._layerPlugins) {
            plugins = [];
            if (tileData) {
                if (tileData.layers) {
                    tileData.layers.forEach(info => {
                        if (!info) {
                            return;
                        }
                        const pluginTypeName = ('plugin_' + info.type).trim();
                        plugins.push(this._layerPlugins[info.layer][pluginTypeName].plugin);
                    });
                }
            } else {
                Object.keys(this._layerPlugins).forEach(layer => {
                    for (let i = 0; i < this._layerPlugins[layer].length; i++) {
                        plugins.push(this._layerPlugins[layer][i].plugin);
                    }
                });
            }
        }
        const featurePlugins = this._getFeaturePlugins(styleCounter);
        if (featurePlugins && featurePlugins.length) {
            plugins = plugins.slice();
            pushIn(plugins, featurePlugins);
        }
        if (!isDefaultWithData) {
            this._framePluginsCache = [styleCounter, plugins];
        }
        return plugins;
    }

    _getAllPlugins() {
        // 按 styleCounter 缓存拼装结果，style 未变化时直接复用，避免每帧重复创建数组
        const styleCounter = this._styleCounter;
        const isDefaultRender = this.layer.isDefaultRender();
        if (this._allPluginsCache &&
            this._allPluginsCacheStyleCounter === styleCounter &&
            this._allPluginsCacheIsDefault === isDefaultRender) {
            return this._allPluginsCache;
        }
        let plugins;
        if (isDefaultRender && this._layerPlugins) {
            plugins = [];
            Object.keys(this._layerPlugins).forEach(layer => {
                for (let i = 0; i < this._layerPlugins[layer].length; i++) {
                    plugins.push(this._layerPlugins[layer][i].plugin);
                }
            });
        } else {
            plugins = [];
            for (const p in this._plugins) {
                plugins.push(...this._plugins[p]);
            }
            for (const p in this._featurePlugins) {
                plugins.push(...this._featurePlugins[p]);
            }
        }
        this._allPluginsCache = plugins;
        this._allPluginsCacheStyleCounter = styleCounter;
        this._allPluginsCacheIsDefault = isDefaultRender;
        return plugins;
    }

    _getStylePlugins(styleCounter) {
        if (isNil(styleCounter)) {
            styleCounter = this._styleCounter;
        }
        return this._plugins[styleCounter] || EMPTY_ARRAY;
    }

    _getFeaturePlugins(styleCounter) {
        if (isNil(styleCounter)) {
            styleCounter = this._styleCounter;
        }
        return this._featurePlugins[styleCounter] || EMPTY_ARRAY;
    }

    _createTempRenderContext(timestamp, isRenderingTerrain) {
        const regl = this.regl || this.device;
        const gl = this.gl;
        // Terrain skin passes carry an offscreen target and viewport that must
        // not survive into the main pass when its parent omits those fields.
        const context = {
            regl,
            layer: this.layer,
            gl,
            isRenderingTerrain,
            timestamp
        };
        const parentContext = this._parentContext;
        if (parentContext) {
            extend(context, parentContext);
        }
        return context;

    }

    _startFrame(timestamp, filter) {
        const isRenderingTerrain = this._isRenderingTerrain();
        const useDefault = this.layer.isDefaultRender() && this._layerPlugins;
        const plugins = this._getAllPlugins();
        const renderContext = this._createTempRenderContext(timestamp, isRenderingTerrain);
        renderContext.sceneConfig = null;
        renderContext.dataConfig = null;
        renderContext.pluginIndex = null;
        renderContext.symbol = null;

        for (let i = 0, len = plugins.length; i < len; i++) {
            const plugin = plugins[i];
            const idx = i;

            if (!plugin || filter && !filter(plugin)) {
                continue;
            }
            const visible = this._isVisible(idx);
            if (!visible) {
                continue;
            }
            // 共享 plugin（同签名规则合并，见 _mergeSameSignaturePlugins）：symbol 为「紧凑数组」——
            // 只含成员规则的 symbol，顺序与 plugin.__ruleIndices 一致（无空洞，painter 遍历 symbolDef 安全）；
            // createMeshes 时按 __ruleIndices 把规则索引映射为数组位置写 symbolIndex。
            // 同一共享 plugin 虽在本循环中出现多次，但只在组内最后位置真正 startFrame，并接收完整紧凑数组。
            let symbol;
            if (useDefault) {
                symbol = plugin.defaultSymbol;
            } else if (plugin.__ruleIndices && plugin.style) {
                const allStyles = this.layer._getComputedStyle();
                const styles0 = this.layer._getTargetStyle(0, allStyles);
                symbol = [];
                for (let r = 0; r < plugin.__ruleIndices.length; r++) {
                    const s = styles0 && styles0[plugin.__ruleIndices[r]];
                    symbol.push(s ? s.symbol : null);
                }
            } else {
                symbol = plugin.style && plugin.style.symbol;
            }
            const sceneConfig = plugin.config ? plugin.config.sceneConfig : null;
            const dataConfig = plugin.config ? plugin.config.dataConfig : null;

            renderContext.symbol = null;
            renderContext.sceneConfig = null;
            renderContext.dataConfig = null;
            renderContext.pluginIndex = null;

            renderContext.pluginIndex = idx;
            renderContext.symbol = symbol;
            renderContext.sceneConfig = sceneConfig;
            renderContext.dataConfig = dataConfig;

            // const context = {
            //     regl,
            //     layer: this.layer,
            //     symbol,
            //     gl,
            //     isRenderingTerrain,
            //     sceneConfig: plugin.config ? plugin.config.sceneConfig : null,
            //     dataConfig: plugin.config ? plugin.config.dataConfig : null,
            //     pluginIndex: idx,
            //     timestamp
            // };
            // if (parentContext) {
            //     extend(context, parentContext);
            // }
            // 共享 plugin（同签名规则合并）只在组内最后位置 startFrame，renderIndex 取组内最大 idx，
            // 与后续 endFrame 的去重位置保持一致；symbol 使用成员规则的紧凑数组。
            if (plugin.__ruleIndices && plugin.__ruleIndices[plugin.__ruleIndices.length - 1] !== idx) {
                continue;
            }
            plugin.startFrame(renderContext);
        }
    }

    _endFrame(timestamp) {
        const parentContext = this._parentContext;
        const mode = parentContext.renderMode;
        const targetFBO = parentContext && parentContext.renderTarget && parentContext.renderTarget.fbo;
        const cameraPosition = this.getMap().cameraPosition;
        const plugins = this._getAllPlugins();
        // terrain skin的相关数据已经在renderTerrainSkin中绘制，这里就不再绘制
        const isRenderingTerrain = this._isRenderingTerrain();
        const isFinalRender = !parentContext.timestamp || parentContext.isFinalRender;


        const renderContext = this._createTempRenderContext(timestamp, isRenderingTerrain);
        renderContext.sceneConfig = null;
        renderContext.pluginIndex = null;

        const map = this.getMap();
        // 获取当前地图交互状态（平移/缩放/旋转），isInteracting=true 时仅平移，碰撞结果可复用。
        // Capture the current map interaction state so we can decide whether collision index rebuilding can be skipped for this frame.
        const isInteracting = map && map.isInteracting && map.isInteracting();
        const isZooming = map && map.isZooming && map.isZooming();
        const isRotating = map && map.isRotating && map.isRotating();
        // 平移交互中，标注的相对屏幕位置不变，碰撞结果可复用上一帧，无需每帧全量重建碰撞索引。
        // 仅当首帧、非交互（瓦片加载/动画后的重绘）、缩放、旋转、或瓦片到达/移除（mesh 集合变化）时更新碰撞，
        // 大幅降低交互（尤其是拖动地图）时的 CPU 开销，提升帧率。
        // 注意：平移中若瓦片到达却不更新碰撞，新瓦片中的点/标注因从未参与碰撞检测
        // （aOpacity 保持 0）而漏渲染。因此 mesh 集合变化（_meshesDirty，addMesh/deleteMesh 时置位）
        // 时仍需更新碰撞；碰撞更新仅处理新增 mesh（_meshesToCheck）并受 collisionFrameLimit
        // 时间片限制，不会导致每帧全量碰撞更新。
        // 遍历所有插件，检查是否有瓦片到达/移除导致的 mesh 集合变更（_meshesDirty 标记）。
        // Walk all plugins to detect whether any tile arrival/removal caused the mesh bag to change (via the _meshesDirty flag).
        let hasMeshChanges = false;
        for (let i = 0, len = plugins.length; i < len; i++) {
            if (plugins[i]._meshesDirty) {
                hasMeshChanges = true;
                break;
            }
        }
        // 碰撞更新判断条件：首帧 / 时间戳变化且（非交互 或 正在缩放 或 正在旋转 或 mesh集合有变化）。
        // Collision-update decision: first frame, OR timestamp changed AND (not-interacting OR zooming OR rotating OR mesh-set changed).
        const needUpdateCollision = !this._collisionTimestamp ||
            (this._collisionTimestamp !== timestamp &&
                (!isInteracting || isZooming || isRotating || hasMeshChanges));

        // maptalks/issues#202, finalRender后不再更新collision，以免后处理（如bloom）阶段继续更新collision造成bug
        // 共享 plugin（同签名规则合并）去重：prepareRender/updateCollision 每帧每 painter 只需一次，
        // 重复 updateCollision 会把同一 mesh 的碰撞箱重复插入索引，造成误判遮挡。
        // 与 draw 循环一致：只在组内最后一次出现时处理。
        const isLastOfGroup = (plugin, i) => !plugin || !plugin.__ruleIndices || plugin.__ruleIndices[plugin.__ruleIndices.length - 1] === i;
        if (this.layer.options.collision && !parentContext.isPostProcess && needUpdateCollision) {
            //按照plugin顺序更新collision索引
            for (let i = 0, len = plugins.length; i < len; i++) {
                const plugin = plugins[i];
                if (!isLastOfGroup(plugin, i)) continue;
                if (!this._isVisible(plugin) || !plugin.hasMesh()) {
                    continue;
                }
                if (mode && mode !== 'default' && !plugin.supportRenderMode(mode)) {
                    continue;
                }
                if (isRenderingTerrain && !terrainVectorFilter(plugin)) {
                    continue;
                }
                const context = this._getPluginContext(plugin, 0, cameraPosition, timestamp, renderContext);
                plugin.prepareRender(context);
                plugin.updateCollision(context);
            }
        } else {
            for (let i = 0, len = plugins.length; i < len; i++) {
                const plugin = plugins[i];
                if (!isLastOfGroup(plugin, i)) continue;
                if (!this._isVisible(plugin) || !plugin.hasMesh()) {
                    continue;
                }
                if (mode && mode !== 'default' && !plugin.supportRenderMode(mode)) {
                    continue;
                }
                if (isRenderingTerrain && !terrainVectorFilter(plugin)) {
                    continue;
                }
                const context = this._getPluginContext(plugin, 0, cameraPosition, timestamp, renderContext);
                plugin.prepareRender(context);
            }
        }

        if (this.layer.options.collision && isFinalRender) {
            // 记录本次最终渲染的时间戳，用于碰撞重建窗口判定，避免同一帧反复做 collision update。
            // Timestamp of the latest final render used as a watermark for collision rebuild throttling — avoids redoing collision update inside the same frame.
            this._collisionTimestamp = timestamp;
        }

        const isFirstRender = this._currentTimestamp !== parentContext.timestamp;

        let dirty = false;
        //只在需要的时候才增加polygonOffset
        // Apply polygon offset only once on the first render of the frame (skip during terrain sub-passes)
        // to avoid growing offsets and depth-test issues on every re-entrant draw call.
        if (isFirstRender && !isRenderingTerrain) {
            const groundOffset = this.layer.getPolygonOffset() + this.layer.getPolygonOffsetCount();
            const groundContext = this._getPluginContext(null, groundOffset, cameraPosition, timestamp);
            groundContext.offsetFactor = groundOffset;
            groundContext.offsetUnits = groundOffset
            this._groundPainter.paint(groundContext);
        }
        // 瓦片集合是否"未落定"（视口无瓦片或仍有在途瓦片），用于后续判定动画型
        // plugin 的 redraw 是否可以被抑制。惰性求值：仅遇到 line/text/icon 插件时算一次，
        // 之后复用（改用 hasTiles 早退，替代原先对 tilesInView/tilesLoading 的全量计数）。
        // Whether the tile set is "unsettled" (no tiles in view, or some still loading),
        // used later to decide if animated line/text/icon plugin redraws can be suppressed.
        // Evaluated lazily — computed once when such a plugin is encountered, then reused
        // (uses the early-returning hasTiles instead of fully counting tilesInView/tilesLoading).
        let unsettled;
        // 同一图层的所有 painter 共享同一组 stencil tiles（this._stencilTiles），
        // 且 tileInfo.stencilRef 由最后一次 _drawTileStencil 写入、mesh 的 stencilRef 为懒读取，
        // 因此 stencil 方案（isUniqueStencilRefPerTile 相同）一致的 painter 可以复用同一次 stencil 渲染，
        // 避免每个 plugin 都重复 clear + 绘制一遍 stencil，显著减少 draw call 与状态切换。
        let stencilState = -1; // -1: 尚未绘制；0: level-ref 方案；1: unique-ref 方案
        // 共享 plugin（同签名规则合并）在 plugins[] 中出现多次，但 painter 的 mesh 是全部成员规则的并集，
        // 每帧只需 endFrame 一次，否则同一批 mesh 会重复绘制 N 遍（N = 组内规则数）。
        // 统一在组内最后规则的位置绘制；若其他类型 plugin 插在成员规则之间，它与这些成员的相对
        // 绘制顺序可能不同于未合并模式，因此签名合并只适用于允许共用一次绘制批次的规则。
        for (let i = 0, len = plugins.length; i < len; i++) {
            const plugin = plugins[i];
            const idx = i;
            if (plugin && plugin.__ruleIndices && plugin.__ruleIndices[plugin.__ruleIndices.length - 1] !== idx) {
                continue;
            }
            const hasMesh = this._isVisitable(plugin);
            if (!hasMesh) {
                continue;
            }
            if (mode && mode !== 'default' && !plugin.supportRenderMode(mode)) {
                continue;
            }
            if (isRenderingTerrain && !terrainVectorFilter(plugin)) {
                continue;
            }
            const polygonOffsetIndex = this._pluginOffsets[idx] || 0;
            const context = this._getPluginContext(plugin, polygonOffsetIndex, cameraPosition, timestamp, renderContext);
            if (plugin.painter && plugin.painter.isEnableTileStencil(context)) {
                const stencilKey = plugin.painter.isUniqueStencilRefPerTile() ? 1 : 0;
                if (stencilState === -1) {
                    this.device.clear({
                        stencil: 0xFF,
                        framebuffer: targetFBO
                    });
                    this._drawTileStencil(targetFBO, plugin.painter);
                    stencilState = stencilKey;
                } else if (stencilState !== stencilKey) {
                    // stencil 方案变化的 painter 按自己的 ref 方案重画（replace 覆盖旧值，无需再 clear）
                    this._drawTileStencil(targetFBO, plugin.painter);
                    stencilState = stencilKey;
                }
            }
            const status = plugin.endFrame(context);
            if (status && status.redraw) {
                const pluginType = plugin && plugin.config && plugin.config.type;
                // 抑制 line / text / icon 动画型 plugin 的额外 redraw：
                //  - 视口中没有瓦片（图层还没加载完），或仍有瓦片在加载中时，
                //    动画帧暂时让位于瓦片成形 / 空层恢复，避免与下载/解析抢主线程。
                // Suppress extra redraws from animated line/text/icon plugins while the tile set is unsettled:
                //   - no tiles in view yet, or tiles are still loading → keep the frame budget free
                //     for tile rasterization and layer recovery instead of racing animation frames with I/O.
                const animated = pluginType === 'line' || pluginType === 'text' || pluginType === 'icon';
                // unsettled 惰性计算一次并缓存：只有动画型 plugin 才需要该判定，
                // 多个动画插件之间复用同一结果，避免逐插件重复扫描瓦片表。
                // unsettled is computed once and cached: only animated plugins need it, and
                // multiple animated plugins share the same result, avoiding a per-plugin
                // scan of the tile tables.
                if (animated && unsettled === undefined) unsettled = !hasTiles(this.tilesInView) || hasTiles(this.tilesLoading);
                const suppressAnimatedPluginRedraw = animated && unsettled;
                // 交互过程中地图已经在持续出帧，这里不再让 text/icon 额外触发 redraw，
                // 图层还没站稳时，也先不让 line/text/icon 继续抢帧，
                // 把帧预算留给瓦片成形和空层恢复。
                if (!suppressAnimatedPluginRedraw &&
                    (!isInteracting || (pluginType !== 'text' && pluginType !== 'icon'))) {
                    //let plugin to determine when to redraw
                    this.setToRedraw();
                }
            }
            dirty = true;
        }
        if (dirty) {
            this.layer.fire('canvasisdirty');
        }
        if (isFinalRender) {
            this._drawDebug();
        }
    }

    getPolygonOffsetCount() {
        return this._polygonOffsetIndex || 0;
    }

    _drawDebug() {
        const layer = this.layer;
        if (layer.options['debug']) {
            const parentContext = this._parentContext;
            const mat = [];
            const projViewMatrix = this.getMap().projViewMatrix;
            for (const p in this.tilesInView) {
                const info = this.tilesInView[p].info;
                const tileImage = this.tilesInView[p].image;
                if (tileImage._empty) {
                    continue;
                }
                const transform = info.transform;
                const extent = tileImage.extent;
                const renderTarget = parentContext && parentContext.renderTarget;
                if (transform && extent) {
                    const debugInfo = this.getDebugInfo(info.id);
                    const matrix = mat4.multiply(mat, projViewMatrix, transform);
                    const tileSize = this.layer.getTileSize().width;
                    this._debugPainter.draw(
                        debugInfo, matrix,
                        tileSize, extent,
                        renderTarget && renderTarget.fbo
                    );
                }
            }
        }
    }

    _isVisitable(plugin) {
        if (!plugin) {
            return true;
        }
        const parentContext = this._parentContext;
        const visible = this._isVisible(plugin);
        const includesChanged = parentContext && parentContext.states && parentContext.states.includesChanged;
        const hasMesh = this._hasMesh(plugin.painter.scene.getMeshes());
        const empty = !visible || !includesChanged && !hasMesh;
        if (empty) {
            return 0;
        } else {
            return hasMesh ? 2 : 1;
        }
    }

    _getPluginContext(plugin, polygonOffsetIndex, cameraPosition, timestamp, renderContext) {
        const isRenderingTerrain = this._isRenderingTerrain();
        const isRenderingTerrainSkin = isRenderingTerrain && plugin && terrainSkinFilter(plugin);
        if (renderContext) {
            renderContext.isRenderingTerrain = isRenderingTerrain;
            renderContext.isRenderingTerrainSkin = isRenderingTerrainSkin;
            renderContext.polygonOffsetIndex = polygonOffsetIndex;
            renderContext.cameraPosition = cameraPosition;
            renderContext.timestamp = timestamp;

            renderContext.sceneConfig = null;
            renderContext.pluginIndex = null;
            renderContext.sceneConfig = plugin && plugin.config.sceneConfig;
            renderContext.pluginIndex = plugin && plugin.renderIndex;
            return renderContext;
        }
        const regl = this.regl || this.device;
        const gl = this.gl;
        const context = {
            regl,
            layer: this.layer,
            gl,
            isRenderingTerrain,
            isRenderingTerrainSkin,
            sceneConfig: plugin && plugin.config.sceneConfig,
            pluginIndex: plugin && plugin.renderIndex,
            polygonOffsetIndex,
            cameraPosition,
            timestamp
        };
        const parentContext = this._parentContext;
        if (parentContext) {
            extend(context, parentContext);
        }
        if (plugin && plugin.isTerrainMask() && context.renderTarget) {
            context.renderTarget = {
                fbo: parentContext.terrainMaskFBO
            }
        }
        return context;
    }

    _hasMesh(meshes) {
        if (!meshes) {
            return false;
        }
        const filter = this._parentContext && this._parentContext.sceneFilter;
        if (!filter) {
            return meshes.length > 0;
        }
        // 还要检查是否存在 hlBloomMesh
        for (let i = 0, len = meshes.length; i < len; i++) {
            const mesh = meshes[i];
            if (filter(mesh) || mesh.properties.hlBloomMesh && filter(mesh.properties.hlBloomMesh)) {
                return true;
            }
        }
        return false;
    }

    _drawTileStencil(fbo, painter) {
        const uniqueRef = painter.isUniqueStencilRefPerTile();
        const tileZoom = this.getCurrentTileZoom();
        let stencilRenderer = this._stencilRenderer;
        if (!stencilRenderer) {
            stencilRenderer = this._stencilRenderer = new TileStencilRenderer(this.regl || this.device, this.canvas, this.getMap());
        }
        stencilRenderer.start();
        const { tiles } = this._stencilTiles;
        let { parentTiles, childTiles } = this._stencilTiles;
        let ref = 1;
        childTiles = childTiles.sort(sortByLevel);
        for (let i = 0; i < childTiles.length; i++) {
            const stencilRef = uniqueRef ? ref : this.getTileLevelValue(childTiles[i].info, tileZoom);
            this._addTileStencil(childTiles[i].info, stencilRef);
            ref++;
        }
        parentTiles = parentTiles.sort(sortByLevel);
        for (let i = 0; i < parentTiles.length; i++) {
            const stencilRef = uniqueRef ? ref : this.getTileLevelValue(parentTiles[i].info, tileZoom);
            this._addTileStencil(parentTiles[i].info, stencilRef);
            ref++;
        }
        //默认情况下瓦片是按照level从小到大排列的，所以倒序排列，让level较小的tile最后画（优先级最高）
        const currentTiles = tiles.sort(sortByLevel);
        for (let i = currentTiles.length - 1; i >= 0; i--) {
            const stencilRef = uniqueRef ? ref : this.getTileLevelValue(currentTiles[i].info, tileZoom);
            this._addTileStencil(currentTiles[i].info, stencilRef);
            ref++;
        }

        stencilRenderer.render(fbo);
    }

    _addTileStencil(tileInfo, ref) {
        const tilePoint = TILE_POINT.set(tileInfo.extent2d.xmin, tileInfo.extent2d.ymax);
        const extent = tileInfo.extent || this._receivedTileExtent || 8192;
        const tileTransform = tileInfo.transform = tileInfo.transform || this.calculateTileMatrix(tilePoint, tileInfo.z, extent);
        tileInfo.stencilRef = ref;
        this._stencilRenderer.add(ref, extent, tileTransform);
    }

    onDrawTileStart(context) {
        super.onDrawTileStart(context);
        // 不在这里重置 _lastBackgroundTileOpacity 为 undefined，
        // 因为后续 Painter.callShader 需要此值来控制背景瓦片几何体的不透明度渐隐。
        // 如果当前帧有背景瓦片（childTiles/parentTiles），则在 onDrawTileStart 阶段
        // 就将 _lastBackgroundTileOpacity 设置为背景瓦片的不透明度值，
        // 确保即使是当前瓦片渲染时，callBackgroundTileShader 也能获取到正确的渐隐系数。
        const hasBgTiles = (context.childTiles && context.childTiles.length > 0) ||
                           (context.parentTiles && context.parentTiles.length > 0);
        if (!hasBgTiles) {
            this._lastBackgroundTileOpacity = undefined;
        }
        const { tiles, childTiles, parentTiles } = context;
        this._vtCurrentTiles = {};
        this._vtBgTiles = {};
        for (let i = 0; i < tiles.length; i++) {
            this._vtCurrentTiles[tiles[i].info.id] = 1;
        }
        // 【残影修复】背景集合必须与当前集合互斥：stale 注入等路径会把与当前层级
        // 相同的旧瓦片放进 childTiles，若其 id 也在 tiles 中，则同一瓦片会被同时登记为
        // current 与 background —— getTileLevelValue 按背景算出非 0 level，painter 的
        // current 阶段（isForeground）与 background 阶段（isBackTile）各自绘制一遍，
        // 第二遍带背景透明度且无 stencil 保护，表现为整层低透明度的微偏移副本（残影）。
        // 这里以 current 为准：已在 current 中的瓦片不再登记进背景集合。
        for (let i = 0; i < childTiles.length; i++) {
            const id = childTiles[i].info.id;
            if (!this._vtCurrentTiles[id]) {
                this._vtBgTiles[id] = 1;
            }
        }
        for (let i = 0; i < parentTiles.length; i++) {
            const id = parentTiles[i].info.id;
            if (!this._vtCurrentTiles[id]) {
                this._vtBgTiles[id] = 1;
            }
        }
        this._stencilTiles = context;
    }

    isEnableTileStencil() {
        // globe 投影下瓦片边界在球面上形变，矩形 stencil 模板会裁掉球面越界部分，
        // 必须整体关闭（瓦片重叠由绘制顺序与深度保障）
        const map = this.getMap();
        if (map && maptalks.GlobalConfig && maptalks.GlobalConfig.globeProjection !== false &&
            map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
            return false;
        }
        if (this.layer.options.altitude) {
            return false;
        }
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            if (!plugins[i] || !plugins[i].painter) {
                continue;
            }
            if (!plugins[i].painter.isOnly2D()) {
                return false;
            }
        }
        return true;
    }

    setTerrainHelper(terrainLayer) {
        const changed = !!this._terrainLayer !== !!terrainLayer;
        this._terrainLayer = terrainLayer;
        if (changed && this.layer.options['awareOfTerrain']) {
            this.clear();
            this.setToRedraw();
        }
    }

    getTerrainHelper() {
        return this._terrainLayer;
    }

    // 有地形时的tile draw 方法
    drawTileOnTerrain(...args) {
        // drawTile 有可能在GroupGLLayer被替换，但prototype上的定义是不会被替换的
        // VectorTileLayerRenderer.prototype.drawTile.call(this, tileInfo, tileData, terrainSkinFilter);
        VectorTileLayerRenderer.prototype.drawTile.call(this, ...args);
    }

    createTerrainTexture(regl) {
        const tileSkinScale = this.getTerrainHelper().options.skinScale;
        const tileSize = this.layer.getTileSize().width;
        const width = tileSize * tileSkinScale;
        const height = tileSize * tileSkinScale;
        const color = regl.texture({
            min: 'linear',
            mag: 'linear',
            type: 'uint8',
            width,
            height
        });
        if (!this._terrainDepthStencil) {
            this._terrainDepthStencil = regl.texture({
                width,
                height,
                format: 'depth stencil'
            });
        }
        const fboInfo = {
            width,
            height,
            colors: [color],
            // stencil: true,
            // colorCount,
            colorFormat: 'rgba',
            ignoreStatusCheck: true
        };
        fboInfo.depthStencil = this._terrainDepthStencil;
        const texture = regl.framebuffer(fboInfo)
        texture.colorTex = color;
        // 单独创建的 color 必须要手动destroy回收，光destroy framebuffer，color是不会销毁的
        return texture;
    }

    deleteTerrainTexture(texture) {
        texture.destroy();
        if (texture.colorTex) {
            texture.colorTex.destroy();
            delete texture.colorTex;
        }
    }

    renderTerrainSkin(terrainRegl, terrainLayer, skinImages) {
        if (!this.ready) {
            return;
        }
        const { plugins, featurePlugins } = this._preparePlugins();
        if (!this.layer.isDefaultRender() && (!plugins.length && !featurePlugins.length)) {
            return;
        }
        const skinScale = this.getTerrainHelper().options.skinScale;
        this.isRenderingTerrainSkin = true;
        const timestamp = this._currentTimestamp;
        const parentContext = this._parentContext;
        const tileSize = this.layer.getTileSize().width;
        const filter = plugin => {
            return terrainSkinFilter(plugin) && this.layer.options.awareOfTerrain;
        }
        // 【残影修复】蒙皮路径不经过 onDrawTileStart，_vtCurrentTiles / _vtBgTiles 会停留在
        // 上一帧普通渲染的集合上；painter 的 current/background 过滤器按「本帧归属」判定，
        // 这里必须按蒙皮帧重置，否则蒙皮瓦片的 mesh 会被当成非本帧瓦片被过滤掉（整块丢失）。
        this._vtCurrentTiles = {};
        this._vtBgTiles = {};
        for (let i = 0; i < skinImages.length; i++) {
            this._startFrame(timestamp, filter);
            const skinImage = skinImages[i];
            const texture = skinImage.texture;
            if (skinImage.tile && skinImage.tile.info) {
                this._vtCurrentTiles[skinImage.tile.info.id] = 1;
            }
            this._parentContext = {
                tile: skinImage.tile,
                terrainMaskFBO: skinImage.terrainMaskFBO,
                renderTarget: {
                    fbo: texture
                }
            };
            TERRAIN_CLEAR.framebuffer = texture;
            terrainRegl.clear(TERRAIN_CLEAR);
            this._parentContext.maskViewport = getTileViewport(skinImage.terrainMaskFBO.width);
            this._parentContext.viewport = getTileViewport(tileSize * skinScale);
            // 如果矢量瓦片的目标绘制尺寸过大，拉伸后会过于失真，还不如不去绘制
            this._drawTerrainTile(skinImage.tile);
            this._endTerrainFrame(skinImage);
        }

        this._parentContext = parentContext;
        this.isRenderingTerrainSkin = false;
    }

    _drawTerrainTile(tile) {
        const { info, image } = tile;
        this.drawTile(info, image, terrainSkinFilter);
    }

    _endTerrainFrame(skinImage) {
        const plugins = this._getAllPlugins();
        const cameraPosition = this.getMap().cameraPosition;
        const timestamp = this._currentTimestamp || 0;
        // 共享 plugin（同签名规则合并）去重：同一 painter 每帧只 prepare/collision/endFrame 一次，
        // 与 _endFrame 一致，统一在组内最后规则的位置执行，避免重复插入碰撞箱或重复绘制 mesh。
        const lastIdxOf = (plugin) => plugin && plugin.__ruleIndices ? plugin.__ruleIndices[plugin.__ruleIndices.length - 1] : -1;
        const isLastOfGroup = (plugin, i) => lastIdxOf(plugin) < 0 || lastIdxOf(plugin) === i;

        if (this.layer.options.collision) {
            //按照plugin顺序更新collision索引
            plugins.forEach((plugin, i) => {
                if (!isLastOfGroup(plugin, i)) return;
                if (!this._isVisible(plugin) || !plugin.hasMesh()) {
                    return;
                }
                if (!terrainSkinFilter(plugin) || !this.layer.options.awareOfTerrain) {
                    return;
                }
                const context = this._getPluginContext(plugin, 0, cameraPosition, timestamp);
                context.isRenderingTerrainSkin = true;
                plugin.prepareRender(context);
                plugin.updateCollision(context);
            });
        } else {
            plugins.forEach((plugin, i) => {
                if (!isLastOfGroup(plugin, i)) return;
                if (!this._isVisible(plugin) || !plugin.hasMesh()) {
                    return;
                }
                if (!terrainSkinFilter(plugin) || !this.layer.options.awareOfTerrain) {
                    return;
                }
                const context = this._getPluginContext(plugin, 0, cameraPosition, timestamp);
                context.isRenderingTerrainSkin = true;
                plugin.prepareRender(context);
            });
        }

        plugins.forEach((plugin, idx) => {
            if (!isLastOfGroup(plugin, idx)) return;
            const hasMesh = this._isVisitable(plugin);
            if (!hasMesh || !terrainSkinFilter(plugin)) {
                return;
            }
            const texture = skinImage.texture;
            this.device.clear({
                stencil: 0xFF,
                framebuffer: texture
            });
            const polygonOffsetIndex = this._pluginOffsets[idx] || 0;
            const context = this._getPluginContext(plugin, polygonOffsetIndex, [0, 0, 0], this._currentTimestamp);
            context.isRenderingTerrainSkin = true;
            plugin.endFrame(context);
        });
    }

    drawTile(tileInfo, tileData, filter) {
        if (!tileData.cache) return;
        const isRenderingTerrain = this._isRenderingTerrain();
        const tileCache = tileData.cache;
        const tilePoint = TILE_POINT.set(tileInfo.extent2d.xmin, tileInfo.extent2d.ymax);
        const extent = tileInfo.extent || this._receivedTileExtent || 8192;
        const tileTransform = tileInfo.transform = tileInfo.transform || this.calculateTileMatrix(tilePoint, tileInfo.z, extent);
        const tileTranslationMatrix = tileInfo.tileTranslationMatrix = tileInfo.tileTranslationMatrix || this.calculateTileTranslationMatrix(tilePoint, tileInfo.z);
        const terrainTileTransform = tileInfo.terrainTransform = tileInfo.terrainTransform || this.calculateTerrainTileMatrix(tilePoint, tileInfo.z, extent);

        const parentContext = this._parentContext;
        // 【渲染提速】pluginData 合并数组缓存在 tileData 上：data + featureData 在
        // 瓦片生命周期内不变，旧实现每帧每瓦片 new Array + 两次 pushIn 拷贝
        // （N 瓦片/帧 → N 个短命数组）。只在首次或数组长度变化时重建。
        const dataLen = tileData.data ? tileData.data.length : 0;
        const featureLen = tileData.featureData ? tileData.featureData.length : 0;
        let pluginData = tileData._pluginData;
        if (!pluginData || pluginData.length !== dataLen + featureLen) {
            pluginData = tileData._pluginData = [];
            pushIn(pluginData, tileData.data);
            pushIn(pluginData, tileData.featureData);
        }

        const plugins = this._getFramePlugins(tileData);

        // isRenderingTerrain为true，但isRenderingTerrainSkin为false，说明是 terrainVector 的绘制阶段
        if (!filter && isRenderingTerrain && !this.isRenderingTerrainSkin) {
            filter = terrainVectorFilter;
        }
        const regl = this.regl || this.device;
        const gl = this.gl;
        // 复用持久化的 renderContext 对象，避免每帧每个瓦片分配新对象
        // 注意：与 _getPluginContext 使用的 this._renderContext 区分开，避免帧内互相覆盖
        const renderContext = this._tileRenderContext;
        renderContext.regl = regl;
        renderContext.layer = this.layer;
        renderContext.gl = gl;
        renderContext.sceneConfig = null;
        renderContext.pluginIndex = null;
        renderContext.tileCache = null;
        renderContext.tileData = null;
        renderContext.tileTransform = null;
        renderContext.tileVectorTransform = tileTransform;
        renderContext.tileTranslationMatrix = tileTranslationMatrix;
        renderContext.tileExtent = tileData.extent;
        renderContext.timestamp = this._frameTime;
        renderContext.tileInfo = tileInfo;
        renderContext.tileZoom = this['_tileZoom'];
        renderContext.bloom = this._parentContext && this._parentContext.bloom;
        renderContext.isRenderingTerrain = isRenderingTerrain;
        renderContext.isRenderingTerrainSkin = null;
        renderContext.renderTarget = null;
        // 传递背景瓦片透明度以在 GL 着色器中实现渐隐效果
        if (this.drawingParentTiles || this.drawingChildTiles) {
            renderContext.tileOpacity = this._backgroundTileOpacity || 0.3;
            this._lastBackgroundTileOpacity = this._backgroundTileOpacity || 0.3;
        } else {
            renderContext.tileOpacity = 1.0;
        }
        // tile fade：fadeAnimation 开启时，新到达的当前瓦片按
        // getTileFadingOpacity（smoothstep，fadeDuration 默认 300ms）逐帧淡入，
        // 而不是硬切上屏。透明度按瓦片 id 登记到 _tileFadeOpacity，由
        // Painter.callShader 在 current 阶段按瓦片分组应用 layerOpacity，
        // 无需逐 mesh 属性更新。地形蒙皮阶段不参与（透明度由 terrain 渲染器控制）。
        // tile fade: register per-tile fade opacity so the
        // painter can fade current tiles in smoothly instead of popping them in.
        if (!this.isRenderingTerrainSkin) {
            if (!this._tileFadeOpacity) {
                this._tileFadeOpacity = {};
            }
            const tileFade = this.getTileFadingOpacity(tileData);
            if (tileFade < 1) {
                this._tileFadeOpacity[tileInfo.id] = tileFade;
            } else if (this._tileFadeOpacity[tileInfo.id] !== undefined) {
                delete this._tileFadeOpacity[tileInfo.id];
            }
        }
        if (isRenderingTerrain && parentContext && parentContext.terrainMaskFBO) {
            parentContext.terrainMaskFBO.clearTerrainMask();
        }
        for (let i = 0, len = plugins.length; i < len; i++) {
            const plugin = plugins[i];
            const idx = i;
            if (!plugin || filter && !filter(plugin)) {
                continue;
            }
            if (!pluginData[idx]) {
                continue;
            }
            if (!tileCache[idx]) {
                continue;
            }
            if (tileCache[idx].plugin !== plugin) {
                if (tileCache[idx]) {
                    plugin.deleteTile({
                        pluginIndex: idx,
                        regl: this.regl,
                        layer: this.layer,
                        gl: this.gl,
                        tileCache: tileCache[idx],
                        tileInfo: tileInfo
                    });
                }
                continue;
            }
            if (this.drawingParentTiles && !plugin.painter.shouldDrawParentTile()) {
                continue;
            }
            const isRenderingTerrainSkin = isRenderingTerrain && terrainSkinFilter(plugin);

            // renderContext.sceneConfig = null;
            // renderContext.pluginIndex = null;
            // renderContext.tileData = null;
            // renderContext.tileCache = null;
            // renderContext.tileTransform = null;
            // renderContext.isRenderingTerrainSkin = null;
            renderContext.renderTarget = null;

            renderContext.sceneConfig = plugin.config.sceneConfig;
            renderContext.pluginIndex = idx;
            renderContext.tileCache = tileCache[idx];
            renderContext.tileData = pluginData[idx];
            renderContext.tileTransform = isRenderingTerrainSkin ? terrainTileTransform : tileTransform;
            renderContext.isRenderingTerrainSkin = isRenderingTerrainSkin;

            // const context = {
            //     regl,
            //     layer: this.layer,
            //     gl,
            //     sceneConfig: plugin.config.sceneConfig,
            //     pluginIndex: idx,
            //     tileCache: tileCache[idx],
            //     tileData: pluginData[idx],
            //     tileTransform: isRenderingTerrainSkin ? terrainTileTransform : tileTransform,
            //     tileVectorTransform: tileTransform,
            //     tileTranslationMatrix,
            //     tileExtent: tileData.extent,
            //     timestamp: this._frameTime,
            //     tileInfo,
            //     tileZoom: this['_tileZoom'],
            //     bloom: this._parentContext && this._parentContext.bloom,
            //     isRenderingTerrain,
            //     isRenderingTerrainSkin
            // };
            if (isRenderingTerrainSkin && parentContext && parentContext.renderTarget) {
                // 渲染 terrain skin 时，每个瓦片需要绘制到各自的renderTarget里（terrain texture）
                renderContext.renderTarget = parentContext.renderTarget;
                if (plugin.isTerrainMask()) {
                    renderContext.renderTarget = {
                        fbo: parentContext.terrainMaskFBO
                    }
                }
            }
            const status = plugin.paintTile(renderContext);
            if (!this._needRetire && (status.retire || status.redraw) && plugin.supportRenderMode('taa')) {
                this._needRetire = true;
            }
            if (status.redraw) {
                //let plugin to determine when to redraw
                this.setToRedraw();
            }
        }
        if (tileData && tileData.style === this._styleCounter) {
            this._retirePrevTile(tileInfo);
        }
    }

    /**
     * 构建一个瓦片内全部 plugin 的几何/mesh。
     *
     * 【分片】z17 父级垫底瓦片在 z18 下被放大，要素密度是普通瓦片的数倍，单个瓦片的 icon
     * 几何构建（createGeometries + prepareLabelIndex 字形查找）实测可达 400ms+，而 _createOneTile
     * 是解析时间片的不可分割单元（_drainParseQueue 的 3ms/帧预算切不进来），造成漫游期单帧卡顿。
     * 现在按 plugin 分片：每个 plugin 的 createTile 独立（tileCache[idx] 按 plugin 存几何），
     * 完成一个后检查时间预算，超时则返回下一个待处理索引，由调用方在下帧续算。
     *
     * @param {object} tileInfo
     * @param {object} tileData
     * @param {number} [startIdx=0]    从哪个 plugin 索引开始（续算）
     * @param {number} [timeBudget=0]  本次调用的时间预算（ms），<=0 表示不分片一次做完
     * @returns {number} 下一个待处理的 plugin 索引；-1 表示全部完成
     */
    _createOneTile(tileInfo, tileData, startIdx = 0, timeBudget = 0) {
        if (!tileData.loadTime || tileData._empty) return -1;
        let tileCache = tileData.cache;
        if (!tileCache) {
            tileCache = tileData.cache = {};
        }
        const isRenderingTerrain = this._isRenderingTerrain();
        const tilePoint = TILE_POINT.set(tileInfo.extent2d.xmin, tileInfo.extent2d.ymax);
        const tileTransform = tileInfo.transform = tileInfo.transform || this.calculateTileMatrix(tilePoint, tileInfo.z, tileData.extent);
        const tileTranslationMatrix = tileInfo.tileTranslationMatrix = tileInfo.tileTranslationMatrix || this.calculateTileTranslationMatrix(tilePoint, tileInfo.z);
        const terrainTileTransform = tileInfo.terrainTransform = tileInfo.terrainTransform || this.calculateTerrainTileMatrix(tilePoint, tileInfo.z, tileData.extent);
        const pluginData = [];
        pushIn(pluginData, tileData.data);
        pushIn(pluginData, tileData.featureData);

        const plugins = this._getFramePlugins(tileData);
        const timeStart = performance.now();
        let processed = 0;
        let next = -1;
        // 共享 plugin（同签名规则合并）：每个有数据的成员规则都要 createTile——VT 数据按规则索引
        // 分别打包（pluginData[idx]），同签名规则可能是同一类要素在不同 zoom 的 LOD 变体
        // （如 big-style 的 10 类 × 8 级），同一 zoom 下多条规则可同时有数据，各自 mesh 独立
        // （symbolIndex 不同），painter 支持承载多 symbol 的 mesh。这里不能按「只处理最后一个」跳过，
        // 否则有数据的规则被丢弃（表现为管线不可见）。draw 侧仍按 painter 去重（每帧画一次）。

        for (let idx = startIdx; idx < plugins.length; idx++) {
            const plugin = plugins[idx];
            if (!plugin || !pluginData[idx]) {
                continue;
            }
            // 分片：已处理至少一个 plugin 且时间预算耗尽 → 返回下一个待处理索引
            if (timeBudget > 0 && processed > 0 && performance.now() - timeStart >= timeBudget) {
                next = idx;
                break;
            }
            processed++;
            const isRenderingTerrainSkin = isRenderingTerrain && terrainSkinFilter(plugin);
            const regl = this.regl || this.device;
            const gl = this.gl;
            if (!tileCache[idx] || tileCache[idx].plugin !== plugin) {
                if (tileCache[idx]) {
                    plugin.deleteTile({
                        pluginIndex: idx,
                        regl: this.regl,
                        layer: this.layer,
                        gl: this.gl,
                        tileCache: tileCache[idx],
                        tileInfo: tileInfo
                    });
                }
                tileCache[idx] = {
                    plugin
                };
            }
            const context = {
                regl,
                layer: this.layer,
                gl,
                sceneConfig: plugin.config.sceneConfig,
                pluginIndex: idx,
                tileCache: tileCache[idx],
                tileData: pluginData[idx],
                tileTransform: isRenderingTerrainSkin ? terrainTileTransform : tileTransform,
                tileVectorTransform: tileTransform,
                isRenderingTerrain,
                isRenderingTerrainSkin,
                tileTranslationMatrix,
                tileExtent: tileData.extent,
                timestamp: this._frameTime,
                tileInfo,
                tileZoom: this['_tileZoom']
            };
            const status = plugin.createTile(context);
            if (!status.loading && tileCache[idx].geometry) {
                //插件数据以及经转化为geometry，可以删除原始数据以节省内存
                if (idx < tileData.data.length) {
                    tileData.data[idx] = 'geometry created';
                }
                // feature plugins 的数据存储在 featureData 数组中，geometry 创建后同样需要释放
                if (tileData.featureData && idx >= tileData.data.length) {
                    tileData.featureData[idx - tileData.data.length] = 'geometry created';
                }
            }
        }
        if (next >= 0) {
            // 未完成：调用方把 (tileInfo, tileData, next) 入续算队列，下帧继续
            return next;
        }
        // 【内存记账校准】geometry 构建后瓦片进入稳态（features 已清空、slot 已
        // 替换为占位符），解析期快照 _memSize 严重高于稳态真实驻留（实测 3-9 倍），
        // 会把每层 128MB 的 LRU 内存预算提前耗尽、导致过早驱逐与重复请求。
        // 此处以稳态公式重算并刷新 tileCache 入账；_mergePointData 路径复用
        // _createOneTile，同样被覆盖。设 vtMemorySizeCalibration=false 回退。
        if (maptalks.GlobalConfig.vtMemorySizeCalibration !== false) {
            this._refreshTileMemSize(tileInfo, tileData);
        }
        return -1;
    }

    _refreshTileMemSize(tileInfo, tileData) {
        const tileCache = this.tileCache;
        if (!tileCache || !tileInfo || !tileData) {
            return;
        }
        const cached = tileCache.get(tileInfo.id);
        if (!cached || cached.image !== tileData) {
            return;
        }
        tileData._memSize = estimateSteadyStateTileMemory(tileData);
        // 重新入账：LRUCache.add 对已存在的 key 会先扣减旧记账、再按新
        // _memSize 计入，同时刷新 LRU 时序（刚完成几何构建的瓦片必然是
        // 最近使用的）。
        tileCache.add(tileInfo.id, cached);
    }

    checkTileInQueue(tileData) {
        return tileData.styleCounter === this._styleCounter;
    }

    /**
     * CPU 几何拾取（不依赖 GPU 光栅化）。
     * x, y 为容器 CSS 像素坐标（与 pick 不同，pick 是设备像素）。
     * 遍历当前帧可见插件的在屏 mesh，对每个要素做解析距离判定，返回全部命中（按距离升序）。
     * 只处理矢量要素；GLTF / 3DTiles 等非矢量插件由 Painter.cpuPick 返回空，需 FBO 兜底。
     */
    cpuPick(x, y, options = {}) {
        const hits = [];
        if (!this.layer.isVisible()) {
            return hits;
        }
        const plugins = this._getFramePlugins();
        plugins.forEach((plugin) => {
            if (!plugin) {
                return;
            }
            const sceneConfig = plugin.painter && plugin.painter.sceneConfig;
            if (sceneConfig.picking === false) {
                return;
            }
            if (!plugin.isVisible()) {
                return;
            }
            const tol = isNumber(options.tolerance) ? options.tolerance : 0;
            const picked = plugin.cpuPick(x, y, { tolerance: tol });
            for (let i = 0; i < picked.length; i++) {
                picked[i].type = plugin.getType();
                hits.push(picked[i]);
            }
        });
        hits.forEach(item => {
            const data = item.data || {};
            const tile = data.tile;
            if (tile) {
                const tileCacheItem = this.tileCache.get(tile.id) || {};
                wrapVTFeatureGeometryInfo(this.layer.options.features, tileCacheItem.image, [data]);
            }
        });
        return hits;
    }

    pick(x, y, options) {
        const hits = [];
        if (!this.layer.isVisible()) {
            return hits;
        }
        const multiple = !!(options && options.multiple);
        const plugins = this._getFramePlugins();
        plugins.forEach((plugin) => {
            if (!plugin) {
                return;
            }
            const sceneConfig = plugin.painter && plugin.painter.sceneConfig;
            if (sceneConfig.picking === false) {
                return;
            }
            const visible = plugin.isVisible();
            if (!visible) {
                return;
            }
            const picked = plugin.pick(x, y, options.tolerance, options);
            if (!picked) {
                return;
            }
            if (multiple) {
                // 多命中模式：painter 返回结果数组，逐项打上 plugin 类型后合并
                for (let i = 0; i < picked.length; i++) {
                    picked[i].type = plugin.getType();
                    hits.push(picked[i]);
                }
            } else {
                picked.type = plugin.getType();
                hits.push(picked);
            }
        });
        hits.forEach(item => {
            const data = item.data || {};
            const tile = data.tile;
            if (tile) {
                const tileCacheItem = this.tileCache.get(tile.id) || {};
                wrapVTFeatureGeometryInfo(this.layer.options.features, tileCacheItem.image, [data])
            }
        });
        return hits;
    }

    /**
     * Lazily fetch full feature properties by tileInfo + featureIds.
     * Used in features:'id' mode when identify/getRenderedFeatures needs
     * to resolve properties on demand.
     *
     * 【中文】按需懒加载获取指定瓦片（tileInfo）中指定 featureIds 的完整要素属性。
     * 【中文】用于 features:'id' 模式下，调用 identify() / getRenderedFeatures() 时按需解析属性。
     *
     * @param {Object} tileInfo - tile info with url/key
     * @param {string[]} featureIds
     * @returns {Promise<Object>} propsById
     */
    fetchFeatureProperties(tileInfo, featureIds) {
        return new Promise((resolve) => {
            if (!this._workerConn) {
                resolve({});
                return;
            }
            const tileKey = tileInfo && (tileInfo.id || tileInfo.url);
            if (!tileKey || !featureIds || !featureIds.length) {
                resolve({});
                return;
            }
            // Pass x,y from tileInfo so getFeatureProperties can route to
            // the same worker that loaded the tile (same (x+y)%count hash).
            // 【中文】传递 tileInfo 的 x,y 坐标，确保请求路由到加载该瓦片的同一个 Worker
            // 【中文】（使用 (x+y)%Worker数量 的相同哈希算法，保证数据在同一个 Worker 中可查询）。
            const wx = tileInfo.x, wy = tileInfo.y;
            this._workerConn.getFeatureProperties(tileKey, featureIds, wx, wy, (err, result) => {
                if (err) {
                    console.warn('[VT] fetchFeatureProperties error:', err);
                    resolve({});
                } else {
                    resolve(result || {});
                }
            });
        });
    }

    deleteTile(tile) {
        if (!tile) {
            return;
        }
        // 与基类 deleteTile 一致：LRU 内存驱逐不得销毁当前正在显示的瓦片。
        // 高 zoom VT 瓦片单片 4-8MB，内存预算不足时 shrink() 从 LRU 最旧端批量驱逐，
        // 若命中 tilesInView 中 current=true 的可见瓦片，在此销毁 buffers/GL 资源
        // 会导致下一帧 getCachedTile 找不到 → "瓦片一闪就消失"。
        // 可见瓦片仅解除 LRU 引用（内存计数已减），由 tilesInView 继续持有，
        // 退出视口（current=false）后由 retireTiles 走正常销毁路径。
        const tileId = tile.info && tile.info.id;
        if (tileId != null && this.tilesInView && this.tilesInView[tileId] === tile && tile.current) {
            return;
        }
        if (tile.image && !tile.image._empty) {
            const buffers = [];
            if (tile.image.buffers) {
                for (let i = 0; i < tile.image.buffers.length; i++) {
                    if (tile.image.buffers[i] instanceof ArrayBuffer) {
                        buffers.push(tile.image.buffers[i]);
                    }
                }
            }
            if (buffers.length > 0 && this._workerConn) {
                this._workerConn.returnBuffers(buffers, tile.image.workerId);
            }

            delete tile.image.featuresTypeArray;
            delete tile.image.featuresFullJSON;
            const styleCounter = tile.image && tile.image.style;
            const plugins = this._getStylePlugins(styleCounter);
            if (plugins) {
                plugins.forEach((plugin, idx) => {
                    if (!plugin) {
                        return;
                    }
                    plugin.deleteTile({
                        pluginIndex: idx,
                        regl: this.regl,
                        layer: this.layer,
                        gl: this.gl,
                        tileCache: tile.image.cache ? tile.image.cache[idx] : {},
                        tileInfo: tile.info,
                        tileData: tile.image
                    });
                });
            }
            tile.image.cache = {};
            // 显式释放主线程保留的大对象引用，帮助 GC 尽快回收 ArrayBuffer/Feature 数据
            tile.image.buffers = [];
            // 若该 image 仍被 _partialTileData 引用（pointOnly 阶段尚未合并），
            // 不能置空 data/featureData：_mergePointData 会以 mainData = partial.data
            // 读取 mainData.data[i] = pluginData，置空后抛 "Cannot set properties of null"。
            // _mergePointData 完成后会自行 delete _partialTileData[url]，届时数据随
            // 该引用一起释放；若 pointOnly 永不到达，由 abortTileLoading / 同 url
            // 重新请求时的覆盖逻辑清理。
            const partialUrl = tile.info && tile.info.url;
            const partialEntry = partialUrl ? this._partialTileData[partialUrl] : null;
            const isPartialRef = partialEntry && partialEntry.data === tile.image;
            if (!isPartialRef) {
                tile.image.data = null;
                tile.image.featureData = null;
            }
            tile.image.features = null;
            tile.image.workerId = null;
            tile.image.style = null;
            tile.image.error = null;
            tile.image._empty = true;
        }
        if (tile.info) {
            delete tile.info.completeTerrainQuery;
            delete tile.info.terrainQueryStatus;
        }
        //ask plugin to clear caches
        super.deleteTile(tile);
    }

    abortTileLoading(tileImage, tileInfo) {
        const tileUrl = tileInfo ? getTileAbsoluteUrl(tileInfo) : '';
        if (tileInfo && tileInfo.url) {
            if (this._workerConn) {
                this._workerConn.abortTile(tileUrl);
            }
            delete this._requestingMVT[tileInfo.url];
            const partial = this._partialTileData[tileInfo.url];
            if (partial && partial.tileDatas && partial.tileDatas.length > 0) {
                // 【修复】partial 已解析并有瓦片上屏，拆分回传第二阶段 pointOnly
                // 可能仍在途：保留 partial/pending，使到达的 pointOnly 仍能合并到
                // 已上屏瓦片，避免点要素被 abort 永久丢弃（表现为配置层级下部分点
                // 首次不显示、放大缩小后才恢复）。同 url 重新请求时会被新数据覆盖，
                // 瓦片销毁时 tileData 由 deleteTile 清空，残留引用随之失效。
                if (partial.parsing) {
                    // 中断的 per-tile 分片不再继续，解除 parsing 标记，
                    // 使 pointOnly 到达后能直接合并到已上屏瓦片
                    partial.parsing = false;
                    // 【修复】若 pointOnly 已在分片期间到达并暂存 _pendingPointData，
                    // 分片终止后 _processTileBatch 末尾的合并逻辑不再执行，
                    // 必须在此立即合并，否则暂存数据永久滞留、点要素丢失。
                    const pendingPoint = this._pendingPointData[tileInfo.url];
                    if (pendingPoint) {
                        this._mergePointData(tileInfo.url, pendingPoint);
                    }
                }
            } else {
                // 数据尚未上屏（无瓦片被解析过），正常清理避免状态残留
                delete this._partialTileData[tileInfo.url];
                delete this._pendingPointData[tileInfo.url];
            }
            // 若该 url 正处于 per-tile 分片处理中，直接终止，防止残留 entry 引用大块数据
            if (this._parsingTile && this._parsingTile.url === tileInfo.url) {
                this._parsingTile = null;
            }
        }
        if (this.loadTileArrayBuffer && isFunction(this.loadTileArrayBuffer)) {
            this.loadTileArrayBuffer(tileUrl, tileInfo, () => {

            }, {
                command: 'abortTile'
            })
        } else {
            super.abortTileLoading(tileImage, tileInfo);
        }
    }

    resizeCanvas(canvasSize) {
        super.resizeCanvas(canvasSize);
        const canvas = this.canvas;
        if (!canvas) {
            return;
        }
        if (this.pickingFBO && (this.pickingFBO.width !== canvas.width || this.pickingFBO.height !== canvas.height)) {
            this.pickingFBO.resize(canvas.width, canvas.height);
            this._getFramePlugins().forEach(plugin => {
                if (!plugin) {
                    return;
                }
                plugin.resize(canvas.width, canvas.height);
            });
        }
    }

    onRemove() {
        if (this._stencilRenderer) {
            this._stencilRenderer.remove();
        }
        // const map = this.getMap();
        if (this._workerConn) {
            this._workerConn.removeLayer(err => {
                if (err) throw err;
            });
            this._workerConn.remove();
            delete this._workerConn;
        }
        if (this.pickingFBO) {
            if (!this.canvas.pickingFBO) {
                this.pickingFBO.destroy();
            }
            delete this.pickingFBO;
        }
        if (this._debugPainter) {
            this._debugPainter.delete();
            delete this._debugPainter;
        }
        if (this._terrainDepthStencil) {
            this._terrainDepthStencil.destroy();
            delete this._terrainDepthStencil;
        }
        if (this._groundPainter) {
            this._groundPainter.dispose();
            delete this._groundPainter;
        }
        delete this.gl;
        delete this.regl;
        // Release id-mode lookup maps and string pool so removed layers don't leak memory.
        // 【中文】释放 features:'id' 模式下的查找映射表和字符串池，防止图层从地图移除后仍然持续占用内存导致泄漏。
        if (this._tileByIdMap) {
            this._tileByIdMap.clear();
        }
        if (this._featureTileMap) {
            this._featureTileMap.clear();
        }
        clearStringPool();
        if (super.onRemove) super.onRemove();
        this._clearPlugin();
    }

    _clearPlugin() {
        this._getAllPlugins().forEach(plugin => {
            plugin.remove();
        });
        this.plugins = {};
    }

    hitDetect(point) {
        if (!this.gl || !this.layer.options['hitDetect']) {
            return false;
        }
        const gl = this.gl;
        const pixels = new Uint8Array(1 * 1 * 4);
        const h = this.canvas.height;
        gl.readPixels(point.x, h - point.y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return (pixels[3] > 0);
    }

    _initPlugins() {
        const { style, featureStyle } = this.layer._getComputedStyle();
        // 【性能·plugin 合并】renderPlugin 签名（type + dataConfig + sceneConfig）完全相同的样式规则
        // 共享同一个 plugin/painter 实例：每条规则原本各建一个 painter，每帧各做一次整场景 draw，
        // N 条规则 × M 个瓦片 = N×M 次 regl command；合并后同签名规则只 draw 一次（regl 内部按 mesh 批处理），
        // 管网图层（38 条规则，18 条活跃）的交互帧 draw 提交可降一半以上。
        // 共享的前提：Painter 的 material/defines 按 mesh 独立（lineColor/lineWidth 走 fn-type 顶点属性，
        // dasharray/纹理走 mesh 级 uniform），一个 painter 可承载不同 symbol 的 mesh；
        // symbolDef 按 __ruleIndices 的顺序紧凑排列，createMeshes 再把 context.pluginIndex
        // 映射为成员槽位，重写 packer 恒为 0 的 symbolIndex.index，避免串用首条规则的样式。
        // filter 不同的规则仍由 worker 分别打包（数据层不变），只是共用一个 painter 绘制。
        const plugins = style.map((style, idx) => {
            const config = style.renderPlugin;
            if (!config) {
                return null;
            }
            if (!config.type) {
                throw new Error('invalid plugin type for style at ' + idx);
            }
            const plugin = this._createRenderPlugin(config);
            plugin.styleCounter = this._styleCounter;
            plugin.style = style;
            return plugin;
        });
        this._mergeSameSignaturePlugins(plugins, style);
        const featurePlugins = [];
        featureStyle.forEach((featureStyle, idx) => {
            const config = featureStyle.renderPlugin;
            if (!config) {
                return null;
            }
            if (!config.type) {
                throw new Error('invalid plugin type for features at ' + idx);
            }
            const plugin = this._createRenderPlugin(config);
            plugin.style = featureStyle;
            plugin.styleCounter = this._styleCounter;
            featurePlugins.push(plugin);
            return plugin;
        });
        const styleCounter = this._styleCounter;
        this._plugins[styleCounter] = plugins;
        this._featurePlugins[styleCounter] = featurePlugins;
        // style 重建，插件缓存与碰撞结果全部失效，需在渲染时重新拼装插件数组并更新碰撞
        this._allPluginsCache = null;
        this._allPluginsCacheStyleCounter = -1;
        this._framePluginsCache = null;
        this._collisionTimestamp = undefined;
        this.layer.fire('pluginsinited');

        if (this._highlighted && this._highlighted.size || this.layer._highlighted) {
            if (this.layer._highlighted) {
                this.layer._resumeHighlights();
            }
            const map = this.getMap();
            const renderer = map.getRenderer();
            renderer.callInNextFrame(() => {
                const plugins = this._getFramePlugins();
                plugins.forEach(plugin => {
                    plugin.highlight(this._highlighted);
                });
            });
        }

        return plugins;
    }

    /**
     * 同签名样式规则共享 plugin（见 _initPlugins 注释）。
     * 共享 plugin 记录 __ruleIndices（升序的规则索引列表）；Painter 接收与该列表同序的
     * 紧凑 symbol 数组，createMeshes 再把当前规则索引映射为数组槽位。
     * Painter 构造时的 pluginIndex 来自实际执行 startFrame 的组内最后规则。
     * @param {Array} plugins 与 style 等长的 plugin 数组（原地修改）
     * @param {Array} style  计算后的样式数组
     */
    _mergeSameSignaturePlugins(plugins, style) {
        if (!plugins || !style || maptalks.GlobalConfig.vtMergeSameSignaturePlugins === false) {
            return;
        }
        const groups = new Map();
        for (let i = 0; i < plugins.length; i++) {
            const plugin = plugins[i];
            const config = style[i] && style[i].renderPlugin;
            if (!plugin || !config) {
                continue;
            }
            // 签名：plugin 类型 + 数据配置 + 场景配置。symbol 不参与签名（按 mesh 独立）。
            // 需要排除的 sceneConfig 字段：无——excludes 等也是 painter 级行为，必须一致才共享。
            const sig = config.type + '|' + stableStringify(config.dataConfig || {}) + '|' + stableStringify(config.sceneConfig || {});
            let group = groups.get(sig);
            if (!group) {
                group = { plugin, rules: [] };
                groups.set(sig, group);
            }
            group.rules.push(i);
        }
        groups.forEach((group) => {
            if (group.rules.length < 2) {
                return;
            }
            const shared = group.plugin;
            shared.__ruleIndices = group.rules;
            for (let k = 0; k < group.rules.length; k++) {
                plugins[group.rules[k]] = shared;
            }
        });
    }

    _createRenderPlugin(config) {
        const pluginClazz = this.layer.constructor.getPlugins();
        const P = pluginClazz[config.type];
        if (!P) {
            throw new Error(`Plugin for (${config.type}) is not loaded.`);
        }
        const p = new P();
        p.config = config;
        if (!p.config.sceneConfig) {
            p.config.sceneConfig = {};
        }
        return p;
    }

    _createGLContext(canvas, options) {
        const names = ['webgl', 'experimental-webgl'];
        let context = null;
        /* eslint-disable no-empty */
        for (let i = 0; i < names.length; ++i) {
            try {
                context = canvas.getContext(names[i], options);
            } catch (e) { }
            if (context) {
                break;
            }
        }
        return context;
        /* eslint-enable no-empty */
    }

    _getCentiMeterScale(res) {
        const map = this.getMap();
        return getCentiMeterScale(res, map);
    }

    debugFBO(id, fbo) {
        const canvas = document.getElementById(id);
        const width = fbo.width, height = fbo.height;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        const pixels = this.regl.read({
            framebuffer: fbo
        });

        const halfHeight = height / 2 | 0;  // the | 0 keeps the result an int
        const bytesPerRow = width * 4;

        for (let i = 0; i < pixels.length; i++) {
            pixels[i] *= 255;
        }

        // make a temp buffer to hold one row
        const temp = new Uint8Array(width * 4);
        for (let y = 0; y < halfHeight; ++y) {
            const topOffset = y * bytesPerRow;
            const bottomOffset = (height - y - 1) * bytesPerRow;

            // make copy of a row on the top half
            temp.set(pixels.subarray(topOffset, topOffset + bytesPerRow));

            // copy a row from the bottom half to the top
            pixels.copyWithin(topOffset, bottomOffset, bottomOffset + bytesPerRow);

            // copy the copy of the top half row to the bottom half
            pixels.set(temp, bottomOffset);
        }

        // This part is not part of the answer. It's only here
        // to show the code above worked
        // copy the pixels in a 2d canvas to show it worked
        const imgdata = new ImageData(width, height);
        imgdata.data.set(pixels);
        ctx.putImageData(imgdata, 0, 0);
    }

    //TODO 可以把图层合并为只用这三个默认插件绘制
    _getDefaultRenderPlugin(type) {
        let renderPlugin;
        switch (type) {
            case 'native-line':
                renderPlugin = {
                    type: 'native-line',
                    dataConfig: { type: 'native-line', only2D: true }
                };
                break;
            case 'native-point':
                renderPlugin = {
                    type: 'native-point',
                    dataConfig: { type: 'native-point', only2D: true }
                };
                break;
            case 'fill':
                renderPlugin = {
                    type: 'fill',
                    dataConfig: { type: 'fill', only2D: true },
                    sceneConfig: { antialias: true }
                };
                break;
            default:
                renderPlugin = null;
        }
        const symbol = getDefaultSymbol(type);
        const plugin = this._createRenderPlugin(renderPlugin);
        plugin.defaultSymbol = symbol;
        return {
            plugin, symbol, renderPlugin
        };
    }

    _isVisible() {
        // return plugin.isVisible();
        return true;
    }

    isEnableWorkAround(key) {
        if (key === 'win-intel-gpu-crash') {
            return this.layer.options['workarounds']['win-intel-gpu-crash'] && isWinIntelGPU(this.gl);
        }
        return false;
    }

    getZScale() {
        return this._zScale;
    }

    outline(idx, featureIds) {
        if (!featureIds) {
            return;
        }
        if (!Array.isArray(featureIds)) {
            featureIds = [featureIds];
        }
        if (!this._outline) {
            this._outline = [];
        }
        this._outline.push(['paintOutline', [idx, featureIds]]);
        this.setToRedraw();
    }

    outlineFeatures(featureIds) {
        if (!featureIds) {
            return;
        }
        if (!Array.isArray(featureIds)) {
            featureIds = [featureIds];
        }
        if (!this._outline) {
            this._outline = [];
        }
        this._outline.push(['paintOutline', [null, featureIds]]);
        this.setToRedraw();
    }

    outlineBatch(idx) {
        if (!this._outline) {
            this._outline = [];
        }
        this._outline.push(['paintBatchOutline', [idx]]);
        this.setToRedraw();
    }

    outlineAll() {
        this._outlineAll = true;
        this.setToRedraw();
    }

    paintOutlineAll(fbo) {
        const plugins = this._getFramePlugins();
        for (let i = 0; i < plugins.length; i++) {
            plugins[i].outlineAll(fbo);
        }
    }

    paintOutline(fbo, idx, featureIds) {
        if (!isNil(idx)) {
            const pluginIdx = idx;
            const plugins = this._getFramePlugins();
            if (!plugins[pluginIdx] || plugins[pluginIdx].painter && !plugins[pluginIdx].painter.isVisible()) {
                return;
            }
            plugins[pluginIdx].outline(fbo, featureIds);
            return;
        }
        const feaPlugins = this._getFramePlugins();
        for (let i = 0; i < featureIds.length; i++) {
            const feaId = featureIds[i];
            for (let j = 0; j < feaPlugins.length; j++) {
                if (feaPlugins[j].style && feaPlugins[j].style.id === feaId) {
                    feaPlugins[j].outline(fbo, [feaId]);
                }
            }
        }
    }

    paintBatchOutline(fbo, idx) {
        const plugins = this._getFramePlugins();
        if (!plugins[idx] || plugins[idx].painter && !plugins[idx].painter.isVisible()) {
            return;
        }
        plugins[idx].outlineAll(fbo);
    }

    cancelOutline() {
        delete this._outline;
        delete this._outlineAll;
        this.setToRedraw();
    }

    setZIndex() {
        this.setToRedraw();
        // 不retire的话，taa的图层不会更新，fuzhenn/maptalks-studio#1112
        this._needRetire = true;
        return super.setZIndex.apply(this, arguments);
    }

    consumeTile(tileImage, tileInfo) {
        // 【§27】父瓦片重试成功（重新拿到真实数据）时撤销子瓦片补位登记，
        // 延时到达的 _spawnEmptyTileChildren 回调便不会再发 4 个多余请求。
        if (this._emptyTileChildren && this._emptyTileChildren.size &&
            this._emptyTileChildren.has(tileInfo.id) &&
            !(tileImage && tileImage._emptyNoData)) {
            this._emptyTileChildren.delete(tileInfo.id);
        }
        if (tileImage && !tileImage._empty) {
            const [minAltitude, maxAltitude] = this._findTileAltitude(tileImage);
            tileInfo.minAltitude = minAltitude;
            tileInfo.maxAltitude = maxAltitude;
        }
        this._retirePrevTile(tileInfo);
        super.consumeTile(tileImage, tileInfo);
        if (this.layer.options.features === 'transient' && tileImage.data) {
            for (let j = 0; j < tileImage.data.length; j++) {
                if (!tileImage.data[j]) {
                    continue;
                }
                const features = tileImage.data[j].features;
                if (!features) {
                    continue;
                }
                for (const p in features) {
                    const feature = features[p] && features[p].feature;
                    if (!feature) {
                        continue;
                    }
                    if (feature.fnTypeProps) {
                        feature.customProps[oldPropsKey] = feature.fnTypeProps;
                    } else {
                        features[p] = null;
                    }
                }
            }
            this.layer.fire('_transientfeature', { tileImage });
        }
        if (tileImage && tileImage.features) {
            tileImage.features = [];
        }
        // 【分片】onTileLoad 在解析阶段二被逐瓦片调用；单瓦片几何构建可能达数百 ms
        // （z17 父级瓦片 icon 几何），超出 per-tile 时间片的不可分割单元。
        // 这里带预算调用，未完成的 plugin 推入续算队列，由 _drainParseQueue 下帧继续。
        // 非解析上下文（features:'id' 惰性 fetch 等直接 onTileLoad 的路径）一次做完。
        const next = this._createOneTile(tileInfo, tileImage, 0, this._parsingTile ? this._getParseTimeBudget() : 0);
        if (next >= 0) {
            (this._tileSliceQueue || (this._tileSliceQueue = [])).push({ tileInfo, tileData: tileImage, next });
        }
    }

    /**
     * 消化瓦片几何构建的续算队列（按 plugin 分片的未完成部分）。
     * 每帧受同一时间预算约束；完成一个瓦片全部 plugin 后才计入内存记账。
     * 返回本帧是否仍有未完成项（调用方据此 setToRedraw 保证收敛）。
     */
    _drainTileSliceQueue(timeStart, timeBudget) {
        const queue = this._tileSliceQueue;
        if (!queue || !queue.length) {
            return false;
        }
        // 本帧预算已被解析耗尽时，仍至少推进一个瓦片的一个 plugin（收敛保证）
        let progressed = 0;
        while (queue.length) {
            const head = queue[0];
            // 瓦片在排队期间被 LRU 淘汰 / 移出视野：tileCache 已无此瓦片，丢弃续算项
            // （继续构建会把几何挂到已释放的 tileCache 上）
            const tid = head.tileInfo && head.tileInfo.id;
            if (!tid || !this.tileCache || !this.tileCache.get(tid)) {
                queue.shift();
                continue;
            }
            if (progressed > 0 && timeBudget > 0 && performance.now() - timeStart >= timeBudget) {
                break;
            }
            const next = this._createOneTile(head.tileInfo, head.tileData, head.next, timeBudget > 0 ? Math.max(1, timeBudget - (performance.now() - timeStart)) : 0);
            progressed++;
            if (next >= 0) {
                head.next = next;
                // 该瓦片本帧未完成：下一帧继续（保持队头，FIFO）
                break;
            }
            queue.shift();
        }
        return queue.length > 0;
    }

    _findTileAltitude(tileImage) {
        const data = tileImage.data;
        let max = -Infinity;
        let min = Infinity;
        for (let i = 0; i < data.length; i++) {
            if (!data[i]) {
                continue;
            }
            const packs = data[i].data;
            if (!packs) {
                continue;
            }
            for (let ii = 0; ii < packs.length; ii++) {
                const pack = packs[ii];
                if (!pack || !pack.properties) {
                    continue;
                }
                const { maxAltitude, minAltitude } = pack.properties;
                if (maxAltitude > max) {
                    max = maxAltitude;
                }
                if (minAltitude < min) {
                    min = minAltitude;
                }
            }
        }
        MINMAX[0] = min === Infinity ? 0 : min;
        MINMAX[1] = max === -Infinity ? 0 : max;
        return MINMAX;
    }

    onTileError(tileImage, tileInfo) {
        this._retirePrevTile(tileInfo);
        super.onTileError(tileImage, tileInfo);
    }

    _retirePrevTile(tileInfo) {
        const { id } = tileInfo;
        if (this._prevTilesInView && this._prevTilesInView[id]) {
            const oldTile = this._prevTilesInView[id];
            this.deleteTile(oldTile);
            delete this._prevTilesInView[id];
        }
    }

    highlight(highlights) {
        if (!this._highlighted) {
            this._highlighted = new Map();
        }
        if (Array.isArray(highlights)) {
            for (let i = 0; i < highlights.length; i++) {
                if (isNil(highlights[i].name) && !isNil(highlights[i].id)) {
                    highlights[i] = extend({}, highlights[i]);
                    highlights[i].name = highlights[i].id;
                }
                this._highlighted.set(highlights[i].name, highlights[i]);
            }
        } else {
            if (isNil(highlights.name) && !isNil(highlights.id)) {
                highlights = extend({}, highlights);
                highlights.name = highlights.id;
            }
            this._highlighted.set(highlights.name, highlights);
        }

        const plugins = this._getFramePlugins();
        plugins.forEach(plugin => {
            plugin.highlight(this._highlighted);
        });
        this._highlightUpdated = true;
    }

    cancelHighlight(names) {
        if (!this._highlighted) {
            return;
        }
        if (Array.isArray(names)) {
            for (let i = 0; i < names.length; i++) {
                this._highlighted.delete(names[i]);
            }
        } else {
            this._highlighted.delete(names);
        }
        const plugins = this._getFramePlugins();
        plugins.forEach(plugin => {
            plugin.highlight(this._highlighted);
        });
        this._highlightUpdated = true;
    }

    cancelAllHighlight() {
        if (!this._highlighted) {
            return;
        }
        delete this._highlighted;
        const plugins = this._getFramePlugins();
        plugins.forEach(plugin => {
            plugin.cancelAllHighlight();
        });
        this._highlightUpdated = true;
    }

    _getLayerOpacity() {
        const layerOpacity = this.layer.options['opacity'];
        return (isNil(layerOpacity) ? 1 : layerOpacity);
    }

    _isRenderingTerrain() {
        return !!this._terrainLayer && this.layer.options['awareOfTerrain'];
    }
}

VectorTileLayerRenderer.include({
    calculateTileMatrix: function () {
        const v0 = new Array(3);
        const v1 = new Array(3);
        const v2 = new Array(3);
        return function (point, z, EXTENT) {
            const glScale = this.getTileGLScale(z);
            const tilePos = point;
            const tileSize = this.layer.getTileSize().width;
            const posMatrix = mat4.identity([]);
            //TODO 计算zScale时，zoom可能和tileInfo.z不同
            mat4.scale(posMatrix, posMatrix, vec3.set(v0, glScale, glScale, this._zScale));
            mat4.translate(posMatrix, posMatrix, vec3.set(v1, tilePos.x, tilePos.y, 0));
            mat4.scale(posMatrix, posMatrix, vec3.set(v2, tileSize / EXTENT, -tileSize / EXTENT, 1));

            return posMatrix;
        };
    }(),

    calculateTerrainTileMatrix: function () {
        const v0 = new Array(3);
        return function (point, z, EXTENT) {
            const posMatrix = mat4.identity([]);
            const halfExtent = EXTENT / 2;
            mat4.scale(posMatrix, posMatrix, vec3.set(v0, 1 / halfExtent, -1 / halfExtent, 0));
            mat4.translate(posMatrix, posMatrix, vec3.set(v0, -halfExtent, -halfExtent, 0));
            return posMatrix;
        };
    }(),

    calculateTileTranslationMatrix: function () {
        // GLTF_Mixin中用到的
        const v0 = new Array(3);
        return function (point, z) {
            const glScale = this.getTileGLScale(z);
            const tilePos = point;
            const posMatrix = mat4.identity([]);
            mat4.translate(posMatrix, posMatrix, vec3.set(v0, tilePos.x * glScale, tilePos.y * glScale, 0));
            return posMatrix;
        };
    }()
});

export default VectorTileLayerRenderer;


function getDefaultSymbol(type) {
    switch (type) {
        case 'native-point':
            return {
                markerFill: '#f00',
                markerSize: 6,
                markerOpacity: 0.5
            };
        case 'native-line':
            return {
                lineColor: '#bbb',
                lineOpacity: 0.5
            };
        case 'fill':
            return {
                polygonFill: '#76a6f0',
                polygonOpacity: 0.8
            };
    }
    return null;
}

export function evaluate(prop, properties, zoom) {
    if (maptalks.Util.isFunction(prop)) {
        if (zoom !== undefined) {
            return prop(zoom, properties);
        } else {
            return prop(null, properties);
        }
    } else {
        return prop;
    }
}

function isWinIntelGPU(gl) {
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugInfo && typeof navigator !== 'undefined') {
        //e.g. ANGLE (Intel(R) HD Graphics 620
        const gpu = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL);
        const win = navigator.platform === 'Win32' || navigator.platform === 'Win64';
        if (gpu && gpu.toLowerCase().indexOf('intel') >= 0 && win) {
            return true;
        }
    }
    return false;
}

function copyTileData(data) {
    let arrays;
    if (Array.isArray(data.data)) {
        arrays = [];
        pushIn(arrays, data.data);
    } else {
        arrays = {};
        extend(arrays, data.data);
    }
    const tileData = extend({}, data);
    tileData.data = arrays;
    return tileData;
}

//z小的排在后面
function sortByLevel(m0, m1) {
    return m1.info.z - m0.info.z;
}

function groupFeatures(features) {
    const group = {};
    for (let i = 0; i < features.length; i++) {
        const layer = features[i].layer || 'default';
        if (!group[layer]) {
            group[layer] = [];
        }
        group[layer].push(features[i]);
    }
    return group;
}


function needRefreshStyle(symbol) {
    if (Array.isArray(symbol)) {
        const symbols = symbol;
        for (let i = 0; i < symbols.length; i++) {
            if (needRefreshStyle(symbols[i])) {
                return true;
            }
        }
    }
    for (const p in symbol) {
        if (isFunctionDefinition(symbol[p]) || FilterUtil.isExpression(symbol[p])) {
            return true;
        }
    }
    return false;
}

// function getTileViewport(tile, terrainTileInfo) {
//     const { extent2d: extent, res, offset: terrainOffset } = terrainTileInfo;
//     const scale = tile.info.res / res;
//     const { info } = tile;
//     const offset = info.offset;
//     const width = info.extent2d.getWidth() * scale;
//     const height = info.extent2d.getHeight() * scale;
//     const xmin = info.extent2d.xmin * scale;
//     const ymax = info.extent2d.ymax * scale;
//     const left = xmin - extent.xmin;
//     const top = extent.ymax - ymax;
//     const dx = terrainOffset[0] - offset[0];
//     const dy = offset[1] - terrainOffset[1];
//     return {
//         x: (left + dx) * 2,
//         y: (extent.getHeight() - (top + dy + height)) * 2,
//         width: width * 2,
//         height: height * 2
//     };
// }

function getTileViewport(tileSize) {
    return {
        x: 0,
        y: 0,
        width: tileSize,
        height: tileSize
    };
}

function findFeatures(layer, image) {
    if (!image.cache) {
        return [];
    }
    const result = [];

    for (const p in image.cache) {
        const data = image.cache[p];
        if (!data.geometry) {
            continue;
        }
        for (let i = 0; i < data.geometry.length; i++) {
            const geometry = data.geometry[i] && data.geometry[i].geometry;
            if (geometry && geometry.properties && geometry.properties.features) {
                const empty = geometry.properties.features.empty;
                delete geometry.properties.features.empty;
                const features = Object.values(geometry.properties.features);
                if (empty !== undefined) {
                    geometry.properties.features.empty = empty;
                }
                wrapVTFeatureGeometryInfo(layer.options.features, image, features);
                maptalks.Util.pushIn(result, features);
                // return features;
            }
        }

    }
    return result;
}

function getTileAbsoluteUrl(tile) {
    return maptalks.Util.getAbsoluteURL(tile.url);
}
