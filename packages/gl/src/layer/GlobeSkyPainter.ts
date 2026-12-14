import { pbr } from '../reshader';
import * as reshader from '../reshader';
import { mat3, mat4 } from 'gl-matrix';
import { normalizeColor, isNumber } from './util/util.js';

const { createIBLTextures, disposeIBLTextures } = pbr.PBRUtils;

const DEFAULT_SKY = {
    'sky-color': '#88c6fc',
    'horizon-color': '#ffffff',
    'fog-color': '#ffffff',
    'sky-horizon-blend': 0.8,
    'horizon-fog-blend': 0.8,
    'fog-ground-blend': 0.5,
    'atmosphere-blend': 0.8,
    // 星空强度：shader 剖面为 pow(smoothstep, 2) 锐化，
    // 取 2 让大星核心经 clamp 饱和到纯白；允许 >1，<1 则线性调暗。
    'star-intensity': 2.0
};

const SKY_COLOR: number[] = [0, 0, 0];
const HORIZON_COLOR: number[] = [0, 0, 0];
const FOG_COLOR: number[] = [0, 0, 0];
const RESOLUTION: number[] = [1, 1];
const ROT_VIEW = mat4.identity([] as any);
const INV_PROJ = mat4.identity([] as any);
const SKYBOX_ROT = mat3.identity([] as any);
const EMPTY_HSV = [0, 0, 0];
const HSV: number[] = [];

/**
 * 解析 sky 属性值。支持 number 或 ["interpolate", ["linear"], ["zoom"], ...] 表达式，
 * 这里实现 zoom 驱动的线性插值。
 */
function resolveSkyValue(value: unknown, zoom: number, fallback: number): number {
    if (isNumber(value)) {
        return value as number;
    }
    if (Array.isArray(value) && (value as unknown[])[0] === 'interpolate') {
        // interpolate 表达式的 stop 段为 [zoom, value, zoom, value, ...] 的 number 序列
        const stops = (value as unknown[]).slice(3) as number[];
        if (stops.length >= 2 && isNumber(stops[0])) {
            if (zoom <= stops[0]) {
                return stops[1];
            }
            for (let i = 0; i + 3 < stops.length; i += 2) {
                const z0 = stops[i], v0 = stops[i + 1];
                const z1 = stops[i + 2], v1 = stops[i + 3];
                if (zoom <= z1) {
                    const t = z1 === z0 ? 1 : (zoom - z0) / (z1 - z0);
                    return v0 + (v1 - v0) * t;
                }
            }
            return stops[stops.length - 1];
        }
    }
    return fallback;
}

/**
 * globe 投影下的天空绘制器。
 *
 * 背景来源（优先级从高到低）：
 *  1. maptalks 天空盒：map 配置了 lights.ambient.resource（六面图）时，按视线方向采样 cubemap，
 *     并沿用 EnvironmentPainter 的 exposure / hsv / orientation 语义——
 *     平面下由 EnvironmentPainter 绘制的同一套天空盒，在 globe 下无缝延续。
 *  2. sceneConfig.sky（程序化天空配置）：无天空盒时的程序化天空（天空/地平线/雾 渐变）。
 *  3. 两者都没有：球外区域透出页面背景（原有行为）。
 *
 * 无论哪种来源，都会叠加大气辉光（atmosphere-blend）与星空（star-intensity）。
 * 只在 globe 渲染时绘制；mercator 下不生效。
 */
class GlobeSkyPainter {
    //@internal
    _regl: any;
    renderer: reshader.Renderer;
    //@internal
    _layer: any;
    //@internal
    _shader: reshader.GlobeSkyShader | null;
    //@internal
    _config: Record<string, unknown> | null;
    //@internal
    _skyboxMode: boolean;
    //@internal
    _iblTexes: Record<string, any> | null;
    //@internal
    _start: number;
    //@internal
    _resource: any | null;

