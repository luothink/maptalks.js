import * as maptalks from 'maptalks';
import Renderer from './GroupGLLayerRenderer';
import { vec3 } from 'gl-matrix';
import { isNil, extend, normalizeColor } from './util/util';
import TerrainLayer from './terrain/TerrainLayer';
import RayCaster from './raycaster/RayCaster';
import Mask from './mask/Mask';
import { LayerJSONType } from 'maptalks';

/**
 * Tier-aware default options for GroupGLLayer.
 * 按性能等级分层的 GroupGLLayer 默认选项。
 *
 * Quality degradations for low-tier (UOS/Kylin + iGPU):
 *  - antialias:            true → false      (-40% GL fill-rate cost, jagged edges)
 *  - multiSamples:         4 → 0             (-25% ROP cost, disables MSAA entirely)
 *  - forceRenderOnMoving:  true → false      (-60% draw-calls during pan on 2D views)
 *  - forceRenderOnZooming: true → false      (on non-3D maps, zoom with parent tiles
 *                                              stretched is visually acceptable and
 *                                              keeps FPS stable on weak iGPUs)
 * The last two are the largest contributors to pan/zoom stutter on domestic Linux:
 * when forceRenderOnMoving is true the entire scene (vector tiles + GLTF + 3D) must
 * be re-drawn on every animation frame during pan. On a 2D map the canvas tile
 * renderer already draws continuously via its own RAF loop, so forcing the GL layer
 * into lockstep with it simply duplicates work for zero visual benefit — it only
 * matters for pitched/rotated 3D views where the GL layer owns the final composite.
 * Business code that needs forceRenderOn* for a specific layer can still override
 * per-instance at construction time.
 *
 * 质量降级策略（针对 UOS/麒麟 + 集成显卡）：
 *  - antialias:       true  → false （节省约 40% 的填充率开销，代价轻微锯齿）
 *  - multiSamples:    4     → 0      （节省约 25% ROP 开销，完全关闭 MSAA）
 *  - forceRenderOnMoving:   true → false（平移时 GL 层不再每帧重绘，省约 60% draw call）
 *  - forceRenderOnZooming:  true → false（缩放时使用父级瓦片拉伸过渡，非3D视角下视觉
 *                                         可接受，弱GPU下帧率稳）
 * 后两项是国产 Linux 平移/缩放卡顿的最大来源：2D 平视图下 canvas 瓦片渲染器
 * 自己的 RAF 循环已经在连续绘制，GL 层强制与其同步每帧重绘只是在重复工作。
 * 仅在有俯仰角/旋转的3D视角下才必须开启（GL 层拥有最终合成权）。
 * 业务如确实需要可以在构造函数时按实例单独覆盖。
 */
const __tier = (maptalks.GlobalConfig && maptalks.GlobalConfig.__platformTier) || 'desktop-mid';
const __isLow = __tier === 'desktop-low' || __tier === 'mobile-low';

/**
 * Duration (ms) of the terrain enable/disable transition.
 * Disabling fades the terrain opacity 1 → 0 before destroying the terrain layer;
 * enabling fades 0 → 1 once the terrain has rendered its first frame.
 * This avoids the abrupt "map turns white then tiles pop in" artifact .
 * 地形开关过渡时长（毫秒）。关闭时先淡出（1 → 0）再销毁地形图层，开启时在地形首帧
 * 渲染完成后淡入（0 → 1）。避免"地图突然变白、再慢慢贴图"的突兀感。
 */
const TERRAIN_FADE_DURATION = 300;

// Safety net for terrain enable: terrainreadyandrender is emitted only when the
// terrain painter reports a non-zero renderCount. Any condition that keeps the
// tile opacity / skin state at zero (e.g. a hidden skin layer) would otherwise
// leave the terrain permanently at opacity 0.001 -> "terrain not showing".
// Force the fade-in after this timeout even if the event never arrives.
// 地形就绪超时保底：防止任何渲染链路异常让地形永久停留在 opacity=0.001。
const TERRAIN_READY_TIMEOUT = 4000;

const options: GroupGLLayerOptions = {
    renderer : 'gl',
    // Antialias (framebuffer-level FXAA/TAA toggle): off on low-tier machines.
    // 抗锯齿（帧缓冲级别 FXAA/TAA 开关）：低性能机关闭。
    antialias : !__isLow,
    extensions : [],
    single: true,
    // GL version policy is decided in gl-context.ts; here we honor the URL
    // override (?webgl=1) only as a last-resort manual fallback.
    onlyWebGL1: false,
    optionalExtensions : [
        'ANGLE_instanced_arrays',
        'OES_element_index_uint',
        'OES_standard_derivatives',
        'OES_vertex_array_object',
        'OES_texture_half_float',
        'OES_texture_half_float_linear',
        'OES_texture_float',
        'OES_texture_float_linear',
        'WEBGL_depth_texture',
        'EXT_shader_texture_lod',
        'EXT_frag_depth',
        'EXT_texture_filter_anisotropic',
        // compressed textures
        'WEBGL_compressed_texture_astc',
        'WEBGL_compressed_texture_etc',
        'WEBGL_compressed_texture_etc1',
        'WEBGL_compressed_texture_pvrtc',
        'WEBGL_compressed_texture_s3tc',
        'WEBGL_compressed_texture_s3tc_srgb'
    ],
    // Interaction force-render: flip to conservative defaults on low-tier.
    // 交互时强制重绘：低性能机切换到保守默认（省CPU/GPU，非3D视角视觉可接受）。
    forceRenderOnZooming : !__isLow,
    forceRenderOnMoving : !__isLow,
    forceRenderOnRotating : true,
    viewMoveThreshold: 100,
    geometryEvents: true,
    // MSAA samples: 4x on perf/mid, 0 (disabled) on low.
    // MSAA 多重采样数：性能/中等机 4x，低性能机 0（完全禁用）。
    multiSamples: __isLow ? 0 : 4,
    forceRedrawPerFrame: false
};

//
const EMPTY_COORD0 = new maptalks.Coordinate(0, 0);
const TEMP_VEC3: vec3 = [0, 0, 0];
const coord0: [number, number, number] = [0, 0, 0], coord1: [number, number, number] = [0, 0, 0];

export default class GroupGLLayer extends maptalks.Layer {
    /**
     * Reproduce a GroupGLLayer from layer's profile JSON.
     * @param  {Object} layerJSON - layer's profile JSON
     * @return {GroupGLLayer}
     * @static
     * @private
     * @function
     */
    static fromJSON(layerJSON: object): GroupGLLayer {
        if (!layerJSON || layerJSON['type'] !== 'GroupGLLayer') {
            return null;
        }
        const layers = layerJSON['layers'].map(json => maptalks.Layer.fromJSON(json));
        return new GroupGLLayer(layerJSON['id'], layers, layerJSON['options']);
    }

