import Map from './Map';
import Point from '../geo/Point';
import Coordinate from '../geo/Coordinate';
import PointExtent from '../geo/PointExtent';
import GlobalConfig from '../GlobalConfig';
import * as mat4 from '../core/util/mat4';
import { normalize, dot, subtract } from '../core/util/vec3';
import { Matrix4, Vector3 } from '../core/util';

/**
 * globe（球面）投影支持。
 *
 * 坐标约定（标准球面，与渲染侧 GLSL 严格一致）：
 *  - 球心在 GL 世界原点 (0,0,0)，半径 R = worldSize / (2π)，worldSize = 2^19 个 GL 点。
 *    （mercator 世界宽度 2^19 与球面赤道周长 2πR = 2^19 一一对应：
 *     1 个 GL 点 = 1 弧度对应的球面弧长在赤道上等长）
 *  - 经纬度 → 球面单位向量：v = (cosφ·sinλ, sinφ, cosφ·cosλ)
 *      x = 东向分量、y = 北（与 mercator 世界 +y 向北一致）、z = 朝向 lng=0 大圆的方向；
 *    地表点在世界坐标 = R·v。
 *  - mercator 平面世界（[-W/2, W/2]²）绕球包裹：mercator x → 经度、mercator y → 纬度
 *    （Gudermannian），这正是 globe 的“绕球”效果。
 *
 * 相机：位于中心点法线方向、距球心 d = R + h（h = 相机到地表的距离，
 * 与 mercator 的 cameraToCenterDistance 同量级，保证同一 zoom 下中心点比例一致），
 * 绕中心点做轨道旋转（pitch），中心点恒在屏幕中心。
 *
 * 渲染侧（packages/gl / packages/vt）在裁剪空间做 mercator→球面逐顶点形变，
 * 平面/球面双矩阵按 uGlobeTransition 插值（mercator↔globe 切换动画）。
 *
 * 球面几何换算采用公开的标准公式推导实现，无第三方引擎代码依赖。
 */

// mercator 世界的 GL 尺寸（zoom 0 一整世界，单位：point-at-glRes 空间的 2^19 点）
const WORLD_SIZE = Math.pow(2, 19);
// mercator 世界在 GL 空间的坐标范围：world(0,0) → GL(-2^18, +2^18)，+y 向北
export const WORLD_MIN = -WORLD_SIZE / 2;
// 球体半径 = 世界尺寸 / 2π（zoom 0 尺度）
export const GLOBE_RADIUS = WORLD_SIZE / (2 * Math.PI);
// 球心在 GL 空间中的位置（世界原点）
export const GLOBE_CENTER: Vector3 = [0, 0, 0];
// 允许渲染的最大纬度（mercator 边界 ±85.0511°）
export const MAX_VALID_LATITUDE = 85.051129;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

// ---- 数学工具（供其它包通过 maptalks 命名空间引用） ----

/**
 * 经纬度（度）→ 单位球面向量
 * v = (cosφ·sinλ, sinφ, cosφ·cosλ)
 */
export function lngLatToSphereVector(lng: number, lat: number, out?: Vector3): Vector3 {
    out = out || [0, 0, 0];
    const lambda = lng * DEG2RAD;
    const phi = lat * DEG2RAD;
    const cosPhi = Math.cos(phi);
    out[0] = cosPhi * Math.sin(lambda);
    out[1] = Math.sin(phi);
    out[2] = cosPhi * Math.cos(lambda);
    return out;
}

/**
 * 单位球面向量 → 经纬度（度）
 */
export function sphereVectorToLngLat(v: Vector3, out?: Coordinate): Coordinate {
    const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    if (len === 0) {
        if (out) {
            out.x = 0;
            out.y = 0;
            return out;
        }
        return new Coordinate(0, 0);
    }
    const x = v[0] / len, y = v[1] / len, z = v[2] / len;
    const lat = Math.asin(Math.max(-1, Math.min(1, y))) * RAD2DEG;
    const lng = Math.atan2(x, z) * RAD2DEG;
    if (out) {
        out.x = lng;
        out.y = lat;
        return out;
    }
    return new Coordinate(lng, lat);
}

/**
 * mercator Y ([0,1]) → 纬度（度）
 */
export function mercatorYToLat(my: number): number {
    const y = Math.max(0, Math.min(1, my));
    return (2 * Math.atan(Math.exp(Math.PI - 2 * Math.PI * y)) - Math.PI / 2) * RAD2DEG;
}

/**
 * 纬度（度）→ mercator Y ([0,1])
 */
export function latToMercatorY(lat: number): number {
    const clamped = Math.max(-MAX_VALID_LATITUDE, Math.min(MAX_VALID_LATITUDE, lat));
    const phi = clamped * DEG2RAD;
    return 0.5 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / (2 * Math.PI);
}

/**
 * GL 平面世界坐标（渲染空间 = point-at-glRes）→ 单位球面向量。
 * 渲染空间：x∈[-2^18, 2^18]（+东，x=0 为经度 0）、y∈[-2^18, 2^18]（+北，y=0 为赤道）。
 * mercator [0,1]：mx 从西到东，my 从北到南（my=0 为北）。
 * 故 my = 0.5 − y/2^18（渲染空间 y 向北为正 → 越北 my 越小 → 纬度越高 ✓）。
 */
export function glPointToSphereVector(px: number, py: number, out?: Vector3): Vector3 {
    const mx = (px - WORLD_MIN) / WORLD_SIZE;
    const my = 0.5 - py / WORLD_SIZE;
    const lng = mx * 360 - 180;
    const lat = mercatorYToLat(my);
    return lngLatToSphereVector(lng, lat, out);
}

/**
 * GL 平面世界坐标 → GL 空间球面坐标（球心在原点）。
 */
export function glPointToSpherePosition(px: number, py: number, out?: Vector3): Vector3 {
    out = out || [0, 0, 0];
    const v = glPointToSphereVector(px, py, GL_TMP_V3);
    out[0] = v[0] * GLOBE_RADIUS;
    out[1] = v[1] * GLOBE_RADIUS;
    out[2] = v[2] * GLOBE_RADIUS;
    return out;
}
const GL_TMP_V3: Vector3 = [0, 0, 0];

/**
 * GL 空间球面坐标 → 经纬度
 */
export function spherePositionToLngLat(p: Vector3, out?: Coordinate): Coordinate {
    return sphereVectorToLngLat([p[0] / GLOBE_RADIUS, p[1] / GLOBE_RADIUS, p[2] / GLOBE_RADIUS], out);
}

/**
 * 2D point 空间（瓦片 extent，范围 = mercator 世界的 point 范围）→
 * 单位球面向量。
 * @param px,py 2D point 坐标
 * @param worldWidth,worldHeight 该 point 空间对应的 mercator 世界宽高
 *        （= fullExtent.right-left / top-bottom，point 与 mercator 米是线性映射）
 */
export function mercator01ToSphereVector(px: number, py: number, worldWidth: number, worldHeight: number, out?: Vector3): Vector3 {
    const mx = px / worldWidth;
    const my = py / worldHeight;
    const lng = mx * 360 - 180;
    const lat = mercatorYToLat(my);
    return lngLatToSphereVector(lng, lat, out);
}

/**
 * 计算某瓦片的 mercator 归一化参数（供顶点着色器使用）：
 *   返回 [originX, originY, scaleX, scaleY]
 *   mercator01 = origin + tileLocal * scale
 *
 * @param tileX,tileY 瓦片索引
 * @param z 瓦片层级
 * @param tileExtent 瓦片本地坐标范围（vt 为 EXTENT 单位；raster 为 1）
 * @param worldSize mercator 世界的点尺寸（2^19）
 */
