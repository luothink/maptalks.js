import { getWGSLSource } from '../../reshader/gpu/WGSLSources';
import * as maptalks from 'maptalks';
import TerrainWorkerConnection from './TerrainWorkerConnection';
import * as reshader from '../../reshader';
import skinVert from './glsl/terrainSkin.vert';
import skinFrag from './glsl/terrainSkin.frag';
import { getCascadeTileIds, getSkinTileScale, getSkinTileRes, createEmtpyTerrainHeights, EMPTY_TERRAIN_GEO } from './TerrainTileUtil';
import { createMartiniData } from './util/martini';
import { isNil, extend, pushIn, isFunction } from '../util/util';
import TerrainPainter from './TerrainPainter';
import TerrainLitPainter from './TerrainLitPainter';
import MaskRendererMixin from '../mask/MaskRendererMixin';
import LRUPool from './LRUPool';

const { TileLayerRendererable, LayerAbstractRenderer } = maptalks.renderer;

const POINT0 = new maptalks.Point(0, 0);
const POINT1 = new maptalks.Point(0, 0);
const TEMP_EXTENT = new maptalks.PointExtent(0, 0, 0, 0);
const TEMP_POINT = new maptalks.Point(0, 0);

const SKIN_LEVEL_LIMIT = 1;

class TerrainLayerRenderer extends MaskRendererMixin(TileLayerRendererable(LayerAbstractRenderer)) {

    constructor(...args) {
        super(...args);
        this.init();
    }

    isDrawable() {
        return true;
    }

    getTempTileOnLoading(tileInfo, tile) {
        if (tile.image && !tile.image.reset) {
            return tile;
        }
        this._debugTile(tileInfo, 'getTempTileOnLoading');
        const tempTerrain = this._createTerrainFromParent(tileInfo);
        tempTerrain.temp = true;
        if (!tile.image) {
            tile.image = tempTerrain;
        }
        delete tile.image.reset;
        tile.current = true;
        tile.info = tileInfo;
        extend(tile.image, tempTerrain);
        this._createMesh(tile.image, tileInfo);
        return tile;
    }

    _resetTerrainImage(info, image, skinImagesToDel) {
        image.reset = true;
        delete image.data;
        delete image.loadTime;
        delete image.minAltitude;
        // 【§21】refKey 必须与 prepare 时实际登记的一致：prepare 已把 refKey 存在
        // image._skinRefKey 上。旧实现用“当前传入 info.id”计算，temp 池复用时
        // info 已换成新瓦片，旧 refKey 永远删不掉（refs 只增不减的来源之一）。
        const refKey = image._skinRefKey || (info.id + '-temp');

        const skinImages = image.skinImages;
        const layerIds = skinImages && Object.keys(skinImages);
        if (layerIds && layerIds.length) {
            for (let i = 0; i < layerIds.length; i++) {
                const cachedImages = skinImages[layerIds[i]];
                if (!cachedImages) {
                    continue;
                }
                for (let ii = 0; ii < cachedImages.length; ii++) {
                    const cached = cachedImages[ii];
                    if (!cached) {
                        continue;
                    }
                    cached.refs.delete(refKey);
                    if (!cached.refs.size) {
                        skinImagesToDel.push(cached);
                    }
                }
                delete cachedImages.currentSkins;
                delete cachedImages.tileIds;
            }
        }
        delete image.sourceZoom;
        delete image.skinImages;
        delete image._skinRefKey;
        delete image.skinStatus;
        delete image.skinTileIds;
        // 【P0-3a】temp 池复用旧 terrain image 时必须一并清掉渲染态标记：
        // skinHasContent 残留 true 会让 _isSkinReady 快路径把"旧 FBO 内容 + 新地形
        // 几何"错当就绪直接上屏（蒙皮错位）；renderedZoom 残留会封住
        // _renderTerrainMeshSkin 的重合成闸门，旧 FBO 内容永远不被替换。
        // image.skin（FBO 本体）保留复用，首次重合成后 skinHasContent 会被重新置 true。
        if (maptalks.GlobalConfig.terrainSkinRefreshOnTileArrival !== false) {
            delete image.renderedZoom;
            delete image.skinHasContent;
        }
        if (image.debugTexture) {
            // need to rewrite debug text
            image.debugTexture.destroy();
            delete image.debugTexture;
        }
    }

    _createTerrainFromParent(tile, parentTile) {
        parentTile = parentTile || this.findParentTile(tile);
        while (parentTile && parentTile.image && (parentTile.image.sourceZoom === -1 || parentTile.image.originalError)) {
            parentTile = this.findParentTile(parentTile.info);
        }
        // P2-2: 真机 profiling 显示父级回退的主要调用点是 getTempTileOnLoading
        // （每帧为 loading 瓦片重建）与 loadTile（maxAvailableZoom 截断），两者都必须
        // 同步返回 terrainData，无法直接异步化。改为缓存裁剪 + martini 结果：
        // 重复请求 O(1) 命中，消除偶发 10ms+ 尖峰的重放。缓存条目只读
        // （createTerrainMesh 仅取 positions/texcoords/triangles），但必须返回浅拷贝，
        // 因为 _createMesh 会 delete tileImage.mesh，不能污染缓存对象。
        const useCache = maptalks.GlobalConfig.terrainParentMartiniInWorker !== false;
        const cacheKey = useCache ? this._parentTerrainCacheKey(tile, parentTile) : null;
        if (useCache && this._parentTerrainCache && this._parentTerrainCache.has(cacheKey)) {
            const cached = this._parentTerrainCache.get(cacheKey);
            this._parentTerrainCache.delete(cacheKey);
            this._parentTerrainCache.set(cacheKey, cached);
            return Object.assign({}, cached);
        }
        const res = tile.res;
        const error = this.getMap().pointAtResToDistance(1, 1, res);
        const clipped = parentTile && parentTile.image && parentTile.image.data && this._clipParentTerrain(parentTile, tile);
        const heights = clipped && clipped.data;
        const sourceZoom = heights && parentTile.image.sourceZoom !== -1 ? parentTile.info.z : -1;
        if (!heights || heights.width <= 1) {
            // find sibling tile's minAltitude（不缓存：minAltitude 依赖兄弟瓦片动态变化）
            const minAltitude = this._findTileMinAltitude(tile, parentTile);
            return { data: createEmtpyTerrainHeights(minAltitude || 0, 5), minAltitude, mesh: EMPTY_TERRAIN_GEO, sourceZoom };
        }
        const terrainWidth = heights.width;
        const errorScale = this.layer._getErrorScale(tile.z);
        const hasSkirts = this.layer.options['hasSkirts'];
        const mesh = createMartiniData(error * errorScale, heights.data, terrainWidth, hasSkirts);
        const result = { data: heights, mesh, sourceZoom, image: clipped.image };
        if (useCache) {
            this._cacheParentTerrain(cacheKey, result);
        }
        return result;
    }

    //@internal P2-2: 父级回退结果的 LRU 缓存键（瓦片 id + 父级 id + 父级数据版本 + errorScale + hasSkirts）
    _parentTerrainCacheKey(tile, parentTile) {
        const pid = parentTile && parentTile.info && parentTile.info.id;
        const sz = parentTile && parentTile.image && parentTile.image.sourceZoom;
        const sk = this.layer.options['hasSkirts'] ? 1 : 0;
        const es = this.layer._getErrorScale(tile && tile.z);
        return (tile && tile.id) + '|' + (pid || '-') + '|' + (sz === undefined ? '-' : sz) + '|' + es + '|' + sk;
    }

    //@internal P2-2: 缓存上限 16 条（约 20-40MB），超限淘汰最旧条目
    _cacheParentTerrain(key, result) {
        const cache = this._parentTerrainCache || (this._parentTerrainCache = new Map());
        if (cache.has(key)) {
            cache.delete(key);
        }
        cache.set(key, Object.assign({}, result));
        if (cache.size > 16) {
            const oldest = cache.keys().next().value;
            cache.delete(oldest);
        }
    }

    _findTileMinAltitude(tile, parentTile) {
        if (parentTile && parentTile.minAltitude) {
            return parentTile.minAltitude;
        }
        const { idx, idy, z } = tile;
        for (let i = -1; i <= 1; i++) {
            for (let j = -1; j <= 1; j++) {
                if (i === 0 && j === 0) {
                    continue;
                }
                const id = this.layer.getTileId(idx + i, idy + j, z);
                const tileInfoCache = this.layer.tileInfoCache;
                const info = tileInfoCache && tileInfoCache.get(id);
                if (info && info.minAltitude) {
                    return info.minAltitude;
                }
            }
        }
        return 0;
    }

    consumeTile(tileImage, tileInfo) {
        this._debugTile(tileInfo, 'consumeTile');
        if (tileImage.empty && !tileImage.mesh) {
            const parentTile = this.findParentTile(tileInfo);
            if (!parentTile || parentTile.image && parentTile.image.empty) {
                tileImage.mesh = EMPTY_TERRAIN_GEO;
                const minAltitude = this._findTileMinAltitude(tileInfo);
                tileImage.data = createEmtpyTerrainHeights(minAltitude || 0, 5);
                tileImage.minAltitude = minAltitude;
                tileImage.sourceZoom = -1;
            } else if (maptalks.GlobalConfig.terrainParentMartiniInWorker !== false &&
                this.workerConn && this.workerConn.isActive()) {
                // P2-2: 父级回退的 createMartiniData 下沉到 worker，消除主线程同步卡帧。
                // 消费被推迟到 worker 回传 mesh 之后；回调里校验瓦片未被 abort / renderer 未被移除。
                this._createTerrainFromParentAsync(tileInfo, parentTile, (err, result) => {
                    if (err || !result) {
                        return;
                    }
                    // 等待期间瓦片可能已被 retire/abort（不在 tilesLoading/tilesInView/tileCache 中），丢弃结果。
                    const stillWanted = (this.tilesLoading && this.tilesLoading[tileInfo.id]) ||
                        (this.tilesInView && this.tilesInView[tileInfo.id]) ||
                        (this.tileCache && this.tileCache.has(tileInfo.id));
                    if (!stillWanted) {
                        return;
                    }
                    this._createMesh(result, tileInfo);
                    super.consumeTile(result, tileInfo);
                    this._recenterMapOnTerrain(tileInfo);
                });
                return;
            } else {
                tileImage = this._createTerrainFromParent(tileInfo, parentTile);
            }
        }
        this._createMesh(tileImage, tileInfo);
        super.consumeTile(tileImage, tileInfo);
        this._recenterMapOnTerrain(tileInfo);
    }

    // P2-2: 与 _createTerrainFromParent 相同的父级回退逻辑，但 createMartiniData
    // 在 terrain worker 中执行；worker 不可用或失败时回退主线程同步执行。
    _createTerrainFromParentAsync(tile, parentTile, cb) {
        parentTile = parentTile || this.findParentTile(tile);
        while (parentTile && parentTile.image && (parentTile.image.sourceZoom === -1 || parentTile.image.originalError)) {
            parentTile = this.findParentTile(parentTile.info);
        }
        const res = tile.res;
        const error = this.getMap().pointAtResToDistance(1, 1, res);
        const clipped = parentTile && parentTile.image && parentTile.image.data && this._clipParentTerrain(parentTile, tile);
        const heights = clipped && clipped.data;
        const sourceZoom = heights && parentTile.image.sourceZoom !== -1 ? parentTile.info.z : -1;
        if (!heights || heights.width <= 1) {
            const minAltitude = this._findTileMinAltitude(tile, parentTile);
            cb(null, { data: createEmtpyTerrainHeights(minAltitude || 0, 5), minAltitude, mesh: EMPTY_TERRAIN_GEO, sourceZoom });
            return;
        }
        const terrainWidth = heights.width;
        const finalError = error * this.layer._getErrorScale(tile.z);
        const hasSkirts = this.layer.options['hasSkirts'];
        const finish = (mesh) => {
            cb(null, { data: heights, mesh, sourceZoom, image: clipped.image });
        };
        const runInWorker = () => {
            // heights.data.slice() 副本：buffer 以 transferable 发给 worker，主线程原 heights 不受影响
            // （tileImage.data 仍被纹理/高程查询使用，不可 transfer 原数组）。
            const heightsCopy = heights.data.slice();
            this.workerConn.triangulateFromHeights({ heights: heightsCopy, terrainWidth, error: finalError, hasSkirts }, (wErr, resp) => {
                if (wErr || !resp || !resp.mesh) {
                    // worker 失败：回退主线程同步执行
                    const fallbackMesh = createMartiniData(finalError, heights.data, terrainWidth, hasSkirts);
                    this._cacheParentTerrain(this._parentTerrainCacheKey(tile, parentTile),
                        { data: heights, mesh: fallbackMesh, sourceZoom, image: clipped.image });
                    finish(fallbackMesh);
                    return;
                }
                // worker 结果回填 LRU 缓存：后续 getTempTileOnLoading/loadTile 对同一瓦片
                // 可直接命中，不必再在主线程跑 createMartiniData。
                this._cacheParentTerrain(this._parentTerrainCacheKey(tile, parentTile),
                    { data: heights, mesh: resp.mesh, sourceZoom, image: clipped.image });
                finish(resp.mesh);
            });
        };
        if (maptalks.GlobalConfig.terrainParentMartiniInWorker !== false && this.workerConn && this.workerConn.isActive()) {
            runInWorker();
            return;
        }
        const syncMesh = createMartiniData(finalError, heights.data, terrainWidth, hasSkirts);
        this._cacheParentTerrain(this._parentTerrainCacheKey(tile, parentTile),
            { data: heights, mesh: syncMesh, sourceZoom, image: clipped.image });
        finish(syncMesh);
    }

