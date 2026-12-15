import * as maptalks from 'maptalks';
import { reshader, vec3, mat4, HighlightUtil, getWGSLSource, GlobeUtil } from '@maptalks/gl';
import { getVectorPacker } from '../../../packer/inject';
import { isFunctionDefinition, interpolated, piecewiseConstant } from '@maptalks/function-type';
import { extend, copyJSON, isNil, hasOwn, isNumber } from '../Util';
import outlineFrag from './glsl/outline.frag';
import { updateOneGeometryFnTypeAttrib } from './util/fn_type_util';
import { inTerrainTile } from './util/line_offset';
import deepEuqal from 'fast-deep-equal';
import { oldPropsKey, externalPropsKey } from '../../renderer/utils/convert_to_painter_features';
import { generatePickingIndiceIndex } from '../../../packer/pack/util/util';
import { INVALID_ALTITUDE } from '../../../common/Constant';

const { SYMBOLS_NEED_REBUILD_IN_VT, StyleUtil, FuncTypeUtil } = getVectorPacker();

const { loginIBLResOnCanvas, logoutIBLResOnCanvas, getIBLResOnCanvas } = reshader.pbr.PBRUtils;

const TEX_CACHE_KEY = '__gl_textures';

// const MAT = [];
const V3 = [];
const TILEPOINT = new maptalks.Point(0, 0);
const ANCHOR_POINT = new maptalks.Point(0, 0);

const ALTITUDE32 = new Float32Array(1);

const EMPTY_ARRAY = [];
// globe：per-mesh mercator 参数（globe_vert 中声明的 uGlobeTileMercator）的兜底值。
// 顶点着色器（line/fill/marker/text.vert）都 #include <globe_vert>，该 uniform
// 声明即必须供给，否则 regl 生成的 batch 代码会读到 undefined 并抛
// "Cannot read properties of undefined (reading '0')"，整帧渲染中断。
// 瓦片路径随后由 PainterPlugin._fillMeshProps 覆盖为真实的瓦片参数；
// 非瓦片路径（Vector3DLayerRenderer 的 LineStringLayer/PolygonLayer 等，坐标不是
// 瓦片局部坐标）保持该默认值——transition 为 0 时着色器直接早退，无视觉副作用。
const GLOBE_TILE_MERCATOR_DEFAULT = [0, 0, 0, 0];
function getDefaultGlobeTileMercator() {
    return GLOBE_TILE_MERCATOR_DEFAULT;
}

const level0Filter = mesh => {
    return mesh.properties.level === 0;
};

const levelNFilter = mesh => {
    return mesh.properties.level > 0;
};

class Painter {
    static getBloomSymbol() {
        return ['bloom'];
    }

    constructor(regl, layer, symbol, sceneConfig, pluginIndex, dataConfig) {
        this._is2D = true;
        this.regl = regl;
        this.layer = layer;
        this.canvas = (regl['_gl'] || regl.context).canvas;
        this.sceneConfig = sceneConfig || {};
        this.dataConfig = dataConfig || {};
        //插件的序号，也是style的序号
        this.pluginIndex = pluginIndex;
        this.scene = new reshader.Scene();
        this.pickingFBO = layer.getRenderer().pickingFBO;
        this.level0Filter = level0Filter;
        this.levelNFilter = levelNFilter;
        this.loginTextureCache();
        this.symbolDef = Array.isArray(symbol) ? symbol.map(s => copyJSON(s)) : [copyJSON(symbol)];
        // 内置 MapLibre expression 解析：将 style 中的 MapLibre expression 数组
        // （如 ["step", ["get", "caliber"], ...]）转换为 maptalks function-type 对象，
        // 使 lineColor/lineWidth 等属性可按要素属性逐要素求值
        this.symbolDef = this.symbolDef.map(s => s ? StyleUtil.convertExpressionInSymbol(s) : s);
        this._compileSymbols();
        this.pickingViewport = {
            x: 0,
            y: 0,
            width: () => {
                return this.canvas ? this.canvas.width : 1;
            },
            height: () => {
                return this.canvas ? this.canvas.height : 1;
            }
        };
        this.sortByCommandKey = sortByCommandKey.bind(this);
        this.colorCache = {};
        // 因为一开始visible为false的数据不会被创建，需要记录下来，updateSymbol时决定是否需要重新创建数据
        this._invisibleWhenCreated = this.symbolDef.map(s => !!(s && s.visible === false));
    }

    // 不允许地形上超过限定比例的upscale放大
    // forbiddenTerrainUpscale() {
    //     return true;
    // }

    isWebGPU() {
        return !this.regl['_gl'];
    }

    hasMesh() {
        const meshes = this.scene && this.scene.getMeshes();
        return this.isVisible() && meshes && !!meshes.length;
    }

    getMap() {
        return this.layer ? this.layer.getMap() : null;
    }

    getTileLevelValue(tileInfo, currentTileZoom) {
        const renderer = this.layer.getRenderer();
        return renderer.getTileLevelValue && renderer.getTileLevelValue(tileInfo, currentTileZoom) || 0;
    }

    getAnalysisMeshes() {
        if (this.getShadowMeshes) {
            return this.getShadowMeshes();
        }
        return EMPTY_ARRAY;
    }

    isVisible() {
        // 【渲染提速】按帧缓存：结果只取决于 zoom、symbol.visible、visibleFn，
        // 同一帧内（drawTile 每瓦片每插件各调一次）恒定不变。旧实现每次都遍历
        // symbols（O(symbol 数)），N 瓦片 × P 插件/帧全是重复计算。
        // 缓存键用地图帧序号 + zoom + symbol 版本，任一变化即失效。
        const map = this.getMap();
        const frameStamp = map && map['_drawFrameSeq'] || 0;
        const zoom = map ? +map.getZoom().toFixed(5) : 0;
        const symVer = this._symbolVersion || 0;
        const c = this._visibleCache;
        if (c && c.frame === frameStamp && c.zoom === zoom && c.symVer === symVer) {
            return c.value;
        }
        const value = this._computeVisible();
        this._visibleCache = { frame: frameStamp, zoom, symVer, value };
        return value;
    }

    _computeVisible() {
        //TODO visibleFn没有支持多symbol
        // if (this._visibleFn && !this._visibleFn.isFeatureConstant) {
        //     return true;
        // }
        const { minZoom, maxZoom } = this.sceneConfig || {};
        if (isNumber(minZoom) || isNumber(maxZoom)) {
            const map = this.getMap();
            const cache = maptalks.MapStateCache[map.id];
            const zoom = cache ? cache.zoom : map.getZoom();
            if (!isNil(minZoom) && zoom < minZoom) {
                return false;
            }
            if (!isNil(maxZoom) && zoom > maxZoom) {
                return false;
            }
        }

        const visibleFns = this._visibleFn;
        if (visibleFns.length) {
            for (let i = 0; i < visibleFns.length; i++) {
                if (visibleFns[i] && !visibleFns[i].isFeatureConstant) {
                    return true;
                }
            }
        }
        const symbols = this.getSymbols();
        for (let i = 0; i < symbols.length; i++) {
            const visible = symbols[i].visible;
            if (visible !== false && visible !== 0) {
                return true;
            }
        }
        return false;
    }

    isMeshVisible(mesh) {
        const symbolIndex = mesh && mesh.properties && mesh.properties.symbolIndex;
        if (!symbolIndex) {
            return false;
        }
        const visibleFns = this._visibleFn;
        const i = symbolIndex.index;
        let visible;
        if (visibleFns[i]) {
            if (!visibleFns[i].isFeatureConstant) {
                return true;
            } else {
                const map = this.getMap();
                const cache = maptalks.MapStateCache[map.id];
                const zoom = cache ? cache.zoom : map.getZoom();
                visible = visibleFns[i](zoom);
            }
        } else {
            visible = this.getSymbol(symbolIndex).visible;
        }
        return visible !== false && visible !== 0;
    }

    isAnimating() {
        return false;
    }

    needToRedraw() {
        return this.isAnimating() || this._redraw;
    }

    needToRetireFrames() {
        return this._needRetire;
    }

    needToRefreshTerrainTileOnZooming() {
        return true;
    }

    isTerrainSkin() {
        return this.layer.options.awareOfTerrain;
    }

    isTerrainMask() {
        return false;
    }

    isTerrainVector() {
        return false;
    }

    isShadowIncludeChanged(context) {
        const isRenderingTerrainSkin = context && context.isRenderingTerrain && this.isTerrainSkin();
        return context && context.states && context.states.includesChanged['shadow'] || isRenderingTerrainSkin && this._includeKeys;
    }