export function getTileMercatorParams(tileX: number, tileY: number, z: number, tileExtent: number, out?: number[]): number[] {
    out = out || [0, 0, 0, 0];
    const scale = Math.pow(2, z);
    // 瓦片原点（mercator 归一化，my 从北到南）
    out[0] = tileX / scale;
    out[1] = tileY / scale;
    // 局部坐标 → mercator 的缩放
    const s = 1 / scale / tileExtent;
    out[2] = s;
    out[3] = s;
    return out;
}

/**
 * 射线-球体求交（Ray Tracing Gems ch.7 数值稳定算法）。
 * 返回 t（距 rayOrigin 的距离，沿 dir 归一化方向），无交点返回 null。
 */
export function raySphereIntersection(rayOrigin: Vector3, dir: Vector3, center: Vector3, radius: number): number | null {
    // 相对球心
    const ox = rayOrigin[0] - center[0];
    const oy = rayOrigin[1] - center[1];
    const oz = rayOrigin[2] - center[2];
    const dLength2 = dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2];
    if (dLength2 === 0) {
        return null;
    }
    const od2 = (ox * dir[0] + oy * dir[1] + oz * dir[2]) / dLength2;
    const oLength2 = (ox * ox + oy * oy + oz * oz);
    const r2 = radius * radius;
    const disc = od2 * od2 - (oLength2 - r2) / dLength2;
    if (disc < 0) {
        return null;
    }
    const discRoot = Math.sqrt(disc);
    const t0 = -od2 - discRoot;
    const t1 = -od2 + discRoot;
    if (t1 < 0) {
        // 球体在射线后方
        return null;
    }
    return t0 >= 0 ? t0 : 0;
}

/**
 * 地平线裁剪平面：过相机对球的所有切点构成的平面（相机可见半球与背面半球的分界面）。
 * 平面方程 n·p + d = 0，球面点满足 n·p + d >= 0 即可见侧。
 * 切点圆平面：n·p = R²/d（n 为相机方向单位向量）。
 * 注意：球面空间是**单位球**（球心原点、半径 1），故 d = -1/|cameraPos|。
 */
export function computeHorizonPlane(cameraPos: Vector3, out?: number[]): number[] {
    out = out || [0, 0, 0, 0];
    const dist = Math.sqrt(cameraPos[0] * cameraPos[0] + cameraPos[1] * cameraPos[1] + cameraPos[2] * cameraPos[2]);
    if (dist <= 1) {
        // 相机在球内：地平线退化，用过球心平面
        const inv = 1 / (dist || 1);
        out[0] = cameraPos[0] * inv;
        out[1] = cameraPos[1] * inv;
        out[2] = cameraPos[2] * inv;
        out[3] = 0;
        return out;
    }
    out[0] = cameraPos[0] / dist;
    out[1] = cameraPos[1] / dist;
    out[2] = cameraPos[2] / dist;
    out[3] = -1 / dist;
    return out;
}

/**
 * 单位球空间下的地平线平面（顶点着色器使用：顶点为单位球面向量）
 */
export function computeHorizonPlaneUnit(cameraPos: Vector3, out?: number[]): number[] {
    return computeHorizonPlane(cameraPos, out);
}

// ---- Map 上的 globe 状态与 API ----

declare module './Map' {
    export interface Map {
        /**
         * 切换地图视图投影：'globe'（球体）或 'mercator'（默认平面）
         */
        setProjection(projection: { type: 'globe' | 'mercator' } | string): this;
        /**
         * 当前视图投影类型（注意与 getProjection()（SpatialReference 的 EPSG 投影）区分）
         */
        getViewProjection(): { type: 'globe' | 'mercator', transition: number };
        /**
         * 当前是否 globe 渲染（transition > 0 视为 globe，交互/渲染分支据此路由）
         */
        isRenderingGlobe(): boolean;
        //@internal
        _globeTransition: number;
        //@internal
        _globeProjViewMatrix: Matrix4;
        //@internal
        _globeProjViewMatrixInverse: Matrix4;
        //@internal
        _globeProjMatrix: Matrix4;
        //@internal
        _globeViewMatrix: Matrix4;
        //@internal
        _globeHorizonPlane: number[];
        //@internal
        _globeCameraPosition: Vector3;   // 单位球空间
        //@internal
        _globeUpVector: Vector3;
        //@internal
        _globeRadius: number;           // 渲染单位（glRes 点），随 zoom 增长
        //@internal
        _globeViewMatrixNoScale: Matrix4;
        //@internal
        _isGlobeProjection(): boolean;
        //@internal
        _setGlobeTransition(t: number): void;
        //@internal
        _globeTransitionAtZoom(): number;
        //@internal
        _calcGlobeMatrices(): void;
        //@internal
        _containerPointToSphereCoord(p: Point, out?: Coordinate): Coordinate;
        //@internal
        _sphereCoordToContainerPoint(coord: Coordinate, out?: Point): Point;
        //@internal
        _globeVisibleLngLatExtent(): PointExtent;
        //@internal
        _globeVisibleContainerExtent(res?: number, out?: PointExtent): PointExtent;
        //@internal
        _isGlobeInteractive(): boolean;
        //@internal
        _globePanSurfaceLocation(p: Point): Coordinate;
        //@internal
        _globePan(grabLoc: Coordinate, cursor: Point, prevCursor: Point): void;
        //@internal
        _versorRotate(fromLoc: Coordinate, toPt: Point, fromPt: Point): { lng: number, lat: number };
        //@internal
        _globeZoomAround(nextZoom: number, anchor: Point): void;
        //@internal
        _globeIsPointOnSurface(p: Point): boolean;
    }
}

const TEMP_DIR: Vector3 = [0, 0, 0];
const TEMP_HIT: Vector3 = [0, 0, 0];
const TEMP_NORMAL: Vector3 = [0, 0, 0];