    options: GroupGLLayerOptions
    layers: maptalks.Layer[]
    //@internal
    _layerMap: Record<string, maptalks.Layer>
    //@internal
    _polygonOffset?: number
    //@internal
    _swipeClip: { layers: string[], position: number, direction: 'left' | 'right' }
    //TODO 需要等analysis类型定义
    //@internal
    _analysisTaskList: Analysis[]
    //@internal
    _terrainLayer: TerrainLayer
    //@internal
    _terrainFade: { start: number, duration: number, from: number, to: number }
    //@internal
    _terrainReady: boolean
    //@internal
    _terrainInitTime: number
    //@internal
    _meterToGLPoint: number
    isGroupGLLayer: true

    /**
     * @param id    - layer's id
     * @param layers      - layers to add
     * @param  [options=null]          - construct options
     */
    constructor(id: string, layers: maptalks.Layer[], options: GroupGLLayerOptions) {
        super(id, options);
        this.layers = layers && layers.slice() || [];
        this.layers.forEach(layer => {
            if (layer.getMap()) {
                throw new Error(`layer(${layer.getId()} is already added on map`);
            }
        });
        this._checkChildren();
        this.sortLayersByZIndex();
        this._layerMap = {};
        this.isGroupGLLayer = true;
    }

    sortLayersByZIndex() {
        if (!this.layers || !this.layers.length) {
            return;
        }

        this.layers.sort(sortLayersByZIndex);
    }