    fillIncludes(defines, uniformDeclares, context) {
        delete this._includeKeys;
        if (context && context.isRenderingTerrain && this.isTerrainSkin()) {
            return;
        }
        const includes = context && context.includes;
        if (includes) {
            let keys = '';
            for (const p in includes) {
                if (includes[p]) {
                    keys += p;
                    if (context[p].uniformDeclares) {
                        uniformDeclares.push(...context[p].uniformDeclares);
                    }
                    if (context[p].defines) {
                        extend(defines, context[p].defines);
                    }
                }
            }
            this._includeKeys = keys;
        }
    }

    setIncludeUniformValues(uniforms, context) {
        if (context && context.isRenderingTerrain && this.isTerrainSkin()) {
            return;
        }
        const includes = context && context.includes;
        if (includes) {
            for (const p in includes) {
                if (includes[p]) {
                    if (context[p].renderUniforms) {
                        extend(uniforms, context[p].renderUniforms);
                    }
                }
            }
        }
    }

    createGeometries(glData, features) {
        if (!glData.length) {
            return EMPTY_ARRAY;
        }
        const geometries = [];
        for (let i = 0; i < glData.length; i++) {
            if (!glData[i]) {
                continue;
            }
            if (glData[i].ref !== undefined) {
                if (!geometries[glData[i].ref]) {
                    geometries.push(null);
                } else {
                    geometries.push({
                        geometry: geometries[glData[i].ref].geometry,
                        symbolIndex: glData[i].symbolIndex,
                        ref: glData[i].ref
                    });
                }
            } else {
                if (glData[i] && !glData[i].is2D) {
                    this._is2D = false;
                }
                const geo = this.createGeometry(glData[i], features, i);
                if (geo && geo.geometry) {
                    const props = geo.geometry.properties;
                    const { feaIdToPickingIdMap, pickingIdToFeaIdMap, hasFeaIds } = this._getIdMap(glData[i]);
                    if (hasFeaIds) {
                        props.feaIdPickingMap = feaIdToPickingIdMap;
                        props.feaPickingIdMap = pickingIdToFeaIdMap;
                    }

                    props.symbolIndex = geo.symbolIndex;
                    props.features = features;
                    props.is2D = glData[i].is2D;
                    props.layer = this.layer;
                    props.positionBounding = glData[i].positionBounding;
                    // props.elements = props.elements || geo.geometry.elements;

                    this.postCreateGeometry(geo, geometries);
                }
                // null 也需要push，保证ref指向的顺序是正确的
                geometries.push(geo);
            }
        }
        return geometries;
    }

    isOnly2D() {
        return this._is2D;
    }

    postCreateGeometry() { }

    _getIdMap(glData) {
        if (!glData) {
            return {};
        }
        if (Array.isArray(glData)) {
            glData = glData[0];
            if (!glData) {
                return {};
            }
        }
        const feaIds = glData.featureIds;
        const pickingIdToFeaIdMap = {};
        const feaIdToPickingIdMap = {};
        const hasFeaIds = feaIds && feaIds.length;
        if (hasFeaIds) {
            for (let i = 0; i < feaIds.length; i++) {
                const pickingId = glData.data.aPickingId[i];
                if (pickingIdToFeaIdMap[pickingId] !== undefined) {
                    continue;
                }
                pickingIdToFeaIdMap[pickingId] = feaIds[i];
                if (!feaIdToPickingIdMap[feaIds[i]]) {
                    feaIdToPickingIdMap[feaIds[i]] = [];
                }
                feaIdToPickingIdMap[feaIds[i]].push(glData.data.aPickingId[i]);
            }
        }
        return { hasFeaIds, pickingIdToFeaIdMap, feaIdToPickingIdMap };
    }

    createGeometry(/* glData, features */) {
        throw new Error('not implemented');
    }

    createMeshes(geometries, transform, params, context) {
        if (!this.isReady()) {
            return null;
        }
        const awareOfTerrain = this.layer.options.awareOfTerrain;
        const meshes = [];
        for (let i = 0; i < geometries.length; i++) {
            if (!geometries[i]) {
                continue;
            }
            // terrainVector 直绘时补算地形高程（icon/line/text 均经 unpackVTPosition() 消费）
            if (awareOfTerrain && context && context.isRenderingTerrain && this.isTerrainVector() && !this.isIconPainterWithoutTerrainAltitude) {
                const geometry = geometries[i];
                const geo = geometry && geometry.geometry;
                this._updateTerrainAltitude(geo, geo.data, geo.properties, geo.positionSize || geo.desc.positionSize, context);
            }
            let mesh = this.createMesh(geometries[i], transform, params, context || {});
            if (Array.isArray(mesh)) {
                mesh = mesh.filter(m => !!m);
                meshes.push(...mesh);
            } else if (mesh) {
                meshes.push(mesh);
            }

        }
        for (let i = 0; i < meshes.length; i++) {
            const mesh = meshes[i];
            if (!mesh.hasFunctionUniform || !mesh.hasFunctionUniform('uGlobeTileMercator')) {
                // globe_vert 声明了该 uniform，任何使用它的 shader 都必须收到值，
                // 否则 regl batch 代码在读取 uniforms 时崩溃（详见模块顶部注释）。
                mesh.setFunctionUniform('uGlobeTileMercator', getDefaultGlobeTileMercator);
            }
            const defines = mesh.defines || {};
            if (!defines['POSITION_TYPE_3']) {
                this.appendWGSLPositionType(mesh, defines);
                mesh.setDefines(defines);
            }
        }
        return meshes;
    }

    // whether is ready to create meshes
    isReady() {
        return true;
    }

    createMesh(/* geometries, transform */) {
        throw new Error('not implemented');
    }

    getAltitudeOffsetMatrix() {
        const altitudeOffset = (this.dataConfig.altitudeOffset || 0) * 100;
        const matrix = mat4.identity([]);
        vec3.set(V3, 0, 0, altitudeOffset);
        mat4.translate(matrix, matrix, V3);
        return matrix;
    }

    isBloom(mesh) {
        return !!this.getSymbol(mesh.properties.symbolIndex)['bloom'];
    }


    addMesh(meshes, progress, context) {
        // console.log(meshes.map(m => m.properties.tile.id).join());
        // if (meshes[0].properties.tile.id === 'data_vt__85960__140839__19') {
        //     console.log(meshes[0].properties.tile.z, meshes[0].properties.level);
        //     this.scene.addMesh(meshes[0]);
        // }

        // const isRenderingTerrainSkin = context.isRenderingTerrain && this.isTerrainSkin();
        // if (isRenderingTerrainSkin && this.forbiddenTerrainUpscale()) {
        //     const res = this.getMap().getResolution();
        //     const tileRes = context.tileInfo.res;
        //     const scale = tileRes / res;
        //     if (scale > 3) {
        //         // 过于放大
        //         return;
        //     }
        // }
        // isIconPainterWithoutTerrainAltitude：仅当 painter 的 shader 确实不消费 aTerrainAltitude 时才跳过过滤。
        // icon（marker.vert）会消费它，若误标跳过，icon 的 z 恒为 0 而线带地形高程 → 点线错位（§46）
        const isRenderingTerrainVector = context.isRenderingTerrain && this.isTerrainVector() && !this.isIconPainterWithoutTerrainAltitude;
        const fbo = this.getRenderFBO(context);
        // 内联可见性过滤：全部可见时复用原数组，避免 filter 数组分配
        let visibleMeshes = meshes;
        for (let i = 0, len = meshes.length; i < len; i++) {
            if (!this.isMeshVisible(meshes[i])) {
                visibleMeshes = [];
                for (let j = 0; j < len; j++) {
                    if (this.isMeshVisible(meshes[j])) {
                        visibleMeshes.push(meshes[j]);
                    }
                }
                break;
            }
        }
        meshes = visibleMeshes;
        if (isRenderingTerrainVector) {
            for (let i = 0, len = meshes.length; i < len; i++) {
                const m = meshes[i];
                if (m.geometry && !m.geometry.data.aTerrainAltitude) {
                    const geo = m.geometry;
                    this._updateTerrainAltitude(geo, geo.data, geo.properties, geo.desc && geo.desc.positionSize || 3, context);
                } else if ((m instanceof reshader.InstancedMesh) && m.instancedData && !m.instancedData.aTerrainAltitude) {
                    this._updateTerrainAltitude(m, m.instancedData, m.properties, 3, context);
                }
            }
            // 只绘制加载了地形数据的mesh
            meshes = meshes.filter(m => m.geometry && m.geometry.data.aTerrainAltitude || (m instanceof reshader.InstancedMesh) && m.instancedData.aTerrainAltitude);
        }
        const castShadow = this.sceneConfig.castShadow === undefined || !!this.sceneConfig.castShadow;
        const isEnableBloom = !!(context && context.bloom);
        for (let i = 0, len = meshes.length; i < len; i++) {
            const mesh = meshes[i];
            const bloom = this.isBloom(mesh) && isEnableBloom;
            mesh.bloom = bloom;
            mesh.castShadow = castShadow;
            let updated = false;
            const defines = mesh.defines || {};
            if (!!defines['HAS_BLOOM'] !== bloom) {
                updated = true;
                if (bloom) {
                    defines['HAS_BLOOM'] = 1;
                } else {
                    delete defines['HAS_BLOOM'];
                }
            }
            if (isRenderingTerrainVector) {
                if (mesh.geometry.data.aTerrainAltitude) {
                    const geo = mesh.geometry;
                    this._updateTerrainAltitude(geo, geo.data, geo.properties, geo.desc.positionSize, context);
                }
                if (mesh.geometry.data.aTerrainAltitude && !defines['HAS_TERRAIN_ALTITUDE']) {
                    defines['HAS_TERRAIN_ALTITUDE'] = 1;
                    updated = true;
                }
            } else if (defines['HAS_TERRAIN_ALTITUDE']) {
                delete defines['HAS_TERRAIN_ALTITUDE'];
                updated = true;
            }

            if (updated) {
                mesh.setDefines(defines);
            }
            if (!fbo) {
                if (mesh.uniforms['targetFramebuffer']) {
                    mesh.uniforms['targetFramebuffer'] = null;
                    mesh.properties._lastTargetFbo = null;
                }
            } else if (mesh.properties._lastTargetFbo !== fbo) {
                mesh.properties._lastTargetFbo = fbo;
                mesh.setUniform('targetFramebuffer', fbo);
            }
            this._highlightMesh(mesh);
        }

        this.scene.addMesh(meshes);
        this._meshesDirty = true;
        return;
    }