    _createMesh(tileImage, tileInfo) {
        if (tileImage && tileImage.mesh) {
            // console.log(tileImage,tileInfo);
            tileImage.terrainMesh = this._painter.createTerrainMesh(tileInfo, tileImage);
            tileInfo.minAltitude = tileImage.data.min;
            tileInfo.maxAltitude = tileImage.data.max;
            delete tileImage.mesh;
            const tileInfoCache = this.layer.tileInfoCache;
            if (tileInfoCache && tileInfo.parent && !tileImage.empty && !tileImage.temp) {
                const parentNode = tileInfoCache.get(tileInfo.parent);
                if (parentNode) {
                    const { minAltitude, maxAltitude } = tileInfo;
                    if (parentNode.minAltitude === undefined || parentNode.minAltitude > minAltitude) {
                        parentNode.minAltitude = minAltitude;
                    }
                    if (parentNode.maxAltitude === undefined || parentNode.maxAltitude < maxAltitude) {
                        parentNode.maxAltitude = maxAltitude;
                    }
                }
            }
        }
    }

    _recenterMapOnTerrain(tileInfo) {
        const map = this.getMap();
        if (map.updateCenterAltitude && map.centerAltitude === undefined && tileInfo.z === this.getCurrentTileZoom()) {
            const prjCenter = map['_getPrjCenter']();
            const centerPoint = map['_prjToPointAtRes'](prjCenter, tileInfo.res, TEMP_POINT);
            if (tileInfo.extent2d.contains(centerPoint)) {
                map.updateCenterAltitude();
            }
        }
    }

    draw(timestamp, parentContext) {
        this._createPainter();
        this._painter.startFrame(parentContext);
        super.draw(timestamp, parentContext);
        this._endFrame(parentContext);
    }

    drawTile(tileInfo, tileImage) {
        const map = this.getMap();
        if (!tileInfo || !map || !tileImage) {
            return;
        }
        if (!this.drawingCurrentTiles && !this.drawingChildTiles) {
            return;
        }
        this._debugTile(tileInfo, 'drawTile');
        let opacity = this.drawingCurrentTiles ? this.getTileOpacity(tileImage) : 1;
        opacity *= isNil(this.layer.options.opacity) ? 1 : this.layer.options.opacity;
        this._painter.addTerrainImage(tileInfo, tileImage, opacity);
    }

    _drawTiles(tiles, parentTiles, childTiles, placeholders, context, missedTiles, incompleteTiles) {
        const skinImagesToDel = [];
        this._newTerrainTileCounter = 0;
        const skinCount = this.layer.getSkinCount();
        const visitedSkinTiles = new Set();
        // 【§25 蒙皮残影修复】合成结果烘焙在地形瓦片的 skin FBO 纹理里。
        // §24 的 skinOrder 失配自愈只在 _renderTerrainMeshSkin 被调用的
        // "当前级瓦片"上生效；父级/祖先瓦片（z12/z13 等回退瓦片）不进入
        // 合成循环，其 FBO 里仍带着已关闭图层（如管网线）的旧像素。
        // 之后缩放时这些瓦片经父级回退上屏、或经 _getParentTerrainSkinMesh
        // 垫底画进新瓦片 FBO → 管网残影（真机：关管网后 91 个缓存瓦片失配，
        // 多轮缩放后仍有 36~71 个不刷新）。修复：图层集合变化帧一次性把
        // 所有缓存瓦片中失配的 FBO 标记为 stale；本帧强制"整帧全画"
        // （取消节流、对绘制集合统一重合成、强制 clear 旧像素）；此后 stale
        // 瓦片进入绘制集时同样整帧自愈，垫底路径拒绝使用 stale/失配祖先。
        // 设 GlobalConfig.terrainSkinLayerChangeSync === false 回退旧行为。
        let forceFullSkinFrame = false;
        const skinSync = maptalks.GlobalConfig.terrainSkinLayerChangeSync !== false;
        let skinOrder = null;
        if (skinSync) {
            skinOrder = this.layer.getSkinLayers().map(layer => layer.getId()).join(',');
            this._skinOrderThisFrame = skinOrder;
            if (skinOrder !== this._lastSkinOrder) {
                this._lastSkinOrder = skinOrder;
                this._forEachCachedTile(tile => {
                    const image = tile && tile.image;
                    if (image && image.skin && image.skinOrder !== skinOrder) {
                        image._skinOrderStale = true;
                    }
                });
            }
            const drawArrays = [tiles, parentTiles, childTiles, placeholders];
            for (let a = 0; a < drawArrays.length && !forceFullSkinFrame; a++) {
                const arr = drawArrays[a];
                if (!arr || !arr.length) {
                    continue;
                }
                for (let i = 0; i < arr.length; i++) {
                    if (arr[i] && arr[i].image && arr[i].image._skinOrderStale) {
                        forceFullSkinFrame = true;
                        break;
                    }
                }
            }
        } else {
            this._skinOrderThisFrame = null;
        }
        // 【§21 帧级不变量修复】节流判定必须先于 incompleteTiles 分支。
        // 旧代码在节流判断之前无条件对 incompleteTiles 执行 _renderChildTerrainSkin：
        // 缩放节流帧会出现“incomplete 瓦片的蒙皮按当前 zoom 重建、其余瓦片蒙皮
        // 保持上一帧”的半帧重绘——同一个共享 skin texture 被不同 zoom 的内容
        // 交叉合成进不同 terrain tile 的 FBO，产生涂抹/错位白块（真机图1/图2）。
        // 修复：节流帧整帧跳过所有蒙皮重建（含 incompleteTiles），
        // missedTiles 的入列保持不变（temp 地形网格仍每帧生成）。
        // 设 GlobalConfig.terrainSkinFrameInvariant === false 可回退旧行为（A/B 用）。
        const map = this.getMap();
        const throttleOption = this.layer.options['terrainSkinRedrawIntervalOnZooming'];
        let skipSkinRedraw = false;
        if (map && map.isZooming && map.isZooming() && throttleOption !== 0) {
            // 【§23 自适应节流】低帧率（帧耗时 > 固定间隔）下固定节流失效：
            // 每一帧都"到期"→ 节流形同虚设 → 逐帧全量蒙皮 FBO 重合成
            // （真机量化：z17 放大过渡 3.7fps、_renderTerrainMeshSkin 145 次/s）。
            // 自适应依据有二：
            // ① 帧间间隔（上一帧 _drawTiles 到本帧的墙钟时长）：蒙皮合成的
            //    绘制命令异步排队到 GPU，CPU 侧耗时极小（实测全轮仅 5-12ms），
            //    真实瓶颈在 GPU 绘制队列；帧间间隔是 GPU 背压的直接信号。
            //    帧越慢跳过窗口越长，均衡点自动落在 ~50% 占空比，且不劣化
            //    高帧率设备（16ms 帧 → 间隔保持配置值）。
            // ② 全量蒙皮重绘的 CPU 耗时（_lastSkinRedrawCost，EMA 平滑）：
            //    主线程侧兜底（碰撞/绘制准备等同步开销大的场景）。
            // 上限 500ms 保证缩放结束后蒙皮仍由 renderedZoom 机制渐进收敛
            // （Google 式渐进细化）。设 GlobalConfig.terrainSkinAdaptiveThrottle
            // === false 回退固定间隔。
            let interval = throttleOption > 0 ? throttleOption : 100;
            if (maptalks.GlobalConfig.terrainSkinAdaptiveThrottle !== false) {
                const nowTs = performance.now();
                const frameDelta = this._lastSkinDrawTilesTs ? nowTs - this._lastSkinDrawTilesTs : 0;
                this._lastSkinDrawTilesTs = nowTs;
                let adaptive = 0;
                if (frameDelta > interval) {
                    adaptive = Math.min(frameDelta * 1.2, 500);
                }
                if (this._lastSkinRedrawCost > 0) {
                    adaptive = Math.max(adaptive, Math.min(this._lastSkinRedrawCost * 1.5, 500));
                }
                if (adaptive > interval) {
                    interval = adaptive;
                }
            }
            const frameTime = this.getCurrentTimestamp();
            if (!this._lastZoomSkinRedraw || frameTime - this._lastZoomSkinRedraw >= interval) {
                this._lastZoomSkinRedraw = frameTime;
            } else {
                skipSkinRedraw = true;
            }
        } else {
            this._lastZoomSkinRedraw = 0;
        }
        if (forceFullSkinFrame && skipSkinRedraw) {
            // 【§25】集合变化帧强制整帧全画：覆盖 §23 节流判定，否则跳过窗口
            // 会把 §24 的 skinOrder 失配自愈一起跳过，旧管网蒙皮持续显示。
            skipSkinRedraw = false;
            this._lastZoomSkinRedraw = this.getCurrentTimestamp();
        }
        if (incompleteTiles && incompleteTiles.length) {
            pushIn(missedTiles, incompleteTiles.map(t => t.info));
            if (!skipSkinRedraw || maptalks.GlobalConfig.terrainSkinFrameInvariant === false) {
                for (let i = 0; i < skinCount; i++) {
                    this._renderChildTerrainSkin(i, incompleteTiles, visitedSkinTiles, skinImagesToDel);
                }
            }
        }
        //TODO tiles中如果存在empty瓦片，且sourceZoom精度不够的，可以重新切分精度更高的数据
        const tempTiles = this._getTempTilesForMissed(missedTiles, skinImagesToDel);
        pushIn(tiles, tempTiles);
        // this._tempTilesPool.shrink();

        // 集中对每个SkinLayer调用renderTerrainSkin，减少 program 的切换开销
        this._debugTile(tiles, 'drawTiles');
        // 【P0 性能优化·蒙皮重绘节流】VT 蒙皮层（line/fill/extrusion 等 plugin）
        // 的 needToRefreshTerrainTileOnZooming() 默认为 true，导致缩放期间
        // needRefreshTerrainTile 恒为 true：每个地形瓦片的每个 skin 瓦片每帧
        // 全量重绘（clear + plugin paint + updateCollision），N 个蒙皮瓦片 =
        // N 倍主线程绘制与碰撞开销——这是"打开地形后缩放卡顿、瓦片缺块"的主要来源。
        // 节流判定已在方法开头完成（§21：必须先于 incompleteTiles 分支），
        // 节流帧整帧跳过 _prepareChildTerrainSkin + renderTerrainSkin，保持上一帧
        // 的 skinImages / texture / skinStatus / renderedZoom 完全不变，
        // 地形网格仍照常绘制（蒙皮纹理由 GPU 拉伸采样， 缩放中
        // 不重绘瓦片内容的行为一致）。跳过 prepare 是关键：prepare 会创建新的
        // 未初始化 skin texture，若只跳过绘制会采样到空白纹理（白块/色带）。
        // 缩放结束后 isZooming=false 立即恢复逐帧全量重绘，由引擎原有的
        // renderedZoom 机制自动补绘清晰内容。
        // 设 terrainSkinRedrawIntervalOnZooming: 0 可恢复旧的逐帧重绘行为。
        // 【§23 耗时记账】全量帧（未命中节流）测量"子层蒙皮准备 + FBO 重合成"
        // 的真实耗时，写入 _lastSkinRedrawCost 供自适应节流使用。
        // 只在缩放期间记账：空闲帧的蒙皮工作近似为零，若允许空闲帧记账，
        // 会在下一次缩放开始时把自适应间隔拉回固定值（真机实测 0.1ms），
        // 自适应节流失效。EMA 平滑抑制单帧毛刺。
        // 注意 getCurrentTimestamp() 是本帧渲染时间戳（同帧内差值恒 0），
        // 帧内耗时测量必须用 performance.now()。
        const skinRedrawStart = (!skipSkinRedraw && map && map.isZooming && map.isZooming()) ? performance.now() : 0;
        if (!skipSkinRedraw) {
            for (let i = 0; i < skinCount; i++) {
                this._renderChildTerrainSkin(i, tiles, visitedSkinTiles, skinImagesToDel);
            }
        }

        // 【§22 白块修复】帧级扫描：本帧视锥内是否存在 terrainMesh 已就绪但
        // skin FBO 尚无合成内容（!skin || skinHasContent !== true）的地形瓦片。
        // 这类瓦片会被 TerrainPainter.addTerrainImage 跳过（tileImage.skin falsy
        // 或无内容）；若底图同时被 GroupGLLayer 的 terrainOpacity>=1 逻辑完全
        // 跳过，该区域只会露出地图背景（纯白）并随瓦片轮换固化。
        // 帧级判定而非瓦片级例外：要么整帧允许底图绘制，要么整帧跳过，
        // 保持"整帧全画或整帧不画"不变量。GroupGLLayer 读取该标志决定是否
        // 以完整不透明度绘制底图填充空洞（一帧内底图先于地形绘制时用上一帧
        // 的标志，一帧延迟对兜底显示无影响）。
        const fixWhiteBlock = maptalks.GlobalConfig.terrainWhiteBlockFix !== false;
        if (fixWhiteBlock) {
            this._skinIncompleteInFrame = this._hasIncompleteTerrainSkin(tiles, parentTiles, childTiles, placeholders);
        } else {
            this._skinIncompleteInFrame = false;
        }

        // 【§22 CPU 优化 / §23 帧级不变量】缩放节流帧整帧跳过
        // _renderTerrainMeshSkin 的 FBO 重合成：真机量化
        // _renderTerrainMeshSkin ≈22.4 次/帧、≈14.4ms/帧累计
        // （pitch72 激进负载），是缩放期最大主线程热点之一。蒙皮纹理与
        // skinImages / skinStatus / renderedZoom 全部保持上一帧内容，GPU 拉伸
        // 采样继续工作（ 缩放中不重绘瓦片内容的行为一致）。
        // §23：节流帧统一整帧跳过，包括"本帧出现尚未创建 skin FBO 的
        // 新地形瓦片"的情况：
        // §21 真机教训——单瓦片级重绘会让同一共享 skin texture 在不同瓦片
        // 上呈现不同 zoom 内容，产生涂抹/深色多边形撕裂（本轮 A/B 复现）。
        // 新瓦片在无蒙皮期间由 §22 白块兜底（_skinIncompleteInFrame →
        // GroupGLLayer 画底图填充空洞），并在下一个全量帧统一创建并合成
        // （间隔上限 500ms，即至少 2 次/秒）。要么整帧全画或整帧不画，
        // 不做瓦片级例外。
        let skipMeshSkinComposite = false;
        if (skipSkinRedraw && maptalks.GlobalConfig.terrainSkinFBOThrottle !== false) {
            skipMeshSkinComposite = true;
        }
        if (!skipMeshSkinComposite) {
            const composed = new Set();
            const composeTile = tile => {
                if (!tile || !tile.info || !tile.image || !tile.image.terrainMesh) {
                    return;
                }
                const key = tile.info.id;
                if (composed.has(key)) {
                    return;
                }
                composed.add(key);
                this._renderTerrainMeshSkin(tile.info, tile.image);
            };
            for (let i = 0; i < tiles.length; i++) {
                composeTile(tiles[i]);
            }
            // 【§25】父级/子级/占位瓦片中带 stale 标记的旧 FBO 也必须在同一
            // 全量帧内重合成（这些瓦片原本不进入合成循环，是残影的主要来源）。
            // 帧级判定：只要有 stale 瓦片进入绘制集，forceFullSkinFrame 已让
            // 当前级瓦片整帧全画，不做单瓦片级跳过，保持帧级不变量。
            if (skinSync) {
                const extraArrays = [parentTiles, childTiles, placeholders];
                for (let a = 0; a < extraArrays.length; a++) {
                    const arr = extraArrays[a];
                    if (!arr || !arr.length) {
                        continue;
                    }
                    for (let i = 0; i < arr.length; i++) {
                        if (arr[i] && arr[i].image && arr[i].image._skinOrderStale) {
                            composeTile(arr[i]);
                        }
                    }
                }
            }
        }
        if (skinRedrawStart) {
            const cost = performance.now() - skinRedrawStart;
            this._lastSkinRedrawCost = this._lastSkinRedrawCost ?
                this._lastSkinRedrawCost * 0.5 + cost * 0.5 : cost;
        }

        for (let i = 0; i < skinImagesToDel.length; i++) {
            if (skinImagesToDel[i]) {
                if (skinImagesToDel[i].texture && !skinImagesToDel[i].refs.size) {
                    this._skinImageCache.delete(skinImagesToDel[i].tile.id);
                    this._deleteSkinImage(skinImagesToDel[i]);
                }
            }
        }

        this._clearCachdeSkinImages();
        return super._drawTiles(...arguments);
    }