    setSceneConfig(sceneConfig: GroupGLLayerSceneConfig): this {
        this.options.sceneConfig = sceneConfig;
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.updateSceneConfig();
        }
        return this;
    }

    getSceneConfig(): GroupGLLayerSceneConfig {
        return JSON.parse(JSON.stringify(this._getSceneConfig()));
    }

    /**
     * 解析 GroupGLLayer 的可配置底色（backgroundColor），返回设备清屏所需的
     * 0-1 归一化 RGBA 数组；未配置时返回 null（保持透明，行为与旧版本一致）。
     * Resolve the optional GroupGLLayer backgroundColor into a normalized 0-1 RGBA
     * array for the device clear color; returns null when unset (stays transparent,
     * identical to the previous behaviour).
     * @internal
     */
    _getBackgroundColor(): number[] | null {
        const color = this.options.backgroundColor;
        if (isNil(color)) {
            return null;
        }
        return normalizeColor([], color as any);
    }

    //@internal
    _getSceneConfig(): GroupGLLayerSceneConfig {
        return this.options.sceneConfig || {};
    }

    /**
     * 设置卷帘裁剪：clipLayers 里的子图层只在分割线的一侧绘制（GPU scissor，
     * 不产生额外的图层渲染 / 纹理 / 瓦片请求），其余子图层两侧照常绘制。
     *
     * 典型用法（底图卷帘）：把「对比底图」图层放进 clipLayers 并让其可见，
     * 「当前底图」图层保持可见，两侧叠加的管网 / 白模 / 三维图层不放进 clipLayers。
     *
     * Set a swipe (curtain) clip: layers in clipLayers are drawn only on one side
     * of a vertical divider using the GPU scissor test (no extra layer render,
     * texture or tile requests); all other child layers are drawn on both sides.
     *
     * @param clip - null 关闭卷帘；否则：
     *  - layers     需要裁剪的子图层（Layer 实例或 id），只在 position 指定的一侧绘制
     *  - position   分割线位置，0-1（相对地图容器宽度），默认 0.5
     *  - direction  被裁剪图层绘制在分割线的哪一侧：'left' | 'right'，默认 'left'
     * @returns this
     */
    setSwipeClip(clip: GroupGLLayerSwipeClip | null): this {
        let swipeClip = null;
        if (clip) {
            const layers = clip.layers || [];
            swipeClip = {
                layers: (Array.isArray(layers) ? layers : [layers]).map(layer => {
                    return maptalks.Util.isString(layer) ? layer : (layer as maptalks.Layer).getId();
                }),
                position: isNil(clip.position) ? 0.5 : Math.min(1, Math.max(0, +clip.position || 0)),
                direction: clip.direction === 'right' ? 'right' : 'left'
            };
        }
        const prevLayers = this._getSwipeClipLayers();
        this['_swipeClip'] = swipeClip;
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.updateSwipeClip();
        }
        // 地形开启时底图走蒙皮离屏合成：卷帘图层集合发生变化（开启/关闭/切换对比底图）
        // 必须通知地形渲染器，让所有缓存瓦片的主蒙皮与卷帘蒙皮按新集合重合成。
        const terrainRenderer = this._terrainLayer && (this._terrainLayer as any).getRenderer && (this._terrainLayer as any).getRenderer();
        if (terrainRenderer && terrainRenderer.onSwipeClipChange) {
            const nextLayers = this._getSwipeClipLayers();
            const changed = prevLayers.length !== nextLayers.length ||
                prevLayers.some((layer, i) => layer !== nextLayers[i]);
            if (changed) {
                terrainRenderer.onSwipeClipChange();
            }
        }
        return this;
    }

    /**
     * 获取当前卷帘裁剪配置（未开启时返回 null）
     * Get the current swipe clip config (null when disabled)
     */
    getSwipeClip(): GroupGLLayerSwipeClip | null {
        const clip = this['_swipeClip'];
        if (!clip) {
            return null;
        }
        const layers = [];
        for (let i = 0; i < clip.layers.length; i++) {
            const layer = this.getChildLayer(clip.layers[i]);
            if (layer) {
                layers.push(layer);
            }
        }
        return {
            layers,
            position: clip.position,
            direction: clip.direction
        };
    }

    /**
     * 只更新分割线位置（拖动卷帘时逐帧调用），等价于 setSwipeClip 但复用已有的
     * 裁剪图层集合，避免每帧重建图层 id 列表。
     * Update only the divider position while keeping the clipped-layer set.
     */
    setSwipeClipPosition(position: number): this {
        const clip = this['_swipeClip'];
        if (!clip) {
            return this;
        }
        clip.position = isNil(position) ? 0.5 : Math.min(1, Math.max(0, +position || 0));
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.updateSwipeClip();
        }
        return this;
    }

    /**
     * 当前卷帘裁剪所包含的子图层实例列表（未开启卷帘时返回空数组）。
     * 地形蒙皮渲染器用它决定哪些图层只参与「卷帘侧」蒙皮合成。
     * @internal
     */
    _getSwipeClipLayers(): maptalks.Layer[] {
        const clip = this['_swipeClip'];
        if (!clip || !clip.layers || !clip.layers.length) {
            return [];
        }
        const out = [];
        for (let i = 0; i < clip.layers.length; i++) {
            const layer = this.getChildLayer(clip.layers[i]);
            if (layer) {
                out.push(layer);
            }
        }
        return out;
    }

    /**
     * 卷帘裁剪是否处于开启状态
     * @internal
     */
    _hasSwipeClip(): boolean {
        const clip = this['_swipeClip'];
        return !!(clip && clip.layers && clip.layers.length);
    }

    getGroundConfig(): SceneGround {
        const sceneConfig = this._getSceneConfig();
        return sceneConfig.ground;
    }

    getWeatherConfig(): SceneWeather {
        const sceneConfig = this._getSceneConfig();
        return sceneConfig.weather;
    }

    getScanEffectConfig(): ScanEffect {
        const sceneConfig = this._getSceneConfig();
        return sceneConfig.postProcess && sceneConfig.postProcess.scanEffect;
    }

    /**
     * Add a new Layer.
     * @param layer - new layer
     * @param index - index to insert
     * @returns {GroupGLLayer} this
     */
    addLayer(layer: maptalks.Layer, index?: number): this {
        if (layer.getMap()) {
            throw new Error(`layer(${layer.getId()}) is already added on map`);
        }
        if (layer.options['renderer'] !== 'gl') {
            throw new Error(`layer(${layer.getId()})'s renderer is canvas, not supported to be added to GroupGLLayer`);
        }
        if (index === undefined) {
            this.layers.push(layer);
        } else {
            this.layers.splice(index, 0, layer);
        }
        this._checkChildren();
        this.sortLayersByZIndex();
        const renderer = (this as any).getRenderer();
        if (!renderer) {
            // not loaded yet
            return this;
        }
        this._prepareLayer(layer);
        this._updateTerrainSkinLayers();
        renderer.setToRedraw();
        return this;
    }

    removeLayer(layer: maptalks.Layer): this {
        if (maptalks.Util.isString(layer)) {
            layer = this.getChildLayer(layer);
        }
        const idx = this.layers.indexOf(layer);
        if (idx < 0) {
            return this;
        }
        const layerRenderer = layer.getRenderer() as any;
        if (layerRenderer && layerRenderer.setTerrainHelper) {
            layerRenderer.setTerrainHelper(null);
        }
        layer['_doRemove']();
        this._unbindChildListeners(layer);
        delete this._layerMap[layer.getId()];
        this.layers.splice(idx, 1);
        const renderer = (this as any).getRenderer();
        if (!renderer) {
            // not loaded yet
            return this;
        }
        this._updateTerrainSkinLayers();
        renderer.setToRedraw();
        return this;
    }

    clearLayers(): this {
        const layers = this.getLayers();
        for (let i = 0; i < layers.length; i++) {
            if (layers[i]) {
                layers[i].remove();
            }
        }
        return this;
    }

    //@internal
    _updatePolygonOffset() {
        let total = 0;
        for (let i = 0; i < this.layers.length; i++) {
            const layer = this.layers[i] as any;
            if (layer.setPolygonOffset && layer.getPolygonOffsetCount) {
                total += layer.getPolygonOffsetCount();
            }
        }
        let offset = 0;
        const len = this.layers.length;
        for (let i = len - 1; i >= 0; i--) {
            const layer = this.layers[i] as any;
            if (layer.setPolygonOffset && layer.getPolygonOffsetCount) {
                layer.setPolygonOffset(offset, total);
                offset += layer.getPolygonOffsetCount();
            }
        }
        this._polygonOffset = offset;
    }

    getPolygonOffsetCount(): number {
        return this._polygonOffset;
    }

    /**
     * Get children TileLayer
     * @returns {TileLayer[]}
     */
    getLayers(): maptalks.Layer[] {
        return this.layers.slice();
    }

    //@internal
    _getLayers(): maptalks.Layer[] {
        return this.layers;
    }

    /**
     * 导出GroupGLLayer的序列化JSON对象，可以用于反序列化为一个GroupGLLayer对象。
     * @english
     * Export the GroupGLLayer's profile json. <br>
     * Layer's profile is a snapshot of the layer in JSON format. <br>
     * It can be used to reproduce the instance by [fromJSON]{@link Layer#fromJSON} method
     * @return layer's profile JSON
     */
    toJSON(): LayerJSONType {
        const layers = [];
        if (this.layers) {
            for (let i = 0; i < this.layers.length; i++) {
                const layer = this.layers[i];
                if (!layer) {
                    continue;
                }
                if (layer && layer.toJSON) {
                    layers.push(layer.toJSON());
                }
            }
        }
        const profile = {
            'type': (this as any).getJSONType(),
            'id': (this as any).getId(),
            'layers' : layers,
            'options': (this as any).config()
        };
        return profile;
    }

    onLoadEnd() {
        this.layers.forEach(layer => {
            this._prepareLayer(layer);
        });
        if (this.options['terrain']) {
            this._initTerrainLayer();
        }
        super.onLoadEnd();
    }

    //@internal
    _prepareLayer(layer: maptalks.Layer) {
        const renderer = (this as any).getRenderer();
        this._layerMap[layer.getId()] = layer;
        layer['_canvas'] = renderer.canvas;
        layer['_bindMap'](this);
        layer.once('renderercreate', this._onChildRendererCreate, this);
        // layer.on('setstyle updatesymbol', this._onChildLayerStyleChanged, this);
        layer.remove = () => {
            this.removeLayer(layer);
            layer.constructor.prototype.remove.call(layer);
            delete layer.remove;
            return this;
        };
        layer.load();
        this._bindChildListeners(layer);
    }

    _onChildLayerZIndexChanged() {
        this.sortLayersByZIndex();
        this._updateTerrainSkinLayers();
    }

    onRemove() {
        this._removeTerrainLayer();
        this.layers.forEach(layer => {
            this._resetSkinLayer(layer);
            layer['_doRemove']();
            this._unbindChildListeners(layer);
        });
        this._layerMap = {};
        this.clearAnalysis();
        super.onRemove();
    }

    getChildLayer(id: string): maptalks.Layer | null {
        const layer = this._layerMap[id];
        return layer || null;
    }

    getLayer(id: string): maptalks.Layer | null {
        return this.getChildLayer(id);
    }

    //@internal
    _bindChildListeners(layer: maptalks.Layer) {
        layer.on('show hide', this._onLayerShowHide, this);
        layer.on('idchange', this._onLayerIDChange, this);
        layer.on('setzindex', this._onChildLayerZIndexChanged, this);
    }

    //@internal
    _unbindChildListeners(layer: maptalks.Layer) {
        layer.off('show hide', this._onLayerShowHide, this);
        layer.off('idchange', this._onLayerIDChange, this);
        layer.off('setzindex', this._onChildLayerZIndexChanged, this);
    }

    //@internal
    _onLayerShowHide(e) {
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
        // 【§23】skin 子图层显隐同步：地形开启时，hide 的 skin 层立即释放其
        // 已缓存的蒙皮（skinImages/skinStatus/skinTileIds + _skinImageCache
        // 纹理），否则旧底图蒙皮持续驻留并参与 FBO 合成——既污染画面（旧影像
        // 叠在新底图上）又线性放大显存直至 OOM。show 时仅触发重绘，蒙皮由
        // _prepareChildTerrainSkin 按需重建（skinStatus 缺失即触发）。
        // Sync skin-layer visibility with terrain: freeing a hidden skin
        // layer's cached skins immediately (instead of letting stale skins
        // persist in every terrain tile's FBO) removes the memory multiplier
        // that made terrain + basemap switching OOM, and stops stale imagery
        // from being composited over the newly shown basemap.
        const type = e && e.type;
        if (this._terrainLayer && (type === 'hide' || type === 'show') && e.target && isTerrainSkin(e.target)) {
            const terrainRenderer = (this._terrainLayer as any).getRenderer && (this._terrainLayer as any).getRenderer();
            if (terrainRenderer) {
                if (type === 'hide' && terrainRenderer._clearStaleSkins) {
                    terrainRenderer._clearStaleSkins([e.target]);
                }
                if (terrainRenderer.setToRedraw) {
                    terrainRenderer.setToRedraw();
                }
            }
        }
    }

    //@internal
    _onLayerIDChange(e) {
        const newId = e.new;
        const oldId = e.old;
        const layer = this.getLayer(oldId);
        delete this._layerMap[oldId];
        this._layerMap[newId] = layer;
    }

    //@internal
    _onChildRendererCreate(e) {
        e.renderer.clearCanvas = empty;
    }

    // _onChildLayerStyleChanged() {
    //     const renderer = (this as any).getRenderer();
    //     if (renderer) {
    //         renderer.setTaaOutdated();
    //     }
    // }

    // isVisible() {
    //     if (!super.isVisible()) {
    //         return false;
    //     }
    //     const children = this.layers;
    //     for (let i = 0, l = children.length; i < l; i++) {
    //         if (children[i].isVisible()) {
    //             return true;
    //         }
    //     }
    //     return false;
    // }

    //@internal
    _checkChildren() {
        const ids = {};
        this.layers.forEach(layer => {
            const layerId = layer.getId();
            if (ids[layerId]) {
                throw new Error(`Duplicate child layer id (${layerId}) in the GroupGLLayer (${(this as any).getId()})`);
            } else {
                ids[layerId] = 1;
            }
        });
    }

    addAnalysis(analysis: Analysis) {
        this._analysisTaskList = this._analysisTaskList || [];
        this._analysisTaskList.push(analysis);
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
    }

    removeAnalysis(analysis: Analysis) {
        if (this._analysisTaskList) {
            const index = this._analysisTaskList.indexOf(analysis);
            if (index > -1) {
                this._analysisTaskList.splice(index, 1);
                analysis.remove();
            }
        }
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
    }

    clearAnalysis() {
        if (this._analysisTaskList) {
            this._analysisTaskList.forEach(analysis => {
                analysis.remove();
            });
            this._analysisTaskList = [];
        }
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
    }

    /**
     * 查询给定坐标上的数据要素
     *
     * @english
     * Identify the geometries on the given coordinate
     * @param  coordinate   - coordinate to identify
     * @param  options      - options
     * @return
     */
    identify(coordinate: maptalks.Coordinate, options: object): any[] {
        const map = (this as any).getMap();
        const renderer = (this as any).getRenderer();
        if (!map || !renderer) {
            return [];
        }
        const cp = map.coordToContainerPoint(new maptalks.Coordinate(coordinate));
        return this.identifyAtPoint(cp, options);
    }

    /**
     * 查询给定容器坐标（containerPoint）上的数据要素
     * @english
     * Identify the data at the given point
     * @param point - container point to identify
     * @param options - the identify options
     **/
    identifyAtPoint(point: maptalks.Point, options: any = {}): any[] {
        const isMapGeometryEvent = options.includeInternals;
        const childLayers = this.getLayers();
        const layers = (options && options.childLayers) || childLayers;
        const map = (this as any).getMap();
        if (!map) {
            return [];
        }
        const count = isNil(options.count) ? 1 : options.count;
        let result = [];
        const len = layers.length;
        for (let i = len - 1; i >= 0; i--) {
            const layer = layers[i];
            if (childLayers.indexOf(layer) < 0 || !layer.identifyAtPoint) {
                continue;
            }
            const geometryEvents = layer.options['geometryEvents'];
            if (isMapGeometryEvent && (geometryEvents === undefined || geometryEvents === false || geometryEvents === 0)) {
                continue;
            }
            if (layer.isGeometryListening && isMapGeometryEvent && options.eventTypes.indexOf('mousemove') >= 0) {
                if (!layer.isGeometryListening(options.eventTypes)) {
                    continue;
                }
            }
            const picks = layer.identifyAtPoint(point, options);
            if (!picks || !picks.length) {
                continue;
            }
            const id = layer.getId();
            for (let j = 0; j < picks.length; j++) {
                if (picks[j]) {
                    picks[j].layer = id;
                }
            }
            result.push(...picks);
        }
        if (options.orderByCamera) {
            const cameraPosition = map.cameraPosition;
            result.sort((a, b) => {
                if (!b.point) {
                    return -1;
                } else if (!a.point) {
                    return 1;
                }
                return vec3.dist(a.point, cameraPosition) - vec3.dist(b.point, cameraPosition);
            });
        }
        if (count) {
            result = result.slice(0, count);
        }
        return result;
    }

    getTerrain(): TerrainOptions | undefined | null {
        return this.options.terrain;
    }

    setTerrain(info: TerrainOptions | null) {
        this.options.terrain = info;
        if (!(this as any).getRenderer()) {
            return this;
        }
        this._initTerrainLayer();
        (this as any).getMap().updateCenterAltitude();
        return this;
    }

    removeTerrain() {
        return this.setTerrain(null);
    }

    updateTerrainMaterial(mat: object) {
        if (!this._terrainLayer || !mat) {
            return;
        }
        if (!this.options.terrain.material) {
            this.options.terrain.material = mat;
        } else {
            extend(this.options.terrain.material, mat);
        }
        this._terrainLayer.updateMaterial(mat);
    }

    //@internal
    _initTerrainLayer() {
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
        // 任何显式的地形变更都取消进行中的淡变，由后续逻辑决定是淡入还是淡出
        // Any explicit terrain change cancels a running fade; later logic decides in/out.
        delete this._terrainFade;
        const info = this.options['terrain'];
        if (this._terrainLayer) {
            const terrainLayer = this._terrainLayer as any;
            const options = terrainLayer.options;
            if (!info || options.urlTemplate !== info.urlTemplate || options.spatialReference !== info.spatialReference) {
                if (!info && this._terrainReady && terrainLayer.options.opacity > 0) {
                    // 仅淡出已经显示的地形；尚未就绪时直接移除，避免无意义的等待。
                    // Disable terrain: fade out first, destroy after the fade finishes
                    this._startTerrainFade(terrainLayer.options.opacity, 0);
                    return this;
                }
                this._removeTerrainLayer();
            } else {
                for (const p in info) {
                    if (p === 'material') {
                        terrainLayer.setMaterial(info[p]);
                    } else if (p !== 'urlTemplate' && p !== 'spatialReference') {
                        terrainLayer.config(p, info[p]);
                    }
                }
                // 重新开启同一份地形时，若当前透明度低于目标值则淡入回来
                // Re-enabling the same terrain: fade back in when below target opacity
                const target = this._getTerrainTargetOpacity();
                if (terrainLayer.options.opacity < target - 1e-3) {
                    this._startTerrainFade(terrainLayer.options.opacity, target);
                }
                return this;
            }
        }
        this._resetTerrainSkinLayers();
        if (!info) {
            return this;
        }
        this._terrainLayer = new TerrainLayer('__terrain_in_group', info);
        const terrainLayer = this._terrainLayer as any;
        // 记录所属的 GroupGLLayer：TerrainLayer.getMap() 返回的是真正的 Map（_bindMap
        // 对非 Map 的 parent 会向上取 parent.getMap()），地形渲染器无法从 getMap() 反查
        // GroupGLLayer。卷帘蒙皮需要读取 GroupGLLayer 的裁剪配置，故显式记录引用。
        terrainLayer._groupLayer = this;
        // 必须在绑定蒙皮和加入渲染管线前设置：Layer.isVisible() 会把 opacity=0
        // 视为不可见，而默认 opacity=1 又会让底图在首帧被跳过。极小非零值既允许
        // 地形后台预加载，也能保持平面底图连续显示。
        this._terrainReady = false;
        this._terrainInitTime = maptalks.Util.now();
        terrainLayer._terrainTransitioning = true;
        terrainLayer.config('opacity', 0.001);
        this._updateTerrainSkinLayers();
        terrainLayer.on('tileload', this._onTerrainTileLoad, this);
        terrainLayer.on('terrainreadyandrender', this._onTerrainReadyAndRender, this);
        this._prepareLayer(terrainLayer);
        const masks = info.masks;
        if (masks && masks.length) {
            terrainLayer.setMask(masks);
        } else {
            terrainLayer.removeMask();
        }
        this.fire('terrainlayercreated');
        return this;
    }

    //@internal
    _getTerrainTargetOpacity(): number {
        const info = this.options['terrain'];
        return info && !isNil(info.opacity) ? info.opacity : 1;
    }

    //@internal
    _setTerrainOpacity(opacity: number) {
        if (this._terrainLayer) {
            (this._terrainLayer as any).config('opacity', opacity);
        }
    }

    //@internal
    _startTerrainFade(from: number, to: number) {
        if (!this._terrainLayer) {
            return;
        }
        const terrainLayer = this._terrainLayer as any;
        const renderer = (this as any).getRenderer();
        if (TERRAIN_FADE_DURATION <= 0 || Math.abs(to - from) < 1e-3) {
            terrainLayer._terrainTransitioning = false;
            this._setTerrainOpacity(to);
            if (to <= 0) {
                this._removeTerrainLayer();
            }
            return;
        }
        terrainLayer._terrainTransitioning = true;
        this._terrainFade = {
            start: maptalks.Util.now(),
            duration: TERRAIN_FADE_DURATION,
            from,
            to
        };
        this._setTerrainOpacity(from);
        if (renderer) {
            renderer.setToRedraw();
        }
    }

    //@internal
    _updateTerrainFade(): boolean {
        // 防御性保底：就绪事件依赖 renderCount > 0，任何让瓦片透明度/蒙皮状态
        // 恒为 0 的条件都会让地形永久卡在 opacity=0.001。超时后强制启动淡入。
        // Safety net: if terrainreadyandrender never arrives (renderCount stuck
        // at 0), force the fade-in so terrain is never permanently invisible.
        if (!this._terrainReady && this._terrainLayer && !this._terrainFade &&
            maptalks.Util.now() - (this._terrainInitTime || 0) > TERRAIN_READY_TIMEOUT) {
            this._onTerrainReadyAndRender();
        }
        const fade = this._terrainFade;
        if (!fade || !this._terrainLayer) {
            return false;
        }
        const t = Math.min(1, Math.max(0, (maptalks.Util.now() - fade.start) / fade.duration));
        // smoothstep 缓动，两端速度趋零，观感更自然
        // smoothstep easing: zero velocity at both ends for a natural look
        const eased = t * t * (3 - 2 * t);
        this._setTerrainOpacity(fade.from + (fade.to - fade.from) * eased);
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
        if (t >= 1) {
            delete this._terrainFade;
            (this._terrainLayer as any)._terrainTransitioning = false;
            this._setTerrainOpacity(fade.to);
            if (fade.to <= 0) {
                this._removeTerrainLayer();
            }
        }
        return true;
    }

    //@internal
    _onTerrainReadyAndRender() {
        if (this._terrainReady) {
            return;
        }
        this._terrainReady = true;
        const target = this._getTerrainTargetOpacity();
        const current = this._terrainLayer ? (this._terrainLayer as any).options.opacity : 0;
        if (current < target - 1e-3 && !this._terrainFade) {
            this._startTerrainFade(current, target);
        }
    }

    queryTerrain(coord: maptalks.Coordinate, out: QueryHitResult): QueryHitResult {
        if (!this._terrainLayer) {
            if (out) {
                out[0] = null;
                out[1] = 0;
            }
            return [null, 0];
        }
        return this._terrainLayer.queryTerrain(coord, out);
    }

    // 结果需要与queryTerrain统一起来
    queryTerrainAtPoint(containerPoint: maptalks.Point) {
        if (!this._terrainLayer) {
            return null;
        }
        const terrainLayer = this._terrainLayer as any;
        const terrainRenderer = terrainLayer.getRenderer();
        const meshes = terrainRenderer.getAnalysisMeshes();
        return this._queryRayCast(containerPoint, meshes);
    }

    query3DTilesAtPoint(containerPoint: maptalks.Point) {
        const layers = this._getLayers();
        const tilesLayers = layers.filter(layer => layer && (layer as any).isGeo3DTilesLayer);
        if (!tilesLayers.length) {
            return null;
        }
        const options = { excludeMasks: true };
        for (let i = 0; i < tilesLayers.length; i++) {
            const renderer = tilesLayers[i].getRenderer() as any;
            if (!renderer) {
                continue;
            }
            const hits = (tilesLayers[i] as any).identifyAtPoint(containerPoint, options);
            if (hits.length) {
                return new maptalks.Coordinate(hits[0].coordinate);
            }
        }
        return null;
    }

    _queryRayCast(containerPoint: maptalks.Point, meshes: any[]) {
        const map = this.getMap();
        const glRes = map.getGLRes();
        map.getContainerPointRay(coord0, coord1, containerPoint);
        const raycaster = new RayCaster(coord0, coord1, false);
        const results = raycaster.test(meshes, map, { count: 1 });

        const coordinates = [];
        results.forEach(result => {
            result.coordinates.forEach(c => {
                coordinates.push(c.coordinate)
            });
        });

        const from = map.pointAtResToCoordinate(new maptalks.Point(coord0[0], coord0[1]), glRes, EMPTY_COORD0);
        if (!this._meterToGLPoint) {
            this._meterToGLPoint = map.altitudeToPoint(1, glRes)
        }
        from.z = coord0[2] / this._meterToGLPoint;
        const fromPoint = vec3.set(TEMP_VEC3, from.x, from.y, from.z);

        coordinates.sort((a, b) => {
            return vec3.dist(a.toArray(), fromPoint) - vec3.dist(b.toArray(), fromPoint);
        });
        return coordinates[0];
    }

    queryTerrainByProjCoord(projCoord: maptalks.Coordinate, out: QueryHitResult): QueryHitResult {
        if (!this._terrainLayer) {
            if (out) {
                out[0] = null;
                out[1] = 0;
            }
            return [null, 0];
        }
        return this._terrainLayer.queryTerrainByProjCoord(projCoord, out);
    }

    //@internal
    _updateTerrainSkinLayers() {
        if (!this._terrainLayer) {
            return;
        }
        const terrainLayer = this._terrainLayer as any;
        const isTerrainAvailable = () => {
            const map = this.getMap();
            if (!map || !terrainLayer.getMap()) {
                return false;
            }
            // globe 渲染中：地形是平面特化路径（TerrainLayerRenderer 已被 GroupGLLayerRenderer
            // 整体跳过），蒙皮替换逻辑不能生效——否则栅格底图因 terrainOpacity>=1 被整体跳过、
            // VT 走 drawTileOnTerrain 画进离屏蒙皮纹理，而地形网格又不上屏，球面上既无底图
            // 也无蒙皮，只剩天空；VT 的 getTiles 还会被换成 getSkinTiles 打乱球面调度。
            // globe 下所有 skin layer 一律走原始 drawTile（球面形变在 shader 中完成）。
            if (map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
                return false;
            }
            const zoom = map.getZoom();
            return zoom >= terrainLayer.getMinZoom() && zoom <= terrainLayer.getMaxZoom();
        };
        const layers = this.layers;
        const skinLayers = [];
        for (let i = 0; i < layers.length; i++) {
            if (!layers[i]) {
                continue;
            }
            const layer = layers[i] as any;
            const renderer = layer.getRenderer() as any;
            if (renderer.renderTerrainSkin) {
                if ((renderer as any).__terrainSkinWrapped) {
                    // 已经被初始化过了（显式标记，替代失效的 emptyMethod 判据）
                    skinLayers.push(layers[i]);
                    continue;
                }
                // 注意：不再覆盖 getTiles。
                // 原实现将 getTiles 替换为 getSkinTiles，但地形瓦片 zoom 与图层自然 zoom
                // 可能不同（如地形 maxAvailableZoom=14、图层 maxAvailableZoom=18），
                // 切换地形时瓦片集合完全改变 → 缓存全部失效 → 重新下载 → 白屏 + 逐块加载。
                // 现在始终使用图层原始 getTiles（自然瓦片），底图连续可见；
                // 地形蒙皮所需的瓦片由 TerrainLayerRenderer._prepareChildTerrainSkin 按需加载。
                // NOTE: getTiles is no longer overridden. The original implementation swapped
                // getTiles for getSkinTiles, but terrain tile zoom can differ from the layer's
                // natural zoom (e.g. terrain maxAvailableZoom=14 vs layer maxAvailableZoom=18).
                // Toggling terrain then changes the entire tile set → cache invalidation →
                // re-download → white flash + visible per-tile loading.
                // We now always use the layer's original getTiles (natural tiles) so the base
                // map stays continuous; tiles needed for the terrain skin are loaded on demand
                // in TerrainLayerRenderer._prepareChildTerrainSkin.
                // 重载原有的drawTile方法
                // 如果renderer定义了drawTileOnTerrain，则代替原有的drawTile，否则用空方法代替
                const drawTileFn = renderer.drawTile;
                if (renderer.drawTileOnTerrain) {
                    // VectorTileLayer 等有 drawTileOnTerrain 的图层：
                    // 保留原 getTiles→getSkinTiles 覆盖，地形蒙皮纹理依赖该瓦片集合。
                    const getTilesFn = layer.getTiles;
                    layer.getTiles = (...args) => {
                        if (!layer.options['awareOfTerrain'] || !isTerrainAvailable()) {
                            return getTilesFn.call(layer, ...args);
                        }
                        return this._terrainLayer && this._terrainLayer.getSkinTiles(layer);
                    };
                    renderer.drawTile = (...args) => {
                        if (!layer.options['awareOfTerrain'] || !isTerrainAvailable()) {
                            return drawTileFn.call(renderer, ...args);
                        }
                        return renderer.drawTileOnTerrain(...args);
                    };
                } else {
                    // 栅格 TileLayer 等没有 drawTileOnTerrain 的蒙皮图层：
                    // 不再覆盖 getTiles，始终使用图层原始瓦片（避免切换地形时瓦片集合变化导致白屏/重载）。
                    // 地形蒙皮瓦片由 TerrainLayerRenderer._prepareChildTerrainSkin 按需加载。
                    // 始终绘制底图，透明度随地形 opacity 反向衰减，与地形蒙皮交叉淡变。
                    // 地形完全淡入（opacity>=1）后底图透明度为 0，避免重复绘制。
                    // 由于淡入在 terrainreadyandrender（蒙皮就绪）后才启动，
                    // opacity=1 时蒙皮一定就绪，不会出现底图不可见又无蒙皮的白屏。
                    // For skin layers without drawTileOnTerrain (e.g. raster TileLayer):
                    // getTiles is NOT overridden — the layer always uses its natural tiles so
                    // toggling terrain never changes the tile set (no white flash / reload).
                    // Terrain skin tiles are loaded on demand in _prepareChildTerrainSkin.
                    // The base map is always drawn with opacity fading inversely to terrain
                    // opacity, cross-fading with the draped terrain skin.
                    renderer.drawTile = (...args) => {
                        if (!layer.options['awareOfTerrain'] || !isTerrainAvailable()) {
                            return drawTileFn.call(renderer, ...args);
                        }
                        const terrainLayer = this._terrainLayer as any;
                        const terrainOpacity = terrainLayer && !isNil(terrainLayer.options.opacity) ? terrainLayer.options.opacity : 1;
                        if (terrainOpacity >= 1 - 1e-3) {
                            // 【§22 白块修复】帧级兜底：本帧视锥内存在 terrainMesh
                            // 已就绪但 skin FBO 尚无合成内容的地形瓦片时
                            //（TerrainLayerRenderer._skinIncompleteInFrame），
                            // TerrainPainter 会跳过这些瓦片；若底图也被无条件跳过，
                            // 该区域只会露出地图背景（纯白）并随瓦片轮换固化。
                            // 此时不 return，以瓦片原始不透明度绘制底图填充空洞。
                            // 帧级判定：地形渲染器每帧重算标志，要么整帧画底图
                            // 要么整帧跳过，保持"整帧全画或整帧不画"不变量。
                            // 标志由地形渲染 pass 写入；底图先绘制时使用上一帧
                            // 的值，一帧延迟对兜底显示无影响。
                            const terrainRenderer = terrainLayer && terrainLayer.getRenderer && terrainLayer.getRenderer();
                            const incompleteInFrame = (maptalks.GlobalConfig as any).terrainWhiteBlockFix !== false
                                && terrainRenderer && (terrainRenderer as any)._skinIncompleteInFrame === true;
                            if (!incompleteInFrame) {
                                return;
                            }
                            const originalOpacity = layer.options.opacity;
                            const baseOpacity = originalOpacity == null ? 1 : originalOpacity;
                            layer.options.opacity = baseOpacity;
                            const result = drawTileFn.call(renderer, ...args);
                            layer.options.opacity = originalOpacity;
                            return result;
                        }
                        // 【地表透明】用户手动把地形调成半透明（非引擎淡入淡出）时，
                        // 底图影像已经烘焙进地形蒙皮纹理，不需要再叠加一层平面底图：
                        // 叠加会让"地表透明度越低、平面底图越不透明"，地下管网反而更透不出来。
                        // 地形启用/关闭的渐变期间 (_terrainTransitioning) 仍需交叉淡变兜底。
                        if (!(terrainLayer as any)._terrainTransitioning) {
                            return;
                        }
                        const originalOpacity = layer.options.opacity;
                        const baseOpacity = originalOpacity == null ? 1 : originalOpacity;
                        layer.options.opacity = baseOpacity * (1 - terrainOpacity);
                        const result = drawTileFn.call(renderer, ...args);
                        layer.options.opacity = originalOpacity;
                        return result;
                    };
                }
                // skinLayer的deleteTile交由TerrainLayerRenderer.deleteTile中手动执行
                const deleteTileFn = renderer.deleteTile;
                renderer.deleteTile = (...args) => {
                    if (!layer.options['awareOfTerrain'] || !isTerrainAvailable()) {
                        return deleteTileFn.call(renderer, ...args);
                    }
                }
                // 【底图切换缺块修复·配套】显式标记"已包装"。
                // 上方的防重入判据 `renderer.deleteTile === emptyMethod` 永远为 false
                // （实际赋的是箭头函数），保护形同虚设：地形快速关→开、或
                // _onChildLayerZIndexChanged 触发 _updateTerrainSkinLayers 时，
                // drawTile / deleteTile 会被层层重复包装，而 _resetSkinLayer 的
                // delete 一次只能剥掉一层——残留包装会在地形已移除后继续按
                // 地形透明度改写底图 opacity，造成底图变暗/缺块。
                (renderer as any).__terrainSkinWrapped = true;

                skinLayers.push(layers[i]);
            }
            if (renderer.setTerrainHelper) {
                renderer.setTerrainHelper(this._terrainLayer);
            }
        }
        this._terrainLayer.setSkinLayers(skinLayers);
    }

    //@internal
    _resetSkinLayer(layer: maptalks.Layer) {
        if (!isTerrainSkin(layer)) {
            return;
        }
        const renderer = layer.getRenderer() as any;
        if (renderer) {
            if (renderer.setTerrainHelper) {
                renderer.setTerrainHelper(null);
            }
            // 不再清空瓦片缓存：renderer.clear() 会触发 clearTileCaches()，
            // 导致底图瓦片被整体丢弃并重新下载，表现为"地图先变白、再慢慢贴图"。
            // 关闭地形时直接复用已有瓦片缓存即可保证底图连续。
            // Do NOT clear tile caches here: renderer.clear() triggers
            // clearTileCaches(), dropping all base-map tiles and forcing a
            // re-download — the "map turns white then tiles pop in" artifact.
            // Reusing the existing cache keeps the base map continuous.
            if (renderer.setToRedraw) {
                renderer.setToRedraw();
            }
            delete renderer.drawTile;
            delete renderer.deleteTile;
            // 清除"已包装"标记，允许下次开启地形时重新包装
            delete (renderer as any).__terrainSkinWrapped;
        }

        delete (layer as any).getTiles;
    }

    //@internal
    _resetTerrainSkinLayers() {
        const layers = this.layers;
        for (let i = 0; i < layers.length; i++) {
            if (!layers[i]) {
                continue;
            }
            this._resetSkinLayer(layers[i]);
        }
    }

    //@internal
    _onTerrainTileLoad() {
        const renderer = (this as any).getRenderer();
        if (renderer) {
            renderer.setToRedraw();
        }
    }

    //@internal
    _removeTerrainLayer() {
        if (this._terrainLayer) {
            const layer = this._terrainLayer as any;
            layer.off('tileload', this._onTerrainTileLoad, this);
            layer.off('terrainreadyandrender', this._onTerrainReadyAndRender, this);
            this._unbindChildListeners(layer);
            this._terrainLayer['_doRemove']();
            delete this._terrainLayer;
            delete this._terrainFade;
            this._terrainReady = false;
            // 恢复蒙皮图层的正常绘制（复用已有瓦片缓存，不清空）
            // Restore normal drawing of skin layers (reuse existing tile caches)
            this._resetTerrainSkinLayers();
            const renderer = (this as any).getRenderer();
            if (renderer) {
                renderer.setToRedraw();
            }
            this.fire('terrainlayerremoved');
        }
    }

    getTerrainLayer(): TerrainLayer | undefined {
        return this._terrainLayer;
    }

    //@internal
    _bindMap(...args) {
        if (this.options['single']) {
            const map = args[0];
            const layers = map.getLayers();
            for (let i = 0; i < layers.length; i++) {
                if (layers[i] instanceof GroupGLLayer) {
                    throw new Error('Only one GroupGLLayer is allowed in a map instance. Set options.single to false if you want to add two or more GroupGLLayers.');
                }
            }
        }
        return super['_bindMap'](...args);
    }

    fire(...args) {
        if (args[0] === 'layerload') {
            const layers = this._getLayers();
            for (const layer of layers) {
                const renderer = layer.getRenderer();
                if (renderer && renderer.isRenderComplete()) {
                    layer.fire('layerload');
                }
            }
        }
        //@ts-expect-error-error
        super.fire(...args);
    }
}