    updateCollision(/*context*/) {

    }

    render(context) {
        this.pluginIndex = context.pluginIndex;
        this.polygonOffsetIndex = context.polygonOffsetIndex;
        this.paint(context);
        return {
            redraw: this._redraw,
            drawCount: this._drawCount
        };
    }

    prepareRender(context) {
        // 渲染前先清理被 LRU 淘汰/瓦片数据刷新 dispose 后残留的 mesh（properties 被置为 null），
        // 避免其进入 prepareRender / callShader 的遍历与排序（TextPainter 等会访问 properties.*）
        this._pruneDisposedMeshes(context && context.timestamp);
        if (this._currentTimestamp === context.timestamp) {
            return;
        }
        if (!this.createFnTypeConfig) {
            return;
        }
        const meshes = this.scene.getMeshes();
        if (!meshes || !meshes.length) {
            return;
        }
        const sceneFilter = context && context.sceneFilter;
        const map = this.getMap();
        const cache = maptalks.MapStateCache[map.id];
        const z = cache ? cache.zoom : map.getZoom();
        const highlightChanged = this._highlightTimestamp !== this._lastHighlightTimestamp;
        // mesh 未变化、zoom 未变化且 highlight 未变化时，无需重新更新 fn-type 属性与高亮
        if (!this._meshesDirty && !highlightChanged && this._lastPrepareZoom === z) {
            return;
        }
        this._lastPrepareZoom = z;
        if (highlightChanged) {
            this._lastHighlightTimestamp = this._highlightTimestamp;
        }
        for (let i = 0; i < meshes.length; i++) {
            if (!meshes[i] || !meshes[i].geometry) {
                continue;
            }
            // mesh 跨帧持久保留，highlight 变化时在此重新应用高亮（原逻辑依赖每帧 addMesh）
            if (highlightChanged) {
                this._highlightMesh(meshes[i]);
            }
            if (sceneFilter && !sceneFilter(meshes[i])) {
                continue;
            }
            const { symbolIndex } = meshes[i].properties;
            const symbolDef = this.getSymbolDef(symbolIndex);
            if (!symbolDef) {
                continue;
            }
            this._currentTimestamp = context.timestamp;
            const fnTypeConfig = this.getFnTypeConfig(symbolIndex);
            updateOneGeometryFnTypeAttrib(this.regl, this.layer, symbolDef, fnTypeConfig, meshes[i], z);
            this.limitMeshDefines(meshes[i]);
        }
    }

    limitMeshDefines(mesh) {
        return mesh;
    }

    paint(context) {
        const layer = this.layer;
        const map = layer.getMap();
        if (!map) {
            return {
                redraw: false
            };
        }
        this._renderContext = context;

        const uniforms = this.getUniformValues(map, context);

        this.callShader(uniforms, context);

        return {
            redraw: this._redraw
        };
    }

    setToRedraw(needRetireFrames) {
        if (needRetireFrames) {
            this._needRetire = needRetireFrames;
        }
        this._redraw = true;
    }

    // 清理被 LRU 淘汰/瓦片数据刷新 dispose 后残留的 mesh（properties 被置为 null）。
    // prepareRender 与 callShader 等多个入口共用，同一帧仅执行一次。
    _pruneDisposedMeshes(timestamp) {
        if (this._prunedTimestamp === timestamp) {
            return;
        }
        this._prunedTimestamp = timestamp;
        const sceneMeshes = this.scene.getMeshes();
        if (!sceneMeshes || !sceneMeshes.length) {
            return;
        }
        let hasDisposed = false;
        for (let i = 0; i < sceneMeshes.length; i++) {
            if (!sceneMeshes[i] || !sceneMeshes[i].properties) {
                hasDisposed = true;
                break;
            }
        }
        if (hasDisposed) {
            const validMeshes = [];
            for (let i = 0; i < sceneMeshes.length; i++) {
                if (sceneMeshes[i] && sceneMeshes[i].properties) {
                    validMeshes.push(sceneMeshes[i]);
                }
            }
            this.scene.setMeshes(validMeshes);
        }
    }

    callShader(uniforms, context) {
        // mesh 集合未变化时跳过全量排序（新增/删除 mesh 时会重新排序）。
        // 排序前先清理被 LRU 淘汰/数据刷新 dispose 后残留的 mesh（properties 被置为 null），
        // 避免其进入 current/background 两个阶段的排序与渲染。
        if (this._meshesDirty) {
            this._meshesDirty = false;
            this._pruneDisposedMeshes(context && context.timestamp);
            this.scene.getMeshes().sort(sortByLevel);
        }
        // tile fading 机制：
        // 当前瓦片按正常 opacity 渲染，背景瓦片(zoom 过渡中的父/子级瓦片) 降低不透明度。
        // 注意：_setLayerUniforms 在 callRenderer 中会重置 layerOpacity，
        // 所以不能在这里直接修改 uniforms.layerOpacity，需要通过 _bgOpacityFactor
        // 在 callRenderer 中 _setLayerUniforms 之后应用。
        // 排序后 level===0（当前瓦片）在前、level>0（背景瓦片）在后，
        // 依据首尾 mesh 的 level 快速判断各阶段是否存在可渲染 mesh，
        // 稳定状态（无背景瓦片）时跳过 background 阶段，避免一次无谓的完整空渲染。
        const meshes = this.scene.getMeshes();
        const len = meshes.length;
        if (len === 0) {
            return;
        }
        const firstMesh = meshes[0];
        const lastMesh = meshes[len - 1];
        const firstLevel = firstMesh && firstMesh.properties ? firstMesh.properties.level : 0;
        const lastLevel = lastMesh && lastMesh.properties ? lastMesh.properties.level : 0;
        this._bgOpacityFactor = 1.0;
        if (firstLevel === 0) {
            // tile fade：当前瓦片淡入期间按瓦片分组应用
            // layerOpacity（透明度来自 renderer._tileFadeOpacity，瓦片级 smoothstep），
            // 完全不透明分组先绘制、淡入分组按透明度升序，分组量化到 1/16
            // 步长以限制 draw call 数量。无淡入瓦片时保持单次渲染调用不变。
            const fadeGroups = this._getCurrentTileFadeGroups(meshes);
            if (fadeGroups) {
                for (let i = 0; i < fadeGroups.length; i++) {
                    this._bgOpacityFactor = fadeGroups[i].opacity;
                    this.callCurrentTileShader(uniforms, context, fadeGroups[i].meshes);
                }
                this._bgOpacityFactor = 1.0;
            } else {
                this.callCurrentTileShader(uniforms, context);
            }
        }

        const renderer = this.layer.getRenderer();
        const bgOpacity = renderer._lastBackgroundTileOpacity;
        this._bgOpacityFactor = (bgOpacity !== undefined && bgOpacity < 1) ? bgOpacity : 1.0;
        if (lastLevel > 0) {
            this.callBackgroundTileShader(uniforms, context);
        }
        this._bgOpacityFactor = 1.0;
    }