Map.include(/** @lends Map.prototype */{

    /**
     * 切换地图视图投影，用法如下：
     * map.setProjection({ type: 'globe' })   // 球体视图
     * map.setProjection({ type: 'mercator' }) // 平面视图
     * globe 模式下低 zoom 渲染为球体，zoom 提高后（默认 GLOBE_TRANSITION_ZOOM 起）
     * 平滑过渡回 mercator 平面渲染（过渡区间约 z11→z12）。
     *
     * @param projection { type: 'globe'|'mercator' } 或直接传字符串
     * @return {Map} this
     */
    setProjection(projection: { type: 'globe' | 'mercator' } | string) {
        const type = typeof projection === 'string' ? projection : (projection && projection['type']);
        const wantGlobe = type === 'globe';
        const isGlobe = this._isGlobeProjection();
        if (wantGlobe === isGlobe) {
            return this;
        }
        this._globeTransition = wantGlobe ? 1 : 0;
        // 投影切换后整个视图语义变化，需要完全重算
        this._calcMatrices();
        // 清空各 tile layer renderer 的本帧瓦片缓存：
        // _frameTiles 缓存了上一帧的瓦片网格（含 empty 标记），
        // 投影切换后旧的网格不再适用（且 empty 会让渲染直接返回 → 画面空白）。
        this._invalidateTileFrameCaches();
        this.getRenderer().setToRedraw();
        /**
         * projectionchange 事件
         * @event Map#projectionchange
         * @type {Object}
         * @property {String} type - 'globe' 或 'mercator'
         */
        this._fireEvent('projectionchange', { type: wantGlobe ? 'globe' : 'mercator' });
        return this;
    },

    /**
     * 获取当前视图投影类型与过渡状态
     * @return {{ type: 'globe'|'mercator', transition: number }} transition: 1=globe, 0=mercator
     */
    getViewProjection(): { type: 'globe' | 'mercator', transition: number } {
        const globe = this._isGlobeProjection();
        return {
            type: globe ? 'globe' : 'mercator',
            transition: globe ? this._globeTransition || 1 : 0
        };
    },

    /**
     * 是否处于 globe 渲染状态（含 zoom 过渡）
     */
    isRenderingGlobe(): boolean {
        return (this._globeTransition || 0) > 0;
    },

    //@internal
    _isGlobeProjection(): boolean {
        return !!(this._globeTransition && this._globeTransition > 0);
    },

    /**
     * 清空所有 tile layer renderer 的本帧瓦片缓存（投影/空间参考切换后调用）。
     * @internal
     */
    _invalidateTileFrameCaches(): void {
        // 遍历地图上的所有图层（含 GroupGLLayer 的子层）的 renderer，
        // 清空其本帧瓦片缓存（_frameTiles 的 empty 标记会让渲染直接返回）。
        const layers = this.getLayers ? this.getLayers() : [];
        if (!layers || !layers.length) {
            return;
        }
        const visit = (layer: any) => {
            if (!layer) {
                return;
            }
            const r = layer.getRenderer ? layer.getRenderer() : null;
            if (r && r._frameTiles) {
                delete r._frameTiles;
            }
            const children = layer.getLayers ? layer.getLayers() : null;
            if (children && children.length) {
                for (let i = 0; i < children.length; i++) {
                    visit(children[i]);
                }
            }
        };
        for (let i = 0; i < layers.length; i++) {
            visit(layers[i]);
        }
    },

    //@internal
    _setGlobeTransition(t: number): void {
        t = Math.max(0, Math.min(1, t));
        if (t === this._globeTransition) {
            return;
        }
        const prev = (this._globeTransition || 0) > 0;
        this._globeTransition = t;
        const now = t > 0;
        if (prev !== now) {
            this._calcMatrices();
            this._invalidateTileFrameCaches();
            this.getRenderer().setToRedraw();
            this._fireEvent('projectionchange', { type: now ? 'globe' : 'mercator' });
        } else {
            this._calcGlobeMatrices();
            this.getRenderer().setToRedraw();
        }
    },

    /**
     * globe 是否在该 zoom 段生效：
     * 按 zoom 在过渡区间起点（globe）到终点（mercator）之间线性渐变，
     * zoom 超过过渡终点后完全回落 mercator。
     */
    //@internal
    _globeTransitionAtZoom(): number {
        if (!this._isGlobeProjection()) {
            return 0;
        }
        // GPU 球面形变开关：默认开启。置 GlobalConfig.globeGPUMorphEnabled = false 可
        // 关闭形变——globe 投影仍生效（投影切换/坐标换算/瓦片调度走 globe 分支），
        // 渲染回落平面，作为异常场景的兜底回退。
        if (GlobalConfig['globeGPUMorphEnabled'] === false) {
            return 0;
        }
        const start = GlobalConfig['globeTransitionZoomStart'] !== undefined ? GlobalConfig['globeTransitionZoomStart'] : 11;
        const end = GlobalConfig['globeTransitionZoomEnd'] !== undefined ? GlobalConfig['globeTransitionZoomEnd'] : 12;
        const zoom = this.getZoom();
        if (zoom >= end) {
            return 0;
        }
        if (zoom <= start) {
            return this._globeTransition;
        }
        // 过渡区间线性衰减（globe→mercator）
        const t = this._globeTransition * (1 - (zoom - start) / (end - start));
        return t;
    },

    /**
     * 计算 globe 相机矩阵（_calcMatrices 的球面分支，不干扰平面矩阵）。
     * 产出：_globeProjViewMatrix / _globeProjViewMatrixInverse / _globeHorizonPlane /
     *       _globeCameraPosition / _globeUpVector
     */
    //@internal
    _calcGlobeMatrices(): void {
        const t = this._globeTransitionAtZoom();
        if (t <= 0) {
            return;
        }
        const size = this.getSize();
        const w = size.width || 1, h = size.height || 1;
        const fov = this.getFov() * Math.PI / 180;

        // 1. globe 相机矩阵链（单位球空间，按球面透视方案推导）：
        //   perspective · translate(0,0,-cameraToCenterDistance)
        //     · rotateX(-pitch) · rotateZ(bearing)
        //     · translate(0,0,-globeRadius) · rotateX(lat) · rotateY(-lng)
        //     · scale(globeRadius)
        // 顶点着色器输出**单位球面向量**（球心在原点），由链末的 scale(globeRadius) 放大。
        // 相机沿 +z 位于球外 cameraToCenterDistance 处；该距离与 mercator 的
        // cameraToCenterDistance 完全同口径（glScale·h/2/tan(fov/2)），
        // 因此 zoom 语义与 mercator 连续（z 越大越贴近地表）。
        const center = this.getCenter();
        const lat = Math.max(-MAX_VALID_LATITUDE, Math.min(MAX_VALID_LATITUDE, center.y));
        const lng = center.x;
        const pitch = this.getPitch() * DEG2RAD;
        const bearing = this.getBearing() * DEG2RAD;

        // ---- 相机距离与球半径（按屏幕像素空间推导的投影语义）----
        // 屏幕像素空间下的等价推导：
        //   cameraToCenterDistance = 0.5 / tan(fov/2) * height  （与 zoom 无关）
        //   globeRadius = tileSize · 2^zoom / 2π / cos(lat)     （∝ 2^zoom）
        //   → zoom 越大球越大，贴近地表趋平。
        // maptalks 的渲染空间是 glRes 点（世界宽恒为 2^19），换算后等价形式为：
        //   globeRadius = WORLD_SIZE / 2π / cos(lat)            （**常量**）
        //   cameraCenterDistance = camDist_px · glScale         （glScale ∝ 2^(−zoom)）
        //   → zoom 越大相机越贴近球面。二者在屏幕上的投影完全等价。
        // 与 mercator 共用同一个 cameraCenterDistance，保证切换时中心点像素比例连续。
        // 此前实现自拟 θ = π/2^(z−2) 的相机高度公式，zoom 语义不连续且高 zoom 下深度精度崩溃。
        // 注意单位：像素 → glRes 点要 **乘** glScale（1 屏幕像素 = glScale 个 glRes 点）。
        // _calcMatrices 中 cameraCenterDistance 在本方法之后才赋值，首帧需直算兜底。
        const glScale = this.getGLScale();
        const cameraToCenterDistance = this.cameraCenterDistance
            || (0.5 / Math.tan(fov / 2) * h * glScale);
        this.cameraToGroundDistance = cameraToCenterDistance;
        // 球半径（渲染单位 = point-at-glRes）：glRes 空间的世界宽度恒为 WORLD_SIZE = 2^19 点
        // （fullExtent/glRes，与 zoom 无关），故 R = WORLD_SIZE / 2π，**恒定、不随纬度变**。
        // 【半径取法的设计约束】另一方案取 R = 世界尺寸/2π/cos(lat)，使球面
        // 纬度比例 = mercator 的 sec(lat)，但需调整 zoom 来抵消球径随纬度的跳变；
        // 该方案把 zoom 仅当显示参数。maptalks 的 _zoomLevel 决定瓦片层级、res 和 glScale，
        // 拖拽中改 zoom 会触发瓦片重排/换层（表现为拖一下球「换一层」）。故这里 R 取恒定值，
        // 拖到任何纬度球大小不变、zoom 不动。代价是高纬球面纬度比例与 mercator 差 cos(lat) 倍，
        // 但 globe 在 z11 即切回 mercator，高纬处无感。
        // zoom 语义由**相机距离**承载：cameraCenterDistance = camDist_px · glScale，而
        // glScale = res(zoom)/glRes ∝ 2^(−zoom)，故 zoom 越大相机越贴近球面——
        // z0 整球入画、z4 球冠撑满视口、z≥6 趋平，与像素空间下
        // 「camDist 固定、R ∝ 2^zoom」在屏幕上的投影完全等价。
        const globeRadius = WORLD_SIZE / (2 * Math.PI);

        // 2. 透视矩阵（渲染单位）。near/far 按球面投影约束取值：
        //    nearZ = 0.5（恒定，单位 glRes 点；相机离球心的距离远大于它），
        //    farZ  = cameraToCenterDistance + 2·R（包住整球即可，背面由 shader 地平线剔除）。
        const nearZ = 0.5;
        const farZ = cameraToCenterDistance + globeRadius * 2.0;

        const projMatrix = this._globeProjMatrix = this._globeProjMatrix || mat4.identity(new Array(16) as Matrix4);
        const isWebGPU = this.options.renderer === 'gpu';
        if (isWebGPU) {
            mat4.perspectiveZO(projMatrix, fov, w / h, nearZ, farZ);
        } else {
            mat4.perspective(projMatrix, fov, w / h, nearZ, farZ);
        }


        // 3. globe 矩阵链（按球面透视方案固定顺序）：
        //    perspective · translate(0,0,-cameraToCenterDistance)
        //   · rotateX(-pitch) · rotateZ(bearing)
        //   · translate(0,0,-R) · rotateX(lat) · rotateY(-lng) · scale(R)
        // 顶点着色器输出**单位球面向量**（球心在原点），由链末的 scale(R) 放大。
        const globeMatrix = this._globeProjViewMatrix = this._globeProjViewMatrix || mat4.identity(new Array(16) as Matrix4);
        // globeView：仅视图链（**不含投影矩阵**，否则 P 会被乘两次）
        const globeView = this._globeViewMatrix = this._globeViewMatrix || mat4.identity(new Array(16) as Matrix4);
        mat4.identity(globeView);
        mat4.translate(globeView, globeView, [0, 0, -cameraToCenterDistance]);
        mat4.rotateX(globeView, globeView, -pitch);
        mat4.rotateZ(globeView, globeView, bearing);
        mat4.translate(globeView, globeView, [0, 0, -globeRadius]);
        mat4.rotateX(globeView, globeView, lat * DEG2RAD);
        mat4.rotateY(globeView, globeView, -lng * DEG2RAD);
        mat4.scale(globeView, globeView, [globeRadius, globeRadius, globeRadius]);
        // globeMatrix = P · globeView
        mat4.multiply(globeMatrix, projMatrix, globeView);
        // 相机位置用的链：**不含 scale(R)**，单位为「单位球半径」，
        // 平移量 = -(cameraToCenterDistance / R)。
        const camDistUnit = cameraToCenterDistance / globeRadius;
        const globeViewNoScale = this._globeViewMatrixNoScale = this._globeViewMatrixNoScale || mat4.identity(new Array(16) as Matrix4);
        mat4.identity(globeViewNoScale);
        mat4.translate(globeViewNoScale, globeViewNoScale, [0, 0, -camDistUnit]);
        mat4.rotateX(globeViewNoScale, globeViewNoScale, -pitch);
        mat4.rotateZ(globeViewNoScale, globeViewNoScale, bearing);
        mat4.translate(globeViewNoScale, globeViewNoScale, [0, 0, -1]);
        mat4.rotateX(globeViewNoScale, globeViewNoScale, lat * DEG2RAD);
        mat4.rotateY(globeViewNoScale, globeViewNoScale, -lng * DEG2RAD);
        this._globeRadius = globeRadius;
        this._globeProjViewMatrixInverse = mat4.invert(this._globeProjViewMatrixInverse || mat4.identity(new Array(16) as Matrix4), this._globeProjViewMatrix);

        // 4. 相机位置（单位球空间，用于地平线平面与射线求交）
        //    直接由 globe 矩阵的逆推得：视图空间原点 (0,0,0,1) 变换回单位球空间，
        //    保证与渲染用的矩阵链严格一致（手写 rotate 序列易与矩阵链不一致）。
        const viewInv = this._globeViewMatrixInverse = this._globeViewMatrixInverse || mat4.identity(new Array(16) as Matrix4);
        mat4.invert(viewInv, this._globeViewMatrixNoScale);
        const cw = viewInv[15];
        // 逆推得单位球空间的相机位置
        const camX = viewInv[12] / cw;
        const camY = viewInv[13] / cw;
        const camZ = viewInv[14] / cw;
        this._globeCameraPosition = [camX, camY, camZ];
        this._globeUpVector = [0, 0, 1];
        // 4. 地平线裁剪平面
        this._globeHorizonPlane = computeHorizonPlane(this._globeCameraPosition, this._globeHorizonPlane);
    },

    /**
     * 容器点 → 经纬度（球面射线求交，射线不与球相交时吸附到地平线最近点）
     */
    //@internal
    _containerPointToSphereCoord: function () {
        const ndc: Vector3 = [0, 0, 0];
        return function (p: Point, out?: Coordinate): Coordinate {
            const inv = this._globeProjViewMatrixInverse;
            if (!inv) {
                // 矩阵尚未就绪：直接走容器点反算的平面路径（避免递归）
                return this._containerPointToPrj(p, out);
            }
            // 兼容数组形式的容器点（平面路径 _containerPointToPrj 内部会转换，球面路径需显式归一化）
            p = _asPoint(p);
            const w = this.width || 1, h = this.height || 1;
            // NDC: [-1,1]
            ndc[0] = (p.x / w) * 2 - 1;
            ndc[1] = 1 - (p.y / h) * 2;
            // unproject near / far 点（NDC z: -1 / 1）
            const near: Vector3 = [0, 0, 0];
            unprojectNDC(near, ndc[0], ndc[1], -1, inv);
            const far: Vector3 = [0, 0, 0];
            unprojectNDC(far, ndc[0], ndc[1], 1, inv);
            subtract(TEMP_DIR, far, near);
            normalize(TEMP_DIR, TEMP_DIR);
            const t = raySphereIntersection(near, TEMP_DIR, GLOBE_CENTER, 1);   // 单位球
            if (t !== null) {
                TEMP_HIT[0] = near[0] + TEMP_DIR[0] * t;
                TEMP_HIT[1] = near[1] + TEMP_DIR[1] * t;
                TEMP_HIT[2] = near[2] + TEMP_DIR[2] * t;
                // 单位球面向量 → 经纬度
                return sphereVectorToLngLat(TEMP_HIT, out);
            }
            // 射线不与球相交：投影到地平线圆盘最近点
            const plane = this._globeHorizonPlane;
            const pn: Vector3 = [plane[0], plane[1], plane[2]];
            const denom = dot(pn, TEMP_DIR);
            if (Math.abs(denom) < 1e-9) {
                return this._containerPointToPrj(p, out);
            }
            const tPlane = (-plane[3] - dot(pn, near)) / denom;
            if (!isFinite(tPlane) || tPlane < 0) {
                return this._containerPointToPrj(p, out);
            }
            TEMP_HIT[0] = near[0] + TEMP_DIR[0] * tPlane;
            TEMP_HIT[1] = near[1] + TEMP_DIR[1] * tPlane;
            TEMP_HIT[2] = near[2] + TEMP_DIR[2] * tPlane;
            // 投影到球面（单位球，clamp 半径）
            let dx = TEMP_HIT[0], dy = TEMP_HIT[1], dz = TEMP_HIT[2];
            const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (len > 0) {
                dx /= len;
                dy /= len;
                dz /= len;
            }
            TEMP_HIT[0] = dx;
            TEMP_HIT[1] = dy;
            TEMP_HIT[2] = dz;
            return sphereVectorToLngLat(TEMP_HIT, out);
        };
    }(),

    /**
     * 经纬度 → 容器点（球面正投影）
     */
    //@internal
    _sphereCoordToContainerPoint: function () {
        const wp: Vector3 = [0, 0, 0];
        return function (coord: Coordinate, out?: Point): Point {
            const m = this._globeProjViewMatrix;
            if (!m) {
                // 矩阵未就绪：走平面内部路径兜底
                const prj = this.getProjection().project(coord, new Coordinate(0, 0));
                return this._prjToContainerPointAtRes(prj, this._getResolution(), out, 0);
            }
            // 兼容数组形式的坐标（公共 API 允许 [lng, lat]）
            coord = _asCoord(coord);
            // 由经纬度直接求**单位球面**位置（与顶点着色器一致）
            const normal = lngLatToSphereVector(coord.x, coord.y, TEMP_NORMAL);
            wp[0] = normal[0];
            wp[1] = normal[1];
            wp[2] = normal[2];
            const w = this.width || 1, h = this.height || 1;
            // 投影：p' = P*V*p
            const px = m[0] * wp[0] + m[4] * wp[1] + m[8] * wp[2] + m[12];
            const py = m[1] * wp[0] + m[5] * wp[1] + m[9] * wp[2] + m[13];
            const pw = m[3] * wp[0] + m[7] * wp[1] + m[11] * wp[2] + m[15];
            if (pw === 0) {
                // w=0：点在相机侧后方，走平面内部路径兜底（不经过带 globe 守卫的公共方法，避免递归）
                const prj = this.getProjection().project(coord, new Coordinate(0, 0));
                return this._prjToContainerPointAtRes(prj, this._getResolution(), out, 0);
            }
            if (!out) {
                out = new Point(0, 0);
            }
            out.x = (px / pw * 0.5 + 0.5) * w;
            out.y = (0.5 - py / pw * 0.5) * h;
            return out;
        };
    }(),

    /**
     * globe 模式下当前可见球冠对应的经纬度包围盒（供瓦片覆盖计算）。
     *
     * 采样策略：视口 5×5 网格 + 地平线圆上的 16 个点。
     *  - 球未撑满视口（低 zoom）：视口采样点多数落在太空，射线吸附到地平线圆，
     *    得到的正是地平线包围盒；再加地平线圆采样保证四极值都被覆盖。
     *  - 球撑满视口（中 zoom）：视口采样点全在球面上，直接给出可见范围。
     * 跨反经线时（xmin > xmax）返回全经度范围 [-180, 180]（整球视图瓦片数极少，代价可忽略）。
     * @return PointExtent，x=lng, y=lat
     */
    //@internal
    _globeVisibleLngLatExtent(): PointExtent {
        const w = this.width || 1, h = this.height || 1;
        // 注意：Extent 构造函数用 isNumber 校验参数，Infinity 会被当成无效而置 null
        //（Math.min(null, x) = 0 会污染包围盒），必须直接给属性赋 Infinity。
        const extent = new PointExtent();
        extent.xmin = extent.ymin = Infinity;
        extent.xmax = extent.ymax = -Infinity;
        const COORD = new Coordinate(0, 0);
        const add = (px: number, py: number) => {
            const coord = this._containerPointToSphereCoord(GLOBE_EXTENT_PT.set(px, py), COORD);
            if (!isFinite(coord.x) || !isFinite(coord.y)) {
                return;
            }
            extent.xmin = Math.min(extent.xmin, coord.x);
            extent.ymin = Math.min(extent.ymin, coord.y);
            extent.xmax = Math.max(extent.xmax, coord.x);
            extent.ymax = Math.max(extent.ymax, coord.y);
        };
        // 相机距离（单位球半径）。与 pitch 无关、随 zoom 单调下降，用作下面的模式判据。
        const cam = this._globeCameraPosition;
        const camDist = cam ? Math.sqrt(cam[0] * cam[0] + cam[1] * cam[1] + cam[2] * cam[2]) : 0;
        const sphereFillsViewport = camDist <= GLOBE_HORIZON_SAMPLING_MAX_CAM_DIST;
        // 视口 9×9 采样（高俯仰下边缘各行的地面位置变化很快，5×5 太稀）。
        // 【球撑满视口时只收「落在球面上」的点】贴地相机 + 高俯仰（z11.5 / pitch 71°）下
        // 屏幕上方约 11% 像素在太空，这些点的射线不与球相交，_containerPointToSphereCoord 会
        // 把它们吸附到地平线最近点——正是这些点把包围盒撑到经纬度跨几十度。只收真正打到
        // 地面的点，包围盒就是眼前那片地面的真实范围。
        const N = 8;
        for (let i = 0; i <= N; i++) {
            for (let j = 0; j <= N; j++) {
                const px = w * i / N, py = h * j / N;
                GLOBE_EXTENT_PT.set(px, py);
                if (sphereFillsViewport && !this._globeIsPointOnSurface(GLOBE_EXTENT_PT)) {
                    continue;
                }
                add(px, py);
            }
        }
        // 地平线圆采样：相机对球的切点圆，是可见区域的边界。
        // cam 为单位球空间的相机位置，地平线圆上的点满足 n·p = 1/|cam|。
        // 【只在低 zoom（球未撑满视口）时启用】判据用**相机距离**而不是「视口采样点是否落在
        // 球面上」：后者会被 pitch 带偏——高 zoom + 高俯仰时屏幕上方有太空像素，采样点不全在
        // 球面，旧判据据此误入本分支，把整个地平线圈并进包围盒（经纬度跨 38°×28°、z12 下
        // 18 万块瓦片候选），而真实可见的只是眼前一小片地面（约 2°×3°、555 块）。
        // 实测 camDist：z≤5 时 ≥ 2.05（球占屏 ≤ 74%，地平线在视口内）；z≥6 时 ≤ 1.52
        // （球撑满视口，地平线在视口外，再采地平线圆只会放大包围盒）。
        if (cam && !sphereFillsViewport) {
            const dist = camDist;
                const nx = cam[0] / dist, ny = cam[1] / dist, nz = cam[2] / dist;
                const c = 1 / dist;                 // 地平线点的 n·p
                const s = Math.sqrt(Math.max(1 - c * c, 0));
                // 构造与 n 正交的两个单位向量 u、v
                let ux = 0, uy = 1, uz = 0;
                if (Math.abs(ny) > 0.9) { ux = 1; uy = 0; uz = 0; }
                // u = normalize(cross(n, seed))
                let cx = ny * uz - nz * uy, cy = nz * ux - nx * uz, cz = nx * uy - ny * ux;
                const cl = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1;
                cx /= cl; cy /= cl; cz /= cl;
                // v = cross(n, u)
                const vx = ny * cz - nz * cy, vy = nz * cx - nx * cz, vz = nx * cy - ny * cx;
                for (let k = 0; k < 16; k++) {
                    const a = k * Math.PI / 8;
                    const px = nx * c + (cx * Math.cos(a) + vx * Math.sin(a)) * s;
                    const py = ny * c + (cy * Math.cos(a) + vy * Math.sin(a)) * s;
                    const pz = nz * c + (cz * Math.cos(a) + vz * Math.sin(a)) * s;
                    GLOBE_EXTENT_V[0] = px; GLOBE_EXTENT_V[1] = py; GLOBE_EXTENT_V[2] = pz;
                    const ll = sphereVectorToLngLat(GLOBE_EXTENT_V, COORD);
                    extent.xmin = Math.min(extent.xmin, ll.x);
                    extent.ymin = Math.min(extent.ymin, ll.y);
                    extent.xmax = Math.max(extent.xmax, ll.x);
                    extent.ymax = Math.max(extent.ymax, ll.y);
                }
                // 【可见球冠的纬度极值】地平线圆（切点圆）只是可见区的边界，可见区是
                // 球面上 n·p ≥ c 的球冠——以相机方向 n 为心、角半径 ang = acos(c)
                // 的圆形区域（c = 1/dist）。球冠的纬度范围 = [lat(n) − ang, lat(n) + ang]，
                //（z3 整球视图：地平线圆最高纬 72.4°，但北极 planeDist=0.28>0 可见，
                // 北极 y=0 行瓦片因此漏调度，表现为球顶圆形缺口）。
                // 球冠包含极点时（lat(n)+ang ≥ 90）经度无意义，取全范围。
                const camLat = Math.asin(Math.max(-1, Math.min(1, ny))) * RAD2DEG;
                const horizonAng = Math.acos(Math.max(-1, Math.min(1, c))) * RAD2DEG;
                const capLatMax = Math.min(90, camLat + horizonAng);
                const capLatMin = Math.max(-90, camLat - horizonAng);
                extent.ymin = Math.min(extent.ymin, capLatMin);
                extent.ymax = Math.max(extent.ymax, capLatMax);
                if (capLatMax >= 90 || capLatMin <= -90) {
                    // 越过极点：经度包围盒不连续，交给下方的反经线分支取全范围
                    extent.xmin = Math.min(extent.xmin, -180);
                    extent.xmax = Math.max(extent.xmax, 180);
                }
        }
        // 高 pitch 时屏幕边缘可能看不到地表，用中心点兜底
        if (!isFinite(extent.xmin)) {
            const c = this.getCenter();
            extent.xmin = c.x;
            extent.xmax = c.x;
            extent.ymin = c.y;
            extent.ymax = c.y;
        }
        // 跨反经线：包围盒在经度上不连续，直接用全经度范围
        if (extent.xmin > extent.xmax) {
            extent.xmin = -180;
            extent.xmax = 180;
        }
        return extent;
    },

    /**
     * 把球面可见经纬度包围盒换算成一个「虚拟容器范围」。
     *
     * 背景：TileLayer._getTiles 用 containerExtent 两角经**平面**线性反算
     * （_containerPointToPoint 非 transforming 分支：point = center + scale·(px − w/2, −(py − h/2))）
     * 得到 ltTile/rbTile 决定扫描范围。球面投影比平面更"向心压缩"：地平线上的点在屏幕上
     * 距中心 r_px，其真实经度偏离中心 ah，而平面反算只把它当作 r_px 对应的小角度，
     * 导致球边缘的瓦片根本不进入调度（低 zoom 下球渲染不完整的根因）。
     *
     * 这里做逆变换：把可见包围盒四角投影到 point 空间，再反推能覆盖它们的容器矩形。
     * 由于平面反算是线性的，逆变换精确成立，_getTiles 内部无需改动。
     *
     * @param res 用于换算 point 的分辨率（默认当前分辨率）
     * @return PointExtent 容器坐标（像素），可直接作为 _getTiles 的 containerExtent
     */
    //@internal
    _globeVisibleContainerExtent(res?: number, out?: PointExtent): PointExtent {
        const w = this.width || 1, h = this.height || 1;
        const lngLat = this._globeVisibleLngLatExtent();
        if (!isFinite(lngLat.xmin)) {
            return out ? out.set(0, 0, w, h) : new PointExtent(0, 0, w, h);
        }
        res = res || this._getResolution();
        const prjCenter = this._getPrjCenter();
        const centerPoint = this._prjToPointAtRes(prjCenter, res, GLOBE_EXTENT_PT);
        const cx = centerPoint.x, cy = centerPoint.y;
        // _containerPointToPoint 的线性式子：point = center + (scale·(px − w/2), −scale·(py − h/2))
        // 其中 scale = res_cur / res。逆式：px = (pointX − cx)/scale + w/2, py = h/2 − (pointY − cy)/scale
        const scale = this._getResolution() / res;
        const projection = this.getProjection();
        const tmpCoord = new Coordinate(0, 0);
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const corners = [
            [lngLat.xmin, lngLat.ymin], [lngLat.xmax, lngLat.ymin],
            [lngLat.xmin, lngLat.ymax], [lngLat.xmax, lngLat.ymax],
            // 边中点：包围盒的边在球面上是弯的，中点可能比角点更靠外
            [(lngLat.xmin + lngLat.xmax) / 2, lngLat.ymin], [(lngLat.xmin + lngLat.xmax) / 2, lngLat.ymax],
            [lngLat.xmin, (lngLat.ymin + lngLat.ymax) / 2], [lngLat.xmax, (lngLat.ymin + lngLat.ymax) / 2]
        ];
        for (let i = 0; i < corners.length; i++) {
            const prj = projection.project(new Coordinate(corners[i][0], corners[i][1]), tmpCoord);
            const p = this._prjToPointAtRes(prj, res, GLOBE_EXTENT_PT);
            const px = (p.x - cx) / scale + w / 2;
            const py = h / 2 - (p.y - cy) / scale;
            minX = Math.min(minX, px); maxX = Math.max(maxX, px);
            minY = Math.min(minY, py); maxY = Math.max(maxY, py);
        }
        // 与真实视口合并：球面可见范围永远包含视口中心区域，但采样可能漏掉靠近中心的点
        minX = Math.min(minX, 0); minY = Math.min(minY, 0);
        maxX = Math.max(maxX, w); maxY = Math.max(maxY, h);
        if (!isFinite(minX) || !isFinite(minY) || !isFinite(maxX) || !isFinite(maxY)) {
            return out ? out.set(0, 0, w, h) : new PointExtent(0, 0, w, h);
        }
        if (out) {
            return out.set(minX, minY, maxX, maxY);
        }
        return new PointExtent(minX, minY, maxX, maxY);
    },

    /**
     * 是否处于 globe **交互**状态（球面拖拽/围绕光标缩放生效）。
     * 与渲染开关解耦：只要投影为 globe 且过渡值 > 0 就用球面交互。
     */
    //@internal
    _isGlobeInteractive(): boolean {
        return this._globeTransitionAtZoom() > 0;
    },

    /**
     * 屏幕点 → 地表坐标（球面射线求交方案）。
     * 鼠标在球面上：精确射线求交；鼠标越过地平线落在太空时，**不是**吸附到地平线
     * 最近点（那会让拖拽在边缘突然「卡住/跳变」），而是沿一条双曲线把张角
     * 平滑外推到 PAN_MAX_ANGLE，使球在地平线外仍能继续拖动、且越拖越慢。
     */
    //@internal
    _globePanSurfaceLocation(p: Point): Coordinate {
        p = _asPoint(p);
        const cam = this._globeCameraPosition;
        const dist = cam ? Math.sqrt(cam[0] * cam[0] + cam[1] * cam[1] + cam[2] * cam[2]) : 0;
        if (!cam || dist <= 1) {
            return this._containerPointToSphereCoord(p);
        }
        // u = 球心→相机方向的单位向量（相机位于单位球空间的 cam）
        const ux = cam[0] / dist, uy = cam[1] / dist, uz = cam[2] / dist;
        // 屏幕点的射线方向（单位球空间）
        const w = this.width || 1, h = this.height || 1;
        const ndcX = (p.x / w) * 2 - 1, ndcY = 1 - (p.y / h) * 2;
        const near = unprojectNDC(GLOBE_TMP_NEAR, ndcX, ndcY, -1, this._globeProjViewMatrixInverse);
        const far = unprojectNDC(GLOBE_TMP_FAR, ndcX, ndcY, 1, this._globeProjViewMatrixInverse);
        let dx = far[0] - near[0], dy = far[1] - near[1], dz = far[2] - near[2];
        const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dx /= dl; dy /= dl; dz /= dl;
        // 射线相对「指向球心」的张角：c = -dot(direction, u)（direction 朝球心时为正）
        const c = -(dx * ux + dy * uy + dz * uz);
        // lateral = direction − u·dot(direction, u)，垂直于相机→球心方向的分量
        const du = dx * ux + dy * uy + dz * uz;
        const lx = dx - ux * du, ly = dy - uy * du, lz = dz - uz * du;
        const s = Math.sqrt(lx * lx + ly * ly + lz * lz);
        if (s < 1e-9) {
            return this._containerPointToSphereCoord(p);
        }
        const angle = Math.atan2(s, c);
        const horizonAngle = Math.asin(Math.min(1, 1 / dist));
        const handoverAngle = horizonAngle * (1 - GLOBE_PAN_FALLOFF_BAND);
        if (angle < handoverAngle) {
            return this._containerPointToSphereCoord(p);
        }
        // 地平线外：按双曲线外推目标张角（沿用球面射线求交方案）
        const sinHandover = dist * Math.sin(handoverAngle);
        const targetAtHandover = Math.asin(Math.min(1, Math.max(-1, sinHandover))) - handoverAngle;
        const slopeAtHandover = dist * Math.cos(handoverAngle) / Math.sqrt(Math.max(1 - sinHandover * sinHandover, 1e-12)) - 1;
        const room = GLOBE_PAN_MAX_ANGLE - targetAtHandover;
        const excess = angle - handoverAngle;
        const target = targetAtHandover + room * (slopeAtHandover * excess) / (room + slopeAtHandover * excess);
        const tc = Math.min(target, GLOBE_PAN_MAX_ANGLE);
        const ex = lx / s, ey = ly / s, ez = lz / s;
        let sx = ux * Math.cos(tc) + ex * Math.sin(tc);
        let sy = uy * Math.cos(tc) + ey * Math.sin(tc);
        let sz = uz * Math.cos(tc) + ez * Math.sin(tc);
        const sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
        sx /= sl; sy /= sl; sz /= sl;
        return sphereVectorToLngLat([sx, sy, sz]);
    },

    /**
     * 屏幕点是否落在球面地表上（射线与球相交）。
     */
    //@internal
    _globeIsPointOnSurface(p: Point): boolean {
        p = _asPoint(p);
        const cam = this._globeCameraPosition;
        if (!cam) {
            return false;
        }
        const w = this.width || 1, h = this.height || 1;
        const ndcX = (p.x / w) * 2 - 1, ndcY = 1 - (p.y / h) * 2;
        const near = unprojectNDC(GLOBE_TMP_NEAR, ndcX, ndcY, -1, this._globeProjViewMatrixInverse);
        const far = unprojectNDC(GLOBE_TMP_FAR, ndcX, ndcY, 1, this._globeProjViewMatrixInverse);
        let dx = far[0] - near[0], dy = far[1] - near[1], dz = far[2] - near[2];
        const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dx /= dl; dy /= dl; dz /= dl;
        return raySphereIntersection(near, [dx, dy, dz], GLOBE_CENTER, 1) !== null;
    },

    /**
     * 球面拖拽（四元数旋转方案，bearing 固定）。
     * 用单个四元数（versor）把「拖拽开始时抓住的地理点 grabLoc」旋转到「当前鼠标 prevCursor」
     * 下方，使抓住的点始终跟随鼠标。相比每帧「反算屏幕点坐标再设中心」，它在极点附近
     * 与地平线附近都平滑稳定（针对极点与地平线边缘抖动的修正）。
     * @param grabLoc  拖拽开始时抓住的地理坐标（经纬度）
     * @param cursor   当前鼠标位置（本帧）
     * @param prevCursor 本帧之前该抓住点应在的屏幕位置（cursor − 本帧位移）
     */
    //@internal
    _globePan(grabLoc: Coordinate, cursor: Point, prevCursor: Point): void {
        // 第一次 versor：用当前相机把 grabLoc 从 prevCursor 转到 cursor
        const center = this.getCenter();
        const r1 = this._versorRotate(grabLoc, cursor, prevCursor);
        if (!r1) {
            return;
        }
        let newLng = r1.lng;
        const newLat = r1.lat;
        // 极点附近（最后 ~12°）经度病态：用鼠标绕极点的「拨盘」位移替代（固定 bearing）
        const rampT = Math.max(0, Math.min(1, 1 - (MAX_VALID_LATITUDE - Math.abs(center.y)) / 12));
        const dial = rampT * rampT * (3 - 2 * rampT);
        if (dial > 0) {
            const poleLat = center.y >= 0 ? 90 : -90;
            const polePt = this._sphereCoordToContainerPoint(new Coordinate(0, poleLat));
            const rx = cursor.x - polePt.x, ry = cursor.y - polePt.y;
            const prx = prevCursor.x - polePt.x, pry = prevCursor.y - polePt.y;
            let dAng = Math.atan2(ry, rx) - Math.atan2(pry, prx);
            if (dAng > Math.PI) dAng -= 2 * Math.PI; else if (dAng < -Math.PI) dAng += 2 * Math.PI;
            const damp = Math.min(1, Math.sqrt(rx * rx + ry * ry) / 20);
            const dialDelta = -dAng * damp * (center.y >= 0 ? 1 : -1) * RAD2DEG;
            newLng = wrap180(center.x + wrap180(newLng - center.x) * (1 - dial) + dialDelta * dial);
        }
        // R 恒定（见 _calcGlobeMatrices），拖到任何纬度球大小不变，**不需要**额外调整 zoom：
        // 改 _zoomLevel 会让 maptalks 重排瓦片/换层。只设中心。
        this._suppressRecenter = true;
        try {
            this._setPrjCoordAtOffsetToCenter(this.getProjection().project(new Coordinate(newLng, newLat), new Coordinate(0, 0)), new Point(0, 0));
            this._calcMatrices();
        } finally {
            this._suppressRecenter = false;
        }
    },

    /**
     * 单次 versor 旋转：返回「把 fromLoc 转到 toPt 下方」所需的新中心（bearing 固定）。
     * fromLoc 当前所在屏幕位置为 fromPt。两端都用 _globePanSurfaceLocation 取球面点，
     * 鼠标越过地平线仍可继续拖（双曲线外推）。仅用于**拖拽**（相机距离不变时精确）；
     * 缩放改变相机距离，不能用 versor，见 _globeZoomAround。
     */
    //@internal
    _versorRotate(fromLoc: Coordinate, toPt: Point, fromPt: Point): { lng: number, lat: number } {
        const toLL = this._globePanSurfaceLocation(toPt);
        const fromLL = this._globePanSurfaceLocation(fromPt);
        const vTo = lngLatToSphereVector(toLL.x, toLL.y, GLOBE_TMP_V_A);
        const vFrom = lngLatToSphereVector(fromLL.x, fromLL.y, GLOBE_TMP_V_B);
        const c = this.getCenter();
        const vC = lngLatToSphereVector(c.x, c.y, GLOBE_TMP_V_C);
        // 全程在**球面向量空间**完成，不经过 Euler/四元数约定（两者的 y 轴翻转极易搞反旋转方向）。
        // 最短弧旋转 R 把 vFrom 带到 vTo。但拖拽语义是「相机不动、球转」：R 是球体变换，
        // 相机跟着中心走等价于球不动、相机转 R⁻¹，故中心取 **R⁻¹·C**（旋转轴取反）。
        // 若直接用 R·C 会让拖拽方向完全相反（鼠标左拖球右跑，表现为球「飘」）。
        // 不变量：新中心 C' 下 vFrom 相对 C' 的偏移 == vTo 相对 C 的偏移，即抓住点精确落在鼠标下。
        const ax = -(vFrom[1] * vTo[2] - vFrom[2] * vTo[1]);
        const ay = -(vFrom[2] * vTo[0] - vFrom[0] * vTo[2]);
        const az = -(vFrom[0] * vTo[1] - vFrom[1] * vTo[0]);
        const al = Math.sqrt(ax * ax + ay * ay + az * az);
        const cosT = Math.max(-1, Math.min(1, vFrom[0] * vTo[0] + vFrom[1] * vTo[1] + vFrom[2] * vTo[2]));
        if (al < 1e-12) {
            // 零位移（或 180° 翻转，拖拽场景不会出现）：中心不变
            return { lng: c.x, lat: c.y };
        }
        const ux = ax / al, uy = ay / al, uz = az / al;
        const sinT = al, cosT2 = cosT, oneMinus = 1 - cosT2;
        // Rodrigues: v' = v·cosθ + (u×v)·sinθ + u·(u·v)·(1−cosθ)
        const cx = uy * vC[2] - uz * vC[1], cy = uz * vC[0] - ux * vC[2], cz = ux * vC[1] - uy * vC[0];
        const ud = ux * vC[0] + uy * vC[1] + uz * vC[2];
        const r: Vector3 = [
            vC[0] * cosT2 + cx * sinT + ux * ud * oneMinus,
            vC[1] * cosT2 + cy * sinT + uy * ud * oneMinus,
            vC[2] * cosT2 + cz * sinT + uz * ud * oneMinus
        ];
        const ll = sphereVectorToLngLat(r);
        return { lng: wrap180(ll.x), lat: ll.y };
    },

    /**
     * 围绕光标缩放（球面缩放分支）：
     * 锚点在球面上 → 缩放后把「缩放前锚点处的地理坐标」重新放回锚点（精确解）；
     * 锚点在地平线外（太空）→ 回退到围绕屏幕中心。
     * @param nextZoom 目标 zoom（连续值）
     * @param anchor  鼠标屏幕位置
     */
    //@internal
    _globeZoomAround(nextZoom: number, anchor: Point): void {
        anchor = _asPoint(anchor);
        const startZoom = this.getZoom();
        if (Math.abs(nextZoom - startZoom) < 1e-9) {
            return;
        }
        // 锚点不在球面上（鼠标在地平线外的太空）→ 围绕屏幕中心缩放
        if (!this._globeIsPointOnSurface(anchor)) {
            this._zoomLevel = nextZoom;
            this._calcMatrices();
            return;
        }
        const zoomLoc = this._containerPointToSphereCoord(anchor);
        // 先缩放
        this._zoomLevel = nextZoom;
        this._calcMatrices();
        // 缩放后 zoomLoc 在屏幕上偏移到 cur；要把 (cur − anchor) 这段屏幕位移**平移**掉：
        // 让 zoomLoc 回到 anchor，地图内容需向 (anchor − cur) 方向移动，等价于把**中心**
        // 向 (cur − anchor) 方向移动（中心是地图上保持在屏幕中央的点）。
        // 例：zoomLoc 在锚点左上方（dx<0,dy<0），内容需右下移 → 新中心取屏幕中心左上方的点。
        // 【不用 versor】versor 是纯旋转，只在相机距离不变时精确；缩放改了相机距离，
        // 旋转后 zoomLoc 不保证落回锚点（实测偏心处偏 70–90px）。球面缩放需
        // 改用精确解而非四元数旋转；本实现的平移法天然与相机距离无关。
        let cur = this._sphereCoordToContainerPoint(zoomLoc);
        if (!isFinite(cur.x) || !isFinite(cur.y)) {
            return;
        }
        let dx = cur.x - anchor.x, dy = cur.y - anchor.y;
        if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) {
            return;
        }
        this._suppressRecenter = true;
        try {
            // 球面投影下中心平移量与屏幕位移非线性，单次平移只能近似；迭代 2–3 次即可
            // 收敛到亚像素（每次都用最新矩阵重新测量 zoomLoc 的屏幕位置）。
            const cx = (this.width || 1) / 2, cy = (this.height || 1) / 2;
            for (let i = 0; i < 4; i++) {
                if (Math.hypot(dx, dy) < 0.5) {
                    break;
                }
                // 目标：屏幕中心 + (cur − anchor) 处的地表坐标作为新中心
                const target = new Point(cx + dx, cy + dy);
                if (!this._globeIsPointOnSurface(target)) {
                    break; // 目标点落到球外（缩太多/太靠边）：放弃平移，保持当前状态
                }
                const newCenter = this._containerPointToSphereCoord(target);
                this._setPrjCoordAtOffsetToCenter(this.getProjection().project(newCenter, new Coordinate(0, 0)), new Point(0, 0));
                this._calcMatrices();
                cur = this._sphereCoordToContainerPoint(zoomLoc);
                if (!isFinite(cur.x) || !isFinite(cur.y)) {
                    break;
                }
                dx = cur.x - anchor.x;
                dy = cur.y - anchor.y;
            }
        } finally {
            this._suppressRecenter = false;
        }
    }
});