(GroupGLLayer as any).mergeOptions(options);

(GroupGLLayer as any).registerJSONType('GroupGLLayer');

(GroupGLLayer as any).registerRenderer('gl', Renderer);
(GroupGLLayer as any).registerRenderer('gpu', Renderer);
(GroupGLLayer as any).registerRenderer('canvas', null);

function empty() { return }

function sortLayersByZIndex(a: maptalks.Layer, b: maptalks.Layer) {
    const c = a.getZIndex() - b.getZIndex();
    if (c === 0) {
        return 0;
    }
    return c;
}

function isTerrainSkin(layer: maptalks.Layer) {
    if (!layer) {
        return false;
    }
    const renderer = layer.getRenderer() as any;
    if (!renderer) {
        return false;
    }
    return !!renderer.renderTerrainSkin;
}

export type TerrainOptions = {
    type: 'mapbox' | 'tianditu' | 'cesium' | 'cesium-ion',
    urlTemplate: string,
    spatialReference?: string,
    shader?: 'lit' | 'default',
    subdomains?: string[],
    tileSystem?: number[],
    tileSize?: number,
    zoomOffset?: number,
    requireSkuToken?: boolean,
    depthMask?: boolean,
    depthFunc?: ComparisonOperatorType,
    blendSrc?: BlendingFunction,
    blendDst?: BlendingFunction,
    material?: object,
    // 地形整体透明度（0-1），开启/关闭时会围绕该值做淡入淡出
    // Terrain overall opacity (0-1); the enable/disable transition fades around it.
    opacity?: number,
    masks?: Mask[]
}