    /**
     * 【§22 白块修复】帧级扫描当前帧所有可能被绘制的地形瓦片，判断是否存在
     * terrainMesh 已创建但 skin FBO 尚无合成内容的瓦片。扫描范围与
     * _drawTiles / drawTile 的实际绘制集合对齐：当前瓦片、父级、子级、
     * 占位瓦片、tilesInView 与 temp 瓦片池。
     */
    _hasIncompleteTerrainSkin(tiles, parentTiles, childTiles, placeholders) {
        const check = tile => {
            const image = tile && tile.image;
            // 只有真正会被 TerrainPainter 绘制的瓦片（terrainMesh 存在）才算数：
            // 尚无 terrainMesh 的瓦片本就不会进入渲染集，不会产生白块。
            return !!(image && image.terrainMesh && (!image.skin || image.skinHasContent !== true));
        };
        const tileArrays = [tiles, parentTiles, childTiles, placeholders];
        for (let a = 0; a < tileArrays.length; a++) {
            const arr = tileArrays[a];
            if (!arr || !arr.length) {
                continue;
            }
            for (let i = 0; i < arr.length; i++) {
                if (check(arr[i])) {
                    return true;
                }
            }
        }
        const tilesInView = this.tilesInView;
        if (tilesInView) {
            for (const p in tilesInView) {
                if (check(tilesInView[p])) {
                    return true;
                }
            }
        }
        if (this._tempTilesPool) {
            for (const tile of this._tempTilesPool.data.values()) {
                if (check(tile)) {
                    return true;
                }
            }
        }
        return false;
    }

    _getTempTilesForMissed(missedTiles, skinImagesToDel) {
        const tempTiles = [];
        let pool = this._tempTilesPool;
        if (!pool) {
            pool = this._tempTilesPool = new LRUPool(this.layer.options['tempTileCacheSize'], tile => {
                const { info, image } = tile;
                this._deleteTerrainImage(info, image);
            });
        }
        pool.resetCurrent(false);

        for (let i = 0; i < missedTiles.length; i++) {
            const tileInfo = missedTiles[i];
            this._debugTile(tileInfo, 'getTempTilesForMissed');
            let tile;
            if (pool.has(tileInfo.id)) {
                tile = pool.getAndRemove(tileInfo.id);
            } else {
                tile = pool.pop();
                if (!tile) {
                    tile = { info: tileInfo };
                } else if (tile.image) {
                    this._resetTerrainImage(tile.info, tile.image, skinImagesToDel);
                    tile.image.temp = true;
                }
            }
            tile.current = true;
            pool.add(tileInfo.id, tile);
            tempTiles.push(tile);
        }

        for (let i = 0; i < missedTiles.length; i++) {
            this.getTempTileOnLoading(missedTiles[i], tempTiles[i]);
        }
        return tempTiles;
    }

    _forEachCachedTile(fn) {
        for (const tile of this.tileCache.data.values()) {
            fn(tile);
        }

        for (const p in this.tilesInView) {
            const tile = this.tilesInView[p];
            fn(tile);
        }

        if (this._tempTilesPool) {
            for (const tile of this._tempTilesPool.data.values()) {
                fn(tile);
            }
        }
    }

    _clearCachdeSkinImages() {
        if (!this._skinImageCache) {
            return;
        }
        // 每秒对skinImageCache做一次统一的排查回收，将没人引用的图片删除掉
        // 虽然流程中尽量做了删除，但skinImageCache中仍会出现没人引用的冗余image对象
        // 因为排查困难，且未来的逻辑修改可能会带来新的内存泄露，采用该机制至少能彻底防止skinImageCache中的
        // 【§21 refs 泄漏修复】refKey = terrainTileInfo.id(+ '-temp')，随缩放与
        // temp 瓦片轮换不断变化。旧实现只在蒙皮瓦片离开 currentSkins 时删除
        // “当前” refKey，且 _resetTerrainImage 用“新”瓦片 id 计算 refKey（应为
        // 旧 id），tilesInView 覆盖等非正式退役路径也不删 —— refs 只增不减：
        // _drawTiles 的 `refs.size` 判断永不触发删除，_skinImageCache 与其中
        // cached.tile 强引用的 skin 瓦片持续增长（真机实测 27s 内 cache
        // 341→483、refsSum 733→801、堆 +273MB ≈ +10MB/s）。
        // 修复：sweep 时收集所有仍存活地形瓦片的 refKey 集合，将 refs 中不在
        // 集合内的 key 全部裁剪；条目不再被任何 currentSkins 引用即整个删除
        // （移除旧实现的 `!currentImages.size` 早退，无当前瓦片时也应清空缓存）。
        const currentTimestamp = this.getCurrentTimestamp();
        if (this._clearSkinImageTimestamp && currentTimestamp - this._clearSkinImageTimestamp < 1000) {
            return;
        }
        const currentImages = new Set();
        const validRefKeys = new Set();
        this._forEachCachedTile(tile => {
            if (tile.info && tile.info.id && tile.image) {
                validRefKeys.add(tile.image.temp ? tile.info.id + '-temp' : tile.info.id);
            }
            this._collectSkinImages(tile, currentImages);
        });

        // 【§21.2 保留旧早退·关键】currentImages 为空 = skin 调度暂时失效
        // （负载后 pitch/zoom 状态下 skin 层 tilesInView 可为 0，prepare 每帧
        // miss、currentSkins 清空）。此时绝不能清洗缓存：一旦把 _skinImageCache
        // 全删并连带 removeTileCache 清空蒙皮层（如 VT）瓦片缓存，prepare 将
        // 永远 miss → 每帧重新入队加载 → worker 反复解析回传 → 堆以 ~20MB/s
        // 无限暴涨（真机复现：静置 30s +680MB，页面最终 OOM）。
        // 旧实现的该早退正是防住这条死循环的关键，必须保留。
        if (!currentImages.size) {
            return;
        }

        this._skinImageCache.forEach((cached, id) => {
            if (!currentImages.has(id)) {
                this._deleteSkinImage(cached);
                this._skinImageCache.delete(id);
                return;
            }
            if (maptalks.GlobalConfig.terrainSkinFrameInvariant !== false && cached && cached.refs && cached.refs.size) {
                for (const refKey of cached.refs) {
                    if (!validRefKeys.has(refKey)) {
                        cached.refs.delete(refKey);
                    }
                }
            }
        });
        this._clearSkinImageTimestamp = currentTimestamp;
    }

    _collectSkinImages(tile, currentImages) {
        const skinImages = tile.image && tile.image.skinImages;
        const layerIds = skinImages && Object.keys(skinImages);
        if (!layerIds || !layerIds.length) {
            return;
        }
        for (let i = 0; i < layerIds.length; i++) {
            // 【§24 业务裁剪】隐藏/关闭图层的蒙皮资源不再计入存活集合：
            // sweep 时其 skin 瓦片纹理被释放（_deleteSkinImage），显隐切换后
            // 隐藏层零资源驻留；重新开启时由 _prepareChildTerrainSkin 重建。
            const skinLayer = this.layer.getSkinLayerById(layerIds[i]);
            if (!skinLayer || !skinLayer.isVisible()) {
                continue;
            }
            const currentSkins = skinImages[layerIds[i]] && skinImages[layerIds[i]].currentSkins;
            if (currentSkins) {
                for (const tileId of currentSkins) {
                    currentImages.add(tileId);
                }
            }
        }

    }

    _renderChildTerrainSkin(skinIndex, terrainTiles, visitedSkinTiles, skinImagesToDel) {
        const skinLayer = this.layer.getSkinLayer(skinIndex);
        // 【§23】隐藏的 skin 层（如未激活的底图分组、关闭的管网 VT 层）不参与
        // 蒙皮合成：否则每个地形瓦片都会为隐藏层拉瓦片、画蒙皮、合成 FBO，
        // 内存按 skin 层数线性放大（本平台 11 个子图层 9 个隐藏），负载下
        // 数分钟即 OOM；隐藏层的旧蒙皮还会被错误合成进地形画面。
        // Hidden skin layers (inactive basemap groups, disabled GW VT layers)
        // must not participate in skin preparation/composition: otherwise every
        // terrain tile downloads and paints skins for invisible layers, memory
        // scales linearly with registered skin layers and leads to OOM.
        if (!skinLayer || !skinLayer.isVisible()) {
            return;
        }
        const renderer = skinLayer.getRenderer();
        if (!renderer) {
            return;
        }
        const id = skinLayer.getId();
        const layerSkinImages = [];
        for (let i = 0; i < terrainTiles.length; i++) {
            const { info, image } = terrainTiles[i];
            // incompleteTiles may carry a null image (terrain data still loading)
            if (!image) {
                continue;
            }
            this._prepareMask(info, image);
            this._debugTile(info, 'renderChildTerrainSkin');
            if (this._prepareChildTerrainSkin(id, info, image, skinImagesToDel)) {
                const skinImages = image.skinImages[id];
                for (let j = 0; j < skinImages.length; j++) {
                    const tileId = skinImages[j].tile.info.id;

                    // 检查是否存在重复的瓦片，重复的瓦片只需要绘制一次
                    if (!visitedSkinTiles.has(tileId)) {
                        skinImages[j].terrainMaskFBO = image.mask;
                        layerSkinImages.push(skinImages[j]);
                        visitedSkinTiles.add(tileId);
                    }
                }
            }
        }
        // render terrain skin of skin layer
        // 全部瓦片命中缓存（无变化）时不再进入 VT 渲染器，避免空遍历
        if (layerSkinImages.length) {
            renderer.renderTerrainSkin(this.device, this.layer, layerSkinImages);
        }
    }