// ---- 球面交互常量（按球面相机求解方案推导）----
// 地平线外拖拽开始衰减的带宽（占地平线张角的比例）
const GLOBE_PAN_FALLOFF_BAND = 0.1;
// 地平线外拖拽可达的最大张角
const GLOBE_PAN_MAX_ANGLE = Math.PI * 0.98;
// 相机距离（单位球半径）超过该值才在 _globeVisibleLngLatExtent 里采地平线圆：
// z≈5 时 camDist≈2.05（球占屏 ~74%，地平线在视口内），z≥6 时 camDist≤1.52（球撑满视口）。
// 取 1.6 留出余量，保证 z5 临界处仍按地平线圆采样。
const GLOBE_HORIZON_SAMPLING_MAX_CAM_DIST = 1.6;
// 复用的临时向量
const GLOBE_TMP_NEAR: Vector3 = [0, 0, 0];
const GLOBE_TMP_FAR: Vector3 = [0, 0, 0];
const GLOBE_TMP_V_A: Vector3 = [0, 0, 0];
const GLOBE_TMP_V_B: Vector3 = [0, 0, 0];
const GLOBE_TMP_V_C: Vector3 = [0, 0, 0];
// _globeVisibleLngLatExtent 采样用的临时对象
const GLOBE_EXTENT_PT: Point = new Point(0, 0);
const GLOBE_EXTENT_V: Vector3 = [0, 0, 0];