    _getCurrentTileFadeGroups(meshes) {
        // 能力检测：子类覆盖了 callRenderer / callCurrentTileShader 且未透传
        // 分组子集参数时（如 TextPainter / HeatmapPainter），退回整体渲染，
        // 避免在分组循环中重复绘制整个 scene。
        if (this.callRenderer.length < 4 || this.callCurrentTileShader.length < 3) {
            return null;
        }
        const renderer = this.layer && this.layer.getRenderer();
        const fadeMap = renderer && renderer._tileFadeOpacity;
        if (!fadeMap) {
            return null;
        }
        const groups = [];
        const groupMap = {};
        let fullGroup = null;
        let hasFading = false;
        for (let i = 0, len = meshes.length; i < len; i++) {
            const mesh = meshes[i];
            if (!mesh || !mesh.properties || mesh.properties.level !== 0) {
                continue;
            }
            const tile = mesh.properties.tile;
            let opacity = 1;
            if (tile && fadeMap[tile.id] !== undefined) {
                opacity = fadeMap[tile.id];
            }
            if (opacity >= 1) {
                if (!fullGroup) {
                    fullGroup = { opacity: 1, meshes: [] };
                    groups.push(fullGroup);
                }
                fullGroup.meshes.push(mesh);
            } else {
                hasFading = true;
                const key = Math.max(1, Math.round(opacity * 16));
                let group = groupMap[key];
                if (!group) {
                    group = { opacity: key / 16, meshes: [] };
                    groupMap[key] = group;
                    groups.push(group);
                }
                group.meshes.push(mesh);
            }
        }
        if (!hasFading) {
            return null;
        }
        groups.sort((a, b) => (a.opacity === 1 ? -1 : b.opacity === 1 ? 1 : a.opacity - b.opacity));
        return groups;
    }

    callCurrentTileShader(uniforms, context, meshesOverride) {
        if (this.shader) {
            //1. render current tile level's meshes
            this.shader.filter = context && context.sceneFilter ? [this.level0Filter, context.sceneFilter] : this.level0Filter;
        }
        this.callRenderer(this.shader, uniforms, context, meshesOverride);
    }

    callBackgroundTileShader(uniforms, context) {
        if (this.shader) {
            //2. render background tile level's meshes
            //stenciled pixels already rendered in step 1
            this.shader.filter = context && context.sceneFilter ? [this.levelNFilter, context.sceneFilter] : this.levelNFilter;
        }
        this.callRenderer(this.shader, uniforms, context);
    }

    callRenderer(shader, uniforms, context, meshesOverride) {
        const meshes = this.scene.getMeshes();
        // 淡入分组渲染：临时将 scene 切换为分组子集绘制，结束后恢复完整集合
        const sourceMeshes = (meshesOverride && meshesOverride !== meshes) ? meshesOverride : meshes;
        const renderMeshes = this._getBloomRenderMeshes(sourceMeshes, context);
        this._setLayerUniforms(uniforms);
        // tile fading：背景瓦片/淡入瓦片的 GL 不透明度降低
        // _bgOpacityFactor 由 callShader 在渲染对应分组前设置
        if (this._bgOpacityFactor !== undefined && this._bgOpacityFactor < 1) {
            uniforms.layerOpacity *= this._bgOpacityFactor;
        }
        // §26 terrainSkinIconFix: 蒙皮 FBO 合成阶段不应用瓦片淡入透明度——
        // marker.frag 中 layerOpacity < 0.05 会 discard，与 alphaTest 叠加后
        // icon 在蒙皮纹理上可能整块丢失；主渲染阶段行为保持不变。
        if (context && context.isRenderingTerrainSkin && maptalks.GlobalConfig.terrainSkinIconFix !== false) {
            uniforms.layerOpacity = 1;
        }
        uniforms.painterContext = context;
        if (renderMeshes !== sourceMeshes) {
            this.scene.setMeshes(renderMeshes);
            this._drawCount += this.renderer.render(shader, uniforms, this.scene, this.getRenderFBO(context));
            this.scene.setMeshes(sourceMeshes);
        } else if (sourceMeshes !== meshes) {
            // 无 bloom 时的淡入分组：必须把 scene 切到分组子集再绘制。
            // 否则 renderer.render 画的是完整场景——每个淡入分组都把全部当前级瓦片
            // 重画一遍（各带不同的 layerOpacity），分组数随瓦片到达逐帧变化，
            // 开启混合的图层（如半透明 3d-extrusion 白模）会整层明暗跳变/闪烁。
            this.scene.setMeshes(sourceMeshes);
            this._drawCount += this.renderer.render(shader, uniforms, this.scene, this.getRenderFBO(context));
        } else {
            this._drawCount += this.renderer.render(shader, uniforms, this.scene, this.getRenderFBO(context));
        }
        if (sourceMeshes !== meshes) {
            this.scene.setMeshes(meshes);
        }
    }

    // 无 bloom 高亮 mesh 时，直接复用 scene 中的 mesh 数组，
    // 避免每帧构建 renderMeshes 临时数组并调用两次 setMeshes 重建数组
    _getBloomRenderMeshes(meshes, context) {
        if (!(context && context.bloom)) {
            return meshes;
        }
        let renderMeshes = null;
        for (let i = 0, len = meshes.length; i < len; i++) {
            const mesh = meshes[i];
            if (mesh && mesh.properties && mesh.properties.hlBloomMesh) {
                if (!renderMeshes) {
                    renderMeshes = [];
                }
                renderMeshes.push(mesh.properties.hlBloomMesh);
            }
            // 过滤已 dispose 的 mesh，避免其进入渲染
            if (renderMeshes && mesh && mesh.properties) {
                renderMeshes.push(mesh);
            }
        }
        return renderMeshes || meshes;
    }

    _setLayerUniforms(uniforms) {
        const altitude = this.layer.options['altitude'] || 0;
        const renderer = this.layer.getRenderer();
        uniforms.layerOpacity = renderer._getLayerOpacity();
        uniforms.minAltitude = altitude;
    }

    /**
     * 拾取专用的 mesh 过滤：只保留 geometry 关键 attribute（aPosition/elements）仍然在位的 mesh。
     * 渲染 pass 与 pick 共用同一个 scene，但 pick 在帧外（点击事件）执行，此时 scene 里可能
     * 残留正处于瓦片过渡/回收中的 mesh：其 geometry.data 的 typed array 已被 arrayPool 回收
     * （置为 undefined），而 mesh.isValid() 仅检查 isDisposed() 挡不住这种状态，交给 regl
     * batch 时就会抛 undefined[0]。
     */
    _getPickableMeshes() {
        const meshes = this.scene && this.scene.getMeshes() || [];
        const result = [];
        for (let i = 0; i < meshes.length; i++) {
            const mesh = meshes[i];
            if (!mesh || !mesh.isValid || !mesh.isValid()) {
                continue;
            }
            const geometry = mesh.geometry;
            const data = geometry && geometry.data;
            const position = data && (data.aPosition || data[geometry.desc && geometry.desc.positionAttribute || 'aPosition']);
            let ok = !!position && (ArrayBuffer.isView(position) ? position.length > 0 : true);
            if (ok && geometry.getDrawCount && !geometry.getDrawCount()) {
                ok = false;
            }
            if (ok) {
                result.push(mesh);
            }
        }
        return result;
    }

    getRenderFBO(context) {
        return context && context.renderTarget && context.renderTarget.fbo;
    }

    needPolygonOffset() {
        return false;
    }

    needRebuildOnGometryPropertiesChanged() {
        return true;
    }

    onFeatureChange() {

    }

    getPolygonOffset() {
        const layer = this.layer;
        return {
            factor: () => {
                // if (props.meshConfig.ssr) {
                //     return layer.getTotalPolygonOffset();
                // }
                const factor = layer.getPolygonOffset() + (this.polygonOffsetIndex || 0);
                return factor;
            },
            units: () => {
                // if (props.meshConfig.ssr) {
                //     return layer.getTotalPolygonOffset();
                // }
                const units = layer.getPolygonOffset() + (this.polygonOffsetIndex || 0);
                return units;
            }
        };
    }

    getBlendFunc() {
        return {
            src: () => {
                // src 设成 one 是因为 maptalks-designer#968
                // 另外设成one，options.opacity < 1时，直接绘制的透明度才和直接添加到map上一致
                return this.sceneConfig.blendSrc || 'one';
            },
            dst: () => {
                return this.sceneConfig.blendDst || 'one minus src alpha';
            }
        };
    }