    _prepareMask(terrainTileInfo, tileImage) {
        if (!tileImage) {
            return;
        }
        if (!tileImage.mask) {
            tileImage.mask = this._createTerrainMaskTexture(terrainTileInfo, tileImage);
            tileImage.mask.id = terrainTileInfo.id;
        }
    }

    _clearMask(maskFBO) {
        const options = {
            color: [1, 1, 1, 1],
            depth: 0,
            stencil: 0,
            framebuffer: maskFBO
        };
        this.device.clear(options);
    }

    _prepareChildTerrainSkin(skinLayerId, terrainTileInfo, terrainTileImage, skinImagesToDel) {
        const map = this.getMap();
        delete terrainTileImage.path;
        if (!terrainTileInfo || !map || !terrainTileImage) {
            return false;
        }
        const mesh = terrainTileImage.terrainMesh;
        if (!mesh) {
            return false;
        }
        // 【§23】skin 层可能在列表刷新后被移除（stale skin 缓存仍持有其 id），
        // 或已隐藏：此处必须容错，避免 skinLayer undefined 直接抛 TypeError
        // 打断整帧蒙皮管线（_prepareChildTerrainSkin 抛异常 = 整帧全不画）。
        const skinLayer = this.layer.getSkinLayerById(skinLayerId);
        if (!skinLayer || !skinLayer.isVisible()) {
            return false;
        }
        const renderer = skinLayer.getRenderer();
        if (!renderer) {
            return false;
        }
        if (!terrainTileImage.skinImages) {
            // if (map.isInteracting()) {
            //     const limit = this.layer.options['newTerrainTileRenderLimitPerFrameOnInteracting'];
            //     if (limit > 0 && this._newTerrainTileCounter > limit) {
            //         return false;
            //     }
            // }
            terrainTileImage.skinImages = {};
        }
        if (!terrainTileImage.skinStatus) {
            terrainTileImage.skinStatus = {};
        }
        if (!terrainTileImage.skinTileIds) {
            terrainTileImage.skinTileIds = {};
        }
        const isInDebug = this.layer.options['debug'];

        const isAnimating = renderer.isAnimating && renderer.isAnimating();

        let isSameVersion = true;
        const skinImages = terrainTileImage.skinImages[skinLayerId] || [];
        for (let i = 0; i < skinImages.length; i++) {
            if (skinImages[i].version !== renderer.version) {
                isSameVersion = false;
                terrainTileImage.skinStatus[skinLayerId] = 0;
                break;
            }
        }
        const status = terrainTileImage.skinStatus[skinLayerId];

        const isLayerAskToRefresh = renderer.needToRefreshTerrainTileOnZooming && renderer.needToRefreshTerrainTileOnZooming();
        const needRefreshTerrainTile = isAnimating || isLayerAskToRefresh && terrainTileImage.renderedZoom !== map.getZoom();
        if (!isInDebug && status && !needRefreshTerrainTile) {
            return false;
        }

        const { x, y, z, res, offset } = terrainTileInfo;
        let nw = terrainTileInfo.nw;
        if (!nw) {
            nw = terrainTileInfo.nw = this.getMap().pointAtResToCoord(terrainTileInfo.extent2d.getMin(POINT0), terrainTileInfo.res);
        }
        const tileSize = this.layer.getTileSize().width;
        // const zoom = this.getCurrentTileZoom();
        let { res: myRes, zoom } = getSkinTileRes(skinLayer, z, res);

        const myTileSize = skinLayer.getTileSize().width;

        let scale = getSkinTileScale(myRes, myTileSize, res, tileSize);

        const mapZoom = map.getZoom();
        let skinTileIds = terrainTileImage.skinTileIds[skinLayerId];
        if (skinTileIds && skinTileIds._mapZoom !== mapZoom) {
            // 【P0-3a】zoom 变化后使缓存的蒙皮瓦片编号失效：skinTileIds 一旦生成就被
            // 冻结复用，若蒙皮层的分辨率/配置随 zoom 漂移，会一直用旧 zoom 算出的
            // 瓦片编号合成蒙皮（父级占位久久不换新）。zoom 未变时命中缓存，零开销。
            skinTileIds = terrainTileImage.skinTileIds[skinLayerId] = null;
        }
        if (!skinTileIds) {
            const terrainTileScaleY = this.layer['_getTileConfig']().tileSystem.scale.y;
            const maxAvailableZoom = skinLayer.options.maxAvailableZoom;
            if (!isNil(maxAvailableZoom) && maxAvailableZoom >= 0 && zoom > maxAvailableZoom) {
                scale *= Math.pow(2, maxAvailableZoom - zoom);
                zoom = maxAvailableZoom;
            }
            skinTileIds = terrainTileImage.skinTileIds[skinLayerId] = getCascadeTileIds(skinLayer, x, y, zoom, nw, offset, terrainTileScaleY, scale, SKIN_LEVEL_LIMIT);
            skinTileIds._mapZoom = mapZoom;
        }
        const level0 = skinTileIds['0'];
        let complete = true;
        const tiles = [];
        for (let i = 0; i < level0.length; i++) {
            const cachedTile = renderer.getCachedTile(level0[i], false);
            // loadTime === 0 表示该瓦片来自 onTileError（加载失败）。
            //errored 瓦片不可渲染（isRenderable 不含 errored），
            // 不能作为蒙皮合成来源，否则会向 skin FBO 混入一块空白/失真区域，
            // 必须回退到父级已加载瓦片。
            // loadTime === 0 marks a tile cached by onTileError.
            // (errored tiles are not renderable), an errored tile must not be
            // composited as skin; fall back to the closest loaded parent tile.
            const isErroredTile = !!(cachedTile && cachedTile.image && cachedTile.image.loadTime === 0);
            if (!cachedTile || isErroredTile) {
                complete = false;
                const skinTile = level0[i];
                // 栅格蒙皮按需加载缺失瓦片；drawTileOnTerrain 图层（如 VectorTile）
                // 需要完整瓦片上下文，仍由其 getTiles/getSkinTiles 调度，不能直接调用
                // 栅格式 loadTile，否则会因缺少 extent2d 等字段中断整帧渲染。
                // 加载失败的瓦片只回退到父级蒙皮，不做逐帧重试，
                // 避免 60fps 高频打请求（errored 瓦片按需重载，不无限轮询）。
                if (!renderer.drawTileOnTerrain && !isErroredTile) {
                    const tilesLoading = renderer.tilesLoading;
                    if ((!tilesLoading || !tilesLoading[skinTile.id]) && !renderer._tileQueueIds.has(skinTile.id)) {
                        const res = skinLayer.getSpatialReference().getResolution(skinTile.z);
                        const tileInfo = skinLayer.createTileNode(
                            skinTile.x, skinTile.y, skinTile.z, skinTile.x, skinTile.y, res, 0, null, null, skinTile.id
                        );
                        tileInfo.offset = skinTile.offset;
                        tileInfo.skinY = skinTile.skinY;
                        renderer.loadTileQueue([tileInfo]);
                    }
                }
                // 【P0-4】findParentTile 记忆化：非金字塔模式下每次调用要沿
                // zoomDiff（可达 14 级）逐级 getResolution + getTileIndex，
                // 真机实测 ~9s 工作负载 27 万次 / 1.8s。命中 memo 时改用
                // _getReusableBackgroundTile（LRUCache.get + tilesInView +
                // snapshot，O(1)、无 abort 副作用）重验父级仍可用；父级被
                // 驱逐或负缓存过期时才回退完整查找。负缓存 TTL 500ms，
                // 避免视口内持续无父级的瓦片每帧走长链。
                const nowT = Date.now();
                if (maptalks.GlobalConfig.terrainSkinChurnFix === false) {
                    // 【P0-4 回退开关】关闭时恢复旧行为（逐帧 findParentTile 长链）
                    const parentTile = renderer.findParentTile(skinTile);
                    if (parentTile) {
                        tiles.push(parentTile);
                    }
                    continue;
                }
                let parentMemo = renderer._skinParentMemo;
                if (!parentMemo) {
                    parentMemo = renderer._skinParentMemo = new Map();
                } else if (parentMemo.size > 2048) {
                    parentMemo.clear();
                }
                const memo = parentMemo.get(skinTile.id);
                let parentTile = null;
                if (memo && memo.tileId) {
                    parentTile = renderer._getReusableBackgroundTile(memo.tileId) || null;
                } else if (memo && nowT - memo.time < 500) {
                    // 负缓存命中：近期查找过且无可用父级，跳过长链查找
                    continue;
                } else if (memo) {
                    parentMemo.delete(skinTile.id);
                }
                if (!parentTile) {
                    parentTile = renderer.findParentTile(skinTile);
                }
                if (parentTile) {
                    // tileCache 的键即 tileInfo.id（见 TileLayerRendererable
                    // 的 tileCache.add），memo 存同一 id 供下次 O(1) 重验
                    parentMemo.set(skinTile.id, { tileId: (parentTile.info && parentTile.info.id) || parentTile.id, time: nowT });
                    tiles.push(parentTile);
                } else {
                    parentMemo.set(skinTile.id, { tileId: null, time: nowT });
                }
                continue;
            }
            tiles.push(cachedTile);
        }

        skinImages.currentSkins = skinImages.currentSkins || new Set();
        // 【性能】先用无分配循环判定是否存在"已退役"（tile 已释放）的 skinImage，
        // 真正的 prevSkins Set 延后到通过"无变化"快速返回判定之后才构建。
        // 原实现在每次调用（每帧、每个 terrain tile、每个 skin 图层）都会分配一个
        // prevSkins Set，即便随后立刻 return false。
        // Compute the "retired" flag with an allocation-free loop first; the prevSkins
        // Set is only built after the unchanged-set fast-return guard below, avoiding a
        // per-frame / per-tile / per-skin-layer Set allocation on the common no-op path.
        let skinImageRetired = false;
        for (let i = 0; i < skinImages.length; i++) {
            if (!skinImages[i].tile) {
                skinImageRetired = true;
                break;
            }
        }
        if (!tiles.length) {
            skinImages.currentSkins.clear();
            terrainTileImage.skinImages[skinLayerId] = [];
            // this._clearPrevSkinImages(terrainTileInfo, terrainTileImage, prevSkins, null, skinImagesToDel);
            return false;

        }

        // 【性能】手工拼接 id 字符串，避免 tiles.map(...).join() 每帧产生一个中间数组。
        // Build the ids string manually to avoid the intermediate array that
        // tiles.map(...).join() allocates on every call.
        let ids = tiles[0].info.id;
        for (let i = 1; i < tiles.length; i++) {
            ids += ',' + tiles[i].info.id;
        }
        if (isSameVersion && !isInDebug && !needRefreshTerrainTile && !skinImageRetired && skinImages.tileIds === ids) {
            return false;
        }
        skinImages.tileIds = ids;
        // 仅在确实需要重建时，才统计上一批 skin tile id。
        // Only collect the previous skin-tile ids when a rebuild is actually needed.
        const prevSkins = new Set();
        for (let i = 0; i < skinImages.length; i++) {
            if (skinImages[i].tile) {
                prevSkins.add(skinImages[i].tile.info.id);
            }
        }
        let updated = false;
        // if (skinImages.length < tiles.length) {
        skinImages.currentSkins.clear();
        skinImages.length = 0;
        const currentSkins = skinImages.currentSkins;
        let refKey = terrainTileInfo.id;
        if (terrainTileImage.temp) {
            refKey += '-temp';
        }
        // 【§21】把本次实际登记到 cached.refs 的 refKey 存在 image 上，
        // _resetTerrainImage / _deleteTerrainImage 删除时读同一个值，
        // 避免旧实现用“当前传入 info.id”重算导致 temp 池复用时删错 key。
        terrainTileImage._skinRefKey = refKey;

        // 为每个 skin tile 创建一个 skin texture
        // 当 skin tile 范围比 terrain tile 更大时，每个 skin tile 只需绘制一次
        for (let i = 0; i < tiles.length; i++) {
            const tileId = tiles[i].info.id;
            currentSkins.add(tileId);
            let cached = this._getCachedSkinImage(tileId);
            if (!cached || !isValidSkinImage(cached)) {
                cached = {
                    layer: skinLayer,
                    refs: new Set(),
                    texture: renderer.createTerrainTexture(this.device)
                };
                this._saveCachedSkinImage(tileId, cached);
            }
            cached.tile = extend({}, tiles[i]),
            cached.refs.add(refKey);
            cached.version = renderer.version;
            skinImages.push(cached);
            updated = true;
        }

        this._clearPrevSkinImages(terrainTileInfo, terrainTileImage, prevSkins, currentSkins, skinImagesToDel);

        // }
        // 【P0-3a 回退开关】terrainSkinRefreshOnTileArrival: 默认 true（新行为），
        // 置 false 可回到"新蒙皮瓦片到位也不重合成"的旧行为，用于真机 A/B 对比。
        const skinRefreshOnTileArrival = maptalks.GlobalConfig.terrainSkinRefreshOnTileArrival !== false;
        if (updated) {
            this._newTerrainTileCounter++;
            // 【P0-3a·核心修复】本次是真正的蒙皮重建（蒙皮瓦片集合/版本发生变化）。
            // 根因：此前新蒙皮瓦片到位后仅更新了 skinImages，而
            // _renderTerrainMeshSkin 的 _needRefreshTerrainSkins(renderedZoom) 闸门
            // 在 renderedZoom === 当前 zoom 时直接 return 跳过，导致刚合成的
            // "父级回退拉伸占位"永远留在 FBO 里，新瓦片到位也不重合成——
            // 这就是缩放跳级后地形蒙皮长时间模糊、不清晰的根因。
            // 删除 renderedZoom 让重合成闸门在本帧立即打开，把新到手的清晰
            // 蒙皮瓦片合成进 FBO；合成完成后 renderedZoom 会在
            // _renderTerrainMeshSkin 末尾按当前 zoom 自动恢复，不会死循环。
            // needRefreshTerrainTile 为 true（缩放中/动画）时 renderedZoom 与当前
            // zoom 本就不相等，闸门已放行，无需删除。
            if (skinRefreshOnTileArrival && !needRefreshTerrainTile) {
                delete terrainTileImage.renderedZoom;
            }
        }
        terrainTileImage.skinImages[skinLayerId] = skinImages;

        skinLayer.fire('renderterrainskin', { tile: terrainTileInfo, skinTiles: tiles });
        if (complete) {
            terrainTileImage.skinStatus[skinLayerId] = 1;
        } else if (maptalks.GlobalConfig.terrainSkinRefreshOnTileArrival !== false) {
            // 【P0-3a】合成不完整（仍有蒙皮瓦片缺失/加载失败，靠父级回退垫底）时
            // 显式置 0，让 skinStatus 与实际状态一致：否则 status 可能残留上一次
            // complete 合成留下的 1，后续帧会被上方 `status && !needRefreshTerrainTile`
            // 早退闸门拦住，真正的新蒙皮瓦片到位后永远无法触发重建。
            // 置 0 与旧实现中的 undefined 一样为 falsy，不影响任何就绪判断。
            terrainTileImage.skinStatus[skinLayerId] = 0;
            // save some memory
            // if (!needRefresh) {
            //     terrainTileImage.skinTileIds = [];
            //     terrainTileImage.skinImages[skinIndex] = null;
            // }
        }
        return true;
    }

