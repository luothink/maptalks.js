/* eslint-disable @typescript-eslint/no-unused-vars */
import {
    isNil,
    loadImage,
    emptyImageUrl,
    now,
    isFunction,
    getImageBitMap,
    isString,
    getAbsoluteURL,
    pushIn,
    mergeArray,
    isNumber
} from '../../../core/util';
import Browser from '../../../core/Browser';
import { default as TileLayer } from '../../../layer/tile/TileLayer';
import WMSTileLayer from '../../../layer/tile/WMSTileLayer';
import Point from '../../../geo/Point';
import Extent from '../../../geo/Extent';
import LRUCache from '../../../core/util/LRUCache';
import Canvas from '../../../core/Canvas';
import Actor from '../../../core/worker/Actor';
import { imageFetchWorkerKey } from '../../../core/worker/CoreWorkers';
import { TileImageBuffer, TileImageTexture } from '../../types';
import type { WithUndef } from '../../../types/typings';
import { MixinConstructor } from '../../../core/Mixin';
import GlobalConfig from '../../../GlobalConfig';


const TEMP_POINT1 = new Point(0, 0);
const TEMP_POINT2 = new Point(0, 0);

const EMPTY_ARRAY = [];

/**
 * 统计对象自有可枚举键数量，但不分配临时数组。
 * Counts own enumerable keys without allocating an intermediate array.
 *
 * 背景：`Object.keys(x).length` 在每帧热路径（_drawTiles / _getTilesInCurrentFrame）中
 * 会被调用多次，每次都会新建一个键数组（视口瓦片数十~上百项），形成持续的 GC 压力。
 * 热路径避免分配，改用 for-in 直接计数。
 */