    pick(x, y, tolerance = 3) {
        if (!this.layer.options['picking'] || this.sceneConfig.picking === false) {
            return null;
        }
        if (!this.pickingFBO || !this.picking) {
            return null;
        }
        const map = this.getMap();
        const uniforms = this.getUniformValues(map);
        this._setLayerUniforms(uniforms);
        // 拾取前过滤掉 geometry 数据不完整的 mesh（瓦片过渡/回收期可能出现 aPosition 已被
        // arrayPool 回收但 mesh 尚未从 scene 移除的瞬态），否则 picking render 会在 regl batch
        // 内抛 "Cannot read properties of undefined (reading '0')" 让整个 identify 失败。
        const sceneMeshes = this._getPickableMeshes();
        for (let i = 0; i < this.picking.length; i++) {
            const picking = this.picking[i];
            let renderError = null;
            try {
                picking.render(sceneMeshes, uniforms, true);
            } catch (e) {
                // 单个 painter 的拾取 pass 失败不应让整个 identify 崩溃：
                // 记录后跳过该 painter，继续尝试其它 painter。
                renderError = e;
                console.error('[VT pick] picking.render failed in painter', this.pluginIndex, this.sceneConfig && this.sceneConfig.type, e);
            }
            let picked = {};
            if (!renderError && picking.getRenderedMeshes().length) {
                // globe：用球面相机矩阵重建拾取点（与渲染 morph 的矩阵一致）
                const isGlobe = GlobeUtil && GlobeUtil.isGlobeRendering(map);
                picked = picking.pick(x, y, tolerance, uniforms, {
                    viewMatrix: isGlobe && map._globeViewMatrix ? map._globeViewMatrix : map.viewMatrix,
                    projMatrix: isGlobe && map._globeProjMatrix ? map._globeProjMatrix : map.projMatrix,
                    returnPoint: this.layer.options['pickingPoint'] && this.sceneConfig.pickingPoint !== false,
                    logDepthBufFC: 2.0 / (Math.log(map.cameraFar + 1.0) / Math.LN2)
                });
            }
            const { meshId, pickingId, point } = picked;
            const mesh = (meshId === 0 || meshId) && picking.getMeshAt(meshId);
            if (!mesh || !mesh.geometry) {
                //有可能mesh已经被回收，geometry不再存在
                continue;
            }
            let props = mesh.geometry.properties;
            if (!props.features) {
                //GLTFPhongPainter中，因为geometry是gltf数据，由全部的tile共享，features是存储在mesh上的
                props = mesh.properties;
            }
            if (point && point.length) {
                point[0] = Math.round(point[0] * 1E5) / 1E5;
                point[1] = Math.round(point[1] * 1E5) / 1E5;
                point[2] = Math.round(point[2] * 1E5) / 1E5;
            }
            const result = {
                data: this._convertProxyFeature(props && props.features && props.features[pickingId]),
                point,
                coordinate: picked.coordinate,
                plugin: this.pluginIndex,
            };
            if (!isNil(mesh.properties.nodeIndex)) {
                if (!result.data) {
                    result.data = {};
                }
                result.data.nodeIndex = mesh.properties.nodeIndex;
            }
            // const idMap = mesh.geometry.properties.feaPickingIdMap;
            // if (idMap) {
            //     result.featureId = idMap[pickingId];
            // }
            return result;
        }
        return null;
    }

    _convertProxyFeature(data) {
        const feature = data && data.feature;
        if (!feature || !feature.customProps) {
            return data;
        }
        const result = extend({}, data);
        result.feature = extend({}, data.feature);
        delete result.feature.customProps;
        result.feature.properties = extend({}, feature.properties, feature.properties[oldPropsKey], feature.properties[externalPropsKey]);
        delete result.feature.properties[externalPropsKey];
        delete result.feature.properties[oldPropsKey];
        delete result.feature.properties['$layer'];
        delete result.feature.properties['$type'];
        return result;
    }

    updateSceneConfig(/* config */) {
    }

    updateDataConfig(dataConfig) {
        extend(this.dataConfig, dataConfig);
        return true;
    }

    deleteMesh(meshes, keepGeometry) {
        if (!meshes) {
            return;
        }
        this._meshesDirty = true;
        this.scene.removeMesh(meshes);
        if (Array.isArray(meshes)) {
            for (let i = 0; i < meshes.length; i++) {
                if (!meshes[i].isValid()) {
                    continue;
                }
                const geometry = meshes[i].geometry;
                if (!keepGeometry && geometry) {
                    geometry.dispose();
                }
                if (meshes[i].material) {
                    meshes[i].material.dispose();
                }
                HighlightUtil.deleteHighlightBloomMesh(meshes[i]);
                meshes[i].dispose();
            }
        } else {
            if (!meshes.isValid()) {
                return;
            }
            if (!keepGeometry && meshes.geometry) {
                meshes.geometry.dispose();
            }
            if (meshes.material) {
                meshes.material.dispose();
            }
            HighlightUtil.deleteHighlightBloomMesh(meshes);
            meshes.dispose();
        }
    }

    // 仅将 mesh 从 scene 中移除（保留 mesh/geometry 缓存，tile 重新进入视口时可复用）
    removeMeshFromScene(meshes) {
        if (!meshes) {
            return;
        }
        this.scene.removeMesh(meshes);
    }

    startFrame(context, keepMeshes) {
        if (!this._inited) {
            this.init(context);
            this._inited = true;
        }
        if (this._currentTimestamp !== context.timestamp) {
            this._redraw = false;
            this._needRetire = false;
            this._drawCount = 0;
        }
        if (this._meshesDirty === undefined) {
            this._meshesDirty = true;
        }
        if (!keepMeshes) {
            this.scene.clear();
        }
    }

    resize(/*width, height*/) { }

    delete(/* context */) {
        this.scene.clear();
        if (this.shader) {
            this.shader.dispose();
        }
        if (this.picking) {
            for (let i = 0; i < this.picking.length; i++) {
                this.picking[i].dispose();
            }
            delete this.picking;
        }
        if (this._outlineShaders) {
            for (let i = 0; i < this._outlineShaders.length; i++) {
                this._outlineShaders[i].dispose();
            }
            delete this._outlineShaders;
        }
        delete this._terrainAltitudeCache;
        this.logoutTextureCache();
    }

    updateSymbol(symbolDef, all) {
        // maptalks-studio#2442, needRetire要提前计算，否则symbol更新后，可能出现错误
        // const needRetire = this.supportRenderMode('taa');
        const needRetire = false;
        if (!Array.isArray(symbolDef)) {
            symbolDef = [symbolDef];
            all = [all];
        }
        let needRefresh = false;
        for (let i = 0; i < symbolDef.length; i++) {
            if (symbolDef[i]) {
                const refresh = this._updateChildSymbol(i, symbolDef[i], all[i]);
                if (refresh) {
                    needRefresh = refresh;
                }
            }
        }

        // 【渲染提速】symbol 变化使 isVisible 按帧缓存失效
        this._symbolVersion = (this._symbolVersion || 0) + 1;
        delete this._fnTypeConfigs;
        this.setToRedraw(needRetire);
        return needRefresh;
    }

    _isNeedRefreshStyle(oldSymbolDef, newSymbolDef) {
        for (const p in newSymbolDef) {
            if (hasOwn(newSymbolDef, p)) {
                // 当新的symbol中是fn-type类型属性，且没有缓存features而且property不一致时，就刷新
                if (StyleUtil.isFnTypeSymbol(newSymbolDef[p]) && !this.layer.options['features'] && (!oldSymbolDef[p] || oldSymbolDef[p].property !== newSymbolDef[p].property)) {
                    return true;
                }
                if (SYMBOLS_NEED_REBUILD_IN_VT[p] && !deepEuqal(newSymbolDef[p], oldSymbolDef[p])) {
                    return true;
                }
            }
        }
        return false;
    }

    _updateChildSymbol(i, symbolDef, all) {
        if (!this._symbol) {
            return false;
        }
        const refresh = this._isNeedRefreshStyle(this.symbolDef[i] || {}, all);
        if (this._invisibleWhenCreated[i] && all.visible !== false) {
            this._invisibleWhenCreated[i] = false;
            return true;
        }
        this.symbolDef[i] = StyleUtil.convertExpressionInSymbol(copyJSON(all));
        const symbol = this._symbol[i];
        for (const p in symbol) {
            delete symbol[p];
        }
        const map = this.getMap();
        const params = [];
        // extend(this._symbol, this.symbolDef);
        const loadedSymbol = FuncTypeUtil.loadSymbolFnTypes(this.symbolDef[i], () => {
            const cache = maptalks.MapStateCache[map.id];
            const zoom = cache ? cache.zoom : map.getZoom();
            params[0] = zoom;
            return params;
        });
        for (const p in loadedSymbol) {
            const d = Object.getOwnPropertyDescriptor(loadedSymbol, p);
            if (d.get) {
                Object.defineProperty(symbol, p, {
                    get: d.get,
                    set: d.set,
                    configurable: true,
                    enumerable: true
                });
            } else {
                symbol[p] = loadedSymbol[p];
            }
        }
        if (isFunctionDefinition(all.visible)) {
            this._visibleFn[i] = interpolated(all.visible);
        }
        // if (isFunctionDefinition(this.symbolDef.visible)) {
        //     this._visibleFn = interpolated(this.symbolDef.visible);
        // } else {
        //     delete this._visibleFn;
        // }
        return refresh;
    }