export type QueryHitResult = [number | null, 0 | 1]

/**
 * GroupGLLayer 卷帘裁剪配置
 * Swipe (curtain) clip config for GroupGLLayer
 */
export type GroupGLLayerSwipeClip = {
    // 只在分割线一侧绘制的子图层（Layer 实例或 id）
    layers: (maptalks.Layer | string)[] | maptalks.Layer | string,
    // 分割线位置，0-1，相对地图容器宽度
    position?: number,
    // 被裁剪图层绘制在分割线的哪一侧
    direction?: 'left' | 'right'
};

export type GroupGLLayerOptions = {
    renderer?: 'gl',
    // NOTE: historically typed as the literal `true` because the only
    // supported value was ON.  Widened to `boolean` so that tier-based
    // defaults (desktop-low disables antialias/forceRenderOn*) can be
    // assigned directly without `as true` casts; runtime code already
    // treats falsy values as "off", so there is zero behavioural change.
    // 注：历史上写成字面量 `true` 是因为只支持开启。放宽为 `boolean`
    // 以便按性能等级设置默认值时无需 `as true` 强制转换；
    // 运行时代码已正确处理 falsy=关闭 的语义，因此行为无变化。
    antialias?: boolean,
    extensions?: string[],
    single?: boolean,
    onlyWebGL1?: boolean,
    optionalExtensions?: string[],
    forceRenderOnZooming?: boolean,
    forceRenderOnMoving?: boolean,
    forceRenderOnRotating?: boolean,
    viewMoveThreshold?: number,
    geometryEvents?: boolean,
    multiSamples?: number,
    forceRedrawPerFrame?: boolean,
    sceneConfig?: GroupGLLayerSceneConfig,
    // 场景底色，降低子图层透明度时透出的颜色（替代页面白底，消除"泛白"）。
    // 支持 CSS 颜色字符串，或 0-1 归一化的 [r,g,b,a] 数组；默认不设置（保持透明）。
    // Scene background color revealed when child layers are semi-transparent
    // (replaces the page's white backface, removing the "washed-out" look).
    // Accepts a CSS color string or a normalized 0-1 [r,g,b,a] array.
    // Unset by default (stays transparent).
    backgroundColor?: string | number[],
    terrain?: TerrainOptions
};