/**
 * 角度归一到 (-180, 180]
 */
function wrap180(a: number): number {
    let r = (a + 180) % 360;
    if (r < 0) {
        r += 360;
    }
    return r - 180;
}

/**
 * 容器点归一化：接受 Point 或 [x, y] 数组（公共 API 允许数组，内部球面运算需要 .x/.y）
 */
function _asPoint(p: Point | number[]): Point {
    if (p && typeof (p as any).x === 'number') {
        return p as Point;
    }
    return new Point(p[0], p[1]);
}

/**
 * 坐标归一化：接受 Coordinate 或 [lng, lat] 数组
 */
function _asCoord(c: Coordinate | number[]): Coordinate {
    if (c && typeof (c as any).x === 'number') {
        return c as Coordinate;
    }
    return new Coordinate(c[0], c[1]);
}

/**
 * NDC → 世界坐标（用逆矩阵）
 */
function unprojectNDC(out: Vector3, x: number, y: number, z: number, inv: Matrix4): Vector3 {
    const w = inv[3] * x + inv[7] * y + inv[11] * z + inv[15];
    out[0] = (inv[0] * x + inv[4] * y + inv[8] * z + inv[12]) / w;
    out[1] = (inv[1] * x + inv[5] * y + inv[9] * z + inv[13]) / w;
    out[2] = (inv[2] * x + inv[6] * y + inv[10] * z + inv[14]) / w;
    return out;
}

export { WORLD_SIZE };