    getSymbolDef(symbolIndex) {
        return this.symbolDef[symbolIndex.index];
    }

    getSymbols() {
        return this._symbol;
    }

    getSymbol(symbolIndex) {
        const index = symbolIndex.index;
        return this._symbol[index];
    }

    _compileSymbols() {
        const map = this.getMap();
        const params = [];
        const fn = () => {
            const cache = maptalks.MapStateCache[map.id];
            const zoom = cache ? cache.zoom : map.getZoom();
            params[0] = zoom;
            return params;
        };
        this._symbol = [];
        this._visibleFn = [];
        for (let i = 0; i < this.symbolDef.length; i++) {
            this._symbol[i] = FuncTypeUtil.loadSymbolFnTypes(extend({}, this.symbolDef[i]), fn);
            if (this.symbolDef[i] && isFunctionDefinition(this.symbolDef[i].visible)) {
                this._visibleFn[i] = interpolated(this.symbolDef[i].visible);
            }
        }
    }

    getFnTypeConfig(symbolIndex) {
        if (!this._fnTypeConfigs) {
            this._fnTypeConfigs = [];
        }
        const index = symbolIndex.index;
        if (!this._fnTypeConfigs[index]) {
            const symbolDef = this.getSymbolDef(symbolIndex);
            const map = this.getMap();
            this._fnTypeConfigs[index] = this.createFnTypeConfig(map, symbolDef);
        }
        return this._fnTypeConfigs[index];
    }

    _deleteFnTypeConfigs() {
        delete this._fnTypeConfigs;
    }

    loginTextureCache() {
        const keyName = (TEX_CACHE_KEY + '').trim();
        const map = this.getMap();
        if (!map[keyName]) {
            map[keyName] = {
                count: 0
            };
        }
        map[keyName].count++;
    }

    logoutTextureCache() {
        const keyName = (TEX_CACHE_KEY + '').trim();
        const map = this.getMap();
        const myTextures = this._myTextures;
        if (myTextures) {
            for (const url in myTextures) {
                if (hasOwn(myTextures, url)) {
                    if (map[keyName][url]) {
                        map[keyName][url].count--;
                        if (map[keyName][url].count <= 0) {
                            delete map[keyName][url];
                        }
                    }
                }
            }
        }
        map[keyName].count--;
        if (map[keyName].count <= 0) {
            map[keyName] = {};
        }
    }

    getCachedTexture(url) {
        const keyName = (TEX_CACHE_KEY + '').trim();
        const cached = this.getMap()[keyName][url];
        return cached ? cached.data : null;
    }

    addCachedTexture(url, data) {
        const keyName = (TEX_CACHE_KEY + '').trim();
        const map = this.getMap();
        let cached = map[keyName][url];
        if (!cached) {
            cached = map[keyName][url] = {
                data,
                count: 0
            };
        } else {
            cached.data = data;
        }
        if (!this._myTextures) {
            this._myTextures = {};
        }
        if (!cached.data.then && !this._myTextures[url]) {
            //不是promise时才计数，painter内部不管引用多少次，计数器只+1
            cached.count++;
            this._myTextures[url] = 1;
        }
    }

    disposeCachedTexture(texture) {
        let url;
        if (typeof texture === 'string') {
            url = texture;
        } else {
            url = texture.url;
        }
        if (!this._myTextures || !this._myTextures[url]) {
            return;
        }
        const keyName = (TEX_CACHE_KEY + '').trim();
        //删除texture时，同时回收cache上的纹理，尽量保证不出现内存泄漏
        //最常见场景： 更新material时，回收原有的texture
        delete this._myTextures[url];
        const map = this.getMap();
        if (map[keyName][url]) {
            map[keyName][url].count--;
            if (map[keyName][url].count <= 0) {
                delete map[keyName][url];
            }
        }
    }

    shouldDeleteMeshOnUpdateSymbol() {
        return false;
    }

    isEnableTileStencil() {
        return true;
    }

    isUniqueStencilRefPerTile() {
        return this.isOnly2D();
    }

    supportRenderMode(mode) {
        return mode === 'taa' || mode === 'fxaa';
    }

    // _stencil(quadStencil) {
    //     const meshes = this.scene.getMeshes();
    //     if (!meshes.length) {
    //         return;
    //     }
    //     const stencils = meshes.map(mesh => {
    //         return {
    //             transform: mesh.localTransform,
    //             level: mesh.properties.level,
    //             mesh
    //         };
    //     }).sort(this._compareStencil);
    //     const projViewMatrix = this.getMap().projViewMatrix;
    //     this._stencilHelper.start(quadStencil);
    //     const painted = {};
    //     for (let i = 0; i < stencils.length; i++) {
    //         const mesh = stencils[i].mesh;
    //         let id = painted[mesh.properties.tile.id];
    //         if (id === undefined) {
    //             mat4.multiply(MAT, projViewMatrix, stencils[i].transform);
    //             id = this._stencilHelper.write(quadStencil, MAT);
    //             painted[mesh.properties.tile.id] = id;
    //         }
    //         // stencil ref value
    //         mesh.setUniform('ref', id);
    //     }
    //     this._stencilHelper.end(quadStencil);
    //     //TODO 因为stencilHelper会改变 gl.ARRAY_BUFFER 和 vertexAttribPointer 的值，需要重刷regl状态
    //     //记录 array_buffer 和 vertexAttribPointer 后， 能省略掉 _refresh
    //     this.regl._refresh();
    // }

    // _compareStencil(a, b) {
    //     return b.level - a.level;
    // }

    outline(fbo, featureIds) {
        const painted = {};
        for (let i = 0; i < featureIds.length; i++) {
            if (isNil(featureIds[i]) || painted[featureIds[i]]) {
                continue;
            }
            this._outlineOne(fbo, featureIds[i]);
            painted[featureIds[i]] = 1;
        }
    }

    _outlineOne(fbo, featureId) {
        if (!this.picking) {
            return;
        }
        if (!this._outlineScene) {
            this._outlineScene = new reshader.Scene();
        }
        if (!this._outlineShaders) {
            this._initOutlineShaders();
            // this._outlineShader.filter = this.level0Filter;
            if (!this._outlineShaders) {
                console.warn(`Plugin at ${this.pluginIndex} doesn't support outline.`);
                return;
            }
        }
        const uniforms = this.getUniformValues(this.getMap(), this._renderContext);
        this._setLayerUniforms(uniforms);

        const meshes = this._findMeshesHasFeaId(featureId);
        if (!meshes.length) {
            return;
        }
        for (let i = 0; i < meshes.length; i++) {
            const pickingMap = meshes[i].geometry.properties.feaIdPickingMap;
            if (pickingMap) {
                const pickingIds = pickingMap[featureId];
                if (pickingIds) {
                    const painted = {};
                    this._outlineScene.setMeshes(meshes[i]);
                    for (let ii = 0; ii < pickingIds.length; ii++) {
                        const pickingId = pickingIds[ii];
                        if (painted[pickingId]) {
                            continue;
                        }
                        painted[pickingId] = 1;
                        uniforms.highlightPickingId = pickingId;
                        for (let j = 0; j < this._outlineShaders.length; j++) {
                            this.renderer.render(this._outlineShaders[j], uniforms, this._outlineScene, fbo);
                        }
                    }

                }
            }
        }
    }

    _findMeshesHasFeaId(feaId) {
        const meshes = [];
        const allMeshes = this.scene.getMeshes();
        for (let i = 0; i < allMeshes.length; i++) {
            const mesh = allMeshes[i];
            const idMap = mesh.geometry.properties.feaIdPickingMap;
            if (idMap && idMap[feaId] !== undefined) {
                meshes.push(mesh);
            }
        }
        return meshes;
    }

    outlineAll(fbo) {
        if (!this.picking) {
            return;
        }
        if (!this._outlineShaders) {
            this._initOutlineShaders();
            if (!this._outlineShaders) {
                console.warn(`Plugin at ${this.pluginIndex} doesn't support outline.`);
                return;
            }
        }
        const uniforms = this.getUniformValues(this.getMap(), this._renderContext);
        this._setLayerUniforms(uniforms);
        uniforms.highlightPickingId = -1;
        for (let j = 0; j < this._outlineShaders.length; j++) {
            this.renderer.render(this._outlineShaders[j], uniforms, this.scene, fbo);
        }
    }