export enum SkyboxMode {
    AMBIENT,
    REALISTIC
}

export type SceneEnvironment = {
    enable: boolean,
    mode?: SkyboxMode,
    level?: 0 | 1 | 2 | 3,
    brightness?: number
}

export type SceneGround = {
    enable?: boolean,
    renderPlugin: {
        type: 'lit' | 'fill'
    },
    symbol: {
        ssr?: true,                                    // 是否开启ssr，屏幕空间反射
        material?: any,
        polygonFill?: number[],
        polygonOpacity?: number
    }
}

export type SceneWeather = {
    enable?: boolean,
    fog?: {
        enable?: boolean,
        start?: number,
        end?: number,
        color?: number[]
    },
    rain?: {
        enable?: boolean
        density?: number,
        windDirectionX?: number,
        windDirectionY?: number,
        rainTexture: string,
    },
    snow?: {
        enable?: boolean
    }
}

export type ScanEffectItem = {
    center: maptalks.Coordinate,
    radius: number,
    speed: number,
    color: number[]//normal rgb
}

export type ScanEffect = {
    enable?: boolean,
    effects: ScanEffectItem[]
}

export type SceneShadow = {
    enable?: boolean,
    type?: 'esm',
    quality?: 'low' | 'medium' | 'high',
    opacity?: number,
    color?: number[],
    blurOffset?: number
}