    constructor(regl: any, layer: any) {
        this._regl = regl;
        this._layer = layer;
        this.renderer = new reshader.Renderer(regl);
        this._shader = new reshader.GlobeSkyShader();
        this._config = this._readConfig();
        this._skyboxMode = false;
        this._iblTexes = null;
        this._start = Date.now();
        this._resource = null;
    }

    getMap() {
        return this._layer && this._layer.getMap();
    }

    _readConfig() {
        const sceneConfig = this._layer._getSceneConfig() || {};
        const sky = sceneConfig.sky;
        if (!sky || sky.enable === false) {
            return null;
        }
        return sky;
    }

    /**
     * 是否配置了 maptalks 天空盒（lights.ambient.resource）
     */
    _hasSkyboxResource(map: any): boolean {
        const lightManager = map && map.getLightManager && map.getLightManager();
        const resource = lightManager && lightManager.getAmbientResource();
        return !!resource;
    }

    update() {
        this._config = this._readConfig();
        const map = this.getMap();
        // 天空盒资源变化时释放旧的 IBL 纹理（与 EnvironmentPainter.update 同口径）
        const lightManager = map && map.getLightManager && map.getLightManager();
        const resource = lightManager && lightManager.getAmbientResource();
        if (resource !== this._resource && this._iblTexes) {
            disposeIBLTextures(this._iblTexes);
            this._iblTexes = null;
        }
        this._resource = resource;
    }

    /**
     * 是否应绘制天空：有天空盒，或配置了 sceneConfig.sky
     */
    isEnable() {
        if (this._config) {
            return true;
        }
        const map = this.getMap();
        return this._hasSkyboxResource(map);
    }

    paint(context: any) {
        if (!this.isEnable()) {
            return;
        }
        const map = this.getMap();
        if (!map || !(map._globeTransition > 0) || !map._globeTransitionAtZoom || map._globeTransitionAtZoom() <= 0) {
            return;
        }
        const skybox = this._hasSkyboxResource(map);
        // 切换 define 需要重新编译 shader，仅在模式变化时触发
        const shader = this._shader as reshader.GlobeSkyShader;
        if (skybox !== this._skyboxMode) {
            this._skyboxMode = skybox;
            shader.setDefines(skybox ? { 'HAS_SKYBOX': 1 } : {});
        }
        const uniforms = this._getUniformValues(map, skybox);
        const fbo = context && context.renderTarget && context.renderTarget.fbo;
        this.renderer.render(shader, uniforms, null, fbo);
    }