    _initOutlineShaders() {

        if (!this.picking) {
            return;
        }
        const canvas = this.layer.getRenderer().canvas;
        this._outlineShaders = [];
        for (let i = 0; i < this.picking.length; i++) {
            const pickingVert = this.picking[i].getPickingVert();
            const wgslPickingVert = this.picking[i].getPickingWGSLVert();
            const defines = {
                'PICKING_MODE': 1,
                'ENABLE_PICKING': 1,
                'HAS_PICKING_ID': 1
            };
            const uniforms = this.picking[i].getUniformDeclares().slice(0);
            if (uniforms['uPickingId'] !== undefined) {
                defines['HAS_PICKING_ID'] = 2;
            }
            this._outlineShaders[i] = new reshader.MeshShader({
                vert: pickingVert,
                frag: outlineFrag,
                wgslVert: wgslPickingVert,
                wgslFrag: getWGSLSource('vt_outline_frag'),
                uniforms,
                defines,
                extraCommandProps: {
                    viewport: {
                        x: 0,
                        y: 0,
                        width: () => {
                            return canvas.width;
                        },
                        height: () => {
                            return canvas.height;
                        }
                    },
                    depth: {
                        enable: true,
                        mask: false,
                        func: 'always'
                    },
                    blend: {
                        enable: true,
                        func: {
                            src: 'src alpha',
                            dst: 'one minus src alpha'
                        },
                        equation: 'add'
                    }
                }
            });
            this._outlineShaders[i].filter = this.picking[i].filter;
        }

    }

    hasIBL() {
        const lightManager = this.getMap().getLightManager();
        const resource = lightManager && lightManager.getAmbientResource();
        return !!resource;
    }

    updateIBLDefines(shader) {
        const shaderDefines = shader.shaderDefines;
        let updated = false;
        if (this.hasIBL()) {
            if (!shaderDefines[['HAS_IBL_LIGHTING']]) {
                shaderDefines['HAS_IBL_LIGHTING'] = 1;
                updated = true;
            }
        } else if (shaderDefines[['HAS_IBL_LIGHTING']]) {
            delete shaderDefines['HAS_IBL_LIGHTING'];
            updated = true;
        }
        if (updated) {
            shader.shaderDefines = shaderDefines;
        }
    }

    getIBLRes() {
        const canvas = this.layer.getRenderer().canvas;
        return getIBLResOnCanvas(canvas);
    }

    createIBLTextures() {
        const canvas = this.layer.getRenderer().canvas;
        loginIBLResOnCanvas(canvas, this.regl, this.getMap());
        this.setToRedraw(true);
        this.layer.fire('iblupdated');
    }

    disposeIBLTextures() {
        const canvas = this.layer.getRenderer().canvas;
        logoutIBLResOnCanvas(canvas, this.getMap());
    }

    // 在createFnTypeConfig方法中，有时fnTypeConfig中计算的值仍然是fn-type，(例如Vector3DLayer的数据symbol属性是fn type时)
    // 缓存生成的函数对象，并计算出真正的值并返回
    evaluateInFnTypeConfig(v, geometry, map, properties, isPiecewiseConstant) {
        let fnCaches = this._fnCaches;
        if (!fnCaches) {
            fnCaches = this._fnCaches = {};
        }
        const key = hashCode(JSON.stringify(v));
        let fn = fnCaches[key];
        if (!fn) {
            fn = fnCaches[key] = isPiecewiseConstant ? piecewiseConstant(v) : interpolated(v);
        }
        const cache = maptalks.MapStateCache[map.id];
        const zoom = cache ? cache.zoom : map.getZoom();
        return fn(zoom, properties);
    }

    highlight(highlights) {
        this._highlighted = highlights;
        // 【§19-B2】记录"本 painter 曾进入高亮态"：paint() 每帧无条件调用
        // _highlightMesh，未高亮过的 mesh 既无需清理状态也无需构建
        // pickingIdIndiceMap，首帧全量懒建会把省下的 clone 成本搬回主线程。
        this._hasHighlightState = true;
        this._highlightTimestamp = this.layer.getRenderer().getFrameTimestamp();
        this.setToRedraw(true);
    }

    cancelAllHighlight() {
        this._highlighted = null;
        this._highlightTimestamp = this.layer.getRenderer().getFrameTimestamp();
        this.setToRedraw(true);
    }

    _prepareFeatureIds(geometry, glData) {
        const { featureIds } = glData;
        geometry.properties.aFeaIds = featureIds;
        // 【§19-B2】pickingIdIndiceMap 不再由 worker 生成并回传（原 Map + Σindices
        // 个元素的结构化克隆是 receive 的主要成本之一）。这里只存 aPickingId 与
        // indices 的引用——两者本就被 tile 缓存的 slot data 持有，无额外内存；
        // 首次 highlight 时在 _highlightMesh 现场构建并缓存。
        geometry.properties.aPickingIdRef = glData.data ? glData.data.aPickingId : null;
        geometry.properties.vtIndices = glData.indices;
    }

    _highlightMesh(mesh) {
        // ignore halo text meshes, maptalks/issues#562
        if (mesh && mesh.properties && mesh.properties.isHalo) {
            return;
        }
        // 【§19-B2】从未请求过高亮 → 无需清理、无需构建索引（HighlightUtil
        // 在 highlighted=null 且无历史 timestamp 时本就是纯 no-op）。
        // highlight()/cancelAllHighlight() 会把 _hasHighlightState 置真，
        // 之后每帧照常走清理与应用路径。
        if (!this._hasHighlightState) {
            return;
        }
        const properties = mesh instanceof reshader.InstancedMesh ? mesh.properties : mesh.geometry.properties;
        if (!properties) {
            return;
        }
        let { pickingIdIndiceMap } = properties;
        if (pickingIdIndiceMap === undefined) {
            // 【§19-B2】懒建：首次 highlight 时从 aPickingId + indices 现场生成，
            // 构建后缓存并释放引用；aPickingIdRef/vtIndices 为空（无 feature 绑定
            // 数据的 mesh）时缓存 null，与旧行为一致——不支持高亮。
            const { aPickingIdRef, vtIndices } = properties;
            pickingIdIndiceMap = aPickingIdRef && vtIndices ? generatePickingIndiceIndex(aPickingIdRef, vtIndices) : null;
            properties.pickingIdIndiceMap = pickingIdIndiceMap;
            properties.aPickingIdRef = null;
            properties.vtIndices = null;
        }
        // 无 pickingIdIndiceMap 的 mesh（如无 feature 绑定数据的 mesh）不支持高亮
        if (!pickingIdIndiceMap) {
            return;
        }
        // 高亮数据未发生变化时跳过，避免每帧转换 highlights 的开销
        // highlightMesh 内部会将 _highlightTimestamp 写入 mesh.properties.highlightTimestamp
        if (mesh.properties.highlightTimestamp === this._highlightTimestamp) {
            return;
        }
        const highlights = this._highlighted ? convertHighlights(mesh, this.layer, this._highlighted) : null;
        HighlightUtil.highlightMesh(this.regl, mesh, highlights, this._highlightTimestamp, pickingIdIndiceMap);
    }

    _updateTerrainAltitude(geometry, geoData, geoProperties, positionSize, context) {
        let aAnchor = geoProperties.aAnchor;
        if (!aAnchor) {
            const { aPosition } = geoData;
            aAnchor = geoProperties.aAnchor = aPosition.slice(0);
        }
        let aTerrainAltitude = geoProperties.aTerrainAltitude;
        if (!aTerrainAltitude) {
            aTerrainAltitude = geoProperties.aTerrainAltitude = new Float32Array(aAnchor.length / positionSize);
            aTerrainAltitude.fill(INVALID_ALTITUDE);
        }
        this._fillTerrainAltitude(aTerrainAltitude, aAnchor, context.tileInfo, 0, aTerrainAltitude.length - 1);

        if (!geoData.aTerrainAltitude) {
            geoData.aTerrainAltitude = aTerrainAltitude;
        } else if (aTerrainAltitude.dirty) {
            this._updateATerrainAltitude(geometry, aTerrainAltitude);
        }
        aTerrainAltitude.dirty = false;
    }

    _updateATerrainAltitude(geometry, aTerrainAltitude) {
        if (!geometry) {
            return;
        }
        // GLTFMixin 的 geometry 就没有updateData
        if (geometry.updateData) {
            geometry.updateData('aTerrainAltitude', aTerrainAltitude);
        }

    }