    _clearPrevSkinImages(terrainTileInfo, tileImage, prevSkins, currentSkins, skinImagesToDel) {
        if (!prevSkins.size) {
            return;
        }
        let refKey = terrainTileInfo.id;
        if (tileImage.temp) {
            refKey += '-temp';
        }
        for (const tileId of prevSkins) {
            if (!currentSkins || !currentSkins.has(tileId)) {
                const cached = this._getCachedSkinImage(tileId);
                this._deleteCachedSkinImage(cached, refKey, skinImagesToDel);
            }
        }
    }

    _getCachedSkinImage(id) {
        if (!this._skinImageCache) {
            this._skinImageCache = new Map();
        }
        return this._skinImageCache.get(id);
    }

    _saveCachedSkinImage(id, cached) {
        if (!this._skinImageCache) {
            this._skinImageCache = new Map();
        }
        // 【§22 skinCache 软上限】terrainSkinCacheMaxEntries > 0 时作为极端
        // 场景的保险丝：超出上限按插入序（Map 顺序 = 最旧优先）清理无引用
        // 条目；全被引用则暂时超限，不强行删除（引用清理由 §21 sweep 负责）。
        // 默认 0 = 关闭：§21 修复后真机量化该缓存收敛且 stale=0，无需常规限制。
        const maxEntries = maptalks.GlobalConfig.terrainSkinCacheMaxEntries;
        if (maxEntries > 0 && this._skinImageCache.size >= maxEntries && !this._skinImageCache.has(id)) {
            for (const [cacheId, entry] of this._skinImageCache) {
                if (this._skinImageCache.size < maxEntries) {
                    break;
                }
                if (entry && entry.refs && entry.refs.size) {
                    continue;
                }
                this._deleteSkinImage(entry);
                this._skinImageCache.delete(cacheId);
            }
        }
        this._skinImageCache.set(id, cached);
    }


    _renderTerrainMeshSkin(terrainTileInfo, terrainTileImage) {
        // render a terrain tile's skin
        const map = this.getMap();
        if (!terrainTileInfo || !map || !terrainTileImage) {
            return;
        }
        this._debugTile(terrainTileInfo, '_renderTerrainMeshSkin');
        // if (!skinImages) {
        //     return;
        // }
        const stale = terrainTileImage._skinOrderStale === true;
        const isSkinReady = this._isSkinReady(terrainTileImage);
        if (!isSkinReady) {
            delete terrainTileImage.renderedZoom;
        }
        let needRefreshSkins = this._needRefreshTerrainSkins(terrainTileImage.renderedZoom);
        if (stale) {
            // 【§25】强制重合成：即使 renderedZoom 仍等于当前 zoom（idle 显隐
            // 切换），也必须擦掉 FBO 里烘焙的旧图层组合像素。
            needRefreshSkins = true;
        }
        if (!needRefreshSkins) {
            // 【§24 业务裁剪】skin 层集合变化（图层显隐/业务开关）后，
            // 已合成瓦片的 skinOrder 与当前可见集合不一致 → 必须重合成，
            // 否则 idle 下（renderedZoom===zoom 且 skinHasContent 快路径）
            // 地形蒙皮永远停留在旧图层组合的画面（旧底图影像残留、已关闭
            // 的管网层仍显示在地形上）。同一帧内所有失配瓦片全部重合成，
            // 保持"整帧全画或整帧不画"不变量；重合成后 skinOrder 更新为
            // 新集合，条件自恢复稳定。
            const skinLayers = this.layer.getSkinLayers();
            const skinOrder = skinLayers.map(layer => layer.getId()).join(',');
            if (terrainTileImage.skin && terrainTileImage.skinOrder !== skinOrder) {
                needRefreshSkins = true;
            }
        }
        if (!needRefreshSkins) {
            return;
        }
        if (stale) {
            // 【§25】先置无内容：旧 FBO 即将被强制 clear；只有本帧确有
            // 可见层蒙皮瓦片合成成功才重新置 true，避免旧像素上屏。
            terrainTileImage.skinHasContent = false;
        }
        const skinCreated = !terrainTileImage.skin;
        if (skinCreated) {
            terrainTileImage.skin = this._createTerrainSkinTexture();
            this._prepareMask(terrainTileInfo, terrainTileImage);
            // 新建的 skin FBO 没有任何合成内容；在第一次成功合成蒙皮瓦片之前，
            // TerrainPainter 会跳过该地形瓦片（无数据瓦片不进渲染集），
            // 避免采样空白/白色 FBO 在影像上输出一块纯白矩形。
            terrainTileImage.skinHasContent = false;
        }
        // 【§24】无条件记录本次合成使用的 skin 层集合（skinOrder），
        // 与 _renderTerrainMeshSkin 入口的失配检测配对自愈：即使本瓦片
        // 尚无 skinImages（蒙皮层尚未 prepare），也必须把 skinOrder 更新为
        // 当前集合，否则失配条件恒真 → 每帧空重合成死循环。
        terrainTileImage.skinOrder = this.layer.getSkinLayers().map(layer => layer.getId()).join(',');
        // 【§25】本次整帧重合成已擦除旧集合内容，清除 stale 标记；
        // 缓存中尚未进入绘制集的瓦片保持标记，待其被绘制/垫底时自愈或拒绝。
        delete terrainTileImage._skinOrderStale;

        this._initSkinShader();
        const enableDebug = this.layer.options.debug;
        const meshes = [];
        const debugMeshes = enableDebug && [];

        const tileSize = this.layer.getTileSize().width;
        const skinImages = terrainTileImage.skinImages;
        const skinScale = terrainTileImage.skin.width / tileSize;
        if (skinImages) {
            const isWebGPU = !!this.device.wgpu;
            const skinLayers = this.layer.getSkinLayers();
            for (let i = 0; i < skinLayers.length; i++) {
                const id = skinLayers[i].getId();
                // 【§23】隐藏层的残留蒙皮不参与合成（切底图后旧底图蒙皮
                // 按注册顺序叠加在新底图之上，表现为"地形画面是旧影像"）。
                if (!skinLayers[i].isVisible()) {
                    continue;
                }
                const layerSkinImages = skinImages[id];
                if (!layerSkinImages || !layerSkinImages.length) {
                    continue;
                }
                for (let ii = 0; ii < layerSkinImages.length; ii++) {
                    const { tile, texture, layer } = layerSkinImages[ii];
                    // Skip skin tiles whose texture has not been uploaded yet;
                    // compositing an uninitialized texture paints solid white
                    // rectangles over the terrain while tiles are loading.
                    if (layerSkinImages[ii].textureReady === false) {
                        continue;
                    }
                    const hasOffset = (tile.info.offset[0] || tile.info.offset[1]);
                    if (hasOffset && terrainTileInfo.skinTileIds) {
                        const skinTileIds = terrainTileInfo.skinTileIds[layer.getId()];
                        // 【§23】skinTileIds 与 skinImages 可能异步失同步
                        // （_clearStaleSkins 只清其一、或该层蒙皮尚未 prepare），
                        // undefined 直接取 .length 会打断整帧合成。
                        if (skinTileIds) {
                            for (let j = 0; j < skinTileIds.length; j++) {
                                if (tile.info.x === skinTileIds[j].x && tile.info.y === skinTileIds[j].y) {
                                    tile.info.offset = skinTileIds[j].offset;
                                    break;
                                }
                            }
                        }

                    }

                    const mesh = layerSkinImages[ii].skinMesh || new reshader.Mesh(this._skinGeometry);

                    // 如果不是FBO，WebGPU 上的 texture 本身需要上下翻转，位置也需要上下调整
                    const isFBO = checkIfFBO(texture);
                    const skinTileSize = skinLayers[i].getTileSize().width;
                    const skinDim = computeSkinDimension(terrainTileInfo, tile, skinTileSize, tileSize, isFBO, isWebGPU);
                    if (!isFBO) {
                        mesh.setUniform('flipY', 1);
                    } else {
                        mesh.setUniform('flipY', 0);
                    }

                    mesh.setUniform('skinTexture', texture);
                    const skinTileOpacity = layer.getOpacity();
                    mesh.setUniform('opacity', isNil(skinTileOpacity) ? 1 : skinTileOpacity);
                    mesh.setUniform('skinDim', skinDim);
                    mesh.setUniform('skinScale', skinScale);
                    mesh.setUniform('tileSize', tileSize);
                    mesh.setUniform('x', terrainTileInfo.x);
                    mesh.setUniform('y', terrainTileInfo.y);
                    layerSkinImages[ii].skinMesh = mesh;
                    meshes.push(mesh);

                }
            }
        }
        // draw_raster 父纹理垫底：在合成当前级蒙皮瓦片之前，
        // 先把最近的祖先地形瓦片已合成的 skin（FBO）按 UV 映射垫底绘制到整个
        // FBO，当前级蒙皮瓦片再叠加其上。
        // 垫底必须始终启用，而不只是 colors 模式：colors 模式下 FBO 以白色
        // clear，未覆盖区域是纯白矩形；非 colors 模式下 FBO 以透明 clear，
        // 但地形完全淡入后 GroupGLLayer 会用 terrainOpacity 关掉栅格 skin
        // layer 的 drawTile，透明像素同样透出地图背景变成白块。
        // 这正是"打开地形后立刻缩放"出现大面积白块的来源——缩放瞬间本级
        // 新瓦片尚未加载，蒙皮集合缺项，FBO 被 clear 后大片区域无内容。
        // parent underlay: always pre-draw the nearest ancestor
        // terrain tile's composited skin over the whole FBO. A freshly cleared
        // FBO leaves white holes whenever current-level skin tiles have not
        // loaded yet (white clear in colors mode, transparent clear + hidden
        // base layer otherwise).
        const layerColors = this.layer.options['colors'];
        const parentSkinMesh = this._getParentTerrainSkinMesh(terrainTileInfo, terrainTileImage, tileSize, skinScale);
        if (parentSkinMesh) {
            meshes.unshift(parentSkinMesh);
        }
        if (enableDebug) {
            const debugMesh = terrainTileImage.skinDebugMesh || new reshader.Mesh(this._skinGeometry);
            debugMesh.setUniform('tileSize', tileSize);
            debugMesh.setUniform('skinScale', skinScale);
            const debugTexture = terrainTileImage.debugTexture || this._createDebugTexture(terrainTileInfo, tileSize, terrainTileImage.temp);
            terrainTileImage.debugTexture = debugTexture;
            terrainTileImage.skinDebugMesh = debugMesh;
            debugMesh.setUniform('flipY', 1);
            debugMesh.setUniform('opacity', 1);
            debugMesh.setUniform('skinTexture', debugTexture);
            debugMesh.setUniform('skinDim', [0, 0, 1]);
            debugMeshes.push(debugMesh);
        }
        // Only clear the skin FBO when there is content to composite into it
        // (or when it was just created). Clearing it on frames where the skin
        // tiles are still loading leaves a blank texture that the terrain mesh
        // then samples -> solid white tile rectangles / flicker.
        if (skinCreated || meshes.length || stale || (debugMeshes && debugMeshes.length)) {
            const fboClear = {
                color: layerColors && layerColors.length ? [1, 1, 1, 1] : [0, 0, 0, 0],
                depth: 1,
                stencil: 0,
                framebuffer: terrainTileImage.skin
            };
            this.device.clear(fboClear);
        }
        if (meshes.length) {
            this._skinScene.setMeshes(meshes);
            try {
                this.renderer.render(this._skinShader, null, this._skinScene, terrainTileImage.skin);
            } catch (err) {
                console.error(terrainTileImage);
                throw err;
            }
            // 本帧 FBO 中已有真实合成的蒙皮内容，允许地形瓦片上屏。
            terrainTileImage.skinHasContent = true;
        }

        if (debugMeshes && debugMeshes.length && this.layer.options.debug) {
            this._skinScene.setMeshes(debugMeshes);
            this.renderer.render(this._skinShader, null, this._skinScene, terrainTileImage.skin);
            terrainTileImage.skinHasContent = true;
        }
        if (isSkinReady) {
            // 【§22 白块修复】只有 skin FBO 已合成真实内容（skinHasContent===true）
            // 才固化 renderedZoom。旧实现在 _isSkinReady 快路径（skinStatus 全 1
            // 但 FBO 实际无内容）也写入 renderedZoom，下一帧
            // _needRefreshTerrainSkins(renderedZoom) 判定无需重绘 → 瓦片永远不会
            // 被重新合成 → 底图又被 terrainOpacity>=1 跳过 → 纯白瓦片固化。
            // 未就绪时删除 renderedZoom，让下一帧 _needRefreshTerrainSkins
            // 返回 true 继续重试合成。
            if (terrainTileImage.skinHasContent === true) {
                terrainTileImage.renderedZoom = map.getZoom();
            } else if (stale) {
                // 【§25】stale 且本帧无可用蒙皮瓦片：FBO 已强制 clear（旧
                // 内容已擦除），保留 renderedZoom 防止空瓦片每帧重合成死循环；
                // 新蒙皮瓦片到达时由 §22 skinRefreshOnTileArrival 删除
                // renderedZoom 触发重建。
                terrainTileImage.renderedZoom = map.getZoom();
            } else {
                delete terrainTileImage.renderedZoom;
            }
        }
    }