function countKeys(obj: any): number {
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

// P0 修复：VT 缩小场景"旧要素暂留"。目标 zoom 与旧瓦片 z 的差距达到该阈值时，
// 目标层级大概率无同源数据（如服务 z<=14 无数据），旧瓦片放大作背景只会造成
// "简化图形/旧要素暂留"，且不存在"出图后消失"风险。此时不保留、不注入旧瓦片背景，
// 将暂留时间压到接近 0ms。
const VT_STALE_ZOOM_GAP_MAX = 2;

class TileWorkerConnection extends Actor {
    constructor() {
        super(imageFetchWorkerKey);
    }

    checkUrl(url: string) {
        if (!url || !isString(url)) {
            return url;
        }
        //The URL is processed. Here, only the relative protocol is processed
        return getAbsoluteURL(url);

    }

    // eslint-disable-next-line @typescript-eslint/ban-types
    fetchImage(url: string, workerId: number, cb: Function, fetchOptions: any) {
        url = this.checkUrl(url);
        const data = {
            url,
            fetchOptions
        };
        this.send(data, EMPTY_ARRAY, cb, workerId);
    }
}

/**
 * 跨图层共享的在途瓦片图片请求。
 *
 * 同一瓦片地址在引擎内只保留一份在途请求，
 * 多个图层/样式引用同一个瓦片地址时不会各发一次。
 * maptalks 中每个 TileLayer 有独立渲染器，底图层与注记层若配置了同一个
 * urlTemplate（注记烤在栅格瓦片里的服务即如此），同一帧内会对同一 URL
 * 各发一次请求，浏览器（HTTP/1.1 每主机 6 连接）不会替我们合并，
 * 在途请求与排队时间都翻倍，表现为底图/注记出图慢、停顿后长时间缺块。
 *
 * 共享的是「网络响应」而不是位图：瓦片位图会被各渲染器 close()，
 * 不能跨图层复用，所以每个使用方在请求完成后各自 createImageBitmap
 * 得到自己的位图。
 *
 * 只合并「在途」请求；请求一旦结束即从表中移除，后续请求仍走浏览器 HTTP 缓存。
 */
type SharedTileImageEntry = {
    img: HTMLImageElement;
    promise: Promise<HTMLImageElement>;
    users: number;
    settled: boolean;
};

const sharedTileImageRequests = new Map<string, SharedTileImageEntry>();

function acquireSharedTileImage(url: string, crossOrigin: string, priority?: 'high' | 'low') {
    const key = crossOrigin + '\n' + url;
    let entry = sharedTileImageRequests.get(key);
    if (!entry) {
        const img = new Image();
        // 网络优先级提示：瓦片主机为 HTTP/1.1 时每主机仅 6 条连接，先发出的祖先垫底/过渡层级请求
        // 会排在目标层级瓦片之前。目标层级标 high、其余标 low，让浏览器优先派发目标层级请求。
        if (priority && 'fetchPriority' in img) {
            img['fetchPriority'] = priority;
        }
        entry = { img, users: 0, settled: false, promise: null };
        entry.promise = new Promise<HTMLImageElement>((resolve, reject) => {
            img.onload = () => {
                if (entry.settled) {
                    return;
                }
                entry.settled = true;
                sharedTileImageRequests.delete(key);
                resolve(img);
            };
            img.onerror = (e) => {
                if (entry.settled) {
                    return;
                }
                entry.settled = true;
                sharedTileImageRequests.delete(key);
                reject(e);
            };
        });
        sharedTileImageRequests.set(key, entry);
        if (!isNil(crossOrigin)) {
            img['crossOrigin'] = crossOrigin;
        }
        img.src = url;
    }
    entry.users++;
    let released = false;
    const release = () => {
        if (released) {
            return;
        }
        released = true;
        entry.users--;
        if (entry.users > 0) {
            return;
        }
        if (!entry.settled) {
            // 最后一个使用方在请求完成前取消：终止网络请求，让出连接
            sharedTileImageRequests.delete(key);
            entry.settled = true;
        }
        // 无人再使用：释放该 Image 的解码位图
        entry.img.onload = null;
        entry.img.onerror = null;
        entry.img.src = emptyImageUrl;
    };
    return { img: entry.img, promise: entry.promise, release };
}

/**
 * 瓦片图层的渲染器抽象类，实现瓦片的遍历功能，可以继承并实现 drawTile 等方法来实现瓦片图层渲染
 *
 * @english
 * Abstract renderer class for TileLayers in maptalks-gl
 * @class
 * @protected
 * @group renderer
 * @extends {renderer.LayerAbstractRenderer}
 */
const TileLayerRenderable = function <T extends MixinConstructor>(Base: T) {
    const renderable = class extends Base {
        [x: string]: any;
        tilesInView: TilesInViewType;
        tilesLoading: { [key: string]: any };
        //@internal
        _parentTiles: any[];
        //@internal
        _childTiles: any[];
        //@internal
        _tileZoom: number;
        //@internal
        _tileQueue: {
            tileInfo: any;
            tileData: any;
        }[];
        //@internal
        _tileQueueIds: Set<LayerId>;
        tileCache: LRUCache;
        //@internal
        _compareTiles: any;
        //@internal
        _tileImageWorkerConn: TileWorkerConnection;
        //@internal
        _renderTimestamp: number;
        //@internal
        _frameTiles: {
            empty: boolean;
            timestamp: number;
        };

        //@internal
        _terrainHelper: TerrainHelper;
        //@internal
        _tilePlaceHolder: any;
        //@internal
        _frameTileGrids: TileGrids;

        drawingCurrentTiles: WithUndef<boolean>;
        drawingChildTiles: WithUndef<boolean>;
        drawingParentTiles: WithUndef<boolean>;
        _backgroundSettleStart: number;
        _backgroundSettleUntil: number;
        _backgroundTileOpacity: number;
        _zoomSnapshotDominantZoom: number;
        avgMinAltitude: number;
        avgMaxAltitude: number;

        init() {
            this.version = 0;
            this.tilesInView = {};
            this.tilesLoading = {};
            this._parentTiles = [];
            this._childTiles = [];
            this._tileQueue = [];
            this._tileQueueIds = new Set();
            const tileSize = this.layer.getTileSize().width;
            // P0: Tile-size-proportional cache scaling can produce dangerously small
            // caches for small tiles (e.g. 256px tiles → 64 slots at default maxCache=256).
            // At high zoom (15+), the viewport alone can require 50-80 tiles, and with
            // preload margins and parent/child tiles the working set needs 120-200+ slots.
            // A floor of 128 prevents count-based eviction thrashing for small tiles,
            // while memory-budget eviction (maxTileCacheMemoryMB) still caps actual memory.
            // P0：按瓦片尺寸比例缩放缓存可能产生危险的小缓存
            // （如 256px 瓦片在默认 maxCache=256 下只有 64 个槽位）。
            // 高 zoom（15+）时仅视口就可能需要 50-80 个瓦片，加上预加载
            // 边距和父/子瓦片，工作集需要 120-200+ 个槽位。
            // 下限 128 防止小瓦片出现基于数量的驱逐抖动，
            // 同时内存预算驱逐（maxTileCacheMemoryMB）仍会封顶实际内存。
            const cacheSize = Math.max(128, this.layer.options['maxCacheSize'] * tileSize / 512 * tileSize / 512);
            this.tileCache = new LRUCache(cacheSize, (tile: Tile) => {
                this.deleteTile(tile);
            });
            // Memory-budget-based eviction: evict tiles when they exceed
            // a configurable memory limit (default 96MB), not just when count exceeds cacheSize.
            // This prevents unbounded memory growth from high-DPI or large tiles.
            // 基于内存预算的驱逐：当瓦片超过可配置的内存上限
            // （默认 96MB）时进行驱逐，而不仅仅在数量超过 cacheSize 时。
            // 防止高 DPI 或大尺寸瓦片导致的内存无限增长。
            if (GlobalConfig.memoryBudgetEviction && GlobalConfig.maxTileCacheMemoryMB > 0) {
                this.tileCache.setMaxMemory(GlobalConfig.maxTileCacheMemoryMB * 1024 * 1024);
            }
            this._tileCacheBaseMax = this.tileCache.max;
            // P1: pin the zoom-out parent pyramid in the tile cache.
            // Cached tiles whose zoom is BELOW the current tile zoom are the
            // parents needed when the user zooms out. Without protection, a
            // zoom-in burst floods the LRU with high-zoom tiles and evicts
            // these parents, so the next zoom-out has to re-fetch them over
            // the network (for VT: re-fetch + re-parse → visible gaps at the
            // moment of zoom-out). Pinned entries are capped at 20% of cache
            // slots (min 8, max 32) and memory-budget eviction still applies.
            // P1：把缩小时需要的父级金字塔 pin 在瓦片缓存里。
            // 缓存中 zoom 低于当前 tileZoom 的瓦片正是用户缩小时需要的父级；
            // 若无保护，zoom-in 洪峰会用高 zoom 瓦片灌满 LRU 并把它们驱逐，
            // 下一次缩小时父级要重新走网络（VT 还要重新解析）→ 缩小瞬间缺块。
            // pin 上限为缓存槽位的 20%（min 8 / max 32），
            // 内存预算驱逐仍然生效。
            if (GlobalConfig.zoomOutParentPin !== false) {
                // 【大幅缩放防跳变】**栅格图层**的 pin 范围收紧为"与当前层级差 ≤ N 级"的祖先。
                // 旧判定 z < tileZoom 对所有低层级一视同仁，而 LRUCache 的 pin 是
                // 先到先得：z2/z3 这类首屏加载的整图概览瓦片最早进缓存、恒满足条件，
                // 把 25 个名额**全部占满**（实测 pinnedByZ = {2:10, 3:15}），
                // 真正会被用作背景的 z9~z12 一片都 pin 不上。
                // 一次大幅放大随即驱逐 z6~z12 共 118 片（z11 占 51 片），
                // _findParentTile 找不到近邻祖先，只能落到 z5/z7 的超粗层级——
                // 放大 2^7 倍后是整片糊块，整屏亮度瞬间跳变（实测 111 → 253.7）。
                // 背景应为"最近已加载祖先"，名额应优先留给近邻层级；
                // 层级差超出范围的概览瓦片让出名额（_isProtected 会重新校验并自动解除）。
                // 矢量瓦片图层保持原判定（z < tileZoom）：其 pin 的目的是避免缩小时
                // 父级重新走网络 + 重新解析（见 §28），与栅格的背景语义不同，不在此改动。
                const isRasterPin = !(this.layer as any)?.isVectorTileLayer;
                const rasterAncestorGap = Math.max(1, Number(GlobalConfig.zoomOutParentPinMaxGap) || 3);
                // pin 上限：矢量维持 20%（min 8 / max 32）；栅格提高到 50%——
                // 近邻几级的视口瓦片就有数十片，25 个名额装不下。pinned 数会计入
                // 动态扩容的 pinHeadroom，缓存会相应扩容给新层级腾位置；
                // 内存预算驱逐仍然生效，不会无界增长。
                const tileZoomGap = (tile: Tile): number => {
                    const info = tile && tile.info;
                    const z = info && info.z;
                    const curZ = this._tileZoom;
                    if (typeof z !== 'number' || typeof curZ !== 'number') {
                        return NaN;
                    }
                    return curZ - z;
                };
                this.tileCache.setPinCheck((tile: Tile) => {
                    const diff = tileZoomGap(tile);
                    if (!(diff >= 1)) {
                        return false;
                    }
                    // 栅格：只 pin 近邻祖先，名额不被最低层级独占
                    if (isRasterPin) {
                        return diff <= rasterAncestorGap;
                    }
                    return true;
                },
                    isRasterPin
                        ? Math.max(16, Math.floor(this.tileCache.max * 0.5))
                        : Math.min(32, Math.max(8, Math.floor(this.tileCache.max * 0.2))),
                    // pin 优先级：层级差越小越优先（近邻祖先最可能被用作背景）。
                    // LRUCache 的名额竞争原本是"先到先得"——z7/z8 这类较远祖先先被遍历到
                    // 就占满名额，真正需要的 z11/z12 反而 pin 不上。设置优先级后，
                    // 名额满时近邻祖先会替换掉最远的已 pin 条目。
                    isRasterPin ? (tile: Tile) => tileZoomGap(tile) : undefined);
            }
            // 【§29】条数驱逐最小年龄保护：高 zoom 稳态（z17/pitch55）下每帧
            // ~115 次 add 触达超出有效槽位（max - pinned），同帧插入的父级/当前
            // 瓦片在帧末被 shrink 挤出 → 下一帧 cache miss → 网络重载 +
            // createImageBitmap 解码洪峰（真机 190 次/秒 loadTile、FPS 12）。
            // minAge 让"刚插入 <1200ms"的条目豁免条数驱逐（内存预算驱逐不受
            // 保护），驱逐目标转向较老条目；全员年轻回退旧行为防死锁。
            // 详见 GlobalConfig.tileCacheEvictMinAge / tileCacheEvictMinAgeMs。
            if (GlobalConfig.tileCacheEvictMinAge !== false) {
                this.tileCache.setEvictMinAge(GlobalConfig.tileCacheEvictMinAgeMs || 1200);
            }
            if (Browser.decodeImageInWorker && this.layer.options['decodeImageInWorker'] && (this.layer.options['renderer'] === 'gl' || !Browser.safari && !Browser.iosWeixin)) {
                this._tileImageWorkerConn = new TileWorkerConnection();
            }
            this._compareTiles = compareTiles.bind(this);
        }


        getCurrentTileZoom(): number {
            return this._tileZoom;
        }

        onZoomStart(param: any): void {
            this._updateZoomTransitionDirection(param);
        }

        onZooming(param: any): void {
            this._updateZoomTransitionDirection(param);
        }

        onZoomEnd(param: any): void {
            delete this._zoomTransitionDirection;
            // Release zoom snapshot resources when zooming ends
            // These are only needed during zoom transitions for background rendering
            // 缩放结束时释放 zoom 快照资源。
            // 这些资源仅在缩放过渡期间用于背景渲染。
            this._clearZoomSnapshots();
            // P0: Vector tile grace period. After zoom ends, new-zoom tiles may still
            // be loading, but retireTiles' preserveStaleInViewOnVectorZooming guard
            // becomes false immediately. Without a grace period, the old tiles in
            // tilesInView are deleted on the next retireTiles call, causing the layer
            // to go completely blank ("出图后消失"). Keep them alive for 500ms after
            // zoom ends so the transition is seamless.
            // P0：矢量瓦片宽限期。缩放结束后，新 zoom 瓦片可能仍在加载，
            // 但 retireTiles 的 preserveStaleInViewOnVectorZooming 守卫会立即变 false。
            // 若无宽限期，tilesInView 中的旧瓦片会在下一次 retireTiles 调用时被删除，
            // 导致图层完全空白（"出图后消失"）。缩放结束后保留 500ms，
            // 使过渡无缝衔接。
            if ((this.layer as any).isVectorTileLayer) {
                this._vtZoomEndGraceUntil = now() + 300;
                this._vtZoomEndGraceStart = now();
            }
            this.setToRedraw();
        }

        _clearZoomSnapshots() {
            if (this._zoomSnapshotTiles && this._zoomSnapshotTiles.length) {
                this._zoomSnapshotTiles.length = 0;
            }
            if (this._stableZoomFrameTiles && this._stableZoomFrameTiles.length) {
                this._stableZoomFrameTiles.length = 0;
            }
        }

        draw(timestamp: number, context): number {
            const map = this.getMap();
            // 【§30·F4】首次绘制时刻：firstFramePyramidBias 的 boot 窗口起点
            if (this._bootTimestamp === undefined) {
                this._bootTimestamp = Date.now();
            }
            if ((this as any).isDrawable && !(this as any).isDrawable()) {
                return;
            }
            const mask2DExtent = this.prepareCanvas();
            if (mask2DExtent) {
                const layer = this.layer || {};
                const layerParent = layer.parent || {};
                if (layerParent.isMap && !mask2DExtent.intersects(this.canvasExtent2D)) {
                    this.completeRender();
                    return;
                }
            }

            if (this._renderTimestamp !== timestamp) {
                // maptalks/issues#10
                // 如果consumeTileQueue方法在每个renderMode都会调用，但多边形只在fxaa mode下才会绘制。
                // 导致可能出现consumeTileQueue在fxaa阶段后调用，之后的阶段就不再绘制。
                // 改为consumeTileQueue只在finalRender时调用即解决问题
                this._consumeTileQueue();
                this._computeAvgTileAltitude();
                this._renderTimestamp = timestamp;
            }


            let currentTiles;
            let hasFreshTiles = false;
            const frameTiles = this._frameTiles;
            if (frameTiles && timestamp === frameTiles.timestamp) {
                if (frameTiles.empty) {
                    return;
                }
                currentTiles = frameTiles;
            } else {
                // Recomputes the tile cover on every frame during any camera
                // change. The previous interactionTileCache skipped getTiles() when the
                // view center moved less than the tolerance, reusing the old tile grid
                // and its tileQueue. That left newly exposed areas blank during slow
                // drags and cursor-centered wheel zooms because the tiles covering those
                // regions were never requested. Performance is maintained through Tile
                // object idempotency (same key = same tile, no duplicate loads) rather
                // than skipping cover computation.
                // 在相机发生任何变化的每一帧都重新计算瓦片覆盖。
                // 之前的 interactionTileCache 在视图中心移动小于容差时跳过 getTiles()，
                // 复用旧的瓦片网格及其 tileQueue。这导致慢速拖拽和以光标为中心的
                // 滚轮缩放期间，新暴露的区域出现空白——因为这些区域的瓦片从未被请求。
                // 性能通过 Tile 对象的幂等性保证（相同 key = 相同瓦片，不会重复加载），
                // 而非跳过覆盖计算。
                if (!currentTiles) {
                    currentTiles = this._getTilesInCurrentFrame();
                    if (!currentTiles) {
                        // 【缩放闪烁修复·空网格帧兜底】layer.getTiles() 偶发返回空网格
                        // （目标层级刚跳变、以光标为中心缩放等边界组合）。
                        // 旧实现把本帧标记为 empty 并直接 return —— **整层这一帧不绘制**，
                        // 露出底下的白色背景，实测为单帧整屏白闪
                        // （逐帧亮度 103 → 242 → 103，瓦片集合前后完全一致）。
                        // 覆盖计算异常时保持上一帧的渲染集合。
                        // 这里回退到上一帧已缓存的瓦片继续绘制（只画已加载的，不发请求），
                        // 下一帧覆盖计算恢复后再正常调度。
                        const fallback = this._getEmptyGridFallbackTiles();
                        if (fallback) {
                            currentTiles = fallback;
                            // _getTilesInCurrentFrame 在空网格路径上清掉了这两个帧级状态，
                            // 回退绘制仍要用它们（透明度/过滤器/坐标换算）
                            this.layer._spatialRef = this.layer.getSpatialReference();
                            this.map = map;
                        } else {
                            this._frameTiles = { empty: true, timestamp };
                            this.completeRender();
                            return;
                        }
                    }
                    hasFreshTiles = true;
                    this._frameTiles = currentTiles;
                    this._frameTiles.timestamp = timestamp;
                    // 本级在途瓦片或本帧新入队的 z-1 垫底瓦片都会产生待发请求：
                    // hasQueuedUnderlay 为真时必须同样触发 loadTileQueue，
                    // 否则只有垫底候选、没有本级在途瓦片时队列不会发出。
                    // Both in-flight current-level tiles and z-1 underlay tiles queued this
                    // frame produce pending requests: when hasQueuedUnderlay is true the
                    // queue must still be flushed, otherwise a frame with only underlay
                    // candidates and no in-flight current tile would never send them.
                    if (currentTiles.loadingCount || currentTiles.hasQueuedUnderlay) {
                        this.loadTileQueue(currentTiles.tileQueue);
                    }
                }
            }
            const { tiles, childTiles, parentTiles, placeholders, loading, loadingCount, missedTiles, incompleteTiles, panCoverageRisk } = currentTiles;

            this._drawTiles(tiles, parentTiles, childTiles, placeholders, context, missedTiles, incompleteTiles, panCoverageRisk);
            // 【空网格帧兜底】记录本帧实际绘制的瓦片集合，供 getTiles() 偶发返回空网格的
            // 那一帧沿用（见 _getEmptyGridFallbackTiles）
            if (tiles && tiles.length) {
                this._lastFrameCurrentTiles = tiles;
                this._lastFrameParentTiles = parentTiles;
                this._lastFrameChildTiles = childTiles;
            }
            if (!loadingCount) {
                if (!loading) {
                    const holdBackgroundOnSettle = !!(
                        this._backgroundSettleUntil &&
                        this._backgroundSettleUntil > now() &&
                        (this._parentTiles.length || this._childTiles.length)
                    );
                    if (holdBackgroundOnSettle) {
                        // settling blend 的尾段里，继续保留旧层一两个短帧，
                        // 避免 current 已 ready 但背景刚好被清掉时出现细碎闪动。
                        this.setToRedraw();
                        return;
                    }
                    //redraw to remove parent tiles if any left in last paint
                    if (!map.isAnimating() && (this._parentTiles.length || this._childTiles.length)) {
                        this._parentTiles = [];
                        this._childTiles = [];
                        delete this._backgroundSettleStart;
                        delete this._backgroundSettleUntil;
                        this.setToRedraw();
                    }
                    this.completeRender();
                }
            }
            if (hasFreshTiles) {
                this.retireTiles();
            }
        }

        getTileGridsInCurrentFrame(): TileGrids {
            return this._frameTileGrids;
        }

        getCurrentTimestamp(): number {
            return this._renderTimestamp || 0;
        }

        //@internal
        /**
         * §24 背景瓦片最大层级差：图层 option 优先，其次 GlobalConfig。
         * 0 = 不限制（旧行为）。用于收敛 cascadeTiles 的整条祖先链与
         * zoom 快照 stale 瓦片，避免放大时低层级注记瓦片被拉伸数十倍。
         */
        _getMaxBackgroundZoomGap(): number {
            const layerGap = this.layer.options['maxBackgroundTileZoomGap'];
            if (typeof layerGap === 'number' && layerGap > 0) {
                return layerGap;
            }
            const globalGap = GlobalConfig.maxBackgroundTileZoomGap;
            return typeof globalGap === 'number' && globalGap > 0 ? globalGap : 0;
        }

        _getTilesInCurrentFrame() {
            const map = this.getMap();
            this.map = map;
            const layer = this.layer;
            /**
             * record spatial reference of current frame to avoid A large number of function(getSpatialReference) calls
             * 瓦片计算里会用到大量的 getSpatialReference 调用，这里记录当前帧的空间参考，避免重复调用
             * 其他的大量的重复函数调用,也可以采用类似的策略来提高性能
             */
            layer._spatialRef = layer.getSpatialReference();
            const terrainTileMode = layer._isPyramidMode() && layer.options['terrainTileMode'];
            const isVectorTileLayer = !!(layer as any).isVectorTileLayer;
            const panCoverageRisk = false;
            let tileGrids = layer.getTiles();
            this._frameTileGrids = tileGrids;
            tileGrids = tileGrids.tileGrids;
            if (!tileGrids || !tileGrids.length) {
                layer._spatialRef = null;
                this.map = null;
                return null;
            }
            const count = tileGrids.reduce((acc, curr) => acc + (curr && curr.tiles && curr.tiles.length || 0), 0);
            const nowTs = now();
            const baseMax = this._tileCacheBaseMax || this.tileCache.max;
            // 【§29】pinned 条数（zoom-out 父级金字塔占用的保护槽位）。
            // 动态扩容与 idle 收缩都要把它计入需求，否则高 zoom 稳态下
            // pinned 25 + 视口工作集 > max 时仍会发生同帧驱逐churn。
            const pinnedCount = this.tileCache._pinned ? this.tileCache._pinned.size : 0;
            const accountPins = GlobalConfig.dynamicCacheAccountPins !== false;
            if (map && map.isInteracting && map.isInteracting()) {
                this._dynamicCacheLastInteracting = nowTs;
            } else if (this.layer.options['dynamicCache'] !== false && this.tileCache.max > baseMax) {
                const lastInteracting = this._dynamicCacheLastInteracting || 0;
                const lastExpand = this._dynamicCacheLastExpand || 0;
                const idleTime = nowTs - Math.max(lastInteracting, lastExpand);
                if (idleTime > 5000) {
                    // 【§29】收缩目标不低于 pinned + 少量余量：pinned 无法被
                    // 驱逐（pinCheck 保护），若收缩目标低于 pinned 数，缓存会
                    // 立即超限并在下一次 add 重新扩容，形成 expand/shrink 抖动。
                    let shrinkTarget = baseMax;
                    if (accountPins && pinnedCount > 0) {
                        // 收缩下限同时计入 pinned 槽位与当前视口瓦片数 count，
                        // 避免静置 5 秒收缩瞬间将仍在屏显示的瓦片挤出 LRU 导致白洞。
                        const minFeasible = pinnedCount + count + Math.max(8, Math.ceil(baseMax / 8));
                        if (minFeasible > shrinkTarget) {
                            shrinkTarget = minFeasible;
                        }
                    }
                    this.tileCache.setMaxSize(shrinkTarget);
                }
            }
            if (this.layer.options['dynamicCache'] !== false && count >= (this.tileCache.max / 2)) {
                // 动态缓存：根据缩放级别自适应扩容上限。
                // 低缩放级别（0-11）：容量需求小，1.5x 够用。
                // 中缩放级别（12-14）：视口瓦片数开始指数增长，2.0x 缓冲。
                // 高缩放级别（15+）：视口需要 50-120 个瓦片，2.5x 避免频繁驱逐。
                // 扩容后静置 5s 会回落到 baseMax，不会长期推高峰值。
                // 【§29】headroom 计入 pinned 槽位：视口 count 之外还要容纳
                // 级联父级（pitch>0 时数十个）与 pinned 金字塔，原公式
                // count + baseMax/4 在 z17/pitch55 实测 120 < max(128) 永不
                // 扩容，是同帧驱逐churn的另一半根因。
                const currentZoom = map && map.getZoom && map.getZoom() || 0;
                const capMultiplier = currentZoom >= 15 ? 2.5 : (currentZoom >= 12 ? 2.0 : 1.5);
                const headroom = Math.max(8, Math.ceil(baseMax / 4));
                const pinHeadroom = accountPins ? pinnedCount : 0;
                // 【上限必须能装下当前真实调度量】maxCap 原本只按 baseMax × 倍数算（z<12 时
                // 128×1.5=192），是按平面模式的视口瓦片数定的。globe 高俯仰下真实可见瓦片
                // 就有 ~251 块（z11.5 / pitch 71°），上限比需求还小 → 无论怎么扩容都装不下，
                // 瓦片互相驱逐（thrashing），loadingCount 常年 12、一屏永远凑不齐。
                // count 是本帧调度总数，上限至少要盖住它，否则动态扩容形同虚设。
                const maxCap = Math.max(baseMax, Math.ceil(baseMax * capMultiplier), count + headroom + pinHeadroom);
                const expectedMax = Math.min(count + headroom + pinHeadroom, maxCap);
                if (expectedMax > this.tileCache.max) {
                    this.tileCache.setMaxSize(expectedMax);
                    this._dynamicCacheLastExpand = nowTs;
                }
            }
            let loadingCount = 0;
            let loading = false;
            const checkedTiles = {};
            const tiles = [],
                parentTiles = [], parentKeys = {},
                childTiles = [], childKeys = {},
                placeholders = [], placeholderKeys = {};
            //visit all the tiles
            const tileQueue = {};
            // Missing tile candidates collected per frame, then sorted by viewport
            // priority before the loadingLimit budget is consumed.
            // 缺失瓦片候选按帧收集，在消耗 loadingLimit 预算之前
            // 按视口优先级排序。
            const missingCandidates: { tile: any, isParentTile: boolean, distance: number }[] = [];
            // 【§48 最近父级垫底】z-1 未缓存父级的请求候选，独立预算、不占本级 loadingLimit
            const underlayCandidates: { tile: any, isParentTile: boolean, distance: number }[] = [];
            const parentUnderlay = GlobalConfig.tileParentUnderlay !== false &&
                !(this.layer as any).isVectorTileLayer && !terrainTileMode;
            const underlayBudget = Math.max(0, Number(GlobalConfig.tileParentUnderlayBudget) || 0);
            const preLoadingCount = this.markTiles();
            const loadingLimit = this._getLoadLimit();
            // 【父级回退请求限深】未缓存祖先允许发请求的最大层级差（0 = 不限制）
            const requestGapCfg = GlobalConfig.tileParentRequestMaxZoomGap;
            const requestGap = typeof requestGapCfg === 'number' && requestGapCfg > 0 ? requestGapCfg : 0;

            const l = tileGrids.length;
            // !this._terrainHelper can't be deleted as parent tiles are part of terrain skin, maptalks/issues#608
            const isFirstRender = this._tileZoom === undefined && layer.options['currentTilesFirst'] && !this._terrainHelper;
            // main tile grid is the last one (draws on top)
            this._tileZoom = tileGrids[0]['zoom'];

            // let dirtyParentTiles = null;
            let missingTiles = null;
            let incompleteTiles = null;
            if (terrainTileMode) {
                // dirtyParentTiles = new Set();
                missingTiles = [];
                incompleteTiles = new Map();
            }
            // 【§48 最近父级垫底】本帧视口网格内的本级瓦片 id 集合（跨所有 tileGrid），
            // 供判断"z-1 父级的子节点是否在视口内"。
            const gridTileIds: Record<string, 1> = {};
            if (parentUnderlay) {
                for (let gi = 0; gi < l; gi++) {
                    const list = tileGrids[gi] && tileGrids[gi].tiles;
                    if (!list) continue;
                    for (let tj = 0; tj < list.length; tj++) {
                        const t = list[tj];
                        if (t && t.id) {
                            gridTileIds[t.id] = 1;
                        }
                    }
                }
            }

            for (let i = 0; i < l; i++) {
                const tileGrid = tileGrids[i];
                // 视口中心惰性缓存：每个 tileGrid 内只取一次 extent 中心，
                // 供 _getTileDistanceToViewportCenter 为多个候选瓦片复用，
                // 避免逐瓦片重复计算 getCenter()。undefined 表示尚未取过，
                // null 表示该 grid 无 extent（距离按 Infinity 处理）。
                // Lazily cached viewport center: computed once per tileGrid and reused for
                // all candidate tiles by _getTileDistanceToViewportCenter, avoiding a
                // per-tile getCenter() call. undefined = not yet resolved, null = the grid
                // has no extent (distance treated as Infinity).
                let priorityCenter: { x: number; y: number } | null | undefined;
                const gridTiles = tileGrid['tiles'];
                const rawParents = tileGrid['parents'] || EMPTY_ARRAY;
                // §24 只保留与当前层级相近的已加载祖先用于背景/交叉淡入，
                // 更深祖先不再作为独立 mesh 绘制。
                // 真机基线 z12→18.6 时 cascadeTiles 会生成 z5..z17 的整条链，
                // z12 注记瓦片被放大 2^6 倍变成巨幅模糊字。
                const maxBgGap = this._getMaxBackgroundZoomGap();
                let parents = maxBgGap > 0 && rawParents.length ?
                    rawParents.filter(p => {
                        const z = p && p.z;
                        return !isNumber(z) || this._tileZoom - z <= maxBgGap;
                    }) : rawParents;
                // 【最近祖先回退】
                // layer.getTiles() 的金字塔是四叉树自顶向下细分的副产物：细分路径上的
                // **每一层中间节点**都被收进 parents（真机 z14 视口：z7/z8/z9/z10 各 1 片 +
                // z11×4 + z12×4，同一块屏幕被 6 个层级叠画）。后果：
                //   1) 稳定帧仍叠画 12 片背景（本级 15 片已全覆盖）；
                //   2) 缩放中背景层级在 z(n-2)↔z(n-6) 之间整批跳变（拼接缝、亮度跳变）；
                //   3) 请求配额被远祖先占用，最近父级迟迟不到位。
                // 采用的模型是：每个缺失的理想瓦片只取**一个**最近已加载祖先，
                // "最精细者胜、粗者只填空洞"。据此对 parents 做收敛
                // （见 _selectNearestAncestors）：按**已缓存状态**逐层判断——
                //   · 某节点的 4 个子节点只要有一个可用（已缓存，或子节点自身也是
                //     "将被请求的近父级"），父节点就不再单独保留；
                //   · 否则保留该节点（已缓存的直接作背景；未缓存且层级差在
                //     tileParentRequestMaxZoomGap 内的进入请求队列）。
                // 收敛后 parents 只剩"覆盖缺失区域的最精细一层"，帧间层级稳定。
                // 设 GlobalConfig.tileNearestAncestorFallback === false 回退旧的整条链。
                if (GlobalConfig.tileNearestAncestorFallback !== false && parents.length > 0) {
                    parents = this._selectNearestAncestors(parents);
                }
                // Always prioritize current-level tiles over parent fallback tiles.
                // Loads center viewport tiles first; parent tiles are only used
                // when already available or after current tiles have been requested.
                // Previously parents were loaded first during pan, which saturated the
                // loadingLimit budget with low-resolution fallback tiles and left the
                // actual viewport tiles blank (white screen).
                // 始终优先加载当前层级的瓦片，而非父级回退瓦片。
                // 先加载视口中心瓦片；父级瓦片仅在已可用或
                // 当前瓦片已请求之后才使用。
                // 此前平移时优先加载父级瓦片，导致低分辨率回退瓦片
                // 占满 loadingLimit 预算，实际视口瓦片反而空白（白屏）。
                // 【性能】parents 为空（绝大多数稳定帧）时直接复用 gridTiles，
                // 避免 mergeArray 每帧分配并拷贝一个瓦片数组（视口瓦片可达上百项）。
                const allTiles = (isFirstRender || !parents.length) ? gridTiles : mergeArray(gridTiles, parents);

                let placeholder;
                if (allTiles.length) {
                    placeholder = this._generatePlaceHolder(allTiles[0].res);
                }

                for (let j = 0, l = allTiles.length; j < l; j++) {
                    const tile = allTiles[j];
                    layer._debugTile(tile, '_getTilesInCurrentFrame');
                    const tileId = tile.id;
                    const isParentTile = !isFirstRender && j >= gridTiles.length;
                    //load tile in cache at first if it has.
                    let tileLoading = false;
                    const tilesCount = tiles.length;
                    if (this._isLoadingTile(tileId)) {
                        tileLoading = loading = true;
                        this.markCurrent(this.tilesLoading[tileId], true);
                    } else {
                        const cached = this.getCachedTile(tile, isParentTile);
                        if (cached) {
                            if (!isParentTile) {
                                if (cached.image && this.isTileFadingIn(cached.image)) {
                                    tileLoading = loading = true;
                                    this.setToRedraw();
                                }

                                if (this.isTileComplete(cached)) {
                                    tiles.push(cached);
                                    //（保留最近已加载父级作为纹理垫底）：以下两类瓦片下方都需要
                                    // 保留父级瓦片，否则会透出地图背景色：
                                    // 具体包括：
                                    // 1) 正在淡入的当前瓦片 —— 让淡入混合发生在影像之上
                                    // 2) 加载失败的瓦片（loadTime === 0 标记 onTileError 缓存）
                                    //    errored 瓦片不可渲染（isRenderable
                                    //    不含 errored），由保留的已加载父级垫底，避免该区域
                                    //    永久露底。
                                    // 地形模式下由 terrain 蒙皮自身的父级回退负责，避免双重叠加。
                                    if (!terrainTileMode && cached.image) {
                                        const needParentUnderlay = this.isTileFadingIn(cached.image) ||
                                            ((cached.image as any).loadTime === 0 && !this._isLoadingTile(tileId));
                                        if (needParentUnderlay) {
                                            const parentTile = this._findParentTile(tile);
                                            if (parentTile && this.isTileComplete(parentTile)) {
                                                const parentId = parentTile.info.id;
                                                if (parentKeys[parentId] === undefined) {
                                                    parentKeys[parentId] = parentTiles.length;
                                                    parentTiles.push(parentTile);
                                                }
                                            }
                                        }
                                    }
                                } else {
                                    tileLoading = true;
                                    if (terrainTileMode) {
                                        incompleteTiles.set(tileId, cached);
                                    }
                                }
                            } else if (this.isTileComplete(cached)) {
                                // Render cached parent tiles as background during zoom
                                // Without this, during zoom there's nothing to show where new tiles haven't loaded yet
                                // 缩放期间将缓存的父级瓦片渲染为背景。
                                // 否则缩放时，新瓦片尚未加载的区域将无内容可显示。
                                parentKeys[tileId] = parentTiles.length;
                                parentTiles.push(cached);
                            }
                        } else {
                            // 【父级回退请求限深】
                            // 未缓存的祖先瓦片：只有层级差在 tileParentRequestMaxZoomGap
                            // 以内才发请求。更深的祖先（如 z11 视口下的 z4/z5）覆盖范围
                            // 巨大、加载慢、对当前视口边际价值极低，且服务端常常没有该
                            // 层级数据——旧实现一律请求，失败后每帧重新入队形成死循环
                            // （tilesLoading 永不清零 → 静止时持续重绘 + 每帧多画数十片
                            // 父级背景）。已缓存的祖先不受此限，仍可随时作为背景绘制。
                            const gap = this._tileZoom - tile.z;
                            let isRequestable = !isParentTile ||
                                (requestGap > 0 ? gap <= requestGap : true);
                            // 【§48 最近父级垫底】z-1 未缓存父级：只有当它的某个 z 级子节点
                            // 在本帧视口网格内且此刻未缓存（本级确实缺这一块）时才请求，
                            // 且走独立预算（见下方 underlayCandidates 消费段），不占本级配额。
                            // 本级子节点已全覆盖（或一个都不在网格内）的 z-1 不请求——
                            // 这是与 tileNearestParentAlways（全量请求）的本质区别，
                            // 飞行动画/倾斜时请求数不会随层级翻倍。
                            let isUnderlay = false;
                            // 缩放进行中（飞行动画/滚轮）不为垫底发请求：层级每帧都在变，
                            // 本层 z-1 请求到了也基本被越过（实测飞行动画 9 个层级每层多请求
                            // ~7 块，几乎零收益）；只复用已缓存的 z-1。缩放停止后再为剩余
                            // 缺失处精准请求——那才是用户盯着看、真正需要垫底的阶段。
                            const underlayRequestAllowed = parentUnderlay && !(map && map.isZooming && map.isZooming());
                            if (isRequestable && isParentTile && underlayRequestAllowed && gap === 1) {
                                const need = this._parentUnderlayNeeded(tile, tileGrid, gridTileIds);
                                if (need > 0) {
                                    isUnderlay = true;
                                    // 不把 loading 置真：垫底请求不阻塞本级 completeRender
                                }
                                isRequestable = need > 0;
                            } else if (isRequestable && isParentTile && parentUnderlay && gap === 1) {
                                // 缩放中：z-1 一律不请求（isRequestable=false），但不置 loading
                                // （loading 仅在本级瓦片请求时置真，见下方 !isUnderlay 分支）。
                                // During zoom: z-1 is never requested (isRequestable=false) and
                                // loading is left untouched (loading is only set for
                                // current-level requests, see the !isUnderlay branch below).
                                isRequestable = false;
                            }
                            if (!isUnderlay) {
                                // 仅本级瓦片请求置 loading：垫底（underlay）请求不阻塞本级
                                // completeRender，因此绝不让它把 loading/tileLoading 翻真。
                                // loading = 是否需要 wait 本级 completeRender，tileLoading = 标注
                                // 本瓦片处于在途态，二者在本级请求时必须同真、否则都不动，
                                // 避免出现 tileLoading=true 而 loading 仍为假的半状态。
                                // Only current-level requests set loading: underlay (z-1) requests
                                // must not block the current-level completeRender, so they never
                                // flip loading/tileLoading to true. For current-level requests the
                                // two flags move together, avoiding a half state where
                                // tileLoading is true while loading is still false.
                                tileLoading = isRequestable;
                                if (tileLoading) loading = true;
                            }
                            // Defer queue insertion until after all tiles have been
                            // visited. This lets us sort missing tiles by viewport
                            // priority (current before parent, center before edge)
                            // before the loadingLimit budget is consumed.
                            // 推迟入队，直到所有瓦片访问完毕。
                            // 这样可以在消耗 loadingLimit 预算之前，按视口优先级
                            // （当前层优先于父级、中心优先于边缘）对缺失瓦片排序。
                            if (isRequestable && !this._tileQueueIds.has(tile.id)) {
                                // 首次需要评估候选时惰性取视口中心，之后同一 grid 内复用。
                                // Resolve the viewport center lazily on the first candidate and
                                // reuse it for the rest of this grid.
                                if (priorityCenter === undefined) {
                                    priorityCenter = tileGrid.extent ? tileGrid.extent.getCenter() : null;
                                }
                                const candidate = {
                                    tile,
                                    isParentTile,
                                    distance: this._getTileDistanceToViewportCenter(tile, priorityCenter)
                                };
                                if (isUnderlay) {
                                    underlayCandidates.push(candidate);
                                } else {
                                    missingCandidates.push(candidate);
                                }
                            }
                        }
                    }

                    if (terrainTileMode && !isParentTile) {
                        if (tiles.length === tilesCount) {
                            missingTiles.push(tile);
                        } else {
                            checkedTiles[tile.id] = 1;
                            // if (tile.parent) {
                            //     dirtyParentTiles.add(tile.parent);
                            // }
                        }
                    }

                    if (terrainTileMode) continue;
                    if (isParentTile) continue;
                    // VT 由 VectorTileLayerRenderer/Painter 自己维护 current/background 集合并分组淡入淡出，
                    // 不再走下方栅格瓦片的 childTiles/crossfade 保活逻辑，避免同一瓦片被重复纳入两种绘制路径。
                    if (isVectorTileLayer) continue;
                    // 【缩小方向反向 crossfade·子瓦片保活】淡出期间保留
                    // 子瓦片，避免反向淡出会话被掐断。
                    // 旧逻辑只为"仍在加载"的本级瓦片找子级；新层级瓦片加载完成的瞬间
                    // 它不再 loading，旧的高层级子瓦片立刻从 childTiles 消失——
                    // 反向 crossfade 会话还没推进就被掐断，退回硬切。
                    // 这里对本级瓦片额外检查：其子瓦片若正处在反向淡出会话中
                    // （由 GL 渲染器登记在 _reverseFadingChildren），继续纳入 childTiles，
                    // 直到会话结束（GL 侧淡出完成后自行注销）。
                    if (!tileLoading) {
                        const fadingChildren = this._reverseFadingChildren;
                        if (fadingChildren && fadingChildren.size && !checkedTiles[tileId]) {
                            checkedTiles[tileId] = 1;
                            const kids = this._findChildTiles(tile);
                            for (let ki = 0; ki < kids.length; ki++) {
                                const kid = kids[ki];
                                if (fadingChildren.has(kid.info.id) && !childKeys[kid.info.id]) {
                                    childTiles.push(kid);
                                    childKeys[kid.info.id] = 1;
                                }
                            }
                        }
                        continue;
                    }
                    if (checkedTiles[tileId]) continue;

                    checkedTiles[tileId] = 1;
                    if (placeholder && !placeholderKeys[tileId]) {
                        //tell gl renderer not to bind gl buffer with image
                        tile.cache = false;
                        placeholders.push({
                            image: placeholder,
                            info: tile
                        });

                        placeholderKeys[tileId] = 1;
                    }

                    const children = this._findChildTiles(tile);
                    if (children.length) {
                        children.forEach(c => {
                            if (!childKeys[c.info.id]) {
                                childTiles.push(c);
                                childKeys[c.info.id] = 1;
                            }
                        });
                    }
                    // _findChildTiles 可能只返回某个象限的更孙级瓦片（跨级），
                    // 数量凑够 4 块也未必覆盖整块父瓦片（实测最差仅覆盖 25%）。
                    // 只有"恰好 4 块且都是紧邻下一级（z+1）"才能保证完整覆盖，
                    // 否则仍需父级瓦片兜底。只比对引用/数组长度会漏判。
                    // _findChildTiles may return deeper grandchild tiles from a single
                    // quadrant, so finding four of them does not guarantee full coverage
                    // (measured worst case: only 25% covered). Only exactly four children
                    // that are all immediate (z+1) children guarantee full coverage;
                    // otherwise a parent tile is still needed as fallback.
                    if (children.length !== 4 || !children.every(child => child.info.z === tile.z + 1)) {
                        const parentTile = this._findParentTile(tile);
                        if (parentTile) {
                            const parentId = parentTile.info.id;
                            if (parentKeys[parentId] === undefined) {
                                parentKeys[parentId] = parentTiles.length;
                                parentTiles.push(parentTile);
                            }/* else {
                                //replace with parentTile of above tiles
                                parentTiles[parentKeys[parentId]] = parentTile;
                            } */
                        }
                    }
                }
            }

            // Sort missing tile candidates so viewport-center current tiles load
            // before edge tiles and parent fallback tiles. This is the key change
            // that eliminates white-screen flashes during panning.
            // During zoom-out: the viewport EXPANDS, revealing new areas at the edges.
            // Edge tiles are the most visible new gaps — prioritize them first by
            // sorting in descending distance order (edge-first).
            // During normal zoom/idle: center tiles remain most visible (center-first).
            // 对缺失瓦片候选排序，使视口中心的当前层瓦片先于
            // 边缘瓦片和父级回退瓦片加载。这是消除平移期间
            // 白屏闪烁的关键改动。
            // 缩小时：视口扩张，边缘暴露出新区域。边缘瓦片是最显眼的新空隙——
            // 按距离降序排序（边缘优先）。
            // 正常缩放/空闲时：中心瓦片最显眼（中心优先）。
            if (missingCandidates.length) {
                // P0: During zoom-out, the viewport EXPANDS and the new edge tiles
                // are the most visible gaps. All layer types (raster + vector) must
                // use edge-first sort during zoom-out so the newly exposed margins
                // fill first. Previously vector tiles used center-first even during
                // zoom-out, causing blank edges at high zoom levels.
                // P0：缩小时视口扩张，新的边缘瓦片是最显眼的空隙。
                // 所有图层类型（栅格 + 矢量）在缩小时都必须使用边缘优先排序，
                // 让新暴露的边缘先被填充。此前矢量瓦片即使在缩小时也用中心优先，
                // 导致高 zoom 级别出现空白边缘。
                const isZoomOut = map && map.isZooming && map.isZooming() &&
                    this._zoomTransitionDirection === -1;
                missingCandidates.sort((a, b) => {
                    // current tiles always win over parent fallback tiles
                    // 当前层瓦片始终优先于父级回退瓦片
                    if (a.isParentTile !== b.isParentTile) {
                        return a.isParentTile ? 1 : -1;
                    }
                    // During zoom-out, load edge tiles first (descending distance)
                    // to fill the newly exposed viewport margins.
                    // 缩小时先加载边缘瓦片（距离降序），填充新暴露的视口边缘。
                    return isZoomOut ? (b.distance - a.distance) : (a.distance - b.distance);
                });
                // 【已回退】曾试验"近父级优先请求"（近父级 → 本级 → 远祖先，带每帧
                // 1/3 配额）：被配额跳过的近父级候选不入队，下一帧 getTiles() 又把它们
                // 列为缺失，瓦片持续在途时形成"每帧重新收集 → 重新调度"的循环；
                // 且父级抢在本级前占用浏览器每主机 ~6 个连接，连续缩放时每一级都要
                // 先等一轮父级往返，本级出图被推迟（真机：缩放后持续掉帧、出图慢）。
                // 近父级能更早铺底的收益不足以抵消这些代价，恢复"本级恒优先"。
                // 【§48】本级预算不受在途 z-1 垫底请求挤占：preLoadingCount[0] 是 tilesLoading
                // 总数（含上一帧入队的垫底），若直接相减会让垫底抢走本级槽位（实测本级
                // 被挤到 q=6 而垫底占 5，par 仍为 0，比修复前更差）。垫底是 loadingLimit
                // **之外**的额外槽位（上限 tileParentUnderlayBudget），本级恒享完整预算。
                const underlayInFlight = parentUnderlay ? this._countUnderlayInFlight({}) : 0;
                const maxNew = loadingLimit > 0 ? Math.max(0, loadingLimit - preLoadingCount[0] + underlayInFlight) : missingCandidates.length;
                let candidateLimit = maxNew;
                let i = 0;
                for (; i < missingCandidates.length && (loadingLimit <= 0 || loadingCount < candidateLimit); i++) {
                    const { tile } = missingCandidates[i];
                    if (!this._tileQueueIds.has(tile.id)) {
                        // 进入本级候选队列的节点不再是垫底（层级切换后同一节点角色会变）
                        delete (tile as any).__underlay;
                        tileQueue[tile.id] = tile;
                        loadingCount++;
                    }
                }
                // 【在途请求治理】并发预算不足时，中止已远离当前视口的陈旧在途请求
                // 并用释放出的槽位继续入队更高优先级的候选。
                // 远离视口的陈旧请求立即中止；
                // 本引擎此前在平移期无条件保留所有在途请求，
                // 快速平移时旧视口请求占满每主机 ~6 条 HTTP 连接，
                // 当前视口瓦片排在连接池队尾——表现为出图慢、缺块。
                // 缩放期的保留策略（防白屏闪动）不受影响，仅平移时触发。
                if (loadingLimit > 0 && i < missingCandidates.length) {
                    const freed = this._abortStaleInFlightRequests(tileGrids);
                    if (freed > 0) {
                        candidateLimit += freed;
                        for (; i < missingCandidates.length && loadingCount < candidateLimit; i++) {
                            const { tile } = missingCandidates[i];
                            if (!this._tileQueueIds.has(tile.id) && !this._isLoadingTile(tile.id)) {
                                tileQueue[tile.id] = tile;
                                loadingCount++;
                            }
                        }
                    }
                }
            }

            // 【§48 最近父级垫底】z-1 未缓存父级按独立预算入队（本级候选已全部入队后才执行）：
            //   · 预算 = tileParentUnderlayBudget − 本层在途/已入队的 z-1 父级数，默认 4；
            //   · 不计入 loadingCount（不占本级 loadingLimit，也不让本级 completeRender 等它）；
            //   · 填洞能力强的优先（缺失子节点多的 z-1 先请求）。
            // 本级全部到达后，这些垫底瓦片若仍在途，由 retireTiles 正常清理。
            // 本帧是否新入队了垫底（z-1）瓦片：垫底不计入 loadingCount，若无此标记，
            // 只有垫底候选的帧会因 loadingCount 为 0 而被上层判定为"无需发请求"。
            // Whether a z-1 underlay tile was queued this frame. Underlays are excluded
            // from loadingCount, so without this flag a frame whose only candidates are
            // underlays would be seen by the caller as "nothing to send".
            let hasQueuedUnderlay = false;
            if (underlayCandidates.length && underlayBudget > 0) {
                // 只统计在途（上一帧已发出的）垫底；本帧 tileQueue 的本级候选不含 z-1
                const inFlightUnderlay = parentUnderlay ? this._countUnderlayInFlight({}) : 0;
                let slots = underlayBudget - inFlightUnderlay;
                if (slots > 0) {
                    // 缺失子节点数在收集时记在 tile.__underlayNeed 上（_parentUnderlayNeeded）
                    underlayCandidates.sort((a, b) => ((b.tile.__underlayNeed || 0) - (a.tile.__underlayNeed || 0)) || (a.distance - b.distance));
                    for (let ui = 0; ui < underlayCandidates.length && slots > 0; ui++) {
                        const { tile } = underlayCandidates[ui];
                        if (this._tileQueueIds.has(tile.id) || this._isLoadingTile(tile.id)) {
                            continue;
                        }
                        // 显式标记为垫底请求：_countUnderlayInFlight 据此把它从本级预算中剔除
                        tile.__underlay = true;
                        tileQueue[tile.id] = tile;
                        hasQueuedUnderlay = true;
                        slots--;
                    }
                }
            }

            // 遍历 missingTiles ，
            const missedTiles = [];
            if (terrainTileMode) {
                for (let i = 0; i < missingTiles.length; i++) {
                    const tile = missingTiles[i].info ? missingTiles[i].info : missingTiles[i];
                    if (!tile.parent || checkedTiles[tile.id]) {
                        continue;
                    }

                    const { tiles: children, missedTiles: childMissedTiles } = this._findChildTiles(tile);
                    if (children.length) {
                        pushIn(tiles, children);
                        pushIn(missedTiles, childMissedTiles);
                        continue;
                    } else if (incompleteTiles.has(tile.id)) {
                        tiles.push(incompleteTiles.get(tile.id));
                        incompleteTiles.delete(tile.id);
                        continue;
                    }

                    checkedTiles[tile.id] = 1;
                    missedTiles.push(tile);
                    // continue;

                    // // 以下是瓦片合并的优化，但一方面优化效果并不明显，且让渲染逻辑变得复杂，故暂时放弃
                    // if (dirtyParentTiles.has(tile.parent) || tile.z < this._tileZoom) {
                    //     // 如果sibling tile已经被加载过，或者是远处的上级瓦片，则直接加入missedTiles
                    //     checkedTiles[tile.id] = 1;
                    //     missedTiles.push(tile);
                    // } else {
                    //     // 遍历当前级别瓦片，如果四个sibling tile都没有加载，则把parentTile加入到missedTiles，减少要处理的瓦片数量
                    //     let parentTile = parentKeys[tile.parent];
                    //     if (parentTile || parentTile === null) {
                    //         // parentTile已被处理过
                    //         // 1. parentTile存在，则parentTile已经被加入到missedTile，作为parentTile的儿子瓦片的tile可以忽略
                    //         // 2. parentTile不存在，则把当前瓦片加入到missedTile
                    //         if (parentTile === null) {
                    //             checkedTiles[tile.id] = 1;
                    //             missedTiles.push(tile);
                    //         }
                    //         continue;
                    //     }
                    //     // 只查询上一级的parentTile
                    //     parentTile = this._findParentTile(tile, 1) || undefined;
                    //     if (parentTile && parentTile.image) {
                    //         // 父级瓦片存在，则把parentTile放入到tiles列表直接绘制
                    //         tiles.push(parentTile);
                    //         parentKeys[tile.parent] = parentTile;
                    //     } else {
                    //         const parentTileInfo = layer.tileInfoCache.get(tile.parent);
                    //         // 根据parentTileInfo是否存在，选择把parentTileInfo或者tile加入到missedTiles
                    //         if (parentTileInfo) {
                    //             if (!checkedTiles[parentTileInfo.id]) {
                    //                 checkedTiles[parentTileInfo.id] = 1;
                    //                 missedTiles.push(parentTileInfo);
                    //             }
                    //             parentKeys[tile.parent] = parentTileInfo;
                    //         } else {
                    //             checkedTiles[tile.id] = 1;
                    //             missedTiles.push(tile);
                    //             parentKeys[tile.parent] = null;
                    //         }
                    //     }
                    // }
                }
            }

            this.tileCache.shrink();

            // if (parentTiles.length) {
            //     childTiles.length = 0;
            //     this._childTiles.length = 0;
            // }
            layer._spatialRef = null;
            this.map = null;
            return {
                childTiles, missedTiles, parentTiles, tiles, incompleteTiles: incompleteTiles && Array.from(incompleteTiles.values()), placeholders, loading, loadingCount, hasQueuedUnderlay, tileQueue, panCoverageRisk
            };
        }

        /**
         * 【§48 最近父级垫底】判断未缓存的 z-1 节点 parent 是否值得请求：
         * 它的 4 个 z 级子节点中，落在**本帧视口网格内**且**此刻未缓存**的有几个。
         * 返回该数量（0 = 本级在该处已全覆盖或子节点都不在视口内，无需垫底）。
         * 只认"此刻已缓存"——正在加载的子节点这一帧还画不出来，仍需父级垫底。
         * 结果缓存在 parent.__underlayNeed 供入队排序使用。
         * @internal
         */
        _parentUnderlayNeeded(parent: any, tileGrid: any, gridTileIds: Record<string, 1>): number {
            const layer = this.layer;
            const cz = parent.z + 1;
            let need = 0;
            for (let dx = 0; dx < 2; dx++) {
                for (let dy = 0; dy < 2; dy++) {
                    const childId = layer._getTileId(parent.x * 2 + dx, parent.y * 2 + dy, cz);
                    if (!gridTileIds[childId]) {
                        continue;
                    }
                    if (!this.isTileCached(childId)) {
                        need++;
                    }
                }
            }
            parent.__underlayNeed = need;
            return need;
        }

        /**
         * 【§48 最近父级垫底】统计本层当前在途的垫底请求数量（占独立预算）。
         * 只认显式标记 info.__underlay：不能用「层级差 === 1」推断——飞行动画中
         * _tileZoom 每帧变化，上一帧的本级请求到这一帧会被误判为垫底而从
         * preLoadingCount 里扣除，导致本级超发（实测 cur=14~15 > limit 12）。
         * @internal
         */
        _countUnderlayInFlight(tileQueue: Record<string, any>): number {
            let n = 0;
            for (const id in this.tilesLoading) {
                const t = this.tilesLoading[id];
                if (t && t.info && (t.info as any).__underlay) {
                    n++;
                }
            }
            if (tileQueue) {
                for (const id in tileQueue) {
                    const t = tileQueue[id];
                    if (t && (t as any).__underlay) {
                        n++;
                    }
                }
            }
            return n;
        }

        /**
         * 【最近祖先回退】把 layer.getTiles() 给出的整条祖先链收敛为
         * "覆盖缺失区域的最精细一层"。
         *
         * 采用的语义：每个缺失的理想瓦片只取一个最近已加载
         * 祖先；已加载的子级优先于父级。本引擎的 parents 是
         * 四叉树细分路径上每一层中间节点的集合，直接全部绘制会让同一区域被 6 个层级
         * 叠画、且缩放时背景层级整批跳变。
         *
         * 算法（自细到粗）：某节点 z 的子节点（z+1）中，**落在视口网格内的那些**
         * 若此刻**全部已缓存可用**，该节点就不单独保留——它的区域已被更精细的
         * 瓦片完全覆盖。否则保留（已缓存的直接作背景填补未覆盖的角落，
         * stencil 层级化保证它只画在空洞处；未缓存且层级差在
         * tileParentRequestMaxZoomGap 内的进入请求队列）。
         * "可用"只认**此刻已缓存**：正在加载 / 将要请求 的节点这一帧画不出来，
         * 不能据此剔除更粗的已缓存祖先，否则那一帧没有任何背景。
         * 只看网格内子节点：视口边缘的节点常只有 2~3 个子节点落在视口内，
         * 网格外的与本帧画面无关。
         *
         * 这样：
         *   · 稳定帧（本级全覆盖）→ z-1 节点因其网格内子节点（本级）全可用而被剔除，
         *     逐级向上全部剔除 → parents 为空，不再叠画背景；
         *   · 跳转/缩放中间帧 → 未加载的本级位置露出其最近的已缓存祖先；
         *   · 帧间层级稳定：节点是否保留只取决于子节点的缓存状态，而缓存状态
         *     单调（未加载→已加载），节点只会"从保留变为剔除"，不会来回翻转。
         *
         * @param parents  layer.getTiles() 给出的祖先节点（金字塔中间节点）
         * @internal
         */
        _selectNearestAncestors(parents: any[]): any[] {
            const layer = this.layer;
            // 节点 id → 本轮"已可用"（此刻已缓存，会被绘制）。
            // 注意：**正在加载 / 将要请求 的节点不计入**——它们这一帧还画不出来，
            // 若据此剔除更粗的已缓存祖先，这一帧就没有任何背景（白块）。
            const available: Record<string, 1> = {};
            // 视口网格内出现过的节点 id（本级 + 祖先），用于判断"子节点是否在网格里"
            const inGrid: Record<string, 1> = {};
            for (let i = 0; i < parents.length; i++) {
                const p = parents[i];
                if (p && p.id) {
                    inGrid[p.id] = 1;
                }
            }
            const grids = this._frameTileGrids && this._frameTileGrids.tileGrids;
            if (grids) {
                for (let g = 0; g < grids.length; g++) {
                    const list = grids[g] && grids[g].tiles;
                    if (!list) continue;
                    for (let i = 0; i < list.length; i++) {
                        const t = list[i];
                        if (!t || !t.id) continue;
                        inGrid[t.id] = 1;
                        // 本级瓦片：已缓存才"可用"；仅加载中不算（同上）
                        if (this.isTileCached(t.id)) {
                            available[t.id] = 1;
                        }
                    }
                }
            }
            // 按层级从细到粗处理：z 大的先决定，供 z 小的判断子节点是否可用
            const sorted = parents.slice().sort((a, b) => (b.z || 0) - (a.z || 0));
            const keep: any[] = [];
            for (let i = 0; i < sorted.length; i++) {
                const node = sorted[i];
                if (!node || !isNumber(node.z)) {
                    keep.push(node);
                    continue;
                }
                const cached = !!this.isTileCached(node.id);
                // 该节点在网格内的子节点（z+1）是否**全部**已可用。
                // 只看网格内的子节点：视口边缘的节点常只有 2~3 个子节点落在视口内，
                // 网格外的子节点与本帧画面无关，不参与判断。
                const cz = node.z + 1;
                let inGridChildren = 0;
                let allUsable = true;
                for (let dx = 0; dx < 2 && allUsable; dx++) {
                    for (let dy = 0; dy < 2; dy++) {
                        const childId = layer._getTileId(node.x * 2 + dx, node.y * 2 + dy, cz, node.layer);
                        if (!inGrid[childId]) {
                            continue;
                        }
                        inGridChildren++;
                        if (!available[childId]) {
                            allUsable = false;
                            break;
                        }
                    }
                }
                // 网格内子节点存在且全部已可用 → 该节点区域被更精细的瓦片完全覆盖，不再绘制，
                // 同时向上层祖先传播已覆盖状态，确保 z-2/z-4 等隔层祖先也能逐级剔除。
                // （子节点一个都不在网格里时无法判断覆盖关系，保守保留。）
                if (inGridChildren > 0 && allUsable) {
                    available[node.id] = 1;
                    continue;
                }
                keep.push(node);
                if (cached) {
                    available[node.id] = 1;
                }
            }
            return keep;
        }

        /**
         * 【缩放闪烁修复·空网格帧兜底】layer.getTiles() 返回空网格时，构造一份
         * "沿用上一帧画面"的当前帧瓦片集合：只含仍有效的已缓存瓦片，不发起新请求。
         * 候选顺序：上一帧的当前瓦片（优先，作为 tiles）→ 上一帧的父级/子级背景（作为 parentTiles）。
         * 全部失效（如冷启动首帧就为空）时返回 null，由调用方走原来的 empty 流程。
         * @internal
         */
        _getEmptyGridFallbackTiles() {
            const tiles: any[] = [];
            const parentTiles: any[] = [];
            const seen: Record<string, 1> = {};
            const pushValid = (tile: any, bucket: any[]) => {
                if (!tile || !tile.info || seen[tile.info.id]) {
                    return;
                }
                seen[tile.info.id] = 1;
                if (this.isValidCachedTile(tile) && this.isTileComplete(tile)) {
                    bucket.push(tile);
                }
            };
            // 上一帧作为"当前瓦片"绘制的集合（draw 中记录）
            const lastCurrent = this._lastFrameCurrentTiles;
            if (lastCurrent && lastCurrent.length) {
                for (let i = 0; i < lastCurrent.length; i++) {
                    pushValid(lastCurrent[i], tiles);
                }
            }
            // 没有记录时退回 tilesInView（retireTiles 会把上一帧视口内瓦片保留一段时间）
            if (!tiles.length && this.tilesInView) {
                for (const id in this.tilesInView) {
                    pushValid(this.tilesInView[id], tiles);
                }
            }
            const lastParents = this._lastFrameParentTiles;
            const lastChildren = this._lastFrameChildTiles;
            if (lastParents && lastParents.length) {
                for (let i = 0; i < lastParents.length; i++) {
                    pushValid(lastParents[i], parentTiles);
                }
            }
            if (lastChildren && lastChildren.length) {
                for (let i = 0; i < lastChildren.length; i++) {
                    pushValid(lastChildren[i], parentTiles);
                }
            }
            for (let i = 0; i < this._parentTiles.length; i++) {
                pushValid(this._parentTiles[i], parentTiles);
            }
            for (let i = 0; i < this._childTiles.length; i++) {
                pushValid(this._childTiles[i], parentTiles);
            }
            if (!tiles.length && !parentTiles.length) {
                return null;
            }
            // 空网格帧不派发新请求：tileQueue 置空、loading 置 false
            return {
                tiles,
                parentTiles,
                childTiles: [],
                placeholders: [],
                loading: false,
                loadingCount: 0,
                tileQueue: {},
                missedTiles: [],
                incompleteTiles: [],
                panCoverageRisk: false
            };
        }

        /**
         * Compute squared distance from a tile's center to the current tile grid's
         * viewport center. Used to prioritize loading center tiles first.
         * center 由调用方预先算好并传入（每个 tileGrid 只算一次），不再由本方法
         * 从 tileGrid 现取，避免逐瓦片重复 getCenter()。
         * The center is precomputed by the caller and passed in (once per tileGrid)
         * instead of being derived from tileGrid here, avoiding a per-tile getCenter().
         * @internal
         */
        _getTileDistanceToViewportCenter(tile: any, center: { x: number; y: number } | null): number {
            if (!center || !tile.extent2d) return Infinity;
            const tx = (tile.extent2d.xmin + tile.extent2d.xmax) / 2;
            const ty = (tile.extent2d.ymin + tile.extent2d.ymax) / 2;
            const dx = tx - center.x;
            const dy = ty - center.y;
            return dx * dx + dy * dy;
        }

        removeTileCache(tileId: TileId) {
            delete this.tilesInView[tileId];
            this.tileCache.remove(tileId);
        }

        isTileCachedOrLoading(tileId: TileId) {
            return this.tileCache.get(tileId) || this.tilesInView[tileId] || this.tilesLoading[tileId];
        }

        isTileCached(tileId: TileId) {
            const cached = this.tileCache.peek(tileId) || this.tilesInView[tileId];
            return !!(cached && cached.image);
        }

        isTileFadingIn(tileImage: Tile['image']) {
            return this.getTileFadingOpacity(tileImage) < 1;
        }

        //@internal
        _drawTiles(tiles, parentTiles, childTiles, placeholders, parentContext, missedTiles, incompleteTiles, panCoverageRisk) {
            let deferCurrentTilesOnZoom = false;
            let progressiveCurrentOpacity = 1;
            let zoomSnapshotActive = false;
            let progressiveReason = 'coverage-ready';
            const isVectorTileLayer = !!(this.layer as any).isVectorTileLayer;
            const isRasterTileLayer = !isVectorTileLayer;

            // FPS optimization: skip re-sorting and snapshot analysis
            // when tile composition hasn't changed since last frame
            // FPS 优化：当瓦片组成与上一帧相比无变化时，
            // 跳过重排序和快照分析。
            const map = this.getMap();
            const tilesLoadingCount = countKeys(this.tilesLoading);
            const drawStateKey = (tiles ? tiles.length : 0) + '|' +
                (parentTiles ? parentTiles.length : 0) + '|' +
                (childTiles ? childTiles.length : 0) + '|' +
                tilesLoadingCount + '|' +
                this._tileZoom;
            const sameDrawState = this._lastDrawStateKey === drawStateKey;

            if (parentTiles.length) {
                if (!sameDrawState || !this._parentTiles) {
                    parentTiles.sort(this._compareTiles);
                    this._parentTiles = parentTiles;
                }
            }
            if (childTiles.length) {
                if (!sameDrawState || !this._childTiles) {
                    this._childTiles = childTiles;
                    this._childTiles.sort(this._compareTiles);
                }
            }

            // Invalidate cached snapshot state when tile composition changes
            // 瓦片组成变化时，使缓存的快照状态失效
            if (!sameDrawState) {
                delete this._cachedSnapshotState;
                delete this._cachedSnapshotBackgroundTiles;
            }

            if (isRasterTileLayer && tiles && tiles.length) {
                const zoomDirection = this._zoomTransitionDirection;
                const captureStableOnSettledFrame = (!map || !map.isInteracting || !map.isInteracting()) && tilesLoadingCount === 0;
                const captureStableOnReadyZoomFrame = map && map.isZooming && map.isZooming() &&
                    tilesLoadingCount <= 1 &&
                    tiles.length >= 16;
                const captureStableOnZoomOutFrame = map && map.isZooming && map.isZooming() &&
                    zoomDirection === -1 &&
                    tilesLoadingCount <= 3 &&
                    tiles.length >= Math.max(12, parentTiles && parentTiles.length ? Math.ceil(parentTiles.length * 0.75) : 12);
                if (captureStableOnSettledFrame) {
                    this._captureStableZoomFrameTiles(tiles, 'settled-frame');
                } else if (captureStableOnZoomOutFrame) {
                    // zoom-out 的目标层级瓦片更稀疏，通常在"还没完全收齐"时就已经足够稳定。
                    // 提前把这批较低层级的 current tiles 记录成 stable frame，
                    // 能减少后续继续回缩时仍拿高 zoom 旧片做 snapshot 的块状感。
                    this._captureStableZoomFrameTiles(tiles, 'zoom-out-ready-frame');
                } else if (captureStableOnReadyZoomFrame) {
                    this._captureStableZoomFrameTiles(tiles, 'zoom-ready-frame');
                }
            }
            const useStableZoomSnapshot = map && map.isZooming && map.isZooming() && isRasterTileLayer;
            const keepSnapshotWhileSettling = !useStableZoomSnapshot &&
                isRasterTileLayer &&
                this._zoomSnapshotTiles && this._zoomSnapshotTiles.length &&
                tilesLoadingCount > 0;
            const shouldKeepSnapshot = useStableZoomSnapshot || keepSnapshotWhileSettling;
            const preferSnapshotBackgroundOnZoom = useStableZoomSnapshot &&
                this._zoomSnapshotTiles && this._zoomSnapshotTiles.length > 0;
            if (shouldKeepSnapshot) {
                // FPS optimization: skip heavy snapshot collection when tile state unchanged
                // FPS 优化：瓦片状态无变化时跳过繁重的快照收集
                let snapshotState;
                if (sameDrawState && this._cachedSnapshotState && this._cachedSnapshotBackgroundTiles) {
                    snapshotState = this._cachedSnapshotState;
                } else {
                    snapshotState = this._collectZoomSnapshotTiles(tiles, this._stableZoomFrameTiles);
                    if (sameDrawState) {
                        this._cachedSnapshotState = snapshotState;
                    }
                }
                const shouldFreezeSnapshotRefreshOnZoom = useStableZoomSnapshot &&
                    this._zoomSnapshotTiles && this._zoomSnapshotTiles.length > 0 &&
                    tilesLoadingCount > 1 &&
                    !(snapshotState.source === 'stable-frame' &&
                        tilesLoadingCount <= 2 &&
                        snapshotState.tiles.length >= Math.max(12, Math.floor(this._zoomSnapshotTiles.length * 0.9)));
                if (snapshotState.tiles.length &&
                    !shouldFreezeSnapshotRefreshOnZoom &&
                    !this._hasSameTileSet(this._zoomSnapshotTiles, snapshotState.tiles)) {
                    this._zoomSnapshotTiles = snapshotState.tiles;
                    this._zoomSnapshotDominantZoom = snapshotState.dominantZoom;
                }
            } else if (this._zoomSnapshotTiles && this._zoomSnapshotTiles.length) {
                delete this._zoomSnapshotTiles;
                delete this._zoomSnapshotDominantZoom;
            }
            const noFrameTiles = (!tiles || !tiles.length) &&
                (((!parentTiles || !parentTiles.length) || preferSnapshotBackgroundOnZoom)) &&
                (!childTiles || !childTiles.length);
            const partialCoverageRisk = shouldKeepSnapshot &&
                tiles && tiles.length &&
                (((!parentTiles || !parentTiles.length) || preferSnapshotBackgroundOnZoom)) &&
                (!childTiles || !childTiles.length) &&
                countKeys(this.tilesLoading);
            // During panning (not zoom), show retained/stale tiles from
            // the previous viewport as fallback while new tiles are loading. Without this,
            // fast panning results in large white gaps because old tiles are removed from
            // the draw list before new ones arrive.
            // M平移（非缩放）期间，在新瓦片加载时，将上一个视口
            // 保留的旧瓦片作为回退显示。否则快速平移会产生大片白缝，
            // 因为旧瓦片在新瓦片到达之前就已从绘制列表中移除。
            panCoverageRisk = !shouldKeepSnapshot &&
                isRasterTileLayer &&
                map && map.isMoving && map.isMoving() &&
                !map.isZooming && !map.isZooming() &&
                tiles && tiles.length &&
                (!parentTiles || !parentTiles.length) &&
                (!childTiles || !childTiles.length) &&
                tilesLoadingCount > 0 &&
                this.tilesInView;
            // P0: Vector tile zoom coverage fallback. During zoom transitions, vector
            // tile layers often have no current-zoom tiles loaded yet, and unlike raster
            // they don't benefit from the snapshot/stable-frame system. Without this
            // fallback, the vector layer renders blank (white screen) for multiple
            // frames until new tiles arrive, causing severe flickering and the
            // "appears then disappears" bug. Use preserved tilesInView entries (kept
            // alive by retireTiles' preserveStaleInViewOnVectorZooming) as a scaled
            // background so there is never a blank frame during zoom.
            // Also extends into the 500ms grace period after zoom ends to prevent
            // the "出图后消失" gap.
            // P0：矢量瓦片缩放覆盖回退。缩放过渡期间，矢量瓦片图层往往还没有
            // 加载任何当前 zoom 的瓦片，且与栅格不同，它们无法受益于
            // 快照/稳定帧系统。若没有此回退，矢量图层在新瓦片到达前会
            // 连续多帧渲染空白（白屏），造成严重闪烁和"出现后又消失"的 bug。
            // 使用被保留的 tilesInView 条目（由 retireTiles 的
            // preserveStaleInViewOnVectorZooming 保活）作为缩放背景，
            // 保证缩放期间不出现空白帧。
            // 同时延伸到缩放结束后 500ms 宽限期内，防止"出图后消失"的空档。
            const inVectorGracePeriod = isVectorTileLayer &&
                !!(this._vtZoomEndGraceUntil) && now() < this._vtZoomEndGraceUntil;
            // P0 根本性修复（FPS 优化引入的缺陷）：VT 瓦片是渐进式加载（按视口
            // 距离排序，一次只补缺片），"部分覆盖"（tiles.length > 0 但未完全
            // 覆盖视口）是缩放停后的常态。原条件要求 (noFrameTiles || !tiles.length)
            // ——只要有一片 current 瓦片加载完成，背景注入即被切断，未加载区域
            // 直接白屏，已加载瓦片孤立显示，表现为"渲染异常 / 显示简化图形 /
            // 缩放闪烁后消失"。
            // 改为：VT 在缩放 / 宽限期内只要还有瓦片在加载且 tilesInView 有素材，
            // 就持续注入旧瓦片背景。current 瓦片绘制在背景之上（背景=非 current
            // 的旧 zoom 瓦片），已加载区域被精确覆盖，未加载区域显示旧 zoom 放大图，
            // 直到宽限期结束瓦片全部就位。
            const vectorZoomCoverageRisk = isVectorTileLayer &&
                (map && map.isZooming && map.isZooming() || inVectorGracePeriod) &&
                tilesLoadingCount > 0 &&
                this.tilesInView;
            // P0: 缩放停止（onZoomEnd）时 map.isInteracting() 会立即变 false（isZooming 已置 false），
            // 但此时新层级瓦片往往还在加载。如果背景注入仍要求 isInteracting，
            // 宽限期内的旧瓦片背景会直接失效，导致"瓦片出现后闪一下就消失"。
            // 宽限期（onZoomEnd 后 500ms+）内同样允许注入保留的旧瓦片背景。
            const interactingOrVectorGrace = !!(map && map.isInteracting && map.isInteracting()) || inVectorGracePeriod;
            // 【缩放闪烁修复·背景来源单一化】
            // 背景只有一个定义：缺失的理想瓦片的「最近已加载祖先」，
            // 由金字塔关系直接得到，渲染集合不会在两种来源间切换。
            // 本引擎的 parentTiles 已经是这个语义（_findParentTile / tileGrid.parents，
            // 目标层级跳变时旧层级瓦片恰好就是新层级的父级，全部在其中）。
            // 旧实现在此之上又把 childTiles 替换成"快照 / 稳定帧 / tilesInView"筛选出的
            // stale 瓦片，而快照在目标层级跳变等时机会被清空再重建，
            // 导致背景在「快照集合」与「金字塔祖先」之间逐帧切换
            // （实测单轮缩放 snap 在 0↔49/61 之间翻转 3 次，每次全图亮度跳 ±24~28）。
            // 统一模型下栅格图层缩放中不再做 stale 注入，背景只由 parentTiles 提供；
            // 仅当当前帧没有任何本级瓦片且也没有金字塔祖先时（冷启动直接跳级等），
            // 才回退到 stale 注入以防白屏。平移（panCoverageRisk）与矢量图层不受影响。
            const zoomingNow = !!(map && map.isZooming && map.isZooming());
            // 与 draw() 中的 unifiedFade 同一判定（本方法内 isRasterTileLayer 已定义）
            const unifiedFadeForCoverage = isRasterTileLayer && GlobalConfig.rasterUnifiedFade !== false;
            const rasterUnifiedSkipStale = unifiedFadeForCoverage && zoomingNow &&
                !panCoverageRisk && !vectorZoomCoverageRisk &&
                !(noFrameTiles && !(parentTiles && parentTiles.length) && !(childTiles && childTiles.length));
            if ((noFrameTiles || partialCoverageRisk || panCoverageRisk || vectorZoomCoverageRisk) && interactingOrVectorGrace && !rasterUnifiedSkipStale) {
                const staleTiles = [];
                // 【性能】直接循环构建 Set，避免 `.map().filter()` 每帧产生两个中间数组。
                const currentTileIds = new Set();
                if (tiles) {
                    for (let ti = 0; ti < tiles.length; ti++) {
                        const tid = tiles[ti] && tiles[ti].id;
                        if (tid) {
                            currentTileIds.add(tid);
                        }
                    }
                }
                const targetZoom = isNumber(this._tileZoom) ? this._tileZoom :
                    (tiles && tiles.length && tiles[0] && tiles[0].info ? tiles[0].info.z : undefined);
                const zoomDirection = this._zoomTransitionDirection;
                // During zoom-out, always allow zoom snapshot tiles as background.
                // Previously, high-zoom snapshots were blocked when parent tiles existed,
                // which caused blank/white areas when parent tiles provided insufficient
                // coverage. The snapshot tiles (from the previous higher zoom level) can
                // be scaled to fill the viewport and provide continuous visual content
                // while target-zoom tiles load. They will fade out as new tiles arrive.
                // 缩小时始终允许 zoom 快照瓦片作为背景。
                // 此前当父级瓦片存在时会阻止高 zoom 快照，在父级瓦片覆盖不足时
                // 造成空白/白区。快照瓦片（来自之前的更高 zoom 级别）可被缩放
                // 以填充视口，在目标 zoom 瓦片加载期间提供连续的视觉内容，
                // 并随新瓦片到达而淡出。
                const blockHighZoomSnapshotOnZoomOut = false;
                const backgroundSource = blockHighZoomSnapshotOnZoomOut ? null :
                    (preferSnapshotBackgroundOnZoom && this._zoomSnapshotTiles && this._zoomSnapshotTiles.length ?
                        this._zoomSnapshotTiles :
                        shouldKeepSnapshot && this._zoomSnapshotTiles && this._zoomSnapshotTiles.length ?
                            this._zoomSnapshotTiles : this.tilesInView);
                zoomSnapshotActive = backgroundSource === this._zoomSnapshotTiles;
                if (backgroundSource) {
                    for (const id in backgroundSource) {
                        const staleTile = backgroundSource[id];
                        if (!staleTile || currentTileIds.has(staleTile.id)) {
                            continue;
                        }
                        // VT 背景快照过滤：层级差达到 VT_STALE_ZOOM_GAP_MAX 时，旧瓦片放大作背景
                        // 只会造成"旧要素暂留"，直接跳过。缩小时（staleZ > targetZoom）无论层级差
                        // 大小都不注入高 zoom 子瓦片，避免旧高层级要素继续残留；放大时仍允许
                        // 小层级差的父级瓦片临时垫底。
                        if (vectorZoomCoverageRisk && staleTile.info) {
                            const staleZ = staleTile.info.z;
                            if (isNumber(staleZ) && isNumber(targetZoom)) {
                                if (Math.abs(staleZ - targetZoom) >= VT_STALE_ZOOM_GAP_MAX) {
                                    continue;
                                }
                                if (staleZ > targetZoom) {
                                    continue;
                                }
                            }
                        }
                        // §24 栅格/注记层：zoom 快照 stale 瓦片（真机基线为 z12）
                        // 在 z18 视口下会被拉伸 2^6 倍铺满全屏。允许图层通过
                        // maxBackgroundTileZoomGap 限制层级差；注记层是透明瓦片，
                        // 跳过旧注记只产生短暂透明空洞，不会有白块。
                        const maxBgGap = this._getMaxBackgroundZoomGap();
                        if (maxBgGap > 0 && staleTile.info) {
                            const staleZ = staleTile.info.z;
                            if (isNumber(staleZ) && isNumber(targetZoom) &&
                                Math.abs(staleZ - targetZoom) > maxBgGap) {
                                continue;
                            }
                        }
                        if (this.isValidCachedTile(staleTile)) {
                            staleTiles.push(staleTile);
                        }
                    }
                    // During fast panning, tilesInView may not cover
                    // all recently-visible areas after the viewport jumps by multiple
                    // tile widths. Fall back to the LRU tileCache for extra stale tiles
                    // within 1 zoom level of the current zoom to fill coverage gaps.
                    // 快速平移时，视口跳跃多个瓦片宽度后，
                    // tilesInView 可能无法覆盖所有刚可见的区域。
                    // 回退到 LRU tileCache，寻找与当前 zoom 相差 1 级以内的
                    // 额外旧瓦片来填补覆盖空隙。
                    if (panCoverageRisk && !zoomSnapshotActive && this.tileCache) {
                        // 【性能】直接循环构建 Set，避免 `.map()` 分配中间数组。
                        const staleSet = new Set();
                        for (let si = 0; si < staleTiles.length; si++) {
                            staleSet.add(staleTiles[si].id);
                        }
                        const staleZoom = Math.round(isNumber(targetZoom) ? targetZoom :
                            (map && map.getZoom ? map.getZoom() : 0));
                        // Iterate tileCache entries that may have been recently visible
                        // but already evicted from tilesInView. Limit search to avoid
                        // blocking the frame.
                        // 遍历 tileCache 中可能刚可见但已被逐出 tilesInView 的条目。
                        // 限制搜索量以避免阻塞当前帧。
                        let cacheChecked = 0;
                        const cacheKeys = this.tileCache.keys();
                        // Iterate from most-recent (end of usage order) for efficiency
                        // 为提高效率，从最近使用端（使用顺序末尾）开始遍历
                        for (let i = cacheKeys.length - 1; i >= 0 && cacheChecked < 24; i--) {
                            const entry = this.tileCache.peek(cacheKeys[i]);
                            cacheChecked++;
                            if (!entry || !entry.info) continue;
                            const tileZ = entry.info.z;
                            if (tileZ == null || Math.abs(tileZ - staleZoom) > 1) continue;
                            if (!staleSet.has(entry.id) && !currentTileIds.has(entry.id)) {
                                if (this.isValidCachedTile(entry)) {
                                    staleTiles.push(entry);
                                    staleSet.add(entry.id);
                                    if (staleTiles.length >= 48) break;
                                }
                            }
                        }
                    }
                }
                if (staleTiles.length) {
                    const staleTargetZoom = isNumber(this._tileZoom) ? this._tileZoom :
                        (tiles && tiles.length && tiles[0] && tiles[0].info ? tiles[0].info.z : undefined);
                    const filteredStaleTiles = map && map.isZooming && map.isZooming() ?
                        this._pickDirectionalSnapshotTiles(staleTiles, staleTargetZoom).tiles :
                        this._pickDominantZoomTiles(staleTiles).tiles;
                    childTiles = (filteredStaleTiles.length ? filteredStaleTiles : staleTiles).sort(this._compareTiles);
                    this._childTiles = childTiles;
                    if (partialCoverageRisk) {
                        const currentTileCount = tiles ? tiles.length : 0;
                        const staleTileCount = childTiles.length;
                        const loadingCount = countKeys(this.tilesLoading);
                        const estimatedTargetTileCount = Math.max(
                            staleTileCount,
                            currentTileCount + loadingCount,
                            currentTileCount
                        );
                        const coverageRatio = estimatedTargetTileCount ? currentTileCount / estimatedTargetTileCount : 1;
                        const freezeCurrentTilesOnZoom = zoomSnapshotActive && isRasterTileLayer && map && map.isZooming && map.isZooming();
                        const zoomingOut = freezeCurrentTilesOnZoom && this._zoomTransitionDirection === -1;
                        const visualTargetZoom = map && map.getZoom ? map.getZoom() : staleTargetZoom;
                        const highZoomSnapshotOnZoomOut = !!(
                            zoomingOut &&
                            isNumber(this._zoomSnapshotDominantZoom) &&
                            (
                                (isNumber(staleTargetZoom) && this._zoomSnapshotDominantZoom > staleTargetZoom) ||
                                (isNumber(visualTargetZoom) && this._zoomSnapshotDominantZoom > visualTargetZoom + 0.25)
                            )
                        );
                        // 进一步向 Leaflet 的 raster 交互策略靠拢：
                        // 只要仍处于交互期，就保持旧层 snapshot 稳定显示，
                        // 当前层级继续后台加载，但不在交互中参与上屏。
                        const readyByCoverage = currentTileCount >= Math.max(1, Math.ceil(estimatedTargetTileCount * 0.85));
                        const freezeCurrentTilesOnInteraction = freezeCurrentTilesOnZoom;
                        const settleReadyOnZoom = !highZoomSnapshotOnZoomOut &&
                            coverageRatio >= 0.95 &&
                            currentTileCount >= Math.max(8, Math.ceil(estimatedTargetTileCount * 0.9)) &&
                            loadingCount <= 2;
                        // Paints each loaded tile immediately at full opacity
                        // and fills uncovered areas with parent tiles. It never gates
                        // the whole current layer behind a coverage threshold: gating
                        // makes the visible map freeze on the old snapshot for a long
                        // time and then replace the entire layer at once when coverage
                        // finally passes - the classic "sudden whole-layer swap"
                        // flicker and unnatural loading feedback.
                        // Only freeze when there is literally nothing to paint yet.
                        // 将每个已加载的瓦片立即以全不透明绘制，
                        // 并用父级瓦片填充未覆盖区域。它从不在覆盖率阈值后
                        // 才放行整个当前层：门控会让可见地图长时间冻结在旧快照上，
                        // 待覆盖率最终达标时一次性替换整层——这就是典型的
                        // "整层突换"闪烁和不自然的加载反馈。
                        // 只有确实没有任何内容可绘制时才冻结。
                        const mustFreezeOnZoom = freezeCurrentTilesOnInteraction && currentTileCount === 0;
                        deferCurrentTilesOnZoom = mustFreezeOnZoom ||
                            (currentTileCount === 0 && loadingCount > 0);
                        // 安全兜底：冻结 current 的前提是背景（stale/child + parent）足以覆盖视口。
                        // 若背景不足，冻结会导致整屏空白直到瓦片补齐，此时必须退化为直接上屏
                        // current（已加载的瓦片立即显示 + 渐进透明度），未覆盖区域等待加载即可。
                        if (deferCurrentTilesOnZoom && currentTileCount > 0) {
                            const backgroundEstimateCount = childTiles.length +
                                (this._parentTiles ? this._parentTiles.length : 0);
                            if (backgroundEstimateCount < Math.max(4, Math.ceil(estimatedTargetTileCount * 0.6))) {
                                deferCurrentTilesOnZoom = false;
                                progressiveReason = 'background-insufficient';
                            }
                        }
                        // Paints every loaded tile at full opacity (1.0) during
                        // zoom. Partial opacity blending on current tiles (previous
                        // progressiveCurrentOpacity of 0.35-0.96) causes visual flicker
                        // because load-completion is uneven across tiles: some draw
                        // semi-transparent on top of fully opaque background tiles while
                        // others haven't loaded yet. The patchwork of opacity differences
                        // across the viewport reads as "blinking".
                        // Fix: current tiles always paint at full opacity. Cross-fade
                        // between zoom levels is handled exclusively by the background
                        // layer via backgroundTileOpacity settle animation, not by
                        // fading the foreground.
                        // 在缩放期间将每个已加载瓦片以全不透明（1.0）绘制。
                        // 对当前层瓦片做部分透明混合（此前的 progressiveCurrentOpacity
                        // 为 0.35-0.96）会导致视觉闪烁，因为瓦片加载完成时间不均：
                        // 一些瓦片半透明地绘制在全不透明背景瓦片之上，而另一些
                        // 尚未加载。视口中透明度的拼图式差异表现为"闪烁"。
                        // 修复：当前层瓦片始终以全不透明绘制。zoom 级别之间的
                        // 交叉淡变完全由背景层通过 backgroundTileOpacity 的
                        // settle 动画处理，而非淡出前景。
                        progressiveCurrentOpacity = 1;
                        if (freezeCurrentTilesOnInteraction && !mustFreezeOnZoom) {
                            if (settleReadyOnZoom) {
                                progressiveReason = 'zoom-settling-blend';
                            } else {
                                progressiveReason = 'interaction-snapshot-blend';
                            }
                        } else if (freezeCurrentTilesOnInteraction) {
                            progressiveReason = currentTileCount === 0 ? 'coverage-empty' : 'interaction-snapshot-freeze';
                        } else if (!deferCurrentTilesOnZoom) {
                            progressiveReason = 'coverage-and-loading-ready';
                        } else if (currentTileCount === 0) {
                            progressiveReason = 'coverage-empty';
                        } else if (!readyByCoverage) {
                            progressiveReason = 'coverage-incomplete';
                        } else {
                            progressiveReason = 'loading-busy';
                        }
                    }
                }
            }
            const currentTileCount = tiles ? tiles.length : 0;
            // 【VT boot 提速（首屏瓦片就绪前不淡入并全速消费）】
            // 首屏 boot 期标记：视口内首批 current 瓦片全部就绪（加载清零）之前，
            // 消费队列与逐瓦片淡入走 boot 加速通道，缩短首屏出图完成时间。
            // 15s 硬兜底：网络极慢时不再无限期占用加速通道。
            if (this._firstPaintDone !== true) {
                if ((tilesLoadingCount === 0 && currentTileCount > 0) ||
                    (this._bootTimestamp && Date.now() - this._bootTimestamp > 15000)) {
                    this._firstPaintDone = true;
                }
            }
            // 平移时保持当前瓦片的整体透明度为 1，仅通过每块瓦片相对父级/旧瓦片的
            // 淡入完成过渡。此前按覆盖率额外叠加 0.65～0.92 的全局透明度，会让不同
            // 到达时间的瓦片形成明暗拼图，并在加载结束时突然跳变。
            // Keep the current layer opaque as a whole while panning. Per-tile fading
            // over parent/stale tiles provides the transition; an additional coverage
            // based opacity creates a patchwork of different brightness levels.
            const zoomingOutWithSnapshot = !!(
                map && map.isZooming && map.isZooming() &&
                isRasterTileLayer &&
                this._zoomTransitionDirection === -1 &&
                zoomSnapshotActive
            );
            // Always keeps parent tiles as a fallback underneath the current
            // level during zoom: uncovered regions show the closest cached ancestor
            // instead of blank white. Suppressing parent fallback while a zoom snapshot
            // is active (previous code) left large holes whenever the snapshot tiles
            // (captured around the old view center) could not cover areas newly exposed
            // by cursor-centered wheel zoom. Keep the parent fallback unconditionally.
            // 在缩放期间始终将父级瓦片作为当前层之下的回退保留：
            // 未覆盖区域显示最近的缓存祖先瓦片，而非空白。
            // 此前代码在 zoom 快照激活时抑制父级回退，每当快照瓦片
            // （围绕旧视图中心捕获）无法覆盖以光标为中心的滚轮缩放
            // 新暴露的区域时，就会留下大洞。无条件保留父级回退。
            const backgroundParentSource = this._parentTiles;
            // 【缩放闪烁修复·背景来源单一化】统一模型下父级背景不做"主层级"筛选：
            // 旧实现缩放中只保留数量最多的一层祖先（_pickDominantZoomTiles /
            // _pickDirectionalSnapshotTiles），目标层级跳变时"主层级"从 z(n-1) 翻到 z(n)，
            // 背景集合整批更换。parentTiles 本身已是"每个缺失瓦片的最近已加载祖先"
            // （按最近已加载祖先回退），多层级祖先共存时由 stencil 层级化保证精细者胜、
            // 粗者只填空洞，不需要在这里筛选。
            // 【整屏白闪修复】直接使用**当前帧**的 parentTiles，而不是 this._parentTiles：
            // 后者在 draw() 收尾（无瓦片在加载时）会被清空，且仅在 drawStateKey 变化时
            // 才重新赋值；目标层级跳变后的首个"无加载"帧里它恰好为空，
            // 导致当前帧明明有 34 片父级瓦片却一片背景都不画 —— 画面只剩少量当前
            // 瓦片，其余露出白底（实测逐帧亮度 112 → 228 → 114 的单帧整屏白闪）。
            const backgroundParentTiles = unifiedFadeForCoverage ? parentTiles :
                (map && map.isZooming && map.isZooming() && backgroundParentSource && backgroundParentSource.length ?
                    (
                        this._zoomTransitionDirection === -1 ?
                            this._pickDirectionalSnapshotTiles(backgroundParentSource, isNumber(this._tileZoom) ? this._tileZoom : undefined).tiles :
                            this._pickDominantZoomTiles(backgroundParentSource).tiles
                    ) :
                    backgroundParentSource);
            const backgroundLoadingCount = countKeys(this.tilesLoading);
            const backgroundEstimatedTargetTileCount = Math.max(
                childTiles ? childTiles.length : 0,
                currentTileCount + backgroundLoadingCount,
                currentTileCount
            );
            const backgroundCoverageRatio = backgroundEstimatedTargetTileCount ? currentTileCount / backgroundEstimatedTargetTileCount : 1;
            // 【统一淡入模型】子级背景不再被抑制：该抑制依赖"快照存在"这一前提
            // （zoomingOutWithSnapshot），用于避免旧高层级瓦片与快照叠加。
            // 统一模型没有快照，缩小时旧高层级子瓦片就是"最上层完整后代"背景
            // （按最近已加载祖先回退），必须完整绘制；多层级共存由 stencil 层级化保证不叠加。
            const suppressChildBackgroundOnZoomOut = !unifiedFadeForCoverage && zoomingOutWithSnapshot &&
                !!(backgroundParentTiles && backgroundParentTiles.length) &&
                (
                    currentTileCount === 0 ||
                    deferCurrentTilesOnZoom ||
                    backgroundLoadingCount > 2 ||
                    backgroundCoverageRatio < 0.95 ||
                    currentTileCount < Math.max(backgroundParentTiles.length * 2, Math.ceil(backgroundEstimatedTargetTileCount * 0.75))
                );
            const backgroundChildTiles = suppressChildBackgroundOnZoomOut ? EMPTY_ARRAY : childTiles;
            const hasProgressiveBackground = !!(
                (backgroundChildTiles && backgroundChildTiles.length) ||
                (backgroundParentTiles && backgroundParentTiles.length)
            );
            if (map && map.isZooming && map.isZooming() &&
                isRasterTileLayer &&
                !deferCurrentTilesOnZoom &&
                currentTileCount > 0 &&
                tilesLoadingCount <= 2 &&
                progressiveCurrentOpacity === 1 &&
                progressiveReason === 'coverage-ready' &&
                !(zoomingOutWithSnapshot &&
                    isNumber(this._zoomSnapshotDominantZoom) &&
                    (
                        (isNumber(this._tileZoom) && this._zoomSnapshotDominantZoom > this._tileZoom) ||
                        (map && map.getZoom && this._zoomSnapshotDominantZoom > map.getZoom() + 0.25)
                    )) &&
                hasProgressiveBackground) {
                // Keeps the foreground at full opacity during the whole
                // transition and only fades the background layer out (via parent
                // mix in shader, via backgroundTileOpacity here).
                // Foreground opacity < 1 lets the background show through and adds
                // luminance on top of it (0.92 foreground + background alpha), which
                // reads as brightness pulsing while the background fades - the
                // remaining flicker after the defer-gate fix.
                // The foreground stays 1; the background alone fades to 0.
                // 在整个过渡期间保持前景全不透明，仅淡出背景层
                // （shader 中通过 parent mix 实现，这里通过
                // backgroundTileOpacity 实现）。
                // 前景透明度 < 1 会让背景透出并在其上叠加亮度
                // （0.92 前景 + 背景透明度），在背景淡出时表现为亮度脉动——
                // 这是 defer 门控修复后残留的闪烁。
                // 前景保持 1；仅背景单独淡出至 0。
                progressiveReason = 'zoom-settling-blend';
            }
            const nowTs = now();
            let backgroundTileOpacity = 1;
            // ---- Background tile cross-fade for VECTOR layers during zoom ----
            // The existing "settle" mechanism only activates for raster layers
            // (progressiveReason === 'zoom-settling-blend' requires isRasterTileLayer).
            // Vector layers previously had no background fade at all → text/symbol/
            // lines from parent/child zoom levels overlapped and never faded out.
            //
            // We use a clean two-phase approach (independent of raster settle):
            //   Phase 1 (zoom active): opacity 1 → 0.15 over 80 ms, then hold at 0.15
            //   Phase 2 (zoom ended):  opacity from → 1  over 80 ms (fade back in)
            // This avoids the raster settle's sawtooth flicker (reset every 120 ms).
            // ---- 矢量图层缩放期间的背景瓦片交叉淡变 ----
            // 现有的 "settle" 机制仅对栅格图层生效
            // （progressiveReason === 'zoom-settling-blend' 要求 isRasterTileLayer）。
            // 矢量图层此前完全没有背景淡变 → 来自父/子 zoom 级别的
            // 文本/符号/线重叠且永不淡出。
            //
            // 采用干净的两阶段方案（独立于栅格 settle）：
            //   阶段 1（缩放进行中）：透明度 1 → 0.15，历时 80ms，随后保持 0.15
            //   阶段 2（缩放结束后）：透明度 from → 1，历时 80ms（淡回）
            // 避免了栅格 settle 的锯齿闪烁（每 120ms 重置）。
            const isVectorZoomingWithBg = !isRasterTileLayer &&
                (map && map.isZooming && map.isZooming()) &&
                hasProgressiveBackground;

            if (isVectorZoomingWithBg) {
                // ---- ZOOM ACTIVE: fade out background tiles ----
                // ---- 缩放进行中：淡出背景瓦片 ----
                if (!this._bgFadeOutStart) {
                    this._bgFadeOutStart = nowTs;
                }
                const fadeElapsed = nowTs - this._bgFadeOutStart;
                // Faster fade (80ms instead of 120ms) with lower floor (0.15 instead
                // of 0.3) so that simplified geometry from parent/child zoom levels is
                // less visible during zoom.  Mirrors rapid cross-fade where
                // the background contribution drops quickly.
                // 更快的淡出（80ms 代替 120ms）与更低的下限（0.15 代替 0.3），
                // 使缩放期间父/子 zoom 级别的简化几何更不可见。
                // 快速交叉淡变一致——背景贡献迅速下降。
                const fadeProgress = Math.min(1, fadeElapsed / 80);
                backgroundTileOpacity = Math.max(0.15, 1 - fadeProgress);  // 1 → 0.15
                // Clear any pending fade-in (user started zooming again mid-fade)
                // 清除任何待处理的淡入（用户在淡出中途再次开始缩放）
                delete this._bgFadeInStart;
                delete this._bgFadeInStartValue;
                delete this._bgSettleOutStart;
            } else if (this._bgFadeOutStart != null) {
                // ---- ZOOM ENDED: hold at the low floor, then fade OUT to 0 ----
                // ---- 缩放结束：保持低透明度兜底，随后淡出至 0 ----
                // 按父瓦片语义（父瓦片保留到新瓦片可渲染、fadeDuration
                // 结束即移除）：缩放结束后旧 zoom 简化背景不再淡回 1.0 抢占视觉，
                // 而是保持 0.15 作为防白兜底。仅两种结束方式：
                // a) 新层级瓦片仍在加载（宽限期内）→ 持续保持 0.15；
                // b) 新瓦片加载完成 / 宽限期结束（背景注入停止）→ 160ms 快速淡出到 0。
                // 旧实现缩放一停就把简化背景淡回完全不透明并保持到宽限期结束，
                // 是「缩放停了之后简化图形满屏滞留」观感的直接来源。
                if (vectorZoomCoverageRisk) {
                    // 新层级瓦片仍在加载：保持 0.15 低透明度防白兜底
                    backgroundTileOpacity = 0.15;
                } else {
                    if (this._bgSettleOutStart == null) {
                        this._bgSettleOutStart = nowTs;
                    }
                    const settleElapsed = nowTs - this._bgSettleOutStart;
                    const settleProgress = Math.min(1, settleElapsed / 160);
                    backgroundTileOpacity = 0.15 * (1 - settleProgress);  // 0.15 → 0
                    if (settleProgress >= 1) {
                        // Fade-out complete → return to idle
                        // 淡出完成 → 回到空闲状态
                        backgroundTileOpacity = 0;
                        delete this._bgFadeOutStart;
                        delete this._bgSettleOutStart;
                    }
                }
            }

            // ---- Raster-layer settle (single monotonic decay) ----
            // ---- 栅格图层 settle（单次单调衰减） ----
            if (progressiveReason === 'zoom-settling-blend' && hasProgressiveBackground) {
                if (!this._backgroundSettleStart) {
                    this._backgroundSettleStart = nowTs;
                    this._backgroundSettleUntil = nowTs + 120;
                }
                // NOTE: the timer is intentionally NOT reset once expired.
                // Previously it was re-armed every 120 ms, so the background opacity
                // decayed 0.72 → 0 and then jumped straight back to 0.72, producing
                // the periodic sawtooth "flicker" during zoom. Now the opacity decays
                // once and holds at 0 until the settle condition stops being met.
                // 注意：计时器到期后刻意不重置。此前每 120ms 重新计时，
                // 导致背景透明度 0.72 → 0 后又立刻跳回 0.72，形成缩放期间的
                // 周期性锯齿"闪屏"。现在改为只衰减一次并保持在 0，
                // 直到不再满足 settle 条件才复位。
            } else if (!isVectorZoomingWithBg && this._bgSettleOutStart == null && this._bgFadeOutStart == null) {
                delete this._backgroundSettleStart;
                delete this._backgroundSettleUntil;
            }

            if (this._backgroundSettleStart && this._backgroundSettleUntil) {
                const settleDuration = Math.max(1, this._backgroundSettleUntil - this._backgroundSettleStart);
                const settleProgress = Math.min(1, Math.max(0, (nowTs - this._backgroundSettleStart) / settleDuration));
                // Only let raster settle override if vector fade hasn't already set a value
                // 仅当矢量淡变尚未设置值时，才允许栅格 settle 覆盖
                if (!isVectorZoomingWithBg && this._bgSettleOutStart == null && this._bgFadeOutStart == null) {
                    backgroundTileOpacity = Math.max(0, 0.72 * (1 - settleProgress));
                }
            }
            const mapCanvas = map.getRenderer().canvas;
            // 【统一淡入模型】栅格图层：屏幕每个像素只保留一层不透明 mesh，
            // 过渡只走片元内 crossfade（详见 GlobalConfig.rasterUnifiedFade 注释）。
            // 在此处声明，供下方背景绘制配额与淡入抑制两处判定共用。
            const unifiedFade = isRasterTileLayer && GlobalConfig.rasterUnifiedFade !== false;
            let drawBackground = true;
            let frameTileState = mapCanvas._frameTileState;
            if (!frameTileState) {
                frameTileState = mapCanvas._frameTileState = { timestamp: 0, count: 0 };
            }
            const mustDrawBackgroundOnZoom = !!(map && map.isZooming && map.isZooming() && hasProgressiveBackground);
            // P0: Layers with zero current tiles MUST draw background (parent/snapshot) tiles.
            // Suppressing background draw on a layer with no other content causes blank white
            // gaps on screen. The counter only limits redundant backgrounds on layers that
            // already have current-zoom coverage.
            // P0：当前瓦片数为零的图层必须绘制背景（父级/快照）瓦片。
            // 对没有其他内容的图层抑制背景绘制会导致屏幕出现空白白区。
            // 计数器仅限制已具备当前 zoom 覆盖的图层上的冗余背景。
            const hasNoCurrentTiles = currentTileCount === 0;
            if (this.layer.constructor === TileLayer || this.layer.constructor === WMSTileLayer) {

                // background tiles are only painted once for TileLayer and WMSTileLayer per frame.
                // 【统一淡入模型】背景是金字塔结构的一部分（精细者胜、粗者填空洞），
                // 不再受"每帧背景绘制配额"节流：该配额按同一帧内各栅格图层的请求
                // 先后分配，影像层/注记层/隐藏底图组的请求次序随加载状态变化，
                // 超额的图层当帧跳过背景 → 画面在"有/无背景"之间逐帧跳
                // （实测加载中(ld>0)与加载完成(ld=0)两种状态下整屏亮度差 ±12~22）。
                if (!unifiedFade &&
                    !mustDrawBackgroundOnZoom &&
                    !hasNoCurrentTiles &&
                    this._renderTimestamp === frameTileState.timestamp &&
                    frameTileState.count > map.options['tileBackgroundLimitPerFrame']) {
                    drawBackground = false;
                } else {
                    if (this._renderTimestamp !== frameTileState.timestamp) {
                        frameTileState.timestamp = this._renderTimestamp;
                        frameTileState.count = 1;
                    } else if (!hasNoCurrentTiles) {
                        frameTileState.count++;
                    }
                }
            }

            const context = { tiles, parentTiles: this._parentTiles, childTiles: this._childTiles, parentContext };
            this.onDrawTileStart(context, parentContext);

            // §24 缩放期间逐瓦片淡入：
            // 旧实现在"缩放中 + 背景 settle"期间把 layer.options.fadeAnimation
            // 强制置 false，新瓦片瞬间全不透明上屏，放大时没有过渡。
            // 现在只有 settle 期（背景层 alpha 正在衰减）保持抑制以避免双重混合；
            // 缩放进行中允许逐瓦片淡入，由 GL 渲染器用父级纹理做片元级 mix
            // （mesh 保持不透明，不与背景 alpha 叠加）。
            // GlobalConfig.tileFadeOnZoom === false 时完全回退旧行为。
            const isZooming = !!(map && map.isZooming && map.isZooming());
            const isSettling = !!(this._backgroundSettleUntil ||
                this._bgFadeOutStart != null || this._bgSettleOutStart != null);
            const isZoomingOrSettling = isZooming || isSettling;
            // 【缩放闪烁修复·统一淡入模型】
            // 栅格图层开启 rasterUnifiedFade 时（unifiedFade 已在上方声明），屏幕上每个
            // 像素只保留一层不透明 mesh：
            //   - 背景（父/子/快照）透明度恒为 1：它们只出现在新瓦片尚未覆盖的空洞处，
            //     由 stencil 层级化保证不会被重复叠加；
            //   - 当前瓦片不再乘 progressiveCurrentOpacity；
            //   - 过渡完全交给片元内 crossfade（mix(子, 父, t)，权重和恒为 1）。
            // 上面那段 settle / 两阶段衰减状态机保留不动（矢量图层仍依赖），
            // 只是在栅格图层上不再让其结果参与最终透明度。
            if (unifiedFade) {
                backgroundTileOpacity = 1;
                progressiveCurrentOpacity = 1;
            }
            // Expose the zoom/settle state to the GL renderer so updateFilter can keep
            // a stable mipmap-linear filter during the transition.
            // 将缩放/settle 状态暴露给 GL 渲染器，使 updateFilter 在过渡期间
            // 保持稳定的 mipmap-linear 过滤器。
            this._isZoomingOrSettling = isZoomingOrSettling;
            const fadeOnZoom = GlobalConfig.tileFadeOnZoom !== false;
            // 【VT boot 提速】首屏 boot 期（视口首批瓦片就绪前）抑制逐瓦片淡入，
            // 新瓦片即时全不透明上屏（首屏瓦片就绪前不淡入），
            // 消除首屏「瓦片逐片 300ms 淡入拉长首屏完成时间」的问题。
            const bootFadeSuppress = this._firstPaintDone !== true &&
                this._bootTimestamp && Date.now() - this._bootTimestamp <= 15000;
            // 【统一淡入模型】栅格图层不再因 settle 抑制逐瓦片淡入：
            // 旧实现在 settle 期把 fadeAnimation 置 false → 新瓦片硬切上屏，
            // 目标层级跳变的瞬间整屏瓦片集合更换却没有任何过渡，是缩放闪烁的
            // 另一根因。缩放中照常执行淡入（淡入进度纯时间驱动，
            // 与相机状态无关）。这里保留 isZooming && !fadeOnZoom（显式关闭时）与
            // 首屏 boot 抑制两项。
            const suppressFadeAnimation = (unifiedFade ? false : isSettling) ||
                (isZooming && !fadeOnZoom) || !!bootFadeSuppress;
            // 抑制期间 getTileFadingOpacity 只返回 1，不把 tileImage 永久标记为
            // fadeAnimationFinished，抑制结束后仍可继续淡入。
            this._suppressFadeAnimation = suppressFadeAnimation;
            const originalFadeAnimation = suppressFadeAnimation ? this.layer.options['fadeAnimation'] : undefined;
            if (suppressFadeAnimation) {
                this.layer.options['fadeAnimation'] = false;
            }

            if (drawBackground) {
                this.layer._silentConfig = true;
                this._backgroundTileOpacity = backgroundTileOpacity;

                this._drawChildTiles(backgroundChildTiles, parentContext);
                this._drawParentTiles(backgroundParentTiles, parentContext);

                delete this._backgroundTileOpacity;
                this.layer._silentConfig = false;
            }

            // Always paints loaded tiles. Hiding already-loaded current-level
            // tiles behind a "defer" gate, even when a background fallback exists,
            // produces jarring white gaps when the background (snapshot / parent) does
            // not perfectly cover every recently exposed pixel - which is the norm
            // during cursor-centered wheel zoom and slow pan drags. Loaded tiles are
            // drawn at progressiveCurrentOpacity (faded when background is rich, full
            // when background is thin), never hidden.
            // 始终绘制已加载的瓦片。即使存在背景回退，
            // 将已加载的当前层瓦片藏在 "defer" 门控之后，当背景（快照/父级）
            // 无法完美覆盖每个新暴露的像素时会产生刺眼的白缝——
            // 这在以光标为中心的滚轮缩放和慢速平移拖拽中是常态。
            // 已加载瓦片按 progressiveCurrentOpacity 绘制
            // （背景丰富时淡显，背景稀薄时全显），从不隐藏。
            this.drawingCurrentTiles = true;
            this._progressiveCurrentOpacity = progressiveCurrentOpacity;
            tiles.sort(this._compareTiles);
            this._drawCurrentTiles(tiles, parentContext);
            delete this._progressiveCurrentOpacity;
            delete this.drawingCurrentTiles;

            if (suppressFadeAnimation) {
                this.layer.options['fadeAnimation'] = originalFadeAnimation;
            }
            delete this._suppressFadeAnimation;
            delete this._isZoomingOrSettling;

            // placeholders.forEach(t => this._drawTile(t.info, t.image, parentContext));

            this.onDrawTileEnd(context, parentContext);

            // Cache the current draw state for the next frame to skip redundant computation
            // 缓存当前绘制状态供下一帧使用，跳过冗余计算
            this._lastDrawStateKey = drawStateKey;
        }

        _drawCurrentTiles(tiles, parentContext) {
            for (let i = 0, l = tiles.length; i < l; i++) {
                this._drawTileAndCache(tiles[i], parentContext);
            }
        }

        //@internal
        _drawChildTiles(childTiles, parentContext) {
            // _hasOwnSR 时，瓦片之间会有重叠，会产生z-fighting，所以背景瓦片要后绘制
            this.drawingChildTiles = true;
            childTiles.forEach(t => this._drawTile(t.info, t.image, parentContext));
            delete this.drawingChildTiles;
        }

        //@internal
        _drawParentTiles(parentTiles, parentContext) {
            this.drawingParentTiles = true;
            parentTiles.forEach(t => this._drawTile(t.info, t.image, parentContext));
            delete this.drawingParentTiles;
        }

        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        onDrawTileStart(context: RenderContext, parentContext: RenderContext) { }
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        onDrawTileEnd(context: RenderContext, parentContext: RenderContext) { }

        //@internal
        _drawTile(info, image, parentContext) {
            if (image) {
                this.drawTile(info, image, parentContext);
            }
        }

        drawTile(tileInfo: Tile['info'], tileImage: Tile['image'], parentContext?: RenderContext) {
        }

        //@internal
        _drawTileAndCache(tile: Tile, parentContext) {
            if (this.isValidCachedTile(tile)) {
                this.tilesInView[tile.info.id] = tile;
            }
            this._drawTile(tile.info, tile.image, parentContext);
        }

        drawOnInteracting(event: any, timestamp: number, context) {
            this.draw(timestamp, context);
        }

        checkIfNeedRedraw(): boolean {
            return !!this._tileQueue.length;
        }

        hitDetect(): boolean {
            return false;
        }

        /**
         * @private
         * limit tile number to load when map is interacting
         */
        //@internal
        _getLoadLimit(): number {
            const map = this.map || this.getMap();
            const maxConcurrent = GlobalConfig.maxConcurrentTileLoads;
            if (map.isInteracting()) {
                if (map.isZooming && map.isZooming()) {
                    const isVectorTileLayer = !!(this.layer as any).isVectorTileLayer;
                    if (!isVectorTileLayer) {
                        // Load aggressively during zoom to avoid white tiles
                        // but cap at maxConcurrent to prevent overwhelming the network/browser.
                        // During zoom-out, lower-zoom parent tiles are likely evicted from cache
                        // and must be fetched from network – apply a multiplier similar to pan
                        // to minimize blank areas during zoom-out transitions.
                        // 缩放期间激进加载以避免白瓦片，
                        // 但以 maxConcurrent 封顶，防止压垮网络/浏览器。
                        // 缩小时，低 zoom 父级瓦片很可能已被逐出缓存，
                        // 必须从网络获取——应用与平移类似的倍率，
                        // 尽量减少缩小过渡期间的空白区域。
                        const zoomOutMultiplier = this._zoomTransitionDirection === -1
                            ? Math.max(GlobalConfig.zoomOutLoadLimitMultiplier || 2.5, 1)
                            : 1;
                        const zoomLimit = maxConcurrent > 0
                            ? Math.min(Math.ceil(maxConcurrent * zoomOutMultiplier), maxConcurrent)
                            : 0;
                        return Math.max(zoomLimit, maxConcurrent > 0 ? Math.min(maxConcurrent, 16) : 0);
                    }
                    // P0: Vector tile layers need aggressive concurrency during zoom
                    // because each tile requires network fetch + parsing/decoding, and
                    // the default loadingLimitOnInteracting (6) causes severe queuing
                    // delays. Match raster behavior by using maxConcurrent with zoom-out
                    // multiplier, but use loadingLimitOnInteracting as a configurable
                    // floor so users can still cap it if needed.
                    // P0：矢量瓦片图层在缩放期间需要激进的并发，
                    // 因为每个瓦片都需要网络获取 + 解析/解码，
                    // 而默认的 loadingLimitOnInteracting（6）会造成严重的排队延迟。
                    // 与栅格行为对齐：使用 maxConcurrent 配合缩小倍率，
                    // 但以 loadingLimitOnInteracting 作为可配置下限，
                    // 用户仍可按需封顶。
                    const vtZoomOutMultiplier = this._zoomTransitionDirection === -1
                        ? Math.max(GlobalConfig.zoomOutLoadLimitMultiplier || 2.5, 1)
                        : 1;
                    const vtBaseLimit = Math.max(
                        this.layer.options['loadingLimitOnInteracting'] || 6,
                        Math.min(maxConcurrent > 0 ? maxConcurrent : 20, 16)
                    );
                    const vtZoomLimit = maxConcurrent > 0
                        ? Math.min(Math.ceil(vtBaseLimit * vtZoomOutMultiplier), maxConcurrent)
                        : vtBaseLimit;
                    return Math.max(vtZoomLimit, vtBaseLimit);
                }
                // During pan/rotate, multiply concurrent load limit by
                // panLoadLimitMultiplier to prefetch preload-margin tiles faster and
                // minimize white gaps during user interaction.
                // 平移/旋转期间，将并发加载上限乘以
                // panLoadLimitMultiplier，更快地预取预加载边距瓦片，
                // 尽量减少用户交互期间的白缝。
                const panMultiplier = Math.max(GlobalConfig.panLoadLimitMultiplier || 1, 1);
                return maxConcurrent > 0 ? Math.ceil(maxConcurrent * panMultiplier) : 0;
            }
            const staticLimit = this.layer.options['loadingLimit'] || 0;
            return maxConcurrent > 0 && staticLimit > 0 ? Math.min(staticLimit, maxConcurrent) : (staticLimit || maxConcurrent);
        }

        /**
         * 【在途请求治理】平移交互期间，中止已远离当前视口的非 current 在途请求。
         * 远离视口的陈旧请求立即中止；
         * 仅在并发竞争时释放连接给当前视口瓦片：
         * 每主机仅 ~6 条 HTTP/1.1 连接，旧视口的在途请求若一直保留，
         * 当前视口瓦片会排在连接池队尾，表现为出图慢、缺块。
         * 仅在平移（isInteracting 且非 isZooming）且存在并发竞争（调用方保证：
         * 缺失候选超出 loadingLimit 预算）时执行；视口外判定含 2 个瓦片宽度
         * 的缓冲——相机小幅回移时请求仍能命中，只有真正远离的请求才被中止。
         * 缩放期的请求保留策略（防白屏闪动、父级背景）不受影响。
         * 可通过 GlobalConfig.abortStaleInFlightOnPan = false 关闭。
         * @returns 中止的在途请求数（即释放出的并发槽位数）
         */
        //@internal
        _abortStaleInFlightRequests(tileGrids: any[]): number {
            if (GlobalConfig.abortStaleInFlightOnPan === false) {
                return 0;
            }
            const map = this.map || this.getMap();
            if (!map || !map.isInteracting || !map.isInteracting()) {
                return 0;
            }
            // 缩放期保留全部在途请求：目标层级请求中断重发会造成叠加闪动，
            // 且缩放中视口变化是连续的，"视口外"判定不稳定。
            if (map.isZooming && map.isZooming()) {
                return 0;
            }
            // 仅栅格瓦片层：VT 层在 retireTiles 已有非 current 即中止的语义。
            const layer = this.layer;
            if (!layer || (layer as any).isVectorTileLayer) {
                return 0;
            }
            if (!this.tilesLoading || !tileGrids || !tileGrids.length) {
                return 0;
            }
            // 主网格是最后一个（绘制在最上层），其 extent 与 tile.extent2d
            // 同处 2d 坐标空间（均由 PointExtent 组合）。
            const mainGrid = tileGrids[tileGrids.length - 1];
            if (!mainGrid || !mainGrid['extent']) {
                return 0;
            }
            const refTile = mainGrid['tiles'] && mainGrid['tiles'][0];
            const refExtent = refTile && refTile['extent2d'];
            if (!refExtent) {
                return 0;
            }
            const tileSize2d = Math.max(refExtent['xmax'] - refExtent['xmin'], refExtent['ymax'] - refExtent['ymin']);
            const buffer = 2 * tileSize2d;
            const view = mainGrid['extent'];
            const xmin = view['xmin'] - buffer, xmax = view['xmax'] + buffer;
            const ymin = view['ymin'] - buffer, ymax = view['ymax'] + buffer;
            let freed = 0;
            for (const id in this.tilesLoading) {
                const t = this.tilesLoading[id];
                if (!t || t.current || !t.info || !t.info.extent2d) {
                    continue;
                }
                // terrain skin 瓦片的生命周期由 terrain 侧自管，不在此中止
                if (t.info['skinY'] !== undefined) {
                    continue;
                }
                const e = t.info.extent2d;
                // 完全落在缓冲视口之外才中止：部分相交的瓦片平移后仍可能可见
                const outside = e.xmax < xmin || e.xmin > xmax || e.ymax < ymin || e.ymin > ymax;
                if (!outside) {
                    continue;
                }
                if (t.image) {
                    this.abortTileLoading(t.image, t.info);
                }
                this.deleteTile(t);
                this.removeTileLoading(t.info);
                freed++;
            }
            return freed;
        }

        //@internal
        _isLoadingTile(tileId: TileId): boolean {
            return !!this.tilesLoading[tileId];
        }

        loadTileQueue(tileQueue): void {
            for (const p in tileQueue) {
                if (tileQueue.hasOwnProperty(p)) {
                    const tile = tileQueue[p];
                    const tileImage = this.loadTile(tile);
                    if (tileImage && tileImage.loadTime === undefined) {
                        // tile image's loading may not be async
                        // if empty not add to tilesLoading, it is not async
                        //空的瓦片不加入加载队列，因为不是异步的
                        if (!(tileImage as any)._empty) {
                            this.tilesLoading[tile['id']] = {
                                image: tileImage,
                                current: true,
                                info: tile
                            };
                        }
                    }
                }
            }
        }

        loadTile(tile: Tile['info']): Tile['image'] {
            const maxAvailableZoom = this.layer.options['maxAvailableZoom'];
            if (isNumber(maxAvailableZoom) && tile.z > maxAvailableZoom) {
                return null;
            }
            let tileImage = {} as Tile['image'];
            // fixme: 无相关定义，是否实现？
            if (this.loadTileBitmap && isFunction(this.loadTileBitmap)) {
                const onLoad = (bitmap) => {
                    this.onTileLoad(bitmap, tile);
                };
                const onError = (error, image) => {
                    this.onTileError(image, tile, error);
                };
                this.loadTileBitmap(tile['url'], tile, onLoad, onError);
            } else if (this._tileImageWorkerConn && this.loadTileImage === this.constructor.prototype.loadTileImage) {
                this._fetchImage(tileImage, tile);
            } else if (GlobalConfig.tileRequestSharing !== false && this._canShareTileImageRequest()) {
                // 标准 Image 取图 + 跨图层请求共享（见 acquireSharedTileImage）
                const tileSize = this.layer.getTileSize(tile.layer);
                // tileImage 仅为本图层持有的占位 Image，真正的请求由共享入口发出，
                // 因此单个图层的 abort 不会打断其它图层正在使用的请求。
                tileImage = new Image() as Tile['image'];
                (tileImage as any).width = tileSize['width'];
                (tileImage as any).height = tileSize['height'];
                this._loadTileImageShared(tileImage, tile);
            } else {
                // Use fetch + createImageBitmap to avoid double Image+ImageBitmap memory
                // Image.decode() holds decoded RGBA bitmap (~256KB per 256x256 tile) in CPU memory.
                // ImageBitmap avoids the CPU-side decode, yielding 40-60% lower memory per tile.
                // 使用 fetch + createImageBitmap，避免 Image + ImageBitmap 双份内存。
                // Image.decode() 会在 CPU 内存中持有解码后的 RGBA 位图
                // （每个 256x256 瓦片约 256KB）。ImageBitmap 避免了 CPU 侧解码，
                // 每瓦片内存降低 40-60%。
                const tileSize = this.layer.getTileSize(tile.layer);
                tileImage = new Image() as Tile['image'];

                // @ts-expect-error todo
                tileImage.width = tileSize['width'];
                // @ts-expect-error todo
                tileImage.height = tileSize['height'];

                (tileImage as any).onload = () => {
                    if (typeof createImageBitmap === 'function') {
                        const img = tileImage as HTMLImageElement;
                        createImageBitmap(img).then(imagebit => {
                            // Immediately release the Image's decoded bitmap to save ~256KB per tile
                            // 立即释放 Image 的解码位图，每瓦片节省约 256KB
                            img.src = emptyImageUrl;
                            img.onload = null;
                            img.onerror = null;
                            this.onTileLoad(imagebit as TileImage, tile);
                        }).catch((error) => {
                            console.error(error);
                            img.src = emptyImageUrl;
                            img.onload = null;
                            img.onerror = null;
                            this.onTileError(tileImage, tile, error);
                        });
                    } else {
                        this.onTileLoad(tileImage, tile);
                    }
                };
                (tileImage as any).onerror = this.onTileError.bind(this, tileImage, tile);

                this.loadTileImage(tileImage, tile['url'], tile);
            }
            return tileImage;
        }

        //@internal
        _fetchImage(image: any, tile: Tile['info']) {
            if (image instanceof Image) {
                image.src = tile.url;
            } else {
                const { x, y } = tile;
                const workerId = Math.abs(x + y) % this._tileImageWorkerConn.workers.length;
                // Track pending fetch so we can ignore stale results on abort
                // 追踪进行中的 fetch，以便中止时忽略过期结果
                if (!this._pendingFetches) {
                    this._pendingFetches = new Map<number, boolean>();
                }
                this._pendingFetches.set(tile.id, true);
                this._tileImageWorkerConn.fetchImage(tile.url, workerId, (err, data) => {
                    if (!this._pendingFetches?.has(tile.id)) {
                        // Fetch was cancelled (tile no longer needed): release transferred bitmap
                        // fetch 已被取消（瓦片不再需要）：释放已转移的位图
                        if (data && data.data && (data.data as any).close) {
                            (data.data as any).close();
                        }
                        return;
                    }
                    this._pendingFetches?.delete(tile.id);
                    if (err) {
                        this.onTileError(image, tile, err);
                    } else {
                        getImageBitMap(data, (bitmap: Tile['image']) => {
                            this.onTileLoad(bitmap, tile);
                        });
                    }
                }, Object.assign(
                    // Worker 取图路径同样带上网络优先级（目标层级 high / 其余 low），透传给 fetch
                    { priority: this._getTileFetchPriority(tile) },
                    this.layer.options['fetchOptions'] || {
                        referrer: document.location.href,
                        headers: { accept: 'image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' }
                    })
                );
            }
        }

        //@internal
        _canShareTileImageRequest(): boolean {
            // 仅对「标准取图」实现（设置 crossOrigin + src，无自定义逻辑）启用共享。
            // 覆写了 loadTileImage 自行取图的渲染器（自定义请求头/鉴权等）保持原路径。
            const loadTileImage: any = this.loadTileImage;
            return !!(loadTileImage && loadTileImage.isStandardTileImageLoader);
        }

        /**
         * 瓦片请求的网络优先级：与当前目标层级一致的瓦片为 high，其余（祖先垫底、缩放过渡中
         * 遗留的旧层级）为 low。瓦片主机为 HTTP/1.1 时每主机仅 6 条连接，若不区分优先级，
         * 先发出的父级垫底瓦片会占用连接，目标层级瓦片要等它们排完才到位，
         * 表现为缩放定位结束后底图长时间停留在模糊的父级瓦片上。
         * 不支持优先级提示的浏览器自动忽略，行为与原先一致。
         */
        //@internal
        _getTileFetchPriority(tile: Tile['info']): 'high' | 'low' {
            return isNumber(this._tileZoom) && tile && tile.z === this._tileZoom ? 'high' : 'low';
        }

        //@internal
        _loadTileImageShared(tileImage: Tile['image'], tile: Tile['info']) {
            const crossOrigin = this.layer.options['crossOrigin'];
            const shared = acquireSharedTileImage(tile.url, !isNil(crossOrigin) ? crossOrigin : '', this._getTileFetchPriority(tile));
            let cancelled = false;
            const release = () => {
                if (!cancelled) {
                    cancelled = true;
                    shared.release();
                }
            };
            (tileImage as any).__cancelSharedImage = release;
            shared.promise.then((loaded) => {
                if (cancelled) {
                    release();
                    return;
                }
                if (typeof createImageBitmap === 'function') {
                    createImageBitmap(loaded).then(imagebit => {
                        release();
                        this.onTileLoad(imagebit as TileImage, tile);
                    }).catch((error) => {
                        release();
                        console.error(error);
                        this.onTileError(tileImage, tile, error);
                    });
                } else {
                    release();
                    this.onTileLoad(loaded as unknown as Tile['image'], tile);
                }
            }, (err) => {
                release();
                this.onTileError(tileImage, tile, err);
            });
        }

        loadTileImage(tileImage, url: string, tile: Tile['info']) {
            const crossOrigin = this.layer.options['crossOrigin'];
            if (!isNil(crossOrigin)) {
                tileImage.crossOrigin = crossOrigin;
            }
            return loadImage(tileImage, [url]);
        }

        abortTileLoading(tileImage: Tile['image'], tileInfo: Tile['info']): void {
            if (tileInfo && tileInfo.id !== undefined) {
                this.removeTileLoading(tileInfo);
                // Cancel any pending worker fetch for this tile to avoid
                // processing stale results and wasting rendering resources
                // 取消该瓦片所有进行中的 worker fetch，
                // 避免处理过期结果、浪费渲染资源
                if (this._pendingFetches) {
                    this._pendingFetches.delete(tileInfo.id);
                }
            }
            if (!tileImage) return;
            // 共享请求：仅退出本次共享，其它图层仍在使用的请求不受影响
            if ((tileImage as any).__cancelSharedImage) {
                const cancel = (tileImage as any).__cancelSharedImage;
                (tileImage as any).__cancelSharedImage = null;
                cancel();
            }
            if (tileImage instanceof Image) {
                // 【P0-4】幂等保护：同一 Image 实例的重复 abort 直接跳过。
                // 每次 loadTile 都会 new Image()（实例不复用），该标志不会
                // 污染后续新请求；而 retireTiles 每帧可能对同一实例重复
                // abort，重复执行 onload/onerror 置空 + src 重置 +
                // removeTileLoading（内含 setToRedraw）均为纯开销。
                // 跳过时也可安全略过下方 loadTileBitmap 的 abortTile 命令
                // （同一实例的上一次调用已完整执行过全部清理）。
                if ((tileImage as any).__tileAborted) {
                    return;
                }
                (tileImage as any).__tileAborted = true;
                tileImage.onload = falseFn;
                tileImage.onerror = falseFn;
                tileImage.src = emptyImageUrl;
            }
            if (this.loadTileBitmap && isFunction(this.loadTileBitmap)) {
                const url = tileInfo.url;
                this.loadTileBitmap(url, tileInfo, () => {

                }, {
                    command: 'abortTile'
                })
            }
        }

        onTileLoad(tileImage: Tile['image'], tileInfo: Tile['info']): void {
            this.removeTileLoading(tileInfo);
            // Cap queue to prevent unbounded ImageBitmap accumulation when loading
            // outpaces consumption. Each queued tile holds a decoded bitmap (~256KB+).
            // P0: At high zoom (15+), network parallelism can load 28+ tiles per frame
            // while per-frame consumption caps at 32-96, causing the queue to grow rapidly.
            // With the old 2x multiplier (maxQueue = 512 for cacheSize=256), tiles could
            // get silently dropped after network load + decode, wasting bandwidth and CPU.
            // A 4x multiplier (maxQueue = 1024) accommodates high-zoom burst loading.
            const maxQueue = Math.max(64, (this.tileCache && this.tileCache.max || 64) * 4);
            while (this._tileQueue.length >= maxQueue) {
                const dropped = this._tileQueue.shift();
                this._tileQueueIds.delete(dropped.tileInfo.id);
                const data = dropped.tileData;
                if (data && (data as any).close) {
                    (data as any).close();
                }
            }
            this._tileQueue.push({ tileInfo: tileInfo, tileData: tileImage });
            this._tileQueueIds.add(tileInfo.id);
            this.setToRedraw();
        }

        removeTileLoading(tileInfo: Tile['info']): void {
            if (this.tilesLoading[tileInfo.id]) {
                delete this.tilesLoading[tileInfo.id];
            } else {
                // console.warn('Tile not found in tilesLoading:', tileInfo.id);
            }
            // need to setToRedraw to let tiles blocked by loadingLimit continue to load
            this.setToRedraw();
        }

        //@internal
        _consumeTileQueue(): void {
            let count = 0;
            // Frame budget: limit tiles consumed per frame to prevent
            // the main thread from being blocked by tile uploads/decode during rapid pan.
            // Uses layer-level tileLimitPerFrame (> 0) first, falls back to global maxTilesPerFrame.
            // 帧预算：限制每帧消费的瓦片数量，防止快速平移期间
            // 主线程被瓦片上传/解码阻塞。优先使用图层级 tileLimitPerFrame（> 0），
            // 否则回退到全局 maxTilesPerFrame。
            // 【性能】栅格瓦片图层（TileLayer/TerrainLayer/WMSTileLayer）默认
            // tileLimitPerFrame = 0；若把 0 当作"无限制"，会绕过全局帧预算，使队列中
            // 一次性上百张瓦片在本帧全部解码/上传，主线程长时间阻塞（表现为"浏览器不响应"）。
            // 因此这里把 0 / 未设置统一视为"用全局帧预算"，保证每帧消费量始终有界
            // （对齐 Leaflet 的瓦片队列节流策略）。
            const layerLimit = this.layer.options['tileLimitPerFrame'];
            const hasLayerLimit = layerLimit != null && layerLimit > 0;
            let baseLimit = Math.max(0, hasLayerLimit ? layerLimit : GlobalConfig.maxTilesPerFrame);
            // During interaction (pan/zoom), increase per-frame tile
            // consumption to accelerate tile visibility and eliminate white gaps.
            // Only boost when panMultiplier is > 1 and limit is finite.
            // 交互期间（平移/缩放）提高每帧瓦片消费量，
            // 加速瓦片可见化并消除白斑。仅在 panMultiplier > 1 且 limit 有限时提升。
            const map = this.map || this.getMap();
            // P0: Vector tile grace period boost. After zoom ends, new-zoom tiles are
            // still loading and arriving in the queue. Apply the interaction boost
            // during the 500ms grace window so tiles get consumed (uploaded to GPU)
            // quickly instead of at idle pace, preventing delayed rendering.
            // Dynamic extension: keep extending while tiles are still loading so the
            // fast consumption pace (and the background/opacity protections in other
            // methods) survive until the new-zoom tiles actually arrive.
            // P0：矢量瓦片宽限期加速。缩放结束后，新 zoom 的瓦片仍在加载并入队。
            // 在 500ms 宽限窗口内应用交互加速，使瓦片快速被消费（上传 GPU），
            // 而非按空闲节奏处理，避免渲染延迟。
            // 动态延长：只要瓦片仍在加载就持续延长宽限期，让快速消费节奏
            // （以及其他方法中的背景/透明度保护）保持到新 zoom 瓦片真正到达。
            const _consumeGraceNow = now();
            if (this._vtZoomEndGraceUntil && _consumeGraceNow >= this._vtZoomEndGraceUntil) {
                // 宽限期动态延长防止缩放 stop 后旧 zoom 背景立即消失（突然白屏）。
                // 硬上限 1200ms：从缩放结束起最多保留旧背景 1200ms，
                // 超时后即使 tilesLoading 非空（网络慢/缓存 miss），也强制退出宽限期，
                // 避免"简化图形暂留时间过长"。
                // （上限从 600ms 放宽到 1200ms：背景淡变改为保持 0.15 低透明度
                // 兜底后，更长的保留不再形成"满屏简化图形"，反而为慢瓦片提供
                // 防白兜底；配合 boot/grace 消费加速，新瓦片通常远早于上限就绪。）
                // P0 修复：目标 zoom 与旧瓦片差距 >= VT_STALE_ZOOM_GAP_MAX 时
                // （服务该层级无数据），旧瓦片无保留价值，直接退出宽限期。
                const graceStart = this._vtZoomEndGraceStart || this._vtZoomEndGraceUntil;
                if (this._vtStaleZoomGapTooLarge()) {
                    delete this._vtZoomEndGraceUntil;
                    delete this._vtZoomEndGraceStart;
                } else if (countKeys(this.tilesLoading) && (_consumeGraceNow - graceStart) < 1200) {
                    this._vtZoomEndGraceUntil = _consumeGraceNow + 200;
                } else {
                    delete this._vtZoomEndGraceUntil;
                }
            }
            const inVectorGracePeriod = !!(this._vtZoomEndGraceUntil) && now() < this._vtZoomEndGraceUntil;
            // 【性能】仅在图层显式设置了正的 tileLimitPerFrame 时才应用交互/缩小加速；
            // 使用全局帧预算的图层（栅格/地形）保持平缓的固定消费节奏，
            // 避免平移/缩小倍率叠加（3×3）导致单帧消费数百张瓦片、主线程长时间阻塞。
            if ((map && map.isInteracting() || inVectorGracePeriod) && hasLayerLimit && baseLimit > 0) {
                const panMultiplier = Math.max(GlobalConfig.panLoadLimitMultiplier || 1, 1);
                baseLimit = Math.ceil(baseLimit * panMultiplier);
                // During zoom-out, apply an additional multiplier to consume new tiles
                // faster. The zoom-out viewport EXPANDS, exposing many new edge tiles
                // that must be consumed quickly to eliminate white gaps.
                // 缩小时施加额外倍率以更快消费新瓦片。缩小期间视口扩张，
                // 暴露出大量新的边缘瓦片，必须快速消费以消除白斑。
                if (map.isZooming && map.isZooming() && this._zoomTransitionDirection === -1) {
                    const zoomOutConsumeMultiplier = Math.max(
                        GlobalConfig.zoomOutTilesPerFrameMultiplier || 2, 1
                    );
                    baseLimit = Math.ceil(baseLimit * zoomOutConsumeMultiplier);
                }
            }
            // 【VT 专项（缩放过渡期间提高新瓦片消费速度）】
            // 矢量瓦片在缩放中/宽限期/首屏 boot 期，每帧消费下限提高到 8 片：
            // VT 默认 tileLimitPerFrame=1，zoom>14 大数据下「旧简化背景逐帧被
            // 1 片/帧的替换速度」拖到秒级。时间预算（下方 consumeTimeBudget）
            // 仍对单帧工作量硬性封顶，条数下限不会造成主线程失控。
            const isVTLayer = !!(this.layer && this.layer.isVectorTileLayer);
            const vtBoost = isVTLayer && hasLayerLimit && baseLimit > 0 &&
                (this._firstPaintDone !== true || inVectorGracePeriod ||
                    !!(map && map.isZooming && map.isZooming()));
            if (vtBoost) {
                baseLimit = Math.max(baseLimit, 8);
            }
            // 硬上限：无论倍率如何叠加，单帧消费量都必须有界，
            // 防止异常配置（图层/全局值过大）导致单帧上传数百张瓦片而卡死主线程。
            const consumeCeiling = Math.max(32, (GlobalConfig.maxTilesPerFrame || 32) * 2);
            const limit = baseLimit > 0 ? Math.min(baseLimit, consumeCeiling) : baseLimit;
            const queue = this._tileQueue;
            // §24 帧时间预算（单帧 2ms）：
            // 放大瞬间 2 张栅格图层可在数帧内到达 100+ 瓦片，仅按条数截断
            // 仍会把 createImageBitmap / texImage2D / mesh 创建压进同一帧。
            // 超过预算即把剩余瓦片留到下一帧，setToRedraw 续跑。
            const consumeTimeBudgetBase = GlobalConfig.maxTileConsumeTimePerFrame;
            // VT 缩放/宽限期/boot 期消费时间预算加倍（4ms → 8ms）：VT 单瓦片
            // mesh 构建较重，4ms 预算下每帧经常只够 1 片，是简化背景滞留的另一
            // 个瓶颈；非交互期加倍不影响交互流畅度（isZooming 时也在缩放手势内，
            // 8ms 仍在 60fps 预算内）。
            const consumeTimeBudget = consumeTimeBudgetBase > 0 && vtBoost ?
                consumeTimeBudgetBase * 2 : consumeTimeBudgetBase;
            const consumeDeadline = consumeTimeBudget > 0 ? now() + consumeTimeBudget : 0;

            // P0: Sort queue for consumption priority.
            // When zooming OUT, the viewport EXPANDS — edge tiles are newly visible and
            // cause white gaps. Use edge-first priority (like pan mode) so that new
            // border-area tiles get consumed before already-loaded center tiles.
            // During zoom IN, center tiles are most visible first (center-first).
            // During pan: edge-first (tiles at the leading edge are newly visible and
            //   cause white gaps; center tiles are already loaded).
            // During interaction: sort only when the queue exceeds this frame's
            //   consumption limit (otherwise every queued tile is consumed anyway
            //   and the ordering is irrelevant).
            // P0：对队列排序以确定消费优先级。
            // 缩小时视口扩张——边缘瓦片是新可见的并会产生白斑，
            // 因此使用边缘优先策略（类似平移模式），让新的边界区域瓦片
            // 在已加载的中心瓦片之前被消费。
            // 放大时，中心瓦片最先可见（中心优先）。
            // 平移时：边缘优先（前缘的瓦片是新可见的并会产生白斑；中心瓦片已加载）。
            // 交互期间：仅当队列超过本帧消费上限时才排序，确保被消费的子集
            //   优先覆盖新可见的边缘区域；队列未超限时本帧全部消费，排序无意义。
            const isZoomOutSortMode = map && map.isZooming && map.isZooming() &&
                this._zoomTransitionDirection === -1;
            const isPanSortMode = (map && map.isMoving && map.isMoving() &&
                !(map.isZooming && map.isZooming())) || isZoomOutSortMode;
            // 【性能】仅当队列长度超过本帧消费上限时才需要排序：
            // 此时排序决定"哪些瓦片被消费"，顺序才有意义。
            // 若 queue.length <= limit，本帧会把队列全部消费，顺序无关紧要，
            // 排序纯属每帧一次 O(n log n) 的无谓开销（平移/缩小时尤其明显）。
            // 参考 Leaflet 的瓦片队列处理：不做逐帧重排。
            const shouldSortQueue = limit > 0 && queue.length > limit;
            if (shouldSortQueue) {
                const tileGrids = this._frameTileGrids;
                let center = null;
                if (tileGrids) {
                    // Use the last (main) tile grid for the viewport center reference
                    // 使用最后一个（主）瓦片网格作为视口中心参考
                    for (let i = (tileGrids as any).length - 1; i >= 0; i--) {
                        const g = tileGrids[i];
                        if (g && g.extent && typeof g.extent.getCenter === 'function') {
                            center = g.extent.getCenter();
                            if (center) break;
                        }
                    }
                }
                if (center) {
                    const cx = center.x, cy = center.y;
                    if (isPanSortMode) {
                        // Pan mode: edge-first (furthest from center = highest priority).
                        // Reverse sort so the most-distant tiles get consumed first.
                        // This directly eliminates white gaps at the leading pan edge
                        // because those tiles are furthest from the viewport center.
                        // 平移模式：边缘优先（距中心最远 = 最高优先级）。
                        // 反向排序使最远的瓦片最先被消费。
                        // 由于平移前缘的瓦片距视口中心最远，
                        // 这样可直接消除平移前缘的白斑。
                        queue.sort((a, b) => {
                            const ea = a.tileInfo && a.tileInfo.extent2d;
                            const eb = b.tileInfo && b.tileInfo.extent2d;
                            if (!ea && !eb) return 0;
                            if (!ea) return -1;
                            if (!eb) return 1;
                            const dxa = (ea.xmin + ea.xmax) / 2 - cx;
                            const dya = (ea.ymin + ea.ymax) / 2 - cy;
                            const dxb = (eb.xmin + eb.xmax) / 2 - cx;
                            const dyb = (eb.ymin + eb.ymax) / 2 - cy;
                            return (dxb * dxb + dyb * dyb) - (dxa * dxa + dya * dya);
                        });
                    } else {
                        // Zoom/idle mode: center-first (current behavior).
                        // Closest to center = highest priority.
                        // 缩放/空闲模式：中心优先（现有行为）。
                        // 距中心最近 = 最高优先级。
                        queue.sort((a, b) => {
                            const ea = a.tileInfo && a.tileInfo.extent2d;
                            const eb = b.tileInfo && b.tileInfo.extent2d;
                            if (!ea && !eb) return 0;
                            if (!ea) return 1;
                            if (!eb) return -1;
                            const dxa = (ea.xmin + ea.xmax) / 2 - cx;
                            const dya = (ea.ymin + ea.ymax) / 2 - cy;
                            const dxb = (eb.xmin + eb.xmax) / 2 - cx;
                            const dyb = (eb.ymin + eb.ymax) / 2 - cy;
                            return (dxa * dxa + dya * dya) - (dxb * dxb + dyb * dyb);
                        });
                    }
                }
            }

            /* eslint-disable no-unmodified-loop-condition */
            while (queue.length && (limit <= 0 || count < limit)) {
                // 至少消费 1 个瓦片，保证每帧都有进展（不会因单个瓦片
                // 超过预算而让队列永久停滞）。
                if (consumeDeadline && count > 0 && now() >= consumeDeadline) {
                    break;
                }
                const { tileData, tileInfo } = queue.shift();
                if (!this._tileQueueIds.has(tileInfo.id)) {
                    // Tile was aborted after queueing: release its decoded bitmap immediately
                    // 瓦片入队后被中止：立即释放其已解码的位图
                    if (tileData && (tileData as any).close) {
                        (tileData as any).close();
                    }
                    continue;
                }
                this._tileQueueIds.delete(tileInfo.id);
                if (!this.checkTileInQueue(tileData, tileInfo)) {
                    if (tileData && (tileData as any).close) {
                        (tileData as any).close();
                    }
                    continue;
                }
                this.consumeTile(tileData, tileInfo);
                count++;
            }
            /* eslint-enable no-unmodified-loop-condition */
            // 队列仍有剩余（受条数或时间预算截断）：下一帧继续消费，
            // 不依赖新的 tileload 事件触发重绘。
            if (queue.length) {
                this.setToRedraw();
            }
        }

        //@internal
        _computeAvgTileAltitude() {
            let sumMin = 0;
            let sumMax = 0;
            let count = 0;
            for (const p in this.tilesInView) {
                const info = this.tilesInView[p] && this.tilesInView[p].info;
                if (info) {
                    sumMin += info.minAltitude || 0;
                    sumMax += info.maxAltitude || 0;
                    count++;
                }
            }
            this.avgMinAltitude = sumMin / count;
            this.avgMaxAltitude = sumMax / count;
        }

        // Parameters tileImage and tileInfo are required in VectorTileLayerRenderer
        checkTileInQueue(tileImage: Tile['image'], tileInfo: Tile['info']): boolean {
            return true;
        }

        consumeTile(tileImage: Tile['image'], tileInfo: Tile['info']): void {
            if (!this.layer) {
                return;
            }
            if (!this.tilesInView) {
                // removed
                return;
            }
            const e = { tile: tileInfo, tileImage: tileImage };
            // let user update tileImage in listener if needed
            tileImage = e.tileImage;
            this.resetTileLoadTime(tileImage);
            this.removeTileLoading(tileInfo);
            this._addTileToCache(tileInfo, tileImage);
            /**
             * tileload event, fired when tile is loaded.
             *
             * @event TileLayer#tileload
             * @type {Object}
             * @property {String} type - tileload
             * @property {TileLayer} target - tile layer
             * @property {Object} tileInfo - tile info
             * @property {Image} tileImage - tile image
             */
            this.layer.fire('tileload', e);
            this.setToRedraw();
        }

        resetTileLoadTime(tileImage: Tile['image']): void {
            // loadTime = 0 means a tile from onTileError
            if (tileImage.loadTime !== 0) {
                tileImage.loadTime = now();
            }
        }

        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        onTileError(tileImage: Tile['image'], tileInfo: Tile['info'], error?: any) {
            if (!this.layer) {
                return;
            }
            // example:
            /* reloadErrorTileFunction: (layer, renderer, tileInfo, tileImage) => {
                const url = tileInfo.url;
                // check if need to reload, e.g. server return 500 status code temporarily
                if (needReload) {
                renderer.loadTile(tileInfo, tileImage);
                }
            } */
            const reloadErrorTileFunction = this.layer.options['reloadErrorTileFunction'];
            if (reloadErrorTileFunction) {
                reloadErrorTileFunction.call(this, this.layer, this, tileInfo, tileImage);
                return;
            }
            // tileImage.onerrorTick = tileImage.onerrorTick || 0;
            // const tileRetryCount = this.layer.options['tileRetryCount'];
            // if (tileRetryCount > tileImage.onerrorTick) {
            //     tileImage.onerrorTick++;
            //     this._fetchImage(tileImage, tileInfo);
            //     this.removeTileLoading(tileInfo);
            //     return;
            // }
            const errorUrl = this.layer.options['errorUrl'];
            const isFetchError = !(tileImage instanceof Image);
            if (errorUrl) {
                if ((tileImage instanceof Image) && tileImage.src !== errorUrl) {
                    tileImage.src = errorUrl;
                    this.removeTileLoading(tileInfo);
                    return;
                } else {
                    tileImage = new Image() as any;
                    (tileImage as HTMLImageElement).src = errorUrl;
                }
            }
            this.abortTileLoading(tileImage, tileInfo);

            tileImage.loadTime = 0;
            if (isFetchError) {
                tileImage.fetchErrorTime = now();
            }
            this.removeTileLoading(tileInfo);
            // errored 瓦片按指数退避自动重载（tile.ts 的
            // expired/error 重试机制），瞬时网络错误 / 网关抖动不会让瓦片
            // 永久停留在"加载失败"状态（表现为空白洞或白色占位）。
            // retry errored tiles with exponential backoff so
            // transient network failures don't leave a permanent hole.
            // isTest 环境下禁用自动重试，保证用例确定性。
            const maxErrorTileRetries = GlobalConfig.maxErrorTileRetries;
            if (!GlobalConfig.isTest && maxErrorTileRetries > 0) {
                const errorRetries = ((tileImage as any)._errorRetryCount || 0) + 1;
                if (errorRetries <= maxErrorTileRetries) {
                    (tileImage as any)._errorRetryCount = errorRetries;
                    const backoff = Math.min(1000 * Math.pow(2, errorRetries - 1), 8000);
                    setTimeout(() => {
                        if (!this.layer || !this.getMap()) {
                            return;
                        }
                        // 经 loadTileQueue 重新发起请求并正确登记 tilesLoading
                        this.loadTileQueue([tileInfo]);
                    }, backoff);
                }
            }
            this._addTileToCache(tileInfo, tileImage);
            this.setToRedraw();
            /**
             * tileerror event, fired when tile loading has error.
             *
             * @event TileLayer#tileerror
             * @type {Object}
             * @property {String} type - tileerror
             * @property {TileLayer} target - tile layer
             * @property {Object} tileInfo - tile info
             */
            this.layer.fire('tileerror', { tile: tileInfo });
        }

        getDebugInfo(tileId: TileId): string {
            const xyz = tileId.split('_');
            const length = xyz.length;
            return xyz[length - 3] + '/' + xyz[length - 2] + '/' + xyz[length - 1];
        }

        findChildTiles(info: Tile['info']) {
            return this._findChildTiles(info);
        }

        _getReusableBackgroundTile(tileId: TileId) {
            // 命中缓存时改用 LRUCache.get：它同样把条目移到 MRU 端，但不像
            // getAndRemove + add 那样做两次 Map 变更、两次尺寸估算，也不会因 add
            // 的容量检查触发一次 shrink 驱逐。本方法在每个加载中瓦片的每帧都会被
            // 调用 4~20 次（_findChildTiles 的 1/2 级子瓦片探测），这条路径的
            // Map 查找在火焰图中即为 LRUCache.has 的自耗时来源。
            const cached = this.tileCache.get(tileId);
            if (cached) {
                if (this.isValidCachedTile(cached)) {
                    cached.current = true;
                    return cached;
                }
                // 无效条目：原实现（getAndRemove）会把它从缓存移除，且因 tile 非空
                // 不再回退到 tilesInView/snapshot 查找；此处保持同样的语义。
                this.tileCache.remove(tileId);
                return null;
            }
            let tile = this.tilesInView && this.tilesInView[tileId];
            // During zoom-out, lower-zoom parent tiles are frequently evicted from
            // the LRU cache during zoom-in. Search the zoom snapshot as an additional
            // source to find fallback tiles that can fill coverage gaps.
            // P3 bugfix: _zoomSnapshotTiles is a Tile[] ARRAY but was previously
            // indexed with a string tileId (_zoomSnapshotTiles[tileId]) — array
            // indexing with a non-numeric string key is always undefined, so this
            // zoom-out snapshot fallback silently never matched. Linear-scan by
            // info.id instead (same pattern as the _stableZoomFrameTiles check
            // above in _isTileInZoomSnapshot); array length is bounded (~dozens).
            // P3 修复：_zoomSnapshotTiles 是 Tile[] 数组，此前却用字符串 tileId
            // 做数组下标（_zoomSnapshotTiles[tileId]）——非数字字符串下标恒为
            // undefined，导致缩小时的 snapshot 兜底静默失效。改为按 info.id
            // 线性扫描（与上方 _isTileInZoomSnapshot 对 _stableZoomFrameTiles
            // 的扫描同模式）；数组长度有界（几十个）。
            if (!tile && this._zoomSnapshotTiles && this._zoomSnapshotTiles.length && this._zoomTransitionDirection === -1) {
                const snapshotTiles = this._zoomSnapshotTiles;
                for (let i = 0; i < snapshotTiles.length; i++) {
                    const snapshotTile = snapshotTiles[i];
                    if (snapshotTile && snapshotTile.info && snapshotTile.info.id === tileId) {
                        tile = snapshotTile;
                        break;
                    }
                }
            }
            if (tile && this.isValidCachedTile(tile)) {
                tile.current = true;
                return tile;
            }
            return null;
        }

        //@internal
        _findChildTiles(info: Tile['info']): Tile[] | any {
            const layer = this._getLayerOfTile(info.layer);
            const isPyramidMode = layer._isPyramidMode();
            const terrainTileMode = layer && layer.options['terrainTileMode'] && isPyramidMode;
            if (!layer || !layer.options['background'] && !terrainTileMode || info.z > this.layer.getMaxZoom()) {
                return EMPTY_ARRAY;
            }
            const map = this.map || this.getMap();
            const children = [];
            if (isPyramidMode) {
                if (!terrainTileMode) {
                    // a faster one
                    // const layer = this._getLayerOfTile(info.layer);
                    const zoomDiff = 2;
                    const cx = info.x * 2;
                    const cy = info.y * 2;
                    const cz = info.z + 1;
                    const queue = [];
                    for (let j = 0; j < 2; j++) {
                        for (let jj = 0; jj < 2; jj++) {
                            queue.push(cx + j, cy + jj, cz);
                        }
                    }
                    while (queue.length) {
                        const z = queue.pop();
                        const y = queue.pop();
                        const x = queue.pop();
                        const id = layer._getTileId(x, y, z, info.layer);
                        const canVisit = z + 1 <= info.z + zoomDiff;
                        const tile = this._getReusableBackgroundTile(id);
                        if (tile) {
                            children.push(tile);
                        } else if (canVisit) {
                            for (let j = 0; j < 2; j++) {
                                for (let jj = 0; jj < 2; jj++) {
                                    queue.push(x * 2 + j, y * 2 + jj, z + 1);
                                }
                            }
                        }
                    }
                    return children;
                }
                let missedTiles;
                if (terrainTileMode) {
                    missedTiles = [];
                }
                // const zoomDiff = 2;
                const cx = info.x * 2;
                const cy = info.y * 2;
                const cz = info.z + 1;
                // const queue = [];
                // for the sake of performance, we only traverse next 2 levels of children tiles
                const candidates = [];
                for (let i = 0; i < 2; i++) {
                    for (let ii = 0; ii < 2; ii++) {
                        const x = cx + i;
                        const y = cy + ii;
                        const z = cz;
                        const id = layer._getTileId(x, y, z, info.layer);
                            const tile = this._getReusableBackgroundTile(id);
                            if (tile) {
                            children.push(tile);
                            candidates.push(null);
                        } else {
                            // 缺少offset
                            candidates.push(id);
                        }
                    }
                }

                // children.length等于4时，说明4个一级子瓦片都放入了children中
                if (children.length < 4) {
                    let index = 0;
                    for (let i = 0; i < 2; i++) {
                        for (let ii = 0; ii < 2; ii++) {
                            const id = candidates[index++];
                            if (!id) {
                                continue;
                            }
                            const x = cx + i;
                            const y = cy + ii;
                            const z = cz;
                            const childrenCount = children.length;
                            const childCandidates = [];
                            for (let j = 0; j < 2; j++) {
                                for (let jj = 0; jj < 2; jj++) {
                                    const xx = x * 2 + j;
                                    const yy = y * 2 + jj;
                                    const zz = z + 1;
                                    const id = layer._getTileId(xx, yy, zz, info.layer);
                                    const childTile = this._getReusableBackgroundTile(id);
                                    if (childTile) {
                                        children.push(childTile);
                                        childCandidates.push(null);
                                    } else {
                                        childCandidates.push(id);
                                    }
                                }
                            }
                            if (!terrainTileMode) {
                                continue;
                            }
                            if (children.length - childrenCount < 4) {
                                const childTileInfo = layer.tileInfoCache.get(id) || layer._createChildNode(info, i, ii, [0, 0], id);
                                if (children.length - childrenCount === 0) {
                                    // 四个二级子瓦片都没有被缓存，直接将当前的一级子瓦片tileInfo放入missedTiles
                                    missedTiles.push(childTileInfo);
                                } else {
                                    // 四个二级子瓦片有被缓存的，将没有被缓存的tileInfo加入missedTiles
                                    let index = 0;
                                    for (let j = 0; j < 2; j++) {
                                        for (let jj = 0; jj < 2; jj++) {
                                            const id = childCandidates[index++];
                                            if (!id) {
                                                // 这个二级子瓦片已经被加入到了children
                                                continue;
                                            }
                                            const grandsonTileInfo = this.layer.tileInfoCache.get(id) || layer._createChildNode(childTileInfo, j, jj, [0, 0], id);
                                            missedTiles.push(grandsonTileInfo);
                                        }
                                    }
                                }
                            }

                        }
                    }
                }
                return terrainTileMode ? { tiles: children, missedTiles } : children;
            }
            const zoomDiff = 1;
            const res = info.res;
            const min = info.extent2d.getMin(),
                max = info.extent2d.getMax(),
                pmin = layer._project(map._pointToPrjAtRes(min, res, TEMP_POINT1), TEMP_POINT1),
                pmax = layer._project(map._pointToPrjAtRes(max, res, TEMP_POINT2), TEMP_POINT2);

            for (let i = 1; i < zoomDiff; i++) {
                this._findChildTilesAt(children, pmin, pmax, layer, info.z + i);
            }

            return children;
        }

        //@internal
        _findChildTilesAt(children: Tile[], pmin: number, pmax: number, layer: any, childZoom: number) {
            const sr = layer._spatialRef || layer.getSpatialReference();
            const layerId = layer.getId(),
                res = sr.getResolution(childZoom);
            if (!res) {
                return;
            }
            const getTileConfig = layer._getTileConfig();
            const dmin = getTileConfig.getTileIndex(pmin, res),
                dmax = getTileConfig.getTileIndex(pmax, res);
            const sx = Math.min(dmin.idx, dmax.idx), ex = Math.max(dmin.idx, dmax.idx);
            const sy = Math.min(dmin.idy, dmax.idy), ey = Math.max(dmin.idy, dmax.idy);
            let id, tile;
            for (let i = sx; i < ex; i++) {
                for (let ii = sy; ii < ey; ii++) {
                    id = layer._getTileId(i, ii, childZoom, layerId);
                    tile = this._getReusableBackgroundTile(id);
                    if (tile) {
                        children.push(tile);
                    }
                }
            }
        }

        findParentTile(info: Tile['info'], targetDiff?: number): Tile {
            return this._findParentTile(info, targetDiff);
        }

        //@internal
        _findParentTile(info: Tile['info'], targetDiff?: number): Tile {
            const map = this.map || this.getMap(),
                layer = this._getLayerOfTile(info.layer);
            if (!layer || !layer.options['background'] && !layer.options['terrainTileMode']) {
                return null;
            }
            const minZoom = layer.getMinZoom();
            // §24 交叉淡入/父级 underlay 同样只查最近 N 级祖先，避免把
            // 低层级注记纹理放大数十倍贴进新瓦片 quad。
            const maxBgGap = this._getMaxBackgroundZoomGap();
            let zoomDiff: number = targetDiff || info.z - minZoom;
            if (maxBgGap > 0) {
                zoomDiff = Math.min(zoomDiff, maxBgGap);
            }
            if (layer._isPyramidMode()) {
                const endZoom = info.z - zoomDiff;
                for (let z = info.z - 1; z >= endZoom; z--) {
                    const diff = info.z - z;
                    const scale = Math.pow(2, diff);
                    const x = Math.floor(info.x / scale);
                    const y = Math.floor(info.y / scale);
                    let id;
                    if (z === info.z - 1) {
                        id = info.parent;
                    } else {
                        id = layer._getTileId(x, y, z, info.layer);
                    }
                    const tile = this._getReusableBackgroundTile(id);
                    if (tile) {
                        return tile;
                    }
                }
                return null;
            }
            const sr = layer.getSpatialReference();
            // const zoomOffset = layer.options['zoomOffset'];
            const d = sr.getZoomDirection();
            const res = info.res;
            // 【§30·F2】蒙皮瓦片（TerrainLayer.getSkinTiles 合成，仅 idx/idy）与部分
            // 金字塔子节点没有 extent2d/res，旧代码 info.extent2d.getCenter() 直接
            // TypeError 崩掉整帧渲染（TerrainLayerRenderer._prepareChildTerrainSkin
            // → findParentTile 首屏必崩）。退化为 idx/idy → 2d 点 → 投影坐标换算
            // 瓦片中心（与 extent2d 中心等价），无 extent2d 也能找到父级。
            let prj;
            if (info.extent2d && isNumber(res)) {
                prj = layer._project(map._pointToPrjAtRes(info.extent2d.getCenter(), res));
            } else {
                const idx = isNumber(info.idx) ? info.idx : (isNumber(info.x) ? info.x : null);
                const idy = isNumber(info.idy) ? info.idy : (isNumber(info.y) ? info.y : null);
                if (idx === null || idy === null || !isNumber(info.z)) {
                    return null;
                }
                const layerRes = isNumber(res) ? res : sr.getResolution(info.z);
                const tileSize = layer.getTileSize().width || 256;
                const ts = layer._getTileConfig().tileSystem;
                const sx = ts['scale']['x'], sy = ts['scale']['y'];
                // _getTileNum 的逆运算：point = idx/scale * tileSize * res（再进半格取中心）
                const px = (idx / sx + sx * 0.5) * tileSize * layerRes;
                const py = (idy / sy + sy * 0.5) * tileSize * layerRes;
                prj = layer._project(map._pointToPrjAtRes(new Point(px, py), layerRes));
            }
            for (let diff = 1; diff <= zoomDiff; diff++) {
                const z = info.z - d * diff;
                const res = sr.getResolution(z);
                if (!res) continue;
                const tileIndex = layer._getTileConfig().getTileIndex(prj, res);
                const id = layer._getTileId(tileIndex.x, tileIndex.y, z, info.layer);
                const tile = this._getReusableBackgroundTile(id);
                if (tile) {
                    return tile;
                }
            }
            return null;
        }

        isValidCachedTile(tile: Tile): boolean {
            return !!tile.image;
        }

        //@internal
        _pickDominantZoomTiles(sourceTiles: Tile[]): { tiles: Tile[]; dominantZoom: number | undefined } {
            if (!sourceTiles || !sourceTiles.length) {
                return { tiles: EMPTY_ARRAY, dominantZoom: undefined };
            }
            const zoomGroups = {};
            let dominantZoom = sourceTiles[0] && sourceTiles[0].info ? sourceTiles[0].info.z : undefined;
            let dominantTiles = null;
            for (let i = 0; i < sourceTiles.length; i++) {
                const tile = sourceTiles[i];
                const z = tile && tile.info ? tile.info.z : undefined;
                if (z === undefined) {
                    continue;
                }
                if (!zoomGroups[z]) {
                    zoomGroups[z] = [];
                }
                zoomGroups[z].push(tile);
                if (!dominantTiles || zoomGroups[z].length > dominantTiles.length) {
                    dominantTiles = zoomGroups[z];
                    dominantZoom = z;
                }
            }
            const dominantThreshold = Math.max(4, Math.ceil(sourceTiles.length * 0.45));
            return {
                tiles: dominantTiles && dominantTiles.length >= dominantThreshold ? dominantTiles : sourceTiles,
                dominantZoom
            };
        }

        //@internal
        _updateZoomTransitionDirection(param: any): void {
            if (!param || isNil(param.from) || isNil(param.to)) {
                return;
            }
            if (param.to > param.from) {
                this._zoomTransitionDirection = 1;
            } else if (param.to < param.from) {
                this._zoomTransitionDirection = -1;
            } else {
                this._zoomTransitionDirection = 0;
            }
        }

        //@internal
        _pickDirectionalSnapshotTiles(sourceTiles: Tile[], targetZoom?: number): { tiles: Tile[]; dominantZoom: number | undefined } {
            const dominant = this._pickDominantZoomTiles(sourceTiles);
            const zoomDirection = this._zoomTransitionDirection;
            if (!sourceTiles || !sourceTiles.length || !isNumber(targetZoom) || zoomDirection !== -1) {
                return dominant;
            }
            const zoomGroups = {};
            for (let i = 0; i < sourceTiles.length; i++) {
                const tile = sourceTiles[i];
                const z = tile && tile.info ? tile.info.z : undefined;
                if (!isNumber(z) || z > targetZoom) {
                    continue;
                }
                if (!zoomGroups[z]) {
                    zoomGroups[z] = [];
                }
                zoomGroups[z].push(tile);
            }
            let bestZoom: number | undefined;
            let bestTiles: Tile[] | null = null;
            for (const zKey in zoomGroups) {
                const z = +zKey;
                const tiles = zoomGroups[z];
                if (!tiles || tiles.length < 4) {
                    continue;
                }
                if (!bestTiles) {
                    bestZoom = z;
                    bestTiles = tiles;
                    continue;
                }
                const currentDistance = Math.abs(targetZoom - z);
                const bestDistance = Math.abs(targetZoom - bestZoom);
                if (currentDistance < bestDistance ||
                    (currentDistance === bestDistance && tiles.length > bestTiles.length)) {
                    bestZoom = z;
                    bestTiles = tiles;
                }
            }
            if (!bestTiles) {
                return dominant;
            }
            return {
                tiles: bestTiles,
                dominantZoom: bestZoom
            };
        }

        //@internal
        _captureStableZoomFrameTiles(currentTiles: Tile[], reason: string): void {
            const validCurrentTiles = (currentTiles || []).filter(tile => tile && this.isValidCachedTile(tile));
            if (!validCurrentTiles.length) {
                return;
            }
            let stableSourceTiles = validCurrentTiles;
            if (reason === 'zoom-out-ready-frame' && this._zoomTransitionDirection === -1) {
                let zoomOutTargetZoom = isNumber(this._zoomSnapshotDominantZoom) ? this._zoomSnapshotDominantZoom - 1 : undefined;
                if (!isNumber(zoomOutTargetZoom) && isNumber(this._tileZoom)) {
                    zoomOutTargetZoom = this._tileZoom - 1;
                }
                if (isNumber(zoomOutTargetZoom)) {
                    const directionalStable = this._pickDirectionalSnapshotTiles(validCurrentTiles, zoomOutTargetZoom);
                    if (!directionalStable.tiles.length ||
                        (isNumber(this._zoomSnapshotDominantZoom) &&
                            (!isNumber(directionalStable.dominantZoom) || directionalStable.dominantZoom >= this._zoomSnapshotDominantZoom))) {
                        return;
                    }
                    stableSourceTiles = directionalStable.tiles;
                }
            }
            // stableSourceTiles 无论来自过滤列表还是方向性快照桶，都是本次采集的本地数组，
            // 可原地排序，无需再 slice() 复制一份（省一次整表拷贝）。
            // Both the filtered list and the directional bucket are local to this capture,
            // so sort in place instead of slice() copying the whole array first.
            const stableTiles = stableSourceTiles.sort(this._compareTiles);
            if (this._hasSameTileSet(this._stableZoomFrameTiles, stableTiles)) {
                return;
            }
            this._stableZoomFrameTiles = stableTiles;
        }

        //@internal
        _collectZoomSnapshotTiles(currentTiles?: Tile[], stableTiles?: Tile[]): { tiles: Tile[]; source: string; dominantZoom: number | undefined } {
            const validCurrentTiles = (currentTiles || []).filter(tile => tile && this.isValidCachedTile(tile));
            const validPreviousSnapshotTiles = (this._zoomSnapshotTiles || []).filter(tile => tile && this.isValidCachedTile(tile));
            let validCachedTiles = [];
            if (stableTiles && stableTiles.length) {
                validCachedTiles = stableTiles.filter(tile => tile && this.isValidCachedTile(tile));
            } else if (this.tilesInView) {
                for (const id in this.tilesInView) {
                    const snapshotTile = this.tilesInView[id];
                    if (snapshotTile && this.isValidCachedTile(snapshotTile)) {
                        validCachedTiles.push(snapshotTile);
                    }
                }
            }
            const dominantCurrentRaw = this._pickDominantZoomTiles(validCurrentTiles);
            const map = this.getMap();
            const zoomDirection = this._zoomTransitionDirection;
            let targetZoom = isNumber(this._tileZoom) ? this._tileZoom :
                dominantCurrentRaw && isNumber(dominantCurrentRaw.dominantZoom) ? dominantCurrentRaw.dominantZoom : undefined;
            if (zoomDirection === -1) {
                if (isNumber(this._zoomSnapshotDominantZoom)) {
                    if (!isNumber(targetZoom) || targetZoom >= this._zoomSnapshotDominantZoom) {
                        targetZoom = this._zoomSnapshotDominantZoom - 1;
                    }
                } else if (isNumber(targetZoom)) {
                    targetZoom = targetZoom - 1;
                }
            }
            let dominantCached = this._pickDirectionalSnapshotTiles(validCachedTiles, targetZoom);
            let dominantCurrent = this._pickDirectionalSnapshotTiles(validCurrentTiles, targetZoom);
            const dominantPreviousSnapshot = this._pickDirectionalSnapshotTiles(validPreviousSnapshotTiles, targetZoom);
            if (zoomDirection === -1 && isNumber(this._zoomSnapshotDominantZoom)) {
                if (!isNumber(dominantCached.dominantZoom) || dominantCached.dominantZoom >= this._zoomSnapshotDominantZoom) {
                    dominantCached = { tiles: EMPTY_ARRAY, dominantZoom: undefined };
                }
                if (!isNumber(dominantCurrent.dominantZoom) || dominantCurrent.dominantZoom >= this._zoomSnapshotDominantZoom) {
                    dominantCurrent = { tiles: EMPTY_ARRAY, dominantZoom: undefined };
                }
            }
            const zooming = !!(map && map.isZooming && map.isZooming());
            const tilesLoadingCount = countKeys(this.tilesLoading);
            const isRasterTileLayer = !((this.layer as any)?.isVectorTileLayer);
            const estimatedTargetTileCount = Math.max(
                dominantCurrent.tiles.length + tilesLoadingCount,
                dominantCurrent.tiles.length,
                dominantCached.tiles.length,
                dominantPreviousSnapshot.tiles.length
            );
            const snapshotRefreshThreshold = Math.max(
                12,
                Math.ceil((estimatedTargetTileCount || dominantCurrent.tiles.length || 1) * (zooming && isRasterTileLayer ? 0.88 : 0.75))
            );
            if (zooming &&
                isRasterTileLayer &&
                dominantPreviousSnapshot.tiles.length &&
                (
                    tilesLoadingCount > 0 ||
                    dominantCurrent.tiles.length < snapshotRefreshThreshold
                )) {
                return {
                    tiles: dominantPreviousSnapshot.tiles.slice().sort(this._compareTiles),
                    source: 'previous-snapshot',
                    dominantZoom: dominantPreviousSnapshot.dominantZoom
                };
            }
            if (dominantCurrent.tiles.length && !dominantCached.tiles.length) {
                if (zooming &&
                    isRasterTileLayer &&
                    dominantCurrent.tiles.length < snapshotRefreshThreshold &&
                    dominantPreviousSnapshot.tiles.length) {
                    return {
                        tiles: dominantPreviousSnapshot.tiles.slice().sort(this._compareTiles),
                        source: 'previous-snapshot',
                        dominantZoom: dominantPreviousSnapshot.dominantZoom
                    };
                }
                return {
                    tiles: dominantCurrent.tiles.slice().sort(this._compareTiles),
                    source: 'current-dominant',
                    dominantZoom: dominantCurrent.dominantZoom
                };
            }
            const currentAdoptThreshold = Math.max(8, Math.ceil(dominantCached.tiles.length * 0.55));
            const zoomAdoptThreshold = Math.max(
                currentAdoptThreshold,
                Math.ceil(dominantCached.tiles.length * (isRasterTileLayer ? 0.92 : 0.8))
            );
            const canAdoptCurrentOnZoom = isRasterTileLayer ?
                (tilesLoadingCount <= 1 ||
                    (tilesLoadingCount <= 2 && dominantCurrent.tiles.length >= zoomAdoptThreshold)) :
                (tilesLoadingCount <= 2 ||
                    (tilesLoadingCount <= 4 && dominantCurrent.tiles.length >= zoomAdoptThreshold));
            if ((!zooming && dominantCurrent.tiles.length >= currentAdoptThreshold) ||
                (zooming && canAdoptCurrentOnZoom && dominantCurrent.tiles.length >= zoomAdoptThreshold)) {
                // zooming 过程中优先保留上一帧稳定底图，只在目标层级已经接近成型时
                // 才允许用 current tiles 刷新 snapshot，避免块状过渡和中途发虚。
                return {
                    tiles: dominantCurrent.tiles.slice().sort(this._compareTiles),
                    source: 'current-dominant',
                    dominantZoom: dominantCurrent.dominantZoom
                };
            }
            // 【缩放闪烁修复·快照粘性】上面各分支都没选出背景瓦片时（目标层级刚跳变、
            // current 被新层级过滤后不足刷新阈值、stable-frame 按新层级挑选主层级为空），
            // 旧实现返回 EMPTY_ARRAY → 快照被清空 → 背景源退回未筛选的 tilesInView。
            // 「有快照 / 无快照」两种背景的瓦片集合与缩放比例完全不同，整屏亮度在
            // 相邻帧间来回跳（实测单轮缩放 snap 在 0↔49/61 之间翻转 3 次，
            // 每次全图亮度跳变 ±24~28）。
            // 缩放期间背景源一旦确定就保持稳定，新瓦片逐块淡入覆盖其上，
            // 背景本身不在帧间切换。这里只要上一帧快照仍有效就继续沿用。
            if (zooming && isRasterTileLayer && dominantPreviousSnapshot.tiles.length) {
                return {
                    tiles: dominantPreviousSnapshot.tiles.slice().sort(this._compareTiles),
                    source: 'previous-snapshot',
                    dominantZoom: dominantPreviousSnapshot.dominantZoom
                };
            }
            return {
                tiles: dominantCached.tiles.length ? dominantCached.tiles.slice().sort(this._compareTiles) : EMPTY_ARRAY,
                source: stableTiles && stableTiles.length ? 'stable-frame' : 'cached-dominant',
                dominantZoom: dominantCached.dominantZoom
            };
        }

        //@internal
        _hasSameTileSet(previousTiles: Tile[] | undefined, nextTiles: Tile[] | undefined): boolean {
            if (previousTiles === nextTiles) {
                return true;
            }
            if (!previousTiles || !nextTiles || previousTiles.length !== nextTiles.length) {
                return false;
            }
            // 逐位比较瓦片对象引用即可判定集合是否相同：调用方传入的两组数组都
            // 已按 _compareTiles 排好序，排序稳定则同一集合必得到同一顺序，
            // 因此无需再逐一比对 info.id 字符串（省一次 id 拼接/比较开销）。
            // Comparing tile references element-by-element is enough to tell whether the
            // sets are equal: both arrays are already sorted by _compareTiles, and a stable
            // sort yields the same order for the same set, so there is no need to compare
            // info.id strings (saves id concatenation/comparison).
            for (let i = 0; i < previousTiles.length; i++) {
                if (!previousTiles[i] || previousTiles[i] !== nextTiles[i]) {
                    return false;
                }
            }
            return true;
        }

        /**
         * 【快照保留判定】把一组瓦片的 info.id 一次性写入 ids 集合：
         * retireTiles 用它把 _zoomSnapshotTiles / _stableZoomFrameTiles 两份快照
         * 合并成一张 Set，避免对每个从 tilesInView 淘汰的瓦片都做 O(n) 的 some() 扫描
         * （512 片基准：逐片扫描 1.34ms → 建表后 0.04ms）。
         * Batch-collect the info.id of a tile list into the ids set: retireTiles uses it to
         * merge the _zoomSnapshotTiles / _stableZoomFrameTiles snapshots into one Set,
         * avoiding an O(n) some() scan for every tile evicted from tilesInView (512-tile
         * benchmark: 1.34ms per-tile scan → 0.04ms with the prebuilt set).
         * @internal
         */
        _addSnapshotIds(ids: Set<TileId>, tiles?: Tile[]): void {
            if (!tiles) return;
            for (let i = 0; i < tiles.length; i++) {
                const info = tiles[i] && tiles[i].info;
                if (info && info.id) ids.add(info.id);
            }
        }

        isTileComplete(tile: Tile) {
            return true;
        }

        //@internal
        _getLayerOfTile(layerId: LayerId) {
            return this.layer.getChildLayer ? this.layer.getChildLayer(layerId) : this.layer;
        }

        getCachedTile(tile: Tile, isParent: boolean) {
            const tileId = tile.id;
            const tilesInView = this.tilesInView;
            let cached = this.tileCache.getAndRemove(tileId);
            if (cached) {
                if (!isParent) {
                    tilesInView[tileId] = cached;
                }
                const tilesLoading = this.tilesLoading;
                if (tilesLoading && tilesLoading[tileId]) {
                    this.markCurrent(tilesLoading[tileId], false);
                    const { image, info } = tilesLoading[tileId];
                    this.abortTileLoading(image, info);
                    delete tilesLoading[tileId];
                }
            } else {
                cached = tilesInView[tileId];
                // 防御已被 deleteTile 置空 image 的僵尸条目：立即移除以便正常重载，避免永久白洞
                if (cached && !cached.image) {
                    delete tilesInView[tileId];
                    cached = null;
                }
            }
            if (cached) {
                cached.current = true;
                if (this.isValidCachedTile(cached)) {
                    this.tileCache.add(tileId, cached);
                }
            }
            return cached;
        }

        //@internal
        _addTileToCache(tileInfo: Tile['info'], tileImage: Tile['image']) {
            if (this.isValidCachedTile({ info: tileInfo, image: tileImage } as Tile)) {
                const cached = {
                    image: tileImage,
                    info: tileInfo
                } as Tile;
                this.tileCache.add(tileInfo.id, cached);
            }
        }

        getTileOpacity(tileImage: Tile['image'], tileInfo: Tile['info']): number {
            let opacity = this.getTileFadingOpacity(tileImage);
            if (this.drawingCurrentTiles && this._progressiveCurrentOpacity !== undefined) {
                opacity *= this._progressiveCurrentOpacity;
            } else if ((this.drawingChildTiles || this.drawingParentTiles) && this._backgroundTileOpacity !== undefined) {
                opacity *= this._backgroundTileOpacity;
            }
            if (this.layer.getChildLayer) {
                // in GroupTileLayer
                const childLayer = this.layer.getLayer(tileInfo.layer);
                if (childLayer) {
                    opacity *= childLayer.options['opacity'];
                }
            }
            return opacity;
        }

        getTileFadingOpacity(tileImage: Tile['image']): number {
            if (!tileImage.loadTime || (tileImage as any).fadeAnimationFinished) {
                return 1;
            }
            // §24 settle / 旧行为抑制期间返回不透明。§25：抑制期一旦把瓦片
            // 画成不透明，就必须永久收敛为淡入完成——否则抑制结束后
            // （isSettling 由 true→false）`now() - loadTime` 仍可能小于
            // fadeDuration，alpha 会从 1 掉回 rawFadeProgress（真机 A/B 抓到
            // op 1→0 / 1→0.828 的黑闪）。淡入进度只增不减，不因过渡态边界回退。
            // tileFadeMonotonic === false 时回退 §24 行为（不标 finished）。
            if (this._suppressFadeAnimation) {
                if (GlobalConfig.tileFadeMonotonic !== false) {
                    (tileImage as any).fadeAnimationFinished = true;
                }
                return 1;
            }
            if (!this.layer.options['fadeAnimation']) {
                (tileImage as any).fadeAnimationFinished = true;
                return 1;
            }
            const fadeDuration = this.layer.options['fadeDuration'] || 300;
            const progress = Math.min(1, Math.max(0, (now() - tileImage.loadTime) / fadeDuration));
            if (progress >= 1) {
                (tileImage as any).fadeAnimationFinished = true;
            }
            // smoothstep 让每块新瓦片在父级/旧瓦片上柔和显现，平移期间也保持淡入，
            // 避免到齐时逐块硬切；开始和结束处的速度均为零。
            return progress * progress * (3 - 2 * progress);
        }

        clearTileCaches(): void {
            this.version++;
            this.retireTiles(true);
            this.tileCache.reset();
            this.tilesInView = {};
            this.tilesLoading = {};
            delete this._zoomSnapshotTiles;
            delete this._zoomSnapshotDominantZoom;
            delete this._stableZoomFrameTiles;
            delete this._vtZoomEndGraceUntil;
            delete this._vtZoomEndGraceStart;
            this._tileQueue = [];
            this._tileQueueIds.clear();
            this._parentTiles = [];
            this._childTiles = [];
        }

        removeTileCaches() {
            delete this.tileCache;
            delete this._tilePlaceHolder;
            delete this._tileZoom;
            delete this._zoomSnapshotTiles;
            delete this._zoomSnapshotDominantZoom;
            delete this._stableZoomFrameTiles;
            delete this._vtZoomEndGraceUntil;
            delete this._vtZoomEndGraceStart;
        }

        markCurrent(tile: Tile, isCurrent?: boolean): void {
            tile.current = isCurrent;
        }

        markTiles(): number[] {
            let a = 0, b = 0;
            if (this.tilesLoading) {
                for (const p in this.tilesLoading) {
                    this.markCurrent(this.tilesLoading[p], false);
                    a++;
                }
            }
            if (this.tilesInView) {
                for (const p in this.tilesInView) {
                    this.markCurrent(this.tilesInView[p], false);
                    b++;
                }
            }
            return [a, b];
        }

        // --- interaction frame cache helpers ---
        // During pan/zoom, camera moves by sub-pixel increments each frame.
        // Running the expensive getTiles() tree traversal (quadtree + frustum + SSE)
        // at 60fps is the #1 CPU bottleneck. We cache across frames with a
        // view-change threshold, only recomputing when the camera has moved meaningfully.

        retireTiles(force?: boolean): void {
            const map = this.getMap();
            const isVectorTileLayer = !!(this.layer as any).isVectorTileLayer;
            const isRasterTileLayer = !isVectorTileLayer;
            const preserveLoadingOnRasterZooming = !force && isRasterTileLayer && map && map.isZooming && map.isZooming();
            const preserveSnapshotTilesOnRasterZooming = !force && isRasterTileLayer && (
                (this._zoomSnapshotTiles && this._zoomSnapshotTiles.length) ||
                (this._stableZoomFrameTiles && this._stableZoomFrameTiles.length)
            );
            const preserveLoadingOnVectorZooming = !force && isVectorTileLayer && map && map.isZooming && map.isZooming();
            // P0: After zoom ends, keep stale vector tiles in tilesInView for a short
            // grace period (500ms) so the layer doesn't go blank while new-zoom tiles
            // are still loading. Without this, "出图后消失" (tiles appear then disappear)
            // occurs because retireTiles removes old tiles immediately after onZoomEnd.
            // Dynamic extension: if the initial 500ms grace window expires while tiles
            // are STILL loading (high zoom loads can take seconds), extend the window
            // so stale tiles keep acting as background until the new-zoom tiles arrive
            // (hard cap at 3.5s after the original grace start to bound memory).
            const _graceNow = now();
            if (!force && isVectorTileLayer && this._vtZoomEndGraceUntil && _graceNow >= this._vtZoomEndGraceUntil) {
                // 硬上限 1200ms，与 _consumeTileQueue 保持一致（背景保持 0.15
                // 低透明度兜底后放宽上限，不再形成"满屏简化图形"）。
                // P0 修复：目标 zoom 与旧瓦片差距 >= VT_STALE_ZOOM_GAP_MAX 时
                // （服务该层级无数据），旧瓦片无保留价值，直接退出宽限期。
                const graceStart = this._vtZoomEndGraceStart || this._vtZoomEndGraceUntil;
                if (this._vtStaleZoomGapTooLarge()) {
                    delete this._vtZoomEndGraceUntil;
                    delete this._vtZoomEndGraceStart;
                } else if (countKeys(this.tilesLoading) && (_graceNow - graceStart) < 1200) {
                    this._vtZoomEndGraceUntil = _graceNow + 200;
                } else {
                    delete this._vtZoomEndGraceUntil;
                }
            }
            const inVectorZoomGracePeriod = !force && isVectorTileLayer &&
                !!(this._vtZoomEndGraceUntil) && now() < this._vtZoomEndGraceUntil;
            const preserveStaleInViewOnVectorZooming = !force && isVectorTileLayer && (map && map.isZooming && map.isZooming() || inVectorZoomGracePeriod);
        // During interaction (pan/zoom/rotate), retain loading
        // requests for tiles that are no longer in the current viewport so
        // they can serve as cached fallback when the camera moves back.
        // During raster zooming, also preserve non-current tiles in tilesInView
        // so old tiles act as a stable background while target-level tiles load,
        // preventing the white flash when zooming fast. Only abort when force=true
        // (layer removal etc).
        const preserveNonCurrentOnInteracting = !force && isRasterTileLayer && map && map.isInteracting && map.isInteracting();
            // During zoom-out, lower-zoom parent tiles often need to be fetched from
            // network because they've been evicted from the LRU cache during zoom-in.
            // Keep non-current tiles with valid images in tilesInView so they can
            // serve as scaled-down background while new tiles load, eliminating the
            // white/blank flash during zoom-out transitions.
            const preserveNonCurrentOnZoomOut = !force && isRasterTileLayer &&
                map && map.isZooming && map.isZooming() &&
                this._zoomTransitionDirection === -1;
            for (const i in this.tilesLoading) {
                const tile = this.tilesLoading[i];
                if (preserveLoadingOnRasterZooming) {
                    // 对 raster 底图的缩放阶段，尽量不要打断已发出的目标层级请求。
                    // 目标层级继续后台加载，由独立 snapshot 托底承接显示。
                    // 【§48 豁免】被越过 ≥2 级的旧在途请求（如飞行动画 z5→z11 期间
                    // 滞留的 z5/z8 请求）到达后既不会被绘制（maxBackgroundTileZoomGap
                    // 过滤 + _selectNearestAncestors 剔除），却把 12 个槽位占满数秒，
                    // 当前层级 q=0、注记层整段空白（慢网实测 t=6.2s→9.2s 持续 3s）。
                    // 这些请求允许被 abort 让出槽位；当前层与最近父级仍完整保留。
                    if (tile.current || !(GlobalConfig.tileAbortStaleZoomLoading !== false &&
                        isNumber(this._tileZoom) && tile.info && isNumber(tile.info.z) &&
                        this._tileZoom - tile.info.z >= 2)) {
                        continue;
                    }
                }
                if (preserveLoadingOnVectorZooming) {
                    // 对 VT 图层，缩放期间优先保留已发出的加载请求，
                    // 避免反复 abort/reload 造成的叠加闪动和无效开销。
                    continue;
                }
                if (preserveNonCurrentOnInteracting && !tile.current) {
                    // 对 raster 底图，在交互期间尽量保留已发出的瓦片请求。
                    // 这样缩放/平移时不会频繁 abort 后再重发，底图过渡会更稳定。
                    continue;
                }
                if (preserveNonCurrentOnZoomOut && !tile.current) {
                    // 缩小过程中保留已发出的加载请求，避免 abort 后重发造成延迟。
                    continue;
                }
                if (!force && GlobalConfig.terrainSkinChurnFix !== false && tile.info && tile.info['skinY'] !== undefined) {
                    // 【P0-4】terrain skin 按需请求：由 TerrainLayerRenderer
                    // ._prepareChildTerrainSkin 注入的蒙皮瓦片（skinY 标记），
                    // 其生命周期由 terrain 侧自管（该渲染器有自己的
                    // abortTileLoading override 处理 parentRequests）。
                    // 蒙皮层自身每帧 retireTiles 会把这些"非 current"请求
                    // abort 掉 → _prepareChildTerrainSkin 下帧重发 → 真实
                    // 网络请求被反复取消/重发（真机 ~9s 实测 10 万+ 次 abort）。
                    continue;
                }
                if (force || !tile.current) {
                    // abort loading tiles
                    if (tile.image) {
                        this.abortTileLoading(tile.image, tile.info);
                    }
                    this.deleteTile(tile);
                    this.removeTileLoading(tile.info);
                }
            }
            let reservedIds: Set<TileId>;
            for (const i in this.tilesInView) {
                const tile = this.tilesInView[i];
                // 非强制回收时，本层级 current 瓦片一律提前跳过：
                // 与旧逻辑（先判快照再在末尾 force||!current 才删）等价，
                // 但省去对 current 瓦片走完后续所有保留分支的重复判断。
                // When not forced, current-level tiles are skipped up front. This is
                // equivalent to the old logic (snapshot check first, then delete only under
                // force || !current at the end) but avoids walking a current tile through all
                // the remaining preserve branches.
                if (!force && tile.current) continue;
                if (preserveStaleInViewOnVectorZooming && !tile.current) {
                    // 对 VT 图层，在缩放期间保留上一批仍可见的旧瓦片，
                    // 避免图层在目标层级尚未成形时直接掉成空层。
                    // P0 修复：目标 zoom 与旧瓦片 z 差距 >= VT_STALE_ZOOM_GAP_MAX
                    // （如 z16 -> z12，服务 z<=14 无数据）时，目标层级无同源数据
                    // 可加载，保留只会造成"旧要素暂留"，不保留，直接走删除分支。
                    const staleZ = tile.info && tile.info.z;
                    const retireTargetZoom = isNumber(this._tileZoom) ? this._tileZoom :
                        (map && map.getZoom ? map.getZoom() : 0);
                    if (isNumber(staleZ) && isNumber(retireTargetZoom) &&
                        Math.abs(staleZ - retireTargetZoom) >= VT_STALE_ZOOM_GAP_MAX) {
                        // 差距过大，不保留（落入下方 force || !current 删除分支）
                    } else {
                        continue;
                    }
                }
                if (preserveNonCurrentOnZoomOut && !tile.current) {
                    // 缩小过程中保留已加载的旧瓦片，它们可以作为缩小后的临时背景，
                    // 避免目标层级新瓦片未加载完成时出现白底。
                    continue;
                }
                if (preserveNonCurrentOnInteracting && !tile.current) {
                    // 交互期间保留旧层可见瓦片，给 zoom snapshot / stale background 更多稳定素材。
                    continue;
                }
                if (preserveSnapshotTilesOnRasterZooming) {
                    // 仅在本层真正需要保留快照时才建表（懒构建一次，帧内复用）：
                    // 把 _zoomSnapshotTiles / _stableZoomFrameTiles 两份快照的 id 合并成
                    // 一个 Set，之后每个瓦片只需 O(1) 查询，替代逐片 O(n) 的 some() 扫描。
                    // Build the reserved-id set lazily, only when snapshot preservation is
                    // actually needed: merge the ids of _zoomSnapshotTiles /
                    // _stableZoomFrameTiles into one Set so each tile is an O(1) lookup
                    // instead of a per-tile O(n) some() scan.
                    if (!reservedIds) {
                        reservedIds = new Set();
                        this._addSnapshotIds(reservedIds, this._zoomSnapshotTiles);
                        this._addSnapshotIds(reservedIds, this._stableZoomFrameTiles);
                    }
                    if (tile.info && reservedIds.has(tile.info.id)) continue;
                }
                delete this.tilesInView[i];
                if (!this.tileCache.has(i)) {
                    this.deleteTile(tile);
                }
            }
        }

        // P0 修复辅助：VT 缩放/宽限期间，目标 zoom 与 tilesInView 中保留的
        // 非 current 旧瓦片 zoom 差距是否全部 >= VT_STALE_ZOOM_GAP_MAX。
        // 差距足够大（如 z16 旧瓦片 vs 目标 z12，服务 z<=14 无数据）时，
        // 旧瓦片放大作背景无意义且造成"旧要素暂留"，应提前终止宽限期，
        // 使 retireTiles 正常清理旧瓦片。
        //@internal
        _vtStaleZoomGapTooLarge(): boolean {
            const map = this.map || this.getMap();
            const targetZoom = isNumber(this._tileZoom) ? this._tileZoom :
                (map && map.getZoom ? map.getZoom() : 0);
            if (!isNumber(targetZoom) || !this.tilesInView) {
                return false;
            }
            for (const i in this.tilesInView) {
                const tile = this.tilesInView[i];
                if (!tile || tile.current) {
                    continue;
                }
                const z = tile.info && tile.info.z;
                if (!isNumber(z)) {
                    continue;
                }
                if (Math.abs(z - targetZoom) < VT_STALE_ZOOM_GAP_MAX) {
                    // 仍有差距较小的旧瓦片，宽限期保留它们仍有意义。
                    return false;
                }
            }
            // 无值得保留的旧瓦片（或全部差距过大），宽限期应终止。
            return true;
        }

        deleteTile(tile: Tile): void {
            if (!tile || !tile.image) {
                return;
            }
            // P0 根本性修复：LRU 内存驱逐（onRemove = deleteTile）不得销毁当前正在显示的瓦片。
            // 高 zoom(15+) VT 瓦片单片 _memSize 4-8MB，视口 40-60+ 片远超 256MB 内存预算，
            // 缩放停止后新 zoom 瓦片批量 add 进 tileCache，内存超过 maxMemory*1.1 触发
            // shrink() 从 LRU 最旧端批量逐出——若命中 tilesInView 中已显示的瓦片，
            // deleteTile 销毁其 image/buffers/GL 资源，下一帧 getCachedTile 取不到，
            // 表现为"瓦片一闪就消失"。
            // 这里对 tilesInView 中 current=true 的瓦片跳过资源销毁：LRU 引用已移除、
            // 内存计数已下降，瓦片对象仍被 tilesInView 持有，下一帧 getCachedTile
            // 会从 tilesInView 找回并重新 add 回 cache 继续显示；待其退出视口
            // （current 变 false）后由 retireTiles 正常清理销毁，形成闭环。
            const tileId = tile.info && tile.info.id;
            if (tileId != null && this.tilesInView && (this.tilesInView as any)[tileId] === tile && (tile as any).current) {
                return;
            }
            if (this._tileQueueIds.has(tileId)) {
                this._tileQueueIds.delete(tileId);
            }
            const tileImage = tile.image;
            if ((tileImage as any).close) {
                (tileImage as any).close();
            }
            if (tileImage instanceof Image) {
                tileImage.onload = null;
                tileImage.onerror = null;
                tileImage.src = emptyImageUrl;
            }
            // Release object URLs created from blob/arraybuffer image sources
            if ((tileImage as any).src && isString((tileImage as any).src) && (tileImage as any).src.indexOf('blob:') === 0) {
                URL.revokeObjectURL((tileImage as any).src);
            }
            const layer = this.layer;
            if (layer) {
                /**
                 * tiledelete event, fired when tile is delete.
                 *
                 * @event TileLayer#tiledelete
                 * @type {Object}
                 * @property {String} type - tiledelete
                 * @property {TileLayer} target - tile layer
                 * @property {Object} tileInfo - tile info
                 * @property {Image} tileImage - tile image
                 */
                layer.fire('tiledelete', { tile: tile.info, tileImage: tile.image });
            }
            // Drop the image reference so the closed ImageBitmap/Image can be GC'd.
            // Without this, tiles retained in snapshot arrays or other references keep
            // the native image memory alive longer than necessary.
            tile.image = null;
            if (tileId != null && this.tilesInView && (this.tilesInView as any)[tileId] === tile) {
                delete (this.tilesInView as any)[tileId];
            }
        }

        //@internal
        _generatePlaceHolder(res: number): HTMLCanvasElement {
            const map = this.map || this.getMap();
            const placeholder = this.layer.options['placeholder'];
            if (!placeholder || map.getPitch()) {
                return null;
            }
            const tileSize = this.layer.getTileSize();
            const scale = res / map._getResolution();
            const canvas = this._tilePlaceHolder = this._tilePlaceHolder || Canvas.createCanvas(1, 1, map.CanvasClass);
            canvas.width = tileSize.width * scale;
            canvas.height = tileSize.height * scale;
            if (isFunction(placeholder)) {
                placeholder(canvas);
            } else {
                defaultPlaceholder(canvas);
            }
            return canvas;
        }

        setTerrainHelper(helper: TerrainHelper) {
            this._terrainHelper = helper;
        }

        _validateTileImage(image) {
            if (!image) {
                return;
            }
            if (image.fetchErrorTime) {
                return false;
            }
            return true;
        }
    }
    return renderable;
}

export default TileLayerRenderable;

function falseFn(): boolean { return false; }

function defaultPlaceholder(canvas: HTMLCanvasElement): void {
    const ctx = canvas.getContext('2d'),
        cw = canvas.width, ch = canvas.height,
        w = cw / 16, h = ch / 16;
    ctx.beginPath();
    for (let i = 0; i < 16; i++) {
        ctx.moveTo(0, i * h);
        ctx.lineTo(cw, i * h);
        ctx.moveTo(i * w, 0);
        ctx.lineTo(i * w, ch);
    }
    ctx.strokeStyle = 'rgba(180, 180, 180, 0.1)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    const path = [
        [0, 0], [cw, 0], [0, ch], [cw, ch], [0, 0], [0, ch], [cw, 0], [cw, ch], [0, ch / 2], [cw, ch / 2], [cw / 2, 0], [cw / 2, ch]
    ];
    for (let i = 1; i < path.length; i += 2) {
        ctx.moveTo(path[i - 1][0], path[i - 1][1]);
        ctx.lineTo(path[i][0], path[i][1]);
    }
    ctx.lineWidth = 1 * 4;
    ctx.stroke();
}