export type ScenePostProcess = {
    enable?: boolean,
    antialias?: {
        enable?: boolean,
        // 默认开启 FXAA 全屏抗锯齿；置 false 只用 framebuffer MSAA
        fxaa?: boolean
    },
    ssr?: {
        enable?: boolean
    },
    // ssao?: {
    //     enable?: boolean,
    //     bias?: number,
    //     radius?: number,
    //     intensity?: number
    // },
    sharpen?: {
        enable?: boolean,
        factor?: number
    },
    bloom?: {
        enable?: boolean,
        factor?: number,
        threshold?: number,
        radius?: number
    },
    outline: {
        enable?: boolean,
        highlightFactor?: number,
        outlineFactor?: number,
        outlineWidth?: number,
        outlineColor?: number[]
    },
    scanEffect?: ScanEffect
}

export type GroupGLLayerSceneConfig = {
    environment?: SceneEnvironment,
    shadow? : SceneShadow,
    ground?: SceneGround,
    weather?: SceneWeather,
    sky?: SceneSky,
    postProcess?: ScenePostProcess,
}

/**
 * globe 投影下的天空配置（maptalks 提供天空渐变、大气辉光，并扩展星空）。
 * 数值属性支持 number 或 ["interpolate", ["linear"], ["zoom"], z0, v0, z1, v1, ...] 表达式。
 * 只在 globe 渲染时生效，mercator 下忽略。
 */
export type SceneSky = {
    /** 关闭后 globe 球外区域透出页面背景（默认开启，只要配置了 sky） */
    enable?: boolean,
    /** 天顶颜色，默认 #88c6fc */
    'sky-color'?: string,
    /** 地平线颜色，默认 #ffffff */
    'horizon-color'?: string,
    /** 雾颜色，默认 #ffffff */
    'fog-color'?: string,
    /** 天顶色与地平线色的混合宽度 [0,1]，默认 0.8 */
    'sky-horizon-blend'?: number | any[],
    /** 地平线色与雾色的混合比例 [0,1]，默认 0.8 */
    'horizon-fog-blend'?: number | any[],
    /** 雾向地面延伸的范围 [0,1]，默认 0.5 */
    'fog-ground-blend'?: number | any[],
    /** 大气辉光强度 [0,1]，默认 0.8；建议随 zoom 插值（低 zoom 1 → 高 zoom 0） */
    'atmosphere-blend'?: number | any[],
    /** 星空强度 [0,1]，默认 0.9；0 关闭星空 */
    'star-intensity'?: number
}