    /**
     * 构造最近祖先地形瓦片 skin 的垫底 mesh。
     * 祖先 skin FBO 被当作一个伪蒙皮瓦片：uv 0..1 覆盖整个祖先瓦片范围，
     * skinTileSize 取 tileSize 使 skinDim.z = scale（父子分辨率比），与
     * computeSkinDimension 的 uv 语义（uv 0..1 ↔ skinTileSize * scale 地形像素）一致。
     * 一级父瓦片在缩放瞬间常常同样未就绪（甚至被 LRU 淘汰），只回退一级
     * 会让垫底失效、白块依旧，因此沿祖先链最多向上找 4 级。
     * Builds an underlay mesh from the nearest ancestor terrain tile whose skin
     * FBO has already been composited, so a freshly cleared FBO never leaves
     * white holes while the current-level skin tiles are still loading.
     * @param terrainTileInfo 当前地形瓦片 info
     * @param terrainTileImage 当前地形瓦片 image（用于复用垫底 mesh）
     * @param tileSize 地形瓦片名义尺寸
     * @param skinScale 目标 skin FBO 的像素/瓦片像素比
     */
    _getParentTerrainSkinMesh(terrainTileInfo, terrainTileImage, tileSize, skinScale) {
        const z = terrainTileInfo.z;
        if (!z || z <= 0) {
            return null;
        }
        // 【§25】垫底祖先必须是按当前 skin 图层集合合成的有效 FBO：
        // 失配祖先（如仍烘焙着已关闭管网线的 z12/z13 瓦片）不能画进新瓦片
        // 的 FBO，否则残影会随缩放固化；继续向上一级寻找合格祖先。
        const curSkinOrder = this._skinOrderThisFrame || this.layer.getSkinLayers().map(layer => layer.getId()).join(',');
        let parentTile = null;
        for (let diff = 1; diff <= 4; diff++) {
            const pz = z - diff;
            if (pz < 0) {
                break;
            }
            const scale = Math.pow(2, diff);
            const id = this.layer['_getTileId'](Math.floor(terrainTileInfo.x / scale), Math.floor(terrainTileInfo.y / scale), pz);
            const tile = (this.tilesInView && this.tilesInView[id]) || (this.tileCache && this.tileCache.get(id));
            const parentImage = tile && tile.image;
            // 父级必须已合成有效 skin（skinHasContent === true）；errored
            //（loadTime === 0）父级不可作为合成来源，避免混入空白/失真区域。
            if (parentImage && parentImage.skin && parentImage.skinHasContent === true &&
                parentImage.loadTime !== 0 && checkIfFBO(parentImage.skin) &&
                !parentImage._skinOrderStale &&
                (!parentImage.skinOrder || parentImage.skinOrder === curSkinOrder)) {
                parentTile = tile;
                break;
            }
        }
        if (!parentTile) {
            return null;
        }
        // 复用 mesh，避免缩放期间每帧为每个地形瓦片新建 Mesh。
        let mesh = terrainTileImage.parentSkinMesh;
        if (!mesh) {
            mesh = terrainTileImage.parentSkinMesh = new reshader.Mesh(this._skinGeometry);
        }
        mesh.setUniform('flipY', 0);
        mesh.setUniform('skinTexture', parentTile.image.skin);
        mesh.setUniform('opacity', 1);
        const skinDim = computeSkinDimension(terrainTileInfo, parentTile, tileSize, tileSize, true, false);
        mesh.setUniform('skinDim', skinDim);
        mesh.setUniform('skinScale', skinScale);
        mesh.setUniform('tileSize', tileSize);
        mesh.setUniform('x', terrainTileInfo.x);
        mesh.setUniform('y', terrainTileInfo.y);
        return mesh;
    }

    _createDebugTexture(tileInfo, tileSize, isTemp) {
        tileSize *= 2;

        const { x, y, z } = tileInfo;
        const debugInfo = `terrain:${x}/${y}/${z}` + (isTemp ? '-temp' : '');

        const canvas = document.createElement('canvas');
        canvas.width = tileSize;
        canvas.height = tileSize;
        const ctx = canvas.getContext('2d');
        ctx.font = '60px monospace';

        const color = this.layer.options['debugOutline'];
        ctx.fillStyle = color;
        ctx.strokeStyle = color;
        ctx.fillText(debugInfo, 20, tileSize - 40);
        ctx.beginPath();
        ctx.lineWidth = 4;
        ctx.moveTo(0, 0);
        ctx.lineTo(tileSize, 0);
        ctx.lineTo(tileSize, tileSize);
        ctx.lineTo(0, tileSize);
        ctx.lineTo(0, 0);
        ctx.stroke();

        return this.device.texture({
            data: canvas,
            flipY: true,
            mag: 'linear',
            min: 'linear'
        });
    }

