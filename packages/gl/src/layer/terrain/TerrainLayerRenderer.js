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

// 蒙皮 FBO 在 terrainTileImage 上的状态字段名（主蒙皮 / 卷帘蒙皮各一套）
// State field names of a skin FBO on the terrain tile image (main / swipe).
const MAIN_SKIN_STATE = {
    fbo: 'skin',
    order: 'skinOrder',
    renderedZoom: 'renderedZoom',
    hasContent: 'skinHasContent',
    stale: '_skinOrderStale'
};
const SWIPE_SKIN_STATE = {
    fbo: 'swipeSkin',
    order: 'swipeSkinOrder',
    renderedZoom: 'swipeRenderedZoom',
    hasContent: 'swipeSkinHasContent',
    stale: '_swipeSkinStale'
};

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
        // 【卷帘】temp 池复用：卷帘蒙皮的渲染态标记同样要清掉，FBO 本体保留复用
        delete image.swipeRenderedZoom;
        delete image.swipeSkinHasContent;
        delete image._swipeSkinStale;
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

    /**
     * 卷帘开启且地形蒙皮可用时，返回「只画在分割线一侧」的卷帘图层集合；否则返回 null。
     * 地形开启后底图不再由 TileLayer 直接绘制到屏幕，而是作为蒙皮纹理离屏合成后贴到
     * 起伏的地形网格上（分割线在屏幕空间、蒙皮在瓦片纹理空间，scissor 无法裁剪）。
     * 因此卷帘图层需要单独合成到第二张蒙皮纹理（swipeSkin），地形着色时按屏幕 x 选择。
     *
     * Returns the swipe-clipped layers when both swipe and terrain skin are active,
     * otherwise null. With terrain on, base layers are composited into an offscreen
     * skin texture per terrain tile, so the screen-space divider cannot be applied
     * with the scissor test; swipe layers get their own skin texture instead.
     */
    _getSwipeSkinLayers() {
        const groupLayer = this._getGroupLayer();
        if (!groupLayer || !groupLayer._hasSwipeClip || !groupLayer._hasSwipeClip()) {
            return null;
        }
        // 地形不可用（globe 渲染中 / zoom 超出范围）时蒙皮不生效，底图走平面绘制，
        // 由 GroupGLLayerRenderer 的 scissor 负责裁剪，无需第二张蒙皮。
        if (this._terrainSkinAvailable && !this._terrainSkinAvailable()) {
            return null;
        }
        const layers = groupLayer._getSwipeClipLayers();
        // 只保留确实参与蒙皮的图层（可见且 awareOfTerrain）
        const skinLayers = this.layer.getSkinLayers();
        const out = [];
        for (let i = 0; i < layers.length; i++) {
            if (skinLayers.indexOf(layers[i]) >= 0) {
                out.push(layers[i]);
            }
        }
        return out.length ? out : null;
    }

    /**
     * 地形图层所属的 GroupGLLayer。
     * 注意不能用 getMap()：TerrainLayer 经 _bindMap 挂到 GroupGLLayer 下时，Layer.map
     * 指向的是真正的 maptalks.Map（非 Map 的 parent 会向上取 parent.getMap()），
     * 反查不到 GroupGLLayer。优先读取创建时显式记录的 _groupLayer，再回退 parent。
     */
    _getGroupLayer() {
        const layer = this.layer;
        if (!layer) {
            return null;
        }
        const groupLayer = layer._groupLayer || layer.parent;
        return groupLayer && groupLayer.isGroupGLLayer ? groupLayer : null;
    }

    /**
     * 地形蒙皮当前是否生效（与 GroupGLLayer._updateTerrainSkinLayers 的 isTerrainAvailable
     * 判定保持一致：globe 渲染中或 zoom 超出地形范围时蒙皮不生效）。
     */
    _terrainSkinAvailable() {
        const map = this.getMap();
        if (!map || !this.layer.getMap()) {
            return false;
        }
        if (map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
            return false;
        }
        const zoom = map.getZoom();
        return zoom >= this.layer.getMinZoom() && zoom <= this.layer.getMaxZoom();
    }

    /**
     * 卷帘图层集合变化（GroupGLLayer#setSwipeClip 调用）：让所有已合成的地形瓦片失效，
     * 下一帧按新集合重合成主蒙皮与卷帘蒙皮；卷帘关闭时同时释放卷帘蒙皮 FBO。
     */
    onSwipeClipChange() {
        const swipeOn = !!this._getSwipeSkinLayers();
        this._forEachCachedTile(tile => {
            const image = tile && tile.image;
            if (!image || !image.skin) {
                return;
            }
            // 主蒙皮：卷帘图层进/出合成集合，必须重合成
            image._skinOrderStale = true;
            if (!swipeOn && image.swipeSkin) {
                this._deleteSwipeSkin(image);
            }
        });
        // 回卷帘蒙皮的缓存状态也一并失效（切换对比底图时旧内容不能复用）
        if (swipeOn) {
            this._forEachCachedTile(tile => {
                const image = tile && tile.image;
                if (image) {
                    delete image.swipeSkinOrder;
                    delete image.swipeRenderedZoom;
                }
            });
        }
        this.setToRedraw();
    }

    /**
     * skin 图层集合键（完整可见 skin 集合的 id 序列）。
     * _isSkinReady / 父级垫底 / _drawTiles 的 skinSync / 蒙皮 skinOrder 记录全部使用同一来源，
     * 保证「集合是否变化」在各处判定一致。
     */
    _skinOrderKey() {
        return this.layer.getSkinLayers().map(layer => layer.getId()).join(',');
    }

    /**
     * 当前帧用于合成的 skin 图层集合。
     *  - 主蒙皮（swipe=false）：只合成「两侧都要显示」的图层，排除被卷帘裁剪的图层；
     *  - 卷帘蒙皮（swipe=true）：按原 skin 顺序合成全部图层（卷帘图层自然位于其原有层级）。
     * 卷帘关闭时两者都返回完整的 skin 集合。
     * @param swipe - true 返回卷帘蒙皮的合成集合，false 返回主蒙皮的合成集合
     */
    _getComposeSkinLayers(swipe) {
        const skinLayers = this.layer.getSkinLayers();
        const swipeLayers = this._activeSwipeLayers;
        if (!swipeLayers || !swipeLayers.length) {
            return skinLayers;
        }
        if (swipe) {
            return skinLayers;
        }
        const out = [];
        for (let i = 0; i < skinLayers.length; i++) {
            if (swipeLayers.indexOf(skinLayers[i]) < 0) {
                out.push(skinLayers[i]);
            }
        }
        return out;
    }

    _createSwipeSkinIfNeeded(terrainTileImage) {
        if (!terrainTileImage.swipeSkin) {
            terrainTileImage.swipeSkin = this._createTerrainSkinTexture();
        }
        return terrainTileImage.swipeSkin;
    }

    _deleteSwipeSkin(terrainTileImage) {
        const fbo = terrainTileImage.swipeSkin;
        if (fbo) {
            fbo.destroy();
            if (fbo.colorTex) {
                fbo.colorTex.destroy();
                delete fbo.colorTex;
            }
        }
        delete terrainTileImage.swipeSkin;
        delete terrainTileImage.swipeSkinOrder;
        delete terrainTileImage.swipeRenderedZoom;
        delete terrainTileImage.swipeSkinHasContent;
        delete terrainTileImage._swipeSkinStale;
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
        // 图层透明度在 terrain.frag 里通过 layerOpacity uniform 统一相乘，
        // 这里不能再乘一次，否则滑块 50% 实际只有 25% 不透明度（地表透明面板语义失真）。
        const opacity = this.drawingCurrentTiles ? this.getTileOpacity(tileImage) : 1;
        this._painter.addTerrainImage(tileInfo, tileImage, opacity);
    }

    _drawTiles(tiles, parentTiles, childTiles, placeholders, context, missedTiles, incompleteTiles) {
        // 【卷帘】本帧是否需要合成卷帘蒙皮（卷帘开启 + 地形蒙皮生效）。
        // 主蒙皮排除卷帘图层、卷帘蒙皮包含全部图层，二者都由该集合驱动。
        const swipeSkinLayers = this._getSwipeSkinLayers();
        this._activeSwipeLayers = swipeSkinLayers;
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
                // 【§41】记录图层集合变化时刻，供整帧原子替换的时限判定
                this._skinOrderChangedAt = Date.now();
                this._forEachCachedTile(tile => {
                    const image = tile && tile.image;
                    if (image && image.skin && image.skinOrder !== skinOrder) {
                        image._skinOrderStale = true;
                    }
                    // 【卷帘】skin 集合变化对卷帘蒙皮同样生效（如卷帘中切换业务图层显隐）
                    if (image && image.swipeSkin) {
                        image._swipeSkinStale = true;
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
                    const im = arr[i] && arr[i].image;
                    if (im && (im._skinOrderStale || im._swipeSkinStale)) {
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
        // 地形网格仍照常绘制（蒙皮纹理由 GPU 拉伸采样，与缩放中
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
        // 【§41】本帧所有蒙皮层的缺失瓦片收集完毕，统一按优先级发出
        this._flushSkinRequests();
        // 【§41】整帧原子替换：本帧是否整体保留旧合成内容
        if (skinSync) {
            this._updateStaleSkinHold(tiles);
        }

        // 【§22 白块修复】本帧是否有地形瓦片"该画而没画"（会露出地图背景白块）。
        // 为 true 时 GroupGLLayer 以完整不透明度绘制平面底图来填补空洞。
        //
        // 【时序更正】真机实测的帧内顺序是：
        //   terrain._drawTiles(计算标志) → terrain.drawTile(地形上屏) → basemap.drawTile(底图)
        // 即地形先画、底图后画，二者同帧。所以标志不能在这里凭"瓦片状态"预判，
        // 而应在帧末按"本帧实际被跳过的瓦片数"确定（见 _endFrame），底图随后读到
        // 的就是本帧的准确事实，没有任何延迟。
        // 这里先清零：上一帧的 true 不得延续到本帧（否则地图静止后兜底会冻结）。
        if (maptalks.GlobalConfig.terrainWhiteBlockFix !== false) {
            this._skinIncompleteInFrame = false;
        }

        // 【§22 CPU 优化 / §23 帧级不变量】缩放节流帧整帧跳过
        // _renderTerrainMeshSkin 的 FBO 重合成：真机量化
        // _renderTerrainMeshSkin ≈22.4 次/帧、≈14.4ms/帧累计
        // （pitch72 激进负载），是缩放期最大主线程热点之一。蒙皮纹理与
        // skinImages / skinStatus / renderedZoom 全部保持上一帧内容，GPU 拉伸
        // 采样继续工作（与缩放中不重绘瓦片内容的行为一致）。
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
                // 【卷帘】主蒙皮合成完成后，紧接着为同一瓦片合成卷帘蒙皮
                //（swipe=false 分支内部会在卷帘未开启时直接返回）
                if (this._activeSwipeLayers) {
                    this._renderTerrainMeshSkin(tile.info, tile.image, true);
                }
            };
            // 【卷帘】卷帘开启时，进入绘制集的回退瓦片（父级/子级/占位）同样必须有卷帘蒙皮。
            // 它们只在带 stale 标记时才进入下面的 composeTile；卷帘刚开启时既不 stale、
            // 也从未合成过卷帘蒙皮，于是一直是透明的 —— 着色器按「未就绪回退主蒙皮」
            // 处理，卷帘侧就露出一块块当前底图（透视下呈斜边四边形）。
            // 这里对尚无卷帘蒙皮内容的回退瓦片补合成，并且**先于当前级瓦片**执行：
            // 卷帘蒙皮的父级垫底取的是祖先的卷帘蒙皮，祖先先合成，当前级瓦片合成时
            // 才能垫底。主蒙皮有 needRefreshSkins 闸门保护，重复调用不会重合成。
            if (this._activeSwipeLayers) {
                this._prepareSwipeSkinsForFallback(parentTiles, childTiles, placeholders, visitedSkinTiles, skinImagesToDel);
                const fallbackArrays = [parentTiles, childTiles, placeholders];
                for (let a = 0; a < fallbackArrays.length; a++) {
                    const arr = fallbackArrays[a];
                    if (!arr || !arr.length) {
                        continue;
                    }
                    for (let i = 0; i < arr.length; i++) {
                        const im = arr[i] && arr[i].image;
                        if (im && im.skin && im.skinHasContent === true && im.swipeSkinHasContent !== true) {
                            composeTile(arr[i]);
                        }
                    }
                }
            }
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
                        const im = arr[i] && arr[i].image;
                        if (im && (im._skinOrderStale || im._swipeSkinStale)) {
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
     * 【§22 白块修复】本帧是否有地形瓦片"该画而没画"（会露出地图背景白块）。
     * 为 true 时 GroupGLLayer 以完整不透明度绘制平面底图来填补空洞。
     * 在 _endFrame 调用：此时本帧所有 drawTile 已执行完，跳过数是确定的；
     * 而底图在地形之后绘制，随即读到本帧的准确结果（无延迟）。
     *
     * 【开挖坑底被底图盖住修复 · 判据 = 本帧实际被跳过的瓦片】
     * 该标志一旦为 true，GroupGLLayer 就会把"整张"平面栅格底图以不透明度 1 画出。
     * 它本意只是填补几块没蒙皮的地形瓦片留下的空洞，但对整帧生效，
     * 任何误报的代价都是：位于 z=0 的平面底图盖住所有低于 z=0 的几何 ——
     * 典型受害就是开挖坑底（平原地表仅几米高，深度 >10m 坑底即低于 z=0；
     * 山区地表高，坑底仍在 z=0 之上，故不复现）。
     *
     * 历史上的判据都被真机逐帧数据证伪（放大过程中 8 个标志为 true 的帧，
     * 实际被跳过的地形瓦片数均为 0、画面白屏占比 0.0% —— 完全没有空洞）：
     *   · 扫描 tilesInView / _tempTilesPool 缓存：大量瓦片本帧根本不绘制；
     *   · 只统计其中 current=true 的：仍有 current=true 却不上屏的瓦片；
     *   · 绘制集（tiles/父级/子级/占位）里有瓦片蒙皮无内容：这些瓦片到了
     *     drawTile 并不会被跳过（有父级垫底 / 未进入绘制路径）。
     * 共同问题：都在用"瓦片状态"去猜"画面有没有空洞"。
     *
     * 现在直接用事实：TerrainPainter.addTerrainImage 是地形瓦片"不上屏"的唯一入口，
     * 它精确记录每帧真正被跳过的瓦片数。只有这个数 > 0（画面确实少了地形），
     * 兜底才成立。
     */
    _hasIncompleteTerrainSkin() {
        const painter = this._painter;
        return !!(painter && painter.getSkippedTilesInFrame && painter.getSkippedTilesInFrame() > 0);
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

    /**
     * 【卷帘】为进入绘制集的回退瓦片（父级/子级/占位）准备卷帘图层的蒙皮瓦片。
     *
     * 背景：对比底图在卷帘开启时才 show()，其蒙皮瓦片只在瓦片作为「当前级」时由
     * _prepareChildTerrainSkin 准备；已经缓存、现在作为父级回退的瓦片不会再进入该流程，
     * skinImages 里就没有对比底图 —— 卷帘蒙皮合成出来只剩当前底图，卷帘侧露出影像。
     * 这里仅对卷帘图层、仅对回退瓦片补做准备（_prepareChildTerrainSkin 有缓存命中判断，
     * 已就绪的瓦片不会重复下载/绘制），再把它们绘制进蒙皮纹理。
     */
    _prepareSwipeSkinsForFallback(parentTiles, childTiles, placeholders, visitedSkinTiles, skinImagesToDel) {
        const swipeLayers = this._activeSwipeLayers;
        if (!swipeLayers || !swipeLayers.length) {
            return;
        }
        const skinLayers = this.layer.getSkinLayers();
        const targets = [];
        const pushTiles = (arr) => {
            if (!arr || !arr.length) {
                return;
            }
            for (let i = 0; i < arr.length; i++) {
                const tile = arr[i];
                // 只处理已合成过主蒙皮、且尚无卷帘蒙皮内容的瓦片
                if (tile && tile.info && tile.image && tile.image.skin && tile.image.skinHasContent === true &&
                    tile.image.swipeSkinHasContent !== true) {
                    targets.push(tile);
                }
            }
        };
        pushTiles(parentTiles); pushTiles(childTiles); pushTiles(placeholders);
        if (!targets.length) {
            return;
        }
        for (let i = 0; i < skinLayers.length; i++) {
            if (swipeLayers.indexOf(skinLayers[i]) < 0) {
                continue;
            }
            this._renderChildTerrainSkin(i, targets, visitedSkinTiles, skinImagesToDel);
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

    /**
     * 把单个地形瓦片的高度图 FBO 复位为纯白（"无高度蒙版"的编码值）。
     *
     * 【命名注意】不能叫 _clearMask：MaskRendererMixin 在原型上定义了无参的
     * _clearMask()（销毁 ExtentPass + 清 HAS_MASK_EXTENT defines），MaskLayerMixin
     * .updateMaskExtent 在掩膜清空时按方法名调用它。子类同名方法会按原型链优先级
     * 覆盖 mixin 版本，导致掩膜通道永不回收，且 device.clear({framebuffer: undefined})
     * 会把当前绑定的帧缓冲清成白色直接打到画面上（历史「removeMask 白屏」的来源）。
     */
    _clearTerrainMaskFBO(maskFBO) {
        const options = {
            color: [1, 1, 1, 1],
            depth: 0,
            stencil: 0,
            framebuffer: maskFBO
        };
        this.device.clear(options);
    }

    /**
     * 【§41 蒙皮请求调度】地形瓦片中心到视口中心的距离（2d 坐标），
     * 作为蒙皮瓦片请求的优先级：越小越先发出。取值失败时返回 0（不参与排序）。
     */
    _getTerrainTileViewportDistance(terrainTileInfo) {
        const extent2d = terrainTileInfo && terrainTileInfo.extent2d;
        if (!extent2d) {
            return 0;
        }
        try {
            const map = this.getMap();
            const center = map._containerPointToPoint(
                new maptalks.Point(map.width / 2, map.height / 2), terrainTileInfo.z, new maptalks.Point(0, 0)
            );
            const dx = (extent2d.xmin + extent2d.xmax) / 2 - center.x;
            const dy = (extent2d.ymin + extent2d.ymax) / 2 - center.y;
            return dx * dx + dy * dy;
        } catch (err) {
            return 0;
        }
    }

    /**
     * 【§41 蒙皮请求调度】发出本帧收集的缺失蒙皮瓦片请求。
     * - 按距视口中心由近到远排序（稳定排序：同一地形瓦片内保持图层注册顺序，
     *   影像与注记请求相邻发出，注记不再排在全部影像请求之后）。
     * - 每个蒙皮层渲染器的在途请求数受预算约束：平移/切图后下一帧可按新的
     *   视口位置重新排序，而不是全部压进浏览器 FIFO 队列。
     * - 发出前复查去重：同帧内多个地形瓦片可能需要同一块蒙皮瓦片。
     * 设 GlobalConfig.terrainSkinRequestPriority = false 回退为遍历中即时发出。
     */
    _flushSkinRequests() {
        const queue = this._skinRequestQueue;
        if (!queue || !queue.length) {
            return;
        }
        this._skinRequestQueue = null;
        if (queue.length > 1) {
            queue.sort((a, b) => a.dist - b.dist);
        }
        const issued = new Set();
        const budget = new Map();
        const budgetEnabled = maptalks.GlobalConfig.terrainSkinRequestBudget !== false;
        for (let i = 0; i < queue.length; i++) {
            // 队列项携带 skinLayer/skinTile 原始引用；判重与预算只依赖 skinTile.id，
            // 通过准入后再由 _loadSkinRequest 构造真正入队的 tileNode。
            // The queue item carries raw skinLayer/skinTile references; dedup and budget
            // only need skinTile.id, and the actual tileNode is built by _loadSkinRequest
            // after the item passes admission.
            const { renderer, skinLayer, skinTile } = queue[i];
            if (!renderer || !skinTile) {
                continue;
            }
            const id = skinTile.id;
            if (issued.has(id) ||
                (renderer.tilesLoading && renderer.tilesLoading[id]) ||
                (renderer._tileQueueIds && renderer._tileQueueIds.has(id))) {
                continue;
            }
            if (budgetEnabled) {
                let allow = budget.get(renderer);
                if (allow === undefined) {
                    // 预算下限 32：瓦片服务常带多子域，并发过低会浪费子域并行度；
                    // 上限受 _getLoadLimit 约束（交互期自动放大），不再无界发出。
                    const limit = renderer._getLoadLimit ? renderer._getLoadLimit() : 0;
                    const inFlight = renderer.tilesLoading ? Object.keys(renderer.tilesLoading).length : 0;
                    allow = Math.max(limit > 0 ? limit : 0, 32) - inFlight;
                    budget.set(renderer, allow);
                }
                if (allow <= 0) {
                    // 本帧预算用尽：丢弃，下一帧由 _prepareChildTerrainSkin 重新收集
                    continue;
                }
                budget.set(renderer, allow - 1);
            }
            issued.add(id);
            this._loadSkinRequest(renderer, skinLayer, skinTile);
        }
    }

    /**
     * 【§41 蒙皮请求延迟构造】只有在请求真正被准入（未被预算/判重刷掉）后，
     * 才做投影解析、extent 计算与 URL 构造，创建 tileNode 并入队。
     * 此前这些工作是在遍历中即时完成的——大量最终被预算丢弃的候选也要付出
     * getResolution/createTileNode 的开销，属于纯浪费。
     * Build the tileNode (projection, extent, URL) only after a request is actually
     * admitted (not dropped by budget/dedup). Previously this work was done inline
     * during traversal, so every candidate that was ultimately dropped by the budget
     * still paid the getResolution/createTileNode cost — pure waste.
     */
    _loadSkinRequest(renderer, layer, tile) {
        // Projection, extent and URL construction are only needed for admitted requests.
        const res = layer.getSpatialReference().getResolution(tile.z);
        const node = layer.createTileNode(tile.x, tile.y, tile.z, tile.x, tile.y, res, 0, null, null, tile.id);
        node.offset = tile.offset;
        node.skinY = tile.skinY;
        renderer.loadTileQueue([node]);
    }

    /**
     * 【§41 切底图无白屏】当前可见 skin 图层在本地形瓦片上的蒙皮是否已"落定"：
     * 每个可见图层的当前级蒙皮瓦片，每一块都必须处于终态——已完整加载，
     * 或已加载失败（回退父级垫底）。只要还有瓦片在加载、排队，或者尚未
     * 发出请求（被并发预算压到后续帧），都视为未落定。
     * 注意不能只判断"不在加载中"：尚未发出的瓦片同样不在加载中，
     * 误判为落定会过早清空旧合成内容而露出白块。
     */
    _isNewSkinSetSettled(terrainTileImage) {
        const skinLayers = this.layer.getSkinLayers();
        for (let i = 0; i < skinLayers.length; i++) {
            const layer = skinLayers[i];
            if (!layer || !layer.isVisible()) {
                continue;
            }
            const id = layer.getId();
            if (terrainTileImage.skinStatus && terrainTileImage.skinStatus[id]) {
                continue;
            }
            const renderer = layer.getRenderer();
            const ids = terrainTileImage.skinTileIds && terrainTileImage.skinTileIds[id];
            const level0 = ids && ids['0'];
            if (!level0 || !level0.length || !renderer) {
                // 蒙皮瓦片编号尚未生成（该层蒙皮还没 prepare）→ 视为未落定
                return false;
            }
            for (let j = 0; j < level0.length; j++) {
                const skinTileId = level0[j].id;
                if ((renderer.tilesLoading && renderer.tilesLoading[skinTileId]) ||
                    (renderer._tileQueueIds && renderer._tileQueueIds.has(skinTileId))) {
                    return false;
                }
                const cached = renderer.getCachedTile(level0[j], false);
                const image = cached && cached.image;
                // loadTime === 0：onTileError 缓存的失败瓦片（终态，由父级垫底）
                if (!image || (image.loadTime !== 0 && !renderer.isTileComplete(cached))) {
                    return false;
                }
            }
        }
        return true;
    }

    /**
     * 【§41 切底图整帧原子替换】skin 图层集合变化后的过渡策略：
     * 在 terrainSkinAtomicSwapMs（默认 3000ms）内，只要绘制集中还有任一
     * 带旧内容的 stale 地形瓦片未落定，整帧都保留旧合成内容——新旧底图不会
     * 逐块混杂；全部落定后同一帧整体切换。超过该时限仍未落定的（如个别
     * 瓦片很慢）则不再整帧等待，已落定的瓦片先行替换（始终不会露出白块）。
     * 图层集合只减不增时所有瓦片立即落定，不受此时限影响。
     */
    _updateStaleSkinHold(tiles) {
        this._staleSkinHoldAll = false;
        if (this._skinOrderChangedAt === undefined) {
            return;
        }
        const atomicMs = maptalks.GlobalConfig.terrainSkinAtomicSwapMs;
        const limit = isNil(atomicMs) ? 3000 : atomicMs;
        let unsettled = false;
        if (limit > 0) {
            for (let i = 0; i < tiles.length; i++) {
                const image = tiles[i] && tiles[i].image;
                if (image && image._skinOrderStale === true && image.skinHasContent === true &&
                    !this._isNewSkinSetSettled(image)) {
                    unsettled = true;
                    break;
                }
            }
        }
        if (!unsettled) {
            // 过渡结束：所有带旧内容的瓦片均已落定（或已全部替换）
            this._skinOrderChangedAt = undefined;
            return;
        }
        this._staleSkinHoldAll = Date.now() - this._skinOrderChangedAt < limit;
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
        // 【§41】本地形瓦片到视口中心的距离（延迟到首个缺失蒙皮瓦片时才计算）
        let skinRequestDist;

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
        // 【性能·缩放容差】与 _needRefreshTerrainSkins 同源判定（_zoomChangedSince）：
        // 蒙皮瓦片集合是否重建、FBO 是否重合成必须对"zoom 是否变化"持同一标准，
        // 否则会出现 FBO 已按新 zoom 重合成、蒙皮瓦片集合却仍是旧的（或反之）的错配。
        const needRefreshTerrainTile = isAnimating || isLayerAskToRefresh && this._zoomChangedSince(terrainTileImage.renderedZoom);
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
        // 是否还有「在途」的当前级蒙皮瓦片（正在加载 / 排队中 / 本次刚入队）。
        // 只有在途瓦片才值得继续等：它到达后应重合成换成清晰图。
        let pending = false;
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
                // 在途判定（决定 skinStatus 能否置 1，见方法末尾）：
                //  · 已在加载 / 已在队列 → 在途，等它；
                //  · 加载失败 → 不会再来；
                //  · 其余 → 若本次会入队则在入队处置 pending，否则视为不会再来。
                // drawTileOnTerrain 图层（VectorTile 等）的瓦片由其自身调度，这里
                // 无从判断是否在途：一律按"要等"处理，保持其原有就绪语义不变
                // （此时 complete || !pending 等价于原来的 complete）。
                if (renderer.drawTileOnTerrain) {
                    pending = true;
                } else if (!isErroredTile) {
                    const tilesLoading = renderer.tilesLoading;
                    if ((tilesLoading && tilesLoading[skinTile.id]) || renderer._tileQueueIds.has(skinTile.id)) {
                        pending = true;
                    }
                }
                // 栅格蒙皮按需加载缺失瓦片；drawTileOnTerrain 图层（如 VectorTile）
                // 需要完整瓦片上下文，仍由其 getTiles/getSkinTiles 调度，不能直接调用
                // 栅格式 loadTile，否则会因缺少 extent2d 等字段中断整帧渲染。
                // 加载失败的瓦片只回退到父级蒙皮，不做逐帧重试，
                // 避免 60fps 高频打请求（errored 瓦片按需重载，不无限轮询）。
                if (!renderer.drawTileOnTerrain && !isErroredTile) {
                    const tilesLoading = renderer.tilesLoading;
                    if ((!tilesLoading || !tilesLoading[skinTile.id]) && !renderer._tileQueueIds.has(skinTile.id)) {
                        // 本次入队：之后它处于在途状态，值得等
                        pending = true;
                        if (maptalks.GlobalConfig.terrainSkinRequestPriority !== false) {
                            // 【§41 蒙皮请求调度】不再在遍历中即时无限量发出：
                            // 旧实现按「地形瓦片 × 图层」遍历顺序一次性发起全部缺失
                            // 蒙皮请求（切底图瞬间单层 100+ 个），请求顺序 = 遍历顺序，
                            // 浏览器连接池（每主机 ~6 条）严格 FIFO：
                            //   · 注记层排在影像层全部请求之后 → 注记比底图晚数秒；
                            //   · 视口边缘/父级回退地形瓦片的蒙皮与中心瓦片争抢连接。
                            // 改为每帧收集，_flushSkinRequests 统一按「距视口中心由近到远」
                            // 排序后发出：同一位置的影像与注记请求相邻，中心区域
                            // 底图+注记最先到齐；并受并发预算约束，平移时可重新排序。
                            if (!this._skinRequestQueue) {
                                this._skinRequestQueue = [];
                            }
                            if (skinRequestDist === undefined) {
                                skinRequestDist = this._getTerrainTileViewportDistance(terrainTileInfo);
                            }
                            // 队列项只保存 skinLayer/skinTile 原始引用（不预建 tileInfo）：
                            // tileNode 的构造推迟到 _flushSkinRequests 准入之后，避免为
                            // 被预算丢弃的候选付出构造开销。
                            // The queue item keeps only the raw skinLayer/skinTile references
                            // (no prebuilt tileInfo): the tileNode is built in _flushSkinRequests
                            // only after admission, so dropped candidates cost nothing.
                            this._skinRequestQueue.push({ renderer, skinLayer, skinTile, dist: skinRequestDist });
                        } else {
                            this._loadSkinRequest(renderer, skinLayer, skinTile);
                        }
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
                // 【卷帘】对比底图（卷帘图层）的蒙皮瓦片后到时，同样要打开卷帘蒙皮的
                // 重合成闸门，否则卷帘侧停留在「只有当前底图 + 业务图层」的旧合成。
                delete terrainTileImage.swipeRenderedZoom;
            }
        }
        terrainTileImage.skinImages[skinLayerId] = skinImages;

        skinLayer.fire('renderterrainskin', { tile: terrainTileInfo, skinTiles: tiles });
        // 【开挖坑底被底图盖住修复 · 就绪判定】
        // complete 的语义是"所有当前级蒙皮瓦片都到齐"。但有些当前级瓦片永远不会到：
        // 加载失败、服务端无该层级数据、也无父级可回退（负缓存长期命中）。
        // 对这类瓦片，素材已经定局（已用父级/同级瓦片合成了能合成的部分），
        // 若仍因 complete=false 把 skinStatus 置 0，该地形瓦片就永远"未就绪"：
        //   未就绪 → isTileComplete=false → 不进 tiles / 被换成占位副本
        //        → 蒙皮 FBO 永不合成 → _hasIncompleteTerrainSkin 恒为 true
        //        → GroupGLLayer 底图兜底每帧以 opacity=1 画出整张平面栅格底图
        //        → 位于 z<0 的坑底被盖住（缩放/旋转后触发，且不会自愈）。
        // 真机实证：z11 瓦片的 z12 蒙皮瓦片 loading=false、queued=false、
        // 无缓存、memo.hasParent=false 持续 190+ 秒。
        // 修复：只要没有「在途」的当前级瓦片（没有值得再等的东西），即视为就绪。
        // 在途瓦片到达后，P0-3a 的 renderedZoom 闸门仍会触发重合成换成清晰图。
        if (complete || !pending) {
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


    /**
     * 合成一块地形瓦片的蒙皮纹理（skin FBO）。
     *
     * 【卷帘】地形开启后底图作为蒙皮贴在地形网格上，分割线在屏幕空间而蒙皮在瓦片
     * 纹理空间，scissor 裁不到。卷帘开启时每块瓦片额外合成一张 swipeSkin：
     *  - 主蒙皮 (swipe=false)：排除卷帘图层，即「当前底图 + 业务图层」；
     *  - 卷帘蒙皮 (swipe=true)：全部图层按 z 序合成，即「对比底图盖住当前底图 + 业务图层」。
     * 地形着色时按屏幕 x 与分割线的关系在两张蒙皮之间选择（见 terrain.frag）。
     * 两张蒙皮共用同一套 skinImages / 合成逻辑，仅状态字段不同（见 stateOf）。
     *
     * Composite a terrain tile's skin texture. With the swipe (curtain) on, a
     * second skin (swipeSkin) is composited per tile; the terrain shader picks
     * between the two by screen-space x (see terrain.frag).
     */
    _renderTerrainMeshSkin(terrainTileInfo, terrainTileImage, swipe) {
        // render a terrain tile's skin
        const map = this.getMap();
        if (!terrainTileInfo || !map || !terrainTileImage) {
            return;
        }
        if (swipe) {
            // 卷帘蒙皮只在卷帘开启时存在；主蒙皮尚未创建时也无需合成
            if (!this._activeSwipeLayers || !this._activeSwipeLayers.length || !terrainTileImage.skin) {
                return;
            }
            this._createSwipeSkinIfNeeded(terrainTileImage);
        }
        this._debugTile(terrainTileInfo, swipe ? '_renderTerrainMeshSkin:swipe' : '_renderTerrainMeshSkin');
        const state = swipe ? SWIPE_SKIN_STATE : MAIN_SKIN_STATE;
        const stale = terrainTileImage[state.stale] === true;
        const isSkinReady = this._isSkinReady(terrainTileImage);
        if (!isSkinReady) {
            delete terrainTileImage[state.renderedZoom];
        }
        let needRefreshSkins = this._needRefreshTerrainSkins(terrainTileImage[state.renderedZoom]);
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
            // 【卷帘】skinOrder 始终记录「完整 skin 图层集合」，与 _isSkinReady、
            // 父级垫底、_drawTiles 的 skinSync 判定同源；主蒙皮/卷帘蒙皮只是
            // 「合成内容」不同（见 _getComposeSkinLayers），集合键必须一致，
            // 否则恒失配 → 每帧重合成、父级垫底找不到合格祖先（白块）。
            if (terrainTileImage[state.fbo] && terrainTileImage[state.order] !== this._skinOrderKey()) {
                needRefreshSkins = true;
            }
        }
        if (!needRefreshSkins) {
            return;
        }
        // 【§41 切底图无白屏】stale 瓦片若已有旧合成内容，是否保留到新图层落定，
        // 延后到蒙皮 mesh 统计之后再决定（见下方 hadStaleContent 判定）。
        // 卷帘蒙皮不参与 hold：它只负责分割线一侧，未就绪时该侧回退主蒙皮即可。
        const hadStaleContent = !swipe && stale && terrainTileImage.skinHasContent === true;
        const skinCreated = !terrainTileImage[state.fbo];
        if (skinCreated) {
            terrainTileImage[state.fbo] = this._createTerrainSkinTexture();
            if (!swipe) {
                this._prepareMask(terrainTileInfo, terrainTileImage);
            }
            // 新建的 skin FBO 没有任何合成内容；在第一次成功合成蒙皮瓦片之前，
            // TerrainPainter 会跳过该地形瓦片（无数据瓦片不进渲染集），
            // 避免采样空白/白色 FBO 在影像上输出一块纯白矩形。
            terrainTileImage[state.hasContent] = false;
        }
        this._initSkinShader();
        const enableDebug = this.layer.options.debug && !swipe;
        const meshes = [];
        const debugMeshes = enableDebug && [];

        const tileSize = this.layer.getTileSize().width;
        const skinImages = terrainTileImage.skinImages;
        const skinScale = terrainTileImage[state.fbo].width / tileSize;
        if (skinImages) {
            const isWebGPU = !!this.device.wgpu;
            const skinLayers = this._getComposeSkinLayers(swipe);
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
                    // 【失配条目防御】skinImages 里的蒙皮瓦片可能已被其所属图层淘汰/释放
                    // （tile 被置空），而本数组的清理（skinImagesToDel 回收）在 _drawTiles 末尾，
                    // 中间任何一步提前返回都会留下悬空条目。此处 tile 为空时直接跳过，
                    // 与下方 skinTileIds 失配的处理一致，避免一条坏数据打断整帧蒙皮合成。
                    if (!tile || !tile.info) {
                        continue;
                    }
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
        // 【§41 切底图无白屏】skin 图层集合变化（切底图/显隐图层）后的过渡期：
        // 本地形瓦片已有按旧图层集合合成的内容，而新图层（刚显示的底图）的蒙皮
        // 瓦片仍在加载。旧实现在集合变化帧立即 clear FBO 并置 skinHasContent=false，
        // 该地形瓦片被 TerrainPainter 跳过；底图在地形模式下不再平面绘制，
        // 于是整块区域露出地图背景——"开地形切底图白屏数秒"（注记瓦片慢时更久）。
        // 现改为"新内容落定才替换"：保留旧合成内容与 stale 标记继续显示，
        // 每帧复查；新图层蒙皮全部到齐（或已失败回退）后整体重合成替换。
        // 图层集合只减不增（如关闭管网/注记）时剩余图层早已落定，仍立即重合成，
        // §25 的残影修复语义不变。
        // 设 GlobalConfig.terrainSkinStaleHold === false 回退旧的立即清空行为。
        // 未落定的瓦片始终保留旧内容；已落定的瓦片在整帧原子替换时限内
        // （_staleSkinHoldAll）同样暂不替换，避免新旧底图逐块混杂。
        if (hadStaleContent && maptalks.GlobalConfig.terrainSkinStaleHold !== false &&
            (this._staleSkinHoldAll || !this._isNewSkinSetSettled(terrainTileImage))) {
            terrainTileImage._skinOrderStale = true;
            return;
        }
        if (stale) {
            // 【§25】先置无内容：旧 FBO 即将被强制 clear；只有本帧确有
            // 可见层蒙皮瓦片合成成功才重新置 true，避免旧像素上屏。
            terrainTileImage[state.hasContent] = false;
        }
        // 【§24】无条件记录本次合成使用的 skin 层集合（skinOrder），
        // 与 _renderTerrainMeshSkin 入口的失配检测配对自愈：即使本瓦片
        // 尚无 skinImages（蒙皮层尚未 prepare），也必须把 skinOrder 更新为
        // 当前集合，否则失配条件恒真 → 每帧空重合成死循环。
        terrainTileImage[state.order] = this._skinOrderKey();
        // 【§25】本次整帧重合成已擦除旧集合内容，清除 stale 标记；
        // 缓存中尚未进入绘制集的瓦片保持标记，待其被绘制/垫底时自愈或拒绝。
        delete terrainTileImage[state.stale];
        const layerColors = this.layer.options['colors'];
        const parentSkinMesh = this._getParentTerrainSkinMesh(terrainTileInfo, terrainTileImage, tileSize, skinScale, swipe);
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
        const skinFBO = terrainTileImage[state.fbo];
        if (skinCreated || meshes.length || stale || (debugMeshes && debugMeshes.length)) {
            const fboClear = {
                color: layerColors && layerColors.length ? [1, 1, 1, 1] : [0, 0, 0, 0],
                depth: 1,
                stencil: 0,
                framebuffer: skinFBO
            };
            this.device.clear(fboClear);
        }
        if (meshes.length) {
            this._skinScene.setMeshes(meshes);
            try {
                this.renderer.render(this._skinShader, null, this._skinScene, skinFBO);
            } catch (err) {
                console.error(terrainTileImage);
                throw err;
            }
            // 【贴合优化】FBO 渲染不会自动更新 mipmap 链，合成完成后手动刷新，
            // 使地形 mesh 的 'linear mipmap linear' 采样取到最新内容。
            if (this._skinMipmapEnabled) {
                this._generateSkinMipmap(skinFBO && skinFBO.colorTex);
            }
            // 本帧 FBO 中已有真实合成的蒙皮内容，允许地形瓦片上屏。
            terrainTileImage[state.hasContent] = true;
        }

        if (debugMeshes && debugMeshes.length && this.layer.options.debug) {
            this._skinScene.setMeshes(debugMeshes);
            this.renderer.render(this._skinShader, null, this._skinScene, skinFBO);
            terrainTileImage[state.hasContent] = true;
        }
        if (isSkinReady) {
            // 【§22 白块修复】只有 skin FBO 已合成真实内容（skinHasContent===true）
            // 才固化 renderedZoom。旧实现在 _isSkinReady 快路径（skinStatus 全 1
            // 但 FBO 实际无内容）也写入 renderedZoom，下一帧
            // _needRefreshTerrainSkins(renderedZoom) 判定无需重绘 → 瓦片永远不会
            // 被重新合成 → 底图又被 terrainOpacity>=1 跳过 → 纯白瓦片固化。
            // 未就绪时删除 renderedZoom，让下一帧 _needRefreshTerrainSkins
            // 返回 true 继续重试合成。
            if (terrainTileImage[state.hasContent] === true) {
                terrainTileImage[state.renderedZoom] = map.getZoom();
            } else if (stale) {
                // 【§25】stale 且本帧无可用蒙皮瓦片：FBO 已强制 clear（旧
                // 内容已擦除），保留 renderedZoom 防止空瓦片每帧重合成死循环；
                // 新蒙皮瓦片到达时由 §22 skinRefreshOnTileArrival 删除
                // renderedZoom 触发重建。
                terrainTileImage[state.renderedZoom] = map.getZoom();
            } else {
                delete terrainTileImage[state.renderedZoom];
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
    _getParentTerrainSkinMesh(terrainTileInfo, terrainTileImage, tileSize, skinScale, swipe) {
        const state = swipe ? SWIPE_SKIN_STATE : MAIN_SKIN_STATE;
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
            const parentFBO = parentImage && parentImage[state.fbo];
            if (parentFBO && parentImage[state.hasContent] === true &&
                parentImage.loadTime !== 0 && checkIfFBO(parentFBO) &&
                !parentImage[state.stale] &&
                (!parentImage[state.order] || parentImage[state.order] === curSkinOrder)) {
                parentTile = tile;
                break;
            }
        }
        if (!parentTile) {
            return null;
        }
        // 复用 mesh，避免缩放期间每帧为每个地形瓦片新建 Mesh。
        // 卷帘蒙皮的垫底 mesh 单独缓存（两次合成在同一帧内先后发生，不能共用 uniform）
        const meshKey = swipe ? 'swipeParentSkinMesh' : 'parentSkinMesh';
        let mesh = terrainTileImage[meshKey];
        if (!mesh) {
            mesh = terrainTileImage[meshKey] = new reshader.Mesh(this._skinGeometry);
        }
        mesh.setUniform('flipY', 0);
        mesh.setUniform('skinTexture', parentTile.image[state.fbo]);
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
        this._clearTerrainMaskFBO(texture);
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

    // 【贴合优化】刷新蒙皮纹理的 mipmap 链。regl 未暴露 generateMipmap，
    // 通过受保护的内部句柄访问（regl v1 texture 对象持有 _texture.texture GL 句柄）；
    // 任何一步不可用即静默跳过，回退纯 linear 采样（等价旧行为）。
    _generateSkinMipmap(colorTex) {
        try {
            const gl = this.device && this.device._gl;
            const handle = colorTex && colorTex._texture && colorTex._texture.texture;
            if (!gl || !handle) {
                return false;
            }
            gl.bindTexture(gl.TEXTURE_2D, handle);
            gl.generateMipmap(gl.TEXTURE_2D);
            gl.bindTexture(gl.TEXTURE_2D, null);
            return true;
        } catch (e) {
            return false;
        }
    }

    _createTerrainSkinTexture() {
        const tileSize = this.layer.getTileSize().width;
        const skinScale = this.layer.options.skinScale;
        // 乘以2是为了瓦片（缩放时）被放大后保持清晰度
        const width = tileSize * skinScale;
        const height = tileSize * skinScale;
        const regl = this.device;

        // 【贴合优化（maptalks 蒙皮纹理采样）】
        // POT 尺寸时启用 mipmap + 各向异性过滤：地形 mesh 以斜视角采样蒙皮时，
        // 纯 linear 采样在掠射方向产生明显的摩尔纹/闪烁（maptalks 采用
        // LINEAR_MIPMAP_LINEAR + EXT_texture_filter_anisotropic 解决）。
        // 每次蒙皮合成完成后由 _generateSkinMipmap 刷新 mipmap 链。
        const isPOT = width > 0 && height > 0 && (width & (width - 1)) === 0 && (height & (height - 1)) === 0;
        this._skinMipmapEnabled = isPOT;
        const hasAniso = isPOT && regl.hasExtension && regl.hasExtension('EXT_texture_filter_anisotropic');
        const textureParams = {
            min: isPOT ? 'linear mipmap linear' : 'linear',
            mag: 'linear',
            type: 'uint8',
            width,
            height,
            flipY: true
        };
        if (hasAniso) {
            textureParams.mipmap = 'linear';
            textureParams.anisotropic = 4;
        } else if (isPOT) {
            // 无各向异性扩展时仍启用 mipmap（min filter 生效需要 mipmap 链）
            textureParams.mipmap = 'linear';
        }

        const color = regl.texture(textureParams);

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
        // 【§22 白块兜底判定】放在帧末：本帧所有 drawTile 已执行，"实际被跳过的
        // 地形瓦片数"已确定。GroupGLLayer 的底图在地形之后绘制，随即读到本帧结果。
        if (maptalks.GlobalConfig.terrainWhiteBlockFix !== false) {
            this._skinIncompleteInFrame = this._hasIncompleteTerrainSkin();
        }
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

    /**
     * 【性能·缩放容差】renderedZoom 之后地图 zoom 是否发生了"值得重画蒙皮"的变化。
     *
     * 背景：VT 蒙皮层的 needToRefreshTerrainTileOnZooming() 恒为 true，旧判定是
     * `renderedZoom !== zoom` 严格不等 —— 缩放过程中 zoom 每帧都在变，于是每一个
     * 未经节流跳过的帧都会把视口内全部地形瓦片的蒙皮 FBO 整体重合成
     * （真机量化：缩放 12 个渲染帧 52 次合成，单帧 840~860ms 且 JS 仅 3~11ms，
     * 停顿全部在 GPU 像素填充）。蒙皮纹理由地形网格按 UV 采样，缩放差异只是
     * 对同一张纹理的采样尺度变化：0.25 级以内（约 19% 尺度）GPU 双线性采样与
     * 重画的结果肉眼不可辨，重画纯属浪费。
     *
     * 现在只有 zoom 偏移超过容差才视为变化。容差仅在缩放进行中生效：缩放结束后
     * （isZooming=false）只要 zoom 与合成时不相等就重画，沿用原有的 renderedZoom
     * 渐进收敛逻辑补一次清晰图，画面不会停留在拉伸纹理上。
     * 设 GlobalConfig.terrainSkinZoomEpsilon = 0 恢复严格不等（A/B 用）。
     */
    _zoomChangedSince(renderedZoom) {
        if (isNil(renderedZoom)) {
            return true;
        }
        const map = this.getMap();
        const zoom = map.getZoom();
        if (renderedZoom === zoom) {
            return false;
        }
        // 非缩放状态（静止/平移/旋转）：zoom 变了就重画，保证最终清晰度
        if (!map.isZooming || !map.isZooming()) {
            return true;
        }
        const epsilon = maptalks.GlobalConfig.terrainSkinZoomEpsilon;
        // 未声明时用默认容差；显式声明 0 则回退严格不等
        const eps = isNil(epsilon) ? 0.25 : epsilon;
        return Math.abs(renderedZoom - zoom) > eps;
    }

    _needRefreshTerrainSkins(renderedZoom) {
        if (isNil(renderedZoom)) {
            return true;
        }
        // 只在有缩放地图，或者layer有动画时，才重绘skin
        const skinLayers = this.layer.getSkinLayers();
        for (let i = 0; i < skinLayers.length; i++) {
            const renderer = skinLayers[i] && skinLayers[i].getRenderer();
            if (!renderer) {
                continue;
            }
            if (renderer.isAnimating && renderer.isAnimating()) {
                return true;
            }
            if (renderer.needToRefreshTerrainTileOnZooming && renderer.needToRefreshTerrainTileOnZooming() &&
                this._zoomChangedSince(renderedZoom)) {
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

    /**
     * 蒙皮「数据」是否已齐全：所有可见蒙皮层在本地形瓦片上的瓦片都已加载
     * （skinStatus 各项为 1）。注意这只说明合成所需的纹理都到了，不代表 FBO
     * 已经合成出内容（那是 _isSkinReady 的判定）。
     */
    _isSkinDataReady(tileImage) {
        const skinCount = this.layer.getSkinCount();
        if (!skinCount) {
            return true;
        }
        const skinStatus = tileImage.skinStatus;
        if (!skinStatus) {
            // 尚未初始化：还不知道需要哪些蒙皮瓦片，不能视为就绪
            return false;
        }
        const skinLayers = this.layer.getSkinLayers();
        for (let i = 0; i < skinLayers.length; i++) {
            const layer = skinLayers[i];
            // 隐藏图层不参与蒙皮合成，不能阻塞瓦片完成
            if (!layer || !layer.isVisible()) {
                continue;
            }
            if (!skinStatus[layer.getId()]) {
                return false;
            }
        }
        return true;
    }

    /**
     * 瓦片是否"完成"（可进入本帧 tiles 被正常合成/绘制）。
     *
     * 【开挖坑底被底图盖住修复 · 死锁破解】旧判定只看 _isSkinReady（蒙皮 FBO
     * 已合成出内容）。但 FBO 的合成只发生在 _drawTiles 的 composeTile 循环里，
     * 而该循环遍历的是 tiles 数组 —— 未"完成"的瓦片恰恰不会进 tiles：基类把它
     * 放进 incompleteTiles，TerrainLayerRenderer._drawTiles 再把它换成占位副本
     * （同 info.id 的另一个对象）push 进 tiles。于是形成循环依赖：
     *   未合成 → 判未完成 → 不进 tiles → 永不被合成 → 永远未完成。
     * 真机上表现为：蒙皮数据全部到齐（skinStatus 各层均为 1）但蒙皮 FBO 从未
     * 创建的瓦片，_hasIncompleteTerrainSkin 恒为 true → GroupGLLayer 的底图兜底
     * 每帧以 opacity=1 画出整张平面栅格底图 → 位于 z<0 的坑底被盖住。缩放/旋转
     * 后尤其容易触发，且一旦卡住不会自愈（只能靠基类 missingTiles 的补救路径
     * 偶然解开）。
     * 修复：蒙皮「数据」已齐全的瓦片同样视为完成，让它进入 tiles 被正常合成，
     * 从而打破循环。数据未齐（仍在加载）的瓦片保持原行为，继续用占位瓦片兜底，
     * §22 的白块保护不受影响。
     */
    isTileComplete(tile) {
        if (!tile.image || tile.image.temp) {
            return false;
        }
        return this._isSkinReady(tile.image) || this._isSkinDataReady(tile.image);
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
        // 【卷帘】卷帘蒙皮 FBO 随地形瓦片一起释放
        if (image.swipeSkin) {
            this._deleteSwipeSkin(image);
        }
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

    // keepTile=true：地形整体移除时调用，保留栅格底图层自己的瓦片缓存与 GPU 资源
    _deleteSkinImage(cached, keepTile) {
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
            // 【底图切换缺块修复】蒙皮缓存整体清理（地形关闭/移除）时，不再把
            // 栅格底图层自身的瓦片从其缓存中删除。
            // 根因：GroupGLLayer._updateTerrainSkinLayers 已不再把栅格底图的
            // getTiles 换成 getSkinTiles——底图层始终使用自己的自然瓦片，平面
            // 绘制与地形蒙皮共用同一批瓦片。地形关闭时这里对每个蒙皮瓦片执行
            // removeTileCache + 原型 deleteTile，等于把平面底图**正在绘制的瓦片**
            // 从缓存里删掉；随后切换底图又触发新一轮加载/淘汰，被误删的瓦片
            // 来不及补回，画面上就出现按瓦片网格分布的白块（实测：关地形后
            // 立即切底图，视口右上角整片空白；等服务限流时窗口更长，表现为"偶发"）。
            // 现在仅对"蒙皮专用瓦片"的图层（VT 层：getTiles 被替换为
            // getSkinTiles，瓦片离开地形就无用）保留删除；栅格底图层只解绑
            // 地形相关对象（skinMesh / terrainMaskFBO），瓦片缓存与 GPU 资源
            // 交由底图层自己的 LRU 管理（_resetSkinLayer 恢复其 deleteTile）。
            const sharesNaturalTiles = !renderer.drawTileOnTerrain;
            if (!keepTile && !sharesNaturalTiles) {
                if (renderer.removeTileCache) {
                    renderer.removeTileCache(skinTileId);
                }
                if (renderer.deleteTile) {
                    renderer.constructor.prototype.deleteTile.call(renderer, cached.tile);
                }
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
            // 地形整体移除：保留栅格底图层自己的瓦片（见 _deleteSkinImage 说明）
            this._deleteSkinImage(cached, true);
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