function compareTiles(a: Tile, b: Tile): number {
    return Math.abs(this._tileZoom - a.info.z) - Math.abs(this._tileZoom - b.info.z);
}

export type TileId = string;
export type LayerId = string | number;
export type TerrainHelper = any;
export type TileImage = (HTMLImageElement | HTMLCanvasElement | ImageBitmap) & {
    loadTime: number;
    fetchErrorTime: number;
    glBuffer?: TileImageBuffer;
    texture?: TileImageTexture;
    // onerrorTick?: number;
}

export interface Tile {
    id: TileId;
    info: {
        x: number;
        y: number;
        z: number;
        idx: number;
        idy: number;
        id: TileId;
        layer: number | string;
        children: [];
        error: number;
        offset: [number, number];
        extent2d: Extent;
        res: number;
        url: string;
        parent: any;
        cache?: boolean;
        // todo：检查是否存在定义
        minAltitude?: number;
        maxAltitude?: number;
        //@internal
        _glScale: number;
        layerAltitude?: number;
        layerAlt?: number;
    };

    image: TileImage;
    current?: boolean;
}

export type RenderContext = any;

export type TilesInViewType = {
    [key: string]: Tile;
}

export interface TileGrid {
    extent: Extent;
    count: number;
    tiles: Tile[];
    parents: any[];
    offset: number[];
    zoom: number;
}

export interface TileGrids {
    count: number;
    tileGrids: TileGrid[];
}