    _createTerrainMaskTexture() {
        const regl = this.device;
        const tileSize = this.layer.getTileSize().width;
        const width = tileSize / 2;
        const height = tileSize / 2;
        const color = regl.texture({
            // min 和 mag 必须用nearest，选择别的值会造成mask的高程值发生错误
            min: 'nearest',
            mag: 'nearest',
            type: 'uint8',
            format: 'rgba',
            width,
            height
        });
        if (!this._terrainMaskDepthStencil) {
            this._terrainMaskDepthStencil = regl.texture({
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
        fboInfo.depthStencil = this._terrainMaskDepthStencil;
        const texture = regl.framebuffer(fboInfo)
        texture.colorTex = color;
        this._clearMask(texture);
        texture.clearTerrainMask = () => {
            if (!texture._timestamp) {
                texture._timestamp = 0;
            }
            const timestamp = this.getFrameTimestamp();
            if (timestamp > texture._timestamp) {
                const options = {
                    color: [1, 1, 1, 1],
                    depth: 0,
                    stencil: 0,
                    framebuffer: texture
                };
                regl.clear(options);
                texture._timestamp = timestamp;
            }
        }
        // 单独创建的 color 必须要手动destroy回收，光destroy framebuffer，color是不会销毁的
        return texture;
    }

    _createTerrainSkinTexture() {
        const tileSize = this.layer.getTileSize().width;
        const skinScale = this.layer.options.skinScale;
        // 乘以2是为了瓦片（缩放时）被放大后保持清晰度
        const width = tileSize * skinScale;
        const height = tileSize * skinScale;
        const regl = this.device;

        const color = regl.texture({
            min: 'linear',
            mag: 'linear',
            type: 'uint8',
            width,
            height,
            flipY: true
        });

        const fboInfo = {
            width,
            height,
            colors: [color],
            // stencil: true,
            // colorCount,
            colorFormat: 'rgba',
            ignoreStatusCheck: true,
            depthStencil: false,
            depth: false,
            stencil: false
        };
        const texture = regl.framebuffer(fboInfo);
        texture.colorTex = color;
        return texture;
    }

    _endFrame(context) {
        const renderCount = this._painter.endFrame(context);
        // 【性能】用无分配的键存在性判断替代 Object.keys().length，避免每帧分配临时数组。
        // Allocation-free key presence check instead of Object.keys().length (which
        // allocated a temporary array on every frame).
        if (renderCount && !hasKeys(this.tilesLoading)) {
            this.layer.fire('terrainreadyandrender');
        }
    }

    _clipParentTerrain(parentTile, tile) {
        const { image, info } = parentTile;
        const terrainData = image.data;
        const terrainImage = image.image;
        const terrainWidth = terrainData.width;
        const { extent2d: parentExtent, res: parentRes } = info;
        const { extent2d, res } = tile;
        const width = parentExtent.getWidth();
        const height = parentExtent.getHeight();
        let xmin = (extent2d.xmin * res / parentRes - parentExtent.xmin) / width * (terrainWidth - 1);
        let ymin = (parentExtent.ymax - extent2d.ymax * res / parentRes) / height * (terrainWidth - 1);
        const xmax = (extent2d.xmax * res / parentRes - parentExtent.xmin) / width * (terrainWidth - 1);

        let tileWidth = Math.round(xmax - xmin);
        const log = Math.log2(tileWidth);
        tileWidth = Math.pow(2, Math.round(log)) + 1;
        xmin = Math.floor(xmin);
        ymin = Math.floor(ymin);

        // const tileSize = tileWidth - 1;
        // if (tileSize & (tileSize - 1)) {
        //     debugger
        // }
        // 先行再列
        const heights = new Float32Array(tileWidth * tileWidth);
        let min = Infinity;
        let max = -Infinity;
        for (let i = 0; i < tileWidth; i++) {
            for (let j = 0; j < tileWidth; j++) {
                let x = i + xmin;
                let y = j + ymin;
                if (x > terrainWidth - 1) {
                    x = terrainWidth - 1;
                } else if (x < 0) {
                    x = 0;
                }
                if (y > terrainWidth - 1) {
                    y = terrainWidth - 1;
                } else if (y < 0) {
                    y = 0;
                }
                const height = terrainData.data[x + y * terrainWidth];
                // if (height === undefined) {
                //     debugger
                // }
                heights[i + j * tileWidth] = height;
                if (height < min) {
                    min = height;
                }
                if (height > max) {
                    max = height;
                }
            }
        }

        let clippedImage;
        if (terrainImage) {
            const canvas = document.createElement('canvas');
            const tileSize = terrainImage.width;
            const clipSize = Math.round((tileWidth - 1) / (terrainWidth - 1) * tileSize);
            canvas.width = clipSize;
            canvas.height = clipSize;
            const ctx = canvas.getContext('2d');
            const clipXmin = +((xmin - terrainWidth / 4) > 0) * tileSize / 2;
            const clipYmin = +((ymin - terrainWidth / 4) > 0) * tileSize / 2;
            ctx.drawImage(terrainImage, clipXmin, clipYmin, clipSize, clipSize, 0, 0, clipSize, clipSize);
            clippedImage = canvas;
        }

        return {
            image: clippedImage,
            data: {
                width: tileWidth,
                height: tileWidth,
                data: heights,
                min,
                max
            }
        };
    }

    getTileOpacity(tileImage) {
        if (!this._isSkinReady(tileImage)) {
            this.resetTileLoadTime(tileImage);
            return 0;
        }
        return super.getTileOpacity(tileImage);
    }

    _isSkinReady(tileImage) {
        const skinCount = this.layer.getSkinCount();
        if (!skinCount) {
            return true;
        }
        // skin FBO 已成功合成过真实蒙皮内容即视为就绪。
        // 旧实现要求所有 skinLayer 的 skinStatus 全部为 1，但隐藏图层（例如
        // 默认隐藏的矢量底图）永远不会有瓦片、status 恒为 undefined，于是
        // getTileOpacity 永远返回 0 → TerrainPainter 跳过全部地形 mesh →
        // endFrame 的 renderCount 恒为 0 → terrainreadyandrender 永不触发 →
        // GroupGLLayer 的地形 opacity 永远卡在 0.001（三维地形完全不显示）。
        // 用 skinHasContent 作为快路径，同时保留下面的逐层检查作为兜底。
        // A composited skin FBO means the tile is renderable. Requiring every
        // skin layer (including hidden ones with no tiles) to be flagged ready
        // deadlocks the terrain fade-in: getTileOpacity stays 0, no mesh reaches
        // the painter, renderCount stays 0 and terrainreadyandrender never fires.
        if (tileImage.skinHasContent === true) {
            return true;
        }
        if (!tileImage.skinStatus) {
            // 还没有初始化
            return false;
        }
        const skinLayers = this.layer.getSkinLayers();
        const skinOrder = skinLayers.map(layer => layer.getId()).join(',');
        if (tileImage.skinOrder !== skinOrder) {
            return false;
        }
        for (let i = 0; i < skinLayers.length; i++) {
            const layer = skinLayers[i];
            // 隐藏图层不参与蒙皮合成，不能阻塞地形显示
            if (layer && !layer.isVisible()) {
                continue;
            }
            if (!tileImage.skinStatus[layer.getId()]) {
                return false;
            }
        }
        return true;
    }

    _needRefreshTerrainSkins(renderedZoom) {
        if (isNil(renderedZoom)) {
            return true;
        }
        // 只在有缩放地图，或者layer有动画时，才重绘skin
        const zoom = this.getMap().getZoom();
        const skinLayers = this.layer.getSkinLayers();
        for (let i = 0; i < skinLayers.length; i++) {
            const renderer = skinLayers[i] && skinLayers[i].getRenderer();
            if (!renderer) {
                continue;
            }
            if (renderer.isAnimating && renderer.isAnimating()) {
                return true;
            }
            if (renderer.needToRefreshTerrainTileOnZooming && renderer.needToRefreshTerrainTileOnZooming() && renderedZoom !== zoom) {
                return true;
            }
        }
        return false;
    }

    isValidCachedTile(tile) {
        // parent或者child tile没有初始化时，也允许加到parentsTile里，执行初始化逻辑
        const notInitialized = !tile.image.skinStatus;
        return tile.image && !tile.image.temp && (notInitialized || this._isSkinReady(tile.image));
    }

    isTileComplete(tile) {
        return tile.image && !tile.image.temp && this._isSkinReady(tile.image);
    }

    _getTerrainWidth() {
        const layerOptions = this.layer.options;
        const tileSize = this.layer.getTileSize().width;
        return isNil(layerOptions.terrainWidth) ? (tileSize / 4) + 1 : layerOptions.terrainWidth;
    }

    _getParentTileRequest(tile, createIfNotExists) {
        const maxAvailableZoom = this.layer.options['maxAvailableZoom'] - this.layer.options['zoomOffset'];
        const diff = tile.z - maxAvailableZoom;
        const scale = Math.pow(2, diff);
        const x = Math.floor(tile.x / scale);
        const y = Math.floor(tile.y / scale);
        const idx = Math.floor(tile.idx / scale);
        const idy = Math.floor(tile.idy / scale);
        const reqKey = getParentRequestKey(x, y);
        if (!this._parentRequests) {
            this._parentRequests = {};
        }
        const isFirst = !this._parentRequests[reqKey];
        if (isFirst && createIfNotExists) {
            this._parentRequests[reqKey] = new Set();
            this._parentRequests[reqKey].url = this.layer.getTileUrl(x, y, maxAvailableZoom + this.layer.options['zoomOffset'])
        }
        return {
            x, y, idx, idy, requests: this._parentRequests[reqKey], isFirst, key: reqKey
        };
    }

    loadTile(tile) {
        const layer = this.layer;
        const terrainWidth = this._getTerrainWidth();
        const sp = layer.getSpatialReference();
        const res = sp.getResolution(tile.z);
        let error = this.getMap().pointAtResToDistance(1, 1, res);

        const zoomOffset = layer.options['zoomOffset'] || 0;
        const maxAvailableZoom = layer.options['maxAvailableZoom'] && (layer.options['maxAvailableZoom'] - zoomOffset);

        if (maxAvailableZoom && tile.z > maxAvailableZoom) {

            // 检查 maxAvailableZoom 的tile是否存在，如果没有存在，则请求它，并在返回结果后clip
            const terrainData = this._createTerrainFromParent(tile);
            if (terrainData.sourceZoom === -1) {
                //改为请求maxAvailableZoom上的瓦片
                const { requests, isFirst, x, y, idx, idy } = this._getParentTileRequest(tile, true);
                requests.add(tile);
                if (!isFirst) {
                    return terrainData;
                }
                const diff = tile.z - maxAvailableZoom;
                error = error * Math.pow(2, diff);
                const res = tile.res * Math.pow(2, diff);
                const args = [x, y, maxAvailableZoom, idx, idy, res, tile.error * Math.pow(2, diff)];
                tile = layer.createTileNode ? layer.createTileNode(...args) : layer._createTileNode(...args);
            } else {
                this.onTileLoad(terrainData, tile);
                return terrainData;
            }
        }

        const terrainUrl = tile.url;
        const terrainData = {};
        const layerOptions = layer.options;

        const tileSize = layer.getTileSize();

        const options = {
            terrainWidth,
            type: layerOptions.type,
            accessToken: layerOptions.accessToken,
            cesiumIonTokenURL: layerOptions.cesiumIonTokenURL,
            error: error * layer._getErrorScale(tile.z),
            tileSize: tileSize ? [tileSize.width, tileSize.height] : [256, 256],
            command: 'loadTile'
        };

        const fetchTerrain = () => {
            this.workerConn.fetchTerrain(terrainUrl, options, (err, resource) => {
                if (this._parentRequests) {
                    const reqKey = getParentRequestKey(tile.x, tile.y);
                    const childTiles = this._parentRequests[reqKey];
                    if (childTiles && childTiles.size) {
                        this.tileCache.add(tile.id, { info: tile, image: terrainData });
                        for (const tile of childTiles) {
                            this.removeTileLoading(tile);
                        }
                    }
                    delete this._parentRequests[reqKey];
                }
                if (err) {
                    fetchError(err);
                    return;
                }
                maptalks.Util.extend(terrainData, resource);

                // this.consumeTile(terrainData, tile);
                this.onTileLoad(terrainData, tile);
            });
        };
        const fetchError = (err) => {
            if (err && err.canceled) {
                return;
            }
            console.warn(err);
            this.onTileError(terrainData, tile);
            return;
        }
        if (this.loadTileBitmap && isFunction(this.loadTileBitmap)) {
            this.loadTileBitmap(terrainUrl, tile, (err, bitmap) => {
                if (err) {
                    fetchError(err);
                    return;
                }
                if (bitmap && bitmap instanceof ImageBitmap) {
                    options.tileImage = bitmap;
                    fetchTerrain();
                } else {
                    fetchError(new Error('bitmap is not ImageBitmap'));
                }
            }, options);
        } else {
            fetchTerrain();
        }

        return terrainData;
    }

    deleteTile(tile) {
        if (!tile || !tile.image) {
            return;
        }
        const { info, image } = tile;
        super.deleteTile(tile);
        if (image.temp) {
            return;
        }
        delete info.skinTileIds;
        this._deleteTerrainImage(info, image);

    }

    _deleteTerrainImage(tileInfo, image) {
        const skin = image.skin;
        if (skin) {
            skin.destroy();
            skin.colorTex.destroy();
            delete skin.colorTex;
        }
        delete image.skin;
        const mask = image.mask;
        if (mask) {
            mask.destroy();
            mask.colorTex.destroy();
            delete mask.colorTex;
        }
        delete image.mask;
        if (image.debugTexture) {
            image.debugTexture.destroy();
            delete image.debugTexture;
            image.skinDebugMesh.dispose();
            delete image.skinDebugMesh;
        }
        const skinImages = image.skinImages;
        const layerIds = skinImages && Object.keys(skinImages);
        if (layerIds && layerIds.length) {
            // 【§21】与 prepare 登记保持一致：优先读 image._skinRefKey
            let refKey = image._skinRefKey || (image.temp ? tileInfo.id + '-temp' : tileInfo.id);
            for (let i = 0; i < layerIds.length; i++) {
                const layerSkinImages = skinImages[layerIds[i]];
                if (!layerSkinImages) {
                    continue;
                }
                for (let ii = 0; ii < layerSkinImages.length; ii++) {
                    if (!layerSkinImages[ii] || !layerSkinImages[ii].tile) {
                        continue;
                    }
                    this._deleteCachedSkinImage(layerSkinImages[ii], refKey);
                }
                layerSkinImages.length = 0;
            }
        }
        if (image.terrainMesh) {
            this._painter.deleteMesh(image.terrainMesh);
        }
        if (image.image && image.image.close) {
            // imageBitmap
            image.image.close();
        }
        delete image.skinImages;
        delete image.skin;
        delete image.mask;
        delete image.skinStatus;
        delete image.skinTileIds;
        delete image.terrainMesh;
        delete image.image;
        delete image.data;
        delete image.mesh;
        // delete image.temp;
    }

    _deleteCachedSkinImage(cached, refKey, skinImagesToDel) {
        if (!cached) {
            return;
        }
        cached.refs.delete(refKey);
        if (!cached.refs.size) {
            if (skinImagesToDel) {
                skinImagesToDel.push(cached);
            } else {
                this._deleteSkinImage(cached);
            }
        }
    }

    _deleteSkinImage(cached) {
        if (!cached || !cached.tile) {
            return;
        }
        const skinTileId = cached.tile.info.id;
        const renderer = cached.layer.getRenderer();
        delete cached.canvas;
        delete cached.layer;
        cached.refs.clear();
        if (cached.texture) {
            if (!renderer) {
                if (cached.texture.destroy) {
                    cached.texture.destroy();
                }
            } else {
                renderer.deleteTerrainTexture(cached.texture);
            }
            delete cached.texture;
        }
        if (cached.skinMesh) {
            cached.skinMesh.dispose();
            delete cached.skinMesh;
        }
        if (renderer) {
            if (renderer.removeTileCache) {
                renderer.removeTileCache(skinTileId);
            }
            if (renderer.deleteTile) {
                renderer.constructor.prototype.deleteTile.call(renderer, cached.tile);
            }
        }
        delete cached.tile;
        delete cached.terrainMaskFBO;
        this._skinImageCache.delete(skinTileId);
    }

    _clearSkinImageCache() {
        if (!this._skinImageCache) {
            return;
        }
        const keys = this._skinImageCache.keys();
        for (const id of keys) {
            const cached = this._getCachedSkinImage(id);
            this._deleteSkinImage(cached);
        }
        this._skinImageCache.clear();
    }

    abortTileLoading(tileImage, tileInfo) {
        const layer = this.layer;
        const maxAvailableZoom = layer.options.maxAvailableZoom && (layer.options.maxAvailableZoom - layer.options.zoomOffset);

        const abortTile = (url, tile) => {
            if (this.loadTileBitmap && isFunction(this.loadTileBitmap)) {
                this.loadTileBitmap(url, tile, () => {

                }, {
                    command: 'abortTile'
                })
            } else if (this.workerConn) {
                this.workerConn.abortTerrain(url);
            }
        }
        if (tileInfo) {
            if (maxAvailableZoom && tileInfo.z > maxAvailableZoom) {
                const { requests, key } = this._getParentTileRequest(tileInfo);
                if (requests && requests.size) {
                    requests.delete(tileInfo);
                    if (!requests.size) {
                        // 中止 maxAvailableZoom 瓦片的请求
                        delete this._parentRequests[key];
                        abortTile(requests.url, tileInfo);
                    }
                }
            } else {
                if (tileInfo && tileInfo.url) {
                    abortTile(tileInfo.url, tileInfo);
                }
            }
        }

        super.abortTileLoading(tileImage, tileInfo);
    }

    onTileError(data, tile) {
        // TODO
        super.onTileError(data, tile);
    }

    _getTerrainTileAtPrjCoord(prjCoord) {
        const zoom = this.getCurrentTileZoom();
        const sp = this.layer.getSpatialReference();
        const res = sp.getResolution(zoom);
        const tileIndex = this.layer['_getTileConfig']().getTileIndex(prjCoord, res, this.layer.options['repeatWorld']);
        tileIndex.z = zoom;
        return tileIndex;
    }

    _queryTerrain(out, terrainTileId, tileIndex, worldPos, res) {
        const minZoom = this.layer.getMinZoom();
        const terrainData = this._findTerrainData(terrainTileId, tileIndex.x, tileIndex.y, tileIndex.z, minZoom);
        if (terrainData && terrainData.image && terrainData.image.data) {
            const extent2d = terrainData.info.extent2d;
            const terrainRes = terrainData.info.res;
            const scale = terrainRes / res;
            const x = worldPos.x - extent2d.xmin * scale;
            const y = extent2d.ymax * scale - worldPos.y;
            let altitude = this._queryAltitudeInHeights(terrainData.image.data, x / (extent2d.getWidth() * scale), y / (extent2d.getHeight() * scale));
            const exaggeration = this.layer._getExaggeration();
            if (exaggeration !== 0) {
                altitude = altitude * exaggeration;
            }
            out[0] = altitude;
            out[1] = altitude === null ? 0 : +(terrainData.info.z === tileIndex.z);
        } else {
            out[0] = null;
            out[1] = 0;
        }
        return out;
    }

    _findTerrainData(terrainTileId, x, y, z, limit) {
        if (!terrainTileId) {
            terrainTileId = this.layer['_getTileId'](x, y, z);
        }
        const terrainData = this.tilesInView[terrainTileId] || this.tileCache.get(terrainTileId);
        if (!terrainData && z - 1 >= limit) {
            return this._findTerrainData(null, Math.floor(x / 2), Math.floor(y / 2), z - 1, limit);
        }
        return terrainData;
    }

    _queryAltitudeInHeights(terrainData, x, y) {
        const { width, height, data } = terrainData;
        // 减一是因为width索引范围是从0到width-1
        const tx = Math.floor((width - 1) * x);
        // 减一是因为height索引范围是从0到height-1
        const ty = Math.floor((height - 1) * y);
        const index = ty * width + tx;
        if (data[index] === undefined) {
            return null;
        }
        return data[index];
    }

    _queryTileAltitude(out, extent, targetRes) {
        if (!out) {
            out = {
                tiles: {},
                dirty: true,
                complete: false
            };
        }
        const layer = this.layer;

        const z = this.getCurrentTileZoom();
        const sp = layer.getSpatialReference();
        const res = sp.getResolution(z);
        const { xmin, ymin, xmax, ymax } = extent;

        const config = layer['_getTileConfig']();

        POINT0.set(xmin, ymin)._multi(targetRes);
        const minIndex = config['_getTileNum'](POINT0, targetRes, true);
        POINT1.set(xmax, ymax)._multi(targetRes);
        const maxIndex = config['_getTileNum'](POINT1, targetRes, true);

        const txmin = Math.min(minIndex.x, maxIndex.x);
        const txmax = Math.max(minIndex.x, maxIndex.x);

        const tymin = Math.min(minIndex.y, maxIndex.y);
        const tymax = Math.max(minIndex.y, maxIndex.y);

        const scale = targetRes / res;
        POINT0.set(xmin, ymin)._multi(scale);
        POINT1.set(xmax, ymax)._multi(scale);
        const extent2d = TEMP_EXTENT.set(POINT0.x, POINT0.y, POINT1.x, POINT1.y);

        // martini 需要一点多余的数据
        const terrainSize = layer.getTileSize().width + 1;
        // 扩大一个像素
        extent2d._expand(extent2d.getWidth() / terrainSize);
        out.array = out.array || new Float32Array(terrainSize * terrainSize);
        const tiles = out.tiles;
        out.complete = true;
        out.array.fill(0);
        for (let i = txmin; i <= txmax; i++) {
            for (let j = tymin; j <= tymax; j++) {
                const tileId = this.layer['_getTileId'](i, j, z);
                if (tiles[tileId]) {
                    continue;
                }
                const terrainData = this.tileCache.get(tileId);
                // 如果当前瓦片找不到，则查询父级瓦片
                if (terrainData) {
                    this._fillAltitudeData(out.array, terrainData, extent2d, terrainSize);
                    out.dirty = true;
                    tiles[tileId] = 1;
                } else {
                    out.dirty = out.dirty || out.tiles[tileId] !== undefined;
                    if (out.tiles[tileId]) {
                        delete out.tiles[tileId];
                    }
                    out.complete = false;
                }
            }
        }
        return out;
    }

    _fillAltitudeData(out, terrainData, extent2d, terrainSize) {
        const terrainExtent = terrainData.info.extent2d;
        const intersection = terrainExtent.intersection(extent2d);
        const { xmin, ymin, xmax, ymax } = intersection;

        const { data: terrain } = terrainData.image;
        const width = terrain.width;
        const unit = extent2d.getWidth() / terrainSize;

        const xstart = Math.floor((xmin - extent2d.xmin) / unit);
        const ystart = Math.floor((ymin - extent2d.ymin) / unit);
        const xend = Math.floor((xmax - extent2d.xmin) / unit);
        const yend = Math.floor((ymax - extent2d.ymin) / unit);

        const xspan = xend - xstart;
        const yspan = yend - ystart;

        const tunit = terrainExtent.getWidth() / width;
        const tstartx = Math.floor((xmin - terrainExtent.xmin) / tunit);
        const tstarty = Math.floor((ymin - terrainExtent.ymin) / tunit);

        const stride = Math.floor(unit / tunit);

        for (let i = 0; i <= xspan; i++) {
            for (let j = 0; j <= yspan; j++) {
                const index = i + xstart + (ystart + j) * terrainSize;
                let height = 0;
                for (let k = 0; k < stride; k++) {
                    for (let kk = 0; kk < stride; kk++) {
                        // const terrainIndex = tstartx + Math.floor(i * stride) + k + (tstarty + Math.floor(j * stride)) * width + kk;
                        const terrainIndex = (tstartx + Math.floor(i * stride)) * width + k + tstarty + Math.floor(j * stride) + kk;
                        height += terrain.data[terrainIndex];
                    }
                }
                out[index] = height / Math.max(stride, 1);
                // if (isNaN(out[index])) {
                //     debugger
                // }
            }
        }
        return out;
    }

    clear() {
        this.clearTempResources();
        this.clearTileCaches();
        return super.clear();
    }

    clearTempResources() {
        if (this._tempTilesPool) {
            this._tempTilesPool.reset();
            delete this._tempTilesPool;
        }
        if (this._skinImageCache) {
            this._clearSkinImageCache();
        }
    }

    onAdd() {
        super.onAdd();
        this.prepareWorker();
    }

    onRemove() {
        if (this.workerConn) {
            this.workerConn.removeLayer(this.layer.getId(), err => {
                if (err) throw err;
            });
            this.workerConn.remove();
            delete this.workerConn;
        }
        this.clearTempResources();
        if (this._skinShader) {
            this._skinShader.dispose();
            delete this._skinShader;
        }
        if (this._skinGeometry) {
            this._skinGeometry.dispose();
            delete this._skinGeometry;
        }
        if (this._terrainMaskDepthStencil) {
            if (this._terrainMaskDepthStencil.colorTex) {
                this._terrainMaskDepthStencil.colorTex.destroy();
            }
            this._terrainMaskDepthStencil.destroy();
            delete this._terrainMaskDepthStencil;
        }
        delete this._parentRequests;
        this.clear();
        this.removeTileCaches();
        super.onRemove();
        if (this._painter) {
            this._painter.delete();
            delete this._painter;
        }
    }

    prepareWorker() {
        const map = this.layer.getMap();
        if (!this.workerConn) {
            this.workerConn = new TerrainWorkerConnection(map.id);
        }
        const workerConn = this.workerConn;
        if (!workerConn.isActive()) {
            return;
        }
        const options = this.layer.options || {};
        const id = this.layer.getId();
        workerConn.addLayer(id, options, err => {
            if (err) throw err;
            if (!this.layer) return;
            this.ready = true;
            this.setToRedraw();
            this.layer.fire('workerready');
        });
    }

    initContext() {
        super.initContext();
        const { regl, device } = this.context;
        this.regl = regl;
        this.device = device || regl;

        this.renderer = new reshader.Renderer(regl || device);
        this.layer.fire('contextcreate', { regl, device });
    }

    _createPainter() {
        const painter = this._painter;
        if (this.layer.options.shader === 'lit' || this.layer.options.shader === 'pbr') {
            if (painter && painter.constructor === TerrainPainter || !painter) {
                if (painter) {
                    painter.delete();
                    this.clear();
                    this.setToRedraw();
                }
                this._painter = new TerrainLitPainter(this.layer);
                this.layer.fire('paintercreated');
            }

        } else {
            if (painter && painter.constructor === TerrainLitPainter || !painter) {
                if (painter) {
                    painter.delete();
                    this.clear();
                    this.setToRedraw();
                }
                this._painter = new TerrainPainter(this.layer);
                this.layer.fire('paintercreated');
            }
        }
    }

    _initSkinShader() {
        if (this._skinShader) {
            return;
        }

        const tileSize = this.layer.getTileSize().width;
        const skinScale = this.layer.options.skinScale;
        this._skinShader = new reshader.MeshShader({
            name: 'terrain-skin',
            vert: skinVert,
            frag: skinFrag,
            wgslVert: getWGSLSource('gl_terrain_skin_vert'),
            wgslFrag: getWGSLSource('gl_terrain_skin_frag'),
            extraCommandProps: {
                cull: {
                    enable: false
                },
                viewport: {
                    x: 0,
                    y: 0,
                    width: tileSize * skinScale,
                    height: tileSize * skinScale
                },
                depth: {
                    enable: false
                },
                blend: {
                    enable: true,
                    func: { src: 'one', dst: 'one minus src alpha' },
                    equation: 'add'
                }
            }
        });

        const aPosition = new Int16Array([
            -1, -1,
            1, 1,
            -1, 1,

            1, 1,
            -1, -1,
            1, -1
        ]);
        this._skinGeometry = this._skinGeometry || new reshader.Geometry({
            aPosition
        }, 0, 6, { positionSize: 2 });
        this._skinGeometry.generateBuffers(this.device);
        this._skinScene = this._skinScene || new reshader.Scene();
    }

    updateMaterial(mat) {
        if (!this._painter || !mat) {
            return;
        }
        if (!this._painter.updateMaterial) {
            return;
        }
        if (this._matVer === undefined) {
            this._matVer = 1;
        }
        this._painter.updateMaterial(mat, this._matVer++);
    }

    setMaterial(mat) {
        if (!this._painter || !mat) {
            return;
        }
        if (!this._painter.setMaterial) {
            return;
        }
        if (this._matVer === undefined) {
            this._matVer = 1;
        }
        this._painter.setMaterial(mat, this._matVer++);
    }

    getAnalysisMeshes() {
        if (this._painter && this._painter._leafScene) {
            return this._painter._leafScene.getMeshes();
        }
        return [];
    }

    _debugTile(tileInfo, name, debugOn) {
        if (this.layer.options['debugTile']) {
            if (Array.isArray(tileInfo)) {
                for (let i = 0; i < tileInfo.length; i++) {
                    if (!tileInfo[i]) {
                        continue;
                    }
                    this._debugTile(tileInfo[i], name + ' at ' + i, debugOn);
                }
                return;
            }
            if (!tileInfo) {
                return;
            }
            const { x, y, z } = this.layer.options['debugTile'];
            const { info } = tileInfo;
            if (info) {
                tileInfo = info;
            }
            if (x === tileInfo.x && y === tileInfo.y && z === tileInfo.z) {
                console.log(`Found debug tile in TerrainLayerRenderer.${name}:`, tileInfo);
                if (debugOn) {
                    // eslint-disable-next-line no-debugger
                    debugger
                }
            }
        }
    }

    _clearStaleSkins(staleSkinLayers) {
        // return;
        if (!staleSkinLayers.length) {
            return;
        }
        this._forEachCachedTile(tile => {
            const { image } = tile;
            if (!image || !image.skinImages) {
                return;
            }
            const { skinImages, skinStatus, skinTileIds } = image;
            for (let i = 0; i < staleSkinLayers.length; i++) {
                const layerId = staleSkinLayers[i].getId();
                if (skinImages[layerId]) {
                    delete skinImages[layerId];
                }
                if (skinStatus) {
                    delete skinStatus[layerId];
                }
                if (skinTileIds) {
                    delete skinTileIds[layerId];
                }
            }
        });
        // 【§23】_skinImageCache 惰性初始化：地形刚创建尚未绘制任何瓦片时
        // 该 Map 可能不存在，直接 forEach 会抛 TypeError。
        if (this._skinImageCache) {
            this._skinImageCache.forEach(cached => {
                const { layer } = cached;
                if (staleSkinLayers.includes(layer)) {
                    this._deleteSkinImage(cached);
                }
            });
        }
    }
}

export default TerrainLayerRenderer;

// function drawTileImage(ctx, extent, terrainOffset, tile, res, debug) {
//     const scale = tile.info.res / res;
//     const { info, image } = tile;
//     const offset = info.offset;
//     const width = image.width * scale;
//     const height = image.height * scale;
//     const xmin = info.extent2d.xmin * scale;
//     const ymax = info.extent2d.ymax * scale;
//     const left = xmin - extent.xmin;
//     const top = extent.ymax - ymax;
//     const dx = terrainOffset[0] - offset[0];
//     const dy = offset[1] - terrainOffset[1];
//     ctx.drawImage(image, left + dx, top + dy, width, height);
//     if (debug) {
//         const { x, y, z } = tile.info;
//         drawDebug(ctx, `${x}/${y}/${z}`, 'yellow', 1, left + dx, top + dy, width, height, -18);
//     }
// }

function computeSkinDimension(terrainTileInfo, tile, skinTileSize, terrainTileSize, isFBO, isWebGPU) {
    const { res, extent2d: terrainExtent, offset: terrainOffset } = terrainTileInfo;
    const { info } = tile;
    const scale = info.res / res;
    const offset = info.offset;
    const xmin = info.extent2d.xmin * scale;
    const ymax = info.extent2d.ymax * scale;
    const ymin = info.extent2d.ymin * scale;
    const dx = terrainOffset[0] - offset[0];
    const dy = offset[1] - terrainOffset[1];
    const left = xmin - terrainExtent.xmin + dx;
    let bottom = terrainExtent.ymin - ymin + dy;
    if (!isFBO && isWebGPU) {
        bottom = -(terrainExtent.ymax - ymax + dy);
    }
    return [left, -bottom, scale * skinTileSize / terrainTileSize];
}

function isValidSkinImage(image) {
    return image && image.texture;
}

function getParentRequestKey(x, y) {
    return x + '-' + y;
}

/**
 * 无分配地判断对象是否存在自有可枚举键。
 * Allocation-free check for whether an object has any own enumerable key.
 */
function hasKeys(obj) {
    if (!obj) {
        return false;
    }
    for (const k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) {
            return true;
        }
    }
    return false;
}


function checkIfFBO(texture) {
    return !!(texture.colorTexture || texture.color);
}