    _getUniformValues(map: any, skybox: boolean) {
        const cfg = (this._config || {}) as Record<string, unknown>;
        const zoom = map.getZoom();
        const get = (key: string, fallback: unknown): unknown => cfg[key] === undefined ? fallback : cfg[key];

        normalizeColor(HORIZON_COLOR, get('horizon-color', DEFAULT_SKY['horizon-color']));
        normalizeColor(SKY_COLOR, get('sky-color', DEFAULT_SKY['sky-color']));
        normalizeColor(FOG_COLOR, get('fog-color', DEFAULT_SKY['fog-color']));

        const canvas = this._layer.getRenderer().canvas;
        RESOLUTION[0] = canvas ? canvas.width : 1;
        RESOLUTION[1] = canvas ? canvas.height : 1;

        // 相机位置（单位球空间）与视线旋转：
        //   _globeViewMatrixNoScale 的旋转部分 R 把「单位球空间方向」转到「相机空间」；
        // 片元里需要逆过程（相机 → 单位球），纯旋转矩阵的逆即转置。
        const viewNoScale = map._globeViewMatrixNoScale;
        if (viewNoScale) {
            for (let c = 0; c < 3; c++) {
                for (let r = 0; r < 3; r++) {
                    ROT_VIEW[c * 4 + r] = viewNoScale[r * 4 + c];
                }
            }
            ROT_VIEW[3] = ROT_VIEW[7] = ROT_VIEW[11] = 0;
            ROT_VIEW[12] = ROT_VIEW[13] = ROT_VIEW[14] = 0;
            ROT_VIEW[15] = 1;
        }
        mat4.invert(INV_PROJ, map._globeProjMatrix || map.projMatrix);

        const uniforms: any = {
            // regl 动态 viewport（GlobeSkyShader.extraCommandProps.viewport）从 draw props 读 resolution
            'resolution': RESOLUTION,
            'uHorizonColor': HORIZON_COLOR,
            // uSkyColor/uFogColor 在 frag 中无条件声明（HAS_SKYBOX 分支不使用），必须始终提供，
            // 否则 regl 的 regl.prop(name) 拿到 undefined 会静默跳过整个 draw（天空不上屏的根因）
            'uSkyColor': SKY_COLOR,
            'uFogColor': FOG_COLOR,
            'uSkyHorizonBlend': resolveSkyValue(cfg['sky-horizon-blend'], zoom, DEFAULT_SKY['sky-horizon-blend']),
            'uHorizonFogBlend': resolveSkyValue(cfg['horizon-fog-blend'], zoom, DEFAULT_SKY['horizon-fog-blend']),
            'uFogGroundBlend': resolveSkyValue(cfg['fog-ground-blend'], zoom, DEFAULT_SKY['fog-ground-blend']),
            'uAtmosphereBlend': resolveSkyValue(cfg['atmosphere-blend'], zoom, DEFAULT_SKY['atmosphere-blend']),
            'uGlobeCameraPos': map._globeCameraPosition || [0, 0, 3],
            'uSkyOpacity': 1,
            'uResolution': RESOLUTION,
            'uStarIntensity': resolveSkyValue(cfg['star-intensity'], zoom, DEFAULT_SKY['star-intensity']),
            'uTime': (Date.now() - this._start) / 1000,
            'uInvProjMatrix': INV_PROJ,
            'uGlobeRotViewMatrix': ROT_VIEW
        };

        if (skybox) {
            // ===== maptalks 天空盒参数（与 EnvironmentPainter._getUniformValues 同口径） =====
            const lightManager = map.getLightManager();
            const ambient = lightManager && lightManager.getAmbientLight();
            let iblTexes: Record<string, any> = this._iblTexes as Record<string, any>;
            if (!iblTexes) {
                iblTexes = this._iblTexes = createIBLTextures(this._regl, map);
            }
            const envConfig = (this._layer._getSceneConfig().environment || {}) as { level?: number };
            const level = envConfig.level || 0;
            const cubeSize = iblTexes.prefilterMap.width;
            // globe 背景的亮度不沿用平面模式的 IBL 提亮参数（ambient.hsv / environment.brightness
            // 是为「地面视角的天空盒 + 环境反射」调的，用作太空背景会过曝成刺眼亮蓝）。
            // 仅保留朝向与采样层级；亮度由 shader 的 spaceFactor 压暗逻辑控制。
            mat3.fromRotation(SKYBOX_ROT, ambient && Math.PI / 180 * -ambient.orientation || 0);
            uniforms['uSkyboxMap'] = iblTexes.prefilterMap;
            uniforms['uSkyboxBias'] = level;
            uniforms['uSkyboxSize'] = cubeSize / Math.pow(2, Math.max(0, level - 1));
            uniforms['uEnvironmentExposure'] = 1;
            uniforms['uBackgroundIntensity'] = 1;
            HSV[0] = 0; HSV[1] = 0; HSV[2] = 0;
            uniforms['uHsv'] = HSV;
            uniforms['uSkyboxTransform'] = SKYBOX_ROT;
        } else {
            // ===== 程序化天空配置 =====
            // SKY_COLOR / FOG_COLOR 已在函数开头无条件 normalizeColor（裸 command 的 uniforms 总是携带它们）
        }
        return uniforms;
    }

    dispose() {
        this._shader.dispose();
        if (this._iblTexes) {
            disposeIBLTextures(this._iblTexes);
        }
        // TS 下 delete 非可选成员不合法；这些成员在 update/paint 里均按真值判断，置空语义等价
        this._shader = null;
        this._config = null;
        this._iblTexes = null;
        this._resource = null;
    }
}

export default GlobeSkyPainter;