    _fillTerrainAltitude(aTerrainAltitude, aPosition, tile, start, end) {
        const { res, extent, extent2d, id } = tile;
        const pluginIndex = this.pluginIndex;
        const cacheId = id + '-' + pluginIndex;
        if (!tile.completeTerrainQuery) {
            tile.completeTerrainQuery = [];
        }
        if (tile.completeTerrainQuery[pluginIndex]) {
            return;
        }
        if (!tile.completeTerrainQuery[pluginIndex] && this._terrainAltitudeCache && this._terrainAltitudeCache.has(cacheId)) {
            const cachedAltitude = this._terrainAltitudeCache.getAndRemove(cacheId);
            this._terrainAltitudeCache.add(cacheId, cachedAltitude);
            aTerrainAltitude.set(cachedAltitude.altitudeData);
            tile.terrainTileInfos = cachedAltitude.terrainTileInfos;
            aTerrainAltitude.dirty = true;
            tile.completeTerrainQuery[pluginIndex] = true;
            return;
        }
        const layer = this.layer;
        const map = layer.getMap();
        const renderer = layer.getRenderer();

        const terrainHelper = renderer && renderer.getTerrainHelper();

        let terrainTileInfos = tile.terrainTileInfos;
        if (!terrainTileInfos) {
            terrainTileInfos = tile.terrainTileInfos = this.layer.queryTerrainTiles(tile);
        }
        if (!tile.terrainQueryStatus) {
            tile.terrainQueryStatus = [];
        }
        let terrainChanged = false;
        let queryStatus = [];
        // 查询地形瓦片是否有新的加载，如果没有则无需查询
        for (let i = 0; i < tile.terrainTileInfos.length; i++) {
            queryStatus[i] = (+terrainHelper.isTerrainTileLoaded(tile.terrainTileInfos[i].id));
            if (queryStatus[i] && tile.terrainQueryStatus[pluginIndex] && !tile.terrainQueryStatus[pluginIndex][i]) {
                terrainChanged = true;
                break;
            }
        }
        if (!terrainChanged && tile.terrainQueryStatus[pluginIndex]) {
            return;
        }

        const layerClazz = layer.constructor;
        if (map.isInteracting()) {
            // 地图交互时，如果留给altitudeQuery的时间片用完，则不再继续
            const timestamp = renderer.getFrameTimestamp();

            if (layerClazz.altitudeQueryFrameTimestamp !== timestamp) {
                layerClazz.altitudeQueryFrameTimestamp = timestamp;
                layerClazz.altitudeQueryFrameTime = 0;
            }
            const timeLimit = layer.options['altitudeQueryTimeLimitPerFrame'];
            if (layerClazz.altitudeQueryFrameTime > timeLimit) {
                return;
            }
        }

        const startTime = performance.now();

        tile.terrainQueryStatus[pluginIndex] = queryStatus;

        const { xmin, ymax } = extent2d;
        const tilePoint = TILEPOINT.set(xmin, ymax);
        const tileScale = this.layer.getTileSize().width / tile.extent;
        const positionSize = aPosition.length / aTerrainAltitude.length;
        let queryResult = aTerrainAltitude.queryResult;
        if (!queryResult) {
            queryResult = aTerrainAltitude.queryResult = new Map();
        }
        let complete = true;
        for (let i = start; i <= end; i++) {
            let x = aPosition[i * positionSize];
            if (x < 0) {
                x = 0;
            } else if (x > extent) {
                x = extent;
            }
            let y = aPosition[i * positionSize + 1];
            if (y < 0) {
                y = 0;
            } else if (y > extent) {
                y = extent;
            }
            const index = x + y * extent;
            let altitude = queryResult.get(index);
            if (altitude || altitude === 0) {
                if (aTerrainAltitude[i] !== altitude) {
                    aTerrainAltitude[i] = altitude;
                    aTerrainAltitude.dirty = true;
                }
                continue;
            }
            let terrainTile;
            for (let j = 0; j < terrainTileInfos.length; j++) {
                if (inTerrainTile(terrainTileInfos[j], xmin + tileScale * x, ymax - tileScale * y, res)) {
                    terrainTile = terrainTileInfos[j];
                    break;
                }
            }
            let result;
            if (terrainTile && (terrainHelper.getRenderer().isTileCached(terrainTile.id) || aTerrainAltitude[i] === INVALID_ALTITUDE)) {
                ANCHOR_POINT.set(x, y);
                result = this.layer.queryTilePointTerrain(ANCHOR_POINT, terrainTile, tilePoint, extent, res);
            }
            altitude = aTerrainAltitude[i];
            if (result) {
                altitude = result[0] === null ? INVALID_ALTITUDE : result[0];
                ALTITUDE32[0] = altitude;
                altitude = ALTITUDE32[0];
            }
            if (aTerrainAltitude[i] !== altitude) {
                aTerrainAltitude[i] = altitude;
                aTerrainAltitude.dirty = true;
            }
            if (result && result[1]) {
                queryResult.set(index, altitude);
            } else {
                complete = false;
            }
        }
        layerClazz.altitudeQueryFrameTime = (layerClazz.altitudeQueryFrameTime || 0) + (performance.now() - startTime);
        tile.completeTerrainQuery[pluginIndex] = complete;
        if (complete) {
            if (!this._terrainAltitudeCache) {
                this._terrainAltitudeCache = new maptalks.LRUCache(this.layer.options['maxCacheSize'] * 4);
            }
            this._terrainAltitudeCache.add(cacheId, { altitudeData: aTerrainAltitude, terrainTileInfos });
        }
    }

    shouldDrawParentTile() {
        return true;
    }

    appendWGSLPositionType(mesh, defines) {
        const positionAttr = mesh.geometry.desc.positionAttribute;
        const posData = mesh.geometry.data[positionAttr];
        if (!posData || !posData.array) {
            // geometry.data[positionAttr] may be undefined after _prepareData
            // restructures data form, or after dispose. Default to float32.
            defines['POSITION_TYPE_2'] = 'vec2f';
            defines['POSITION_TYPE_3'] = 'vec3f';
            return;
        }
        const isFloat32 = posData.array instanceof Float32Array;
        defines['POSITION_TYPE_2'] = isFloat32 ? 'vec2f' : 'vec2i';
        defines['POSITION_TYPE_3'] = isFloat32 ? 'vec3f' : 'vec4i';
        if (!isFloat32) {
            // for shadow mapping vert wgsl
            defines['POSITION_IS_INT'] = 1;
        }
    }
}

export default Painter;

function sortByCommandKey(a, b) {
    const k1 = a && a.getCommandKey(this.regl) || '';
    const k2 = b && b.getCommandKey(this.regl) || '';
    return k1.localeCompare(k2);
}


function sortByLevel(m0, m1) {
    // 防御：tile 被 LRU 淘汰或数据刷新时 mesh 可能已 dispose（properties 被置 null），
    // 排序比较时跳过，避免访问 null 崩溃
    if (!m0 || !m0.properties || !m1 || !m1.properties) {
        return 0;
    }
    return m0.properties.level - m1.properties.level;
}

function hashCode(s) {
    let hash = 0;
    const strlen = s && s.length || 0;
    if (!strlen) {
        return hash;
    }
    let c;
    for (let i = 0; i < strlen; i++) {
        c = s.codePointAt(i);
        hash = ((hash << 5) - hash) + c;
        hash = hash & hash; // Convert to 32bit integer
    }
    return hash;
}

// 用户输入的highlights的转换函数
// * 如果highlight输入的是id，转化成pickingId
// * 如果highlight输入的是filter函数，则转换成过滤后数据的pickingId
// 转换后gl中的highlightMesh方法只需要考虑id相关逻辑
function convertHighlights(mesh, layer, inputHighlights) {
    const properties = mesh instanceof reshader.InstancedMesh ? mesh.properties : mesh.geometry.properties;
    if (!properties) {
        return new Map();
    }
    const { aPickingId, feaIdPickingMap, features } = properties;
    const highlights = new Map();
    const names = inputHighlights.keys();
    for (const name of names) {
        const highlight = inputHighlights.get(name);
        if (!highlight) {
            continue;
        }
        if (!isNil(highlight.id)) {
            // 无 feaIdPickingMap 的 mesh（如 feature id 非数字类型时）无法进行 id → pickingId 的映射转换
            if (!feaIdPickingMap) {
                continue;
            }
            const pickingIds = feaIdPickingMap[highlight.id];
            if (!pickingIds || !pickingIds.length) {
                continue;
            }
            for (let i = 0; i < pickingIds.length; i++) {
                highlights.set(pickingIds[i], highlight);
            }
        } else if (highlight.filter && aPickingId && features) {
            // features 可能因瓦片 dispose（GC 优化）被置空，此时该 mesh 无法做 filter 高亮，直接跳过
            let current = null;
            for (let i = 0; i < aPickingId.length; i++) {
                if (aPickingId[i] !== current) {
                    current = aPickingId[i];
                }
                const feature = features[current];
                if (highlight.filter(feature && feature.feature, layer)) {
                    highlights.set(current, highlight);
                }
            }
        }
    }
    return highlights;
}
