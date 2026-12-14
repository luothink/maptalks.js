import * as maptalks from 'maptalks';
import { mat4 } from 'gl-matrix';

/**
 * globe 投影的 CPU 侧 uniform 供给与 painter 守卫。
 * vt / gl 两个包共用（经 @maptalks/gl 或 maptalks 命名空间可达）。
 *
 * uniform 约定（与 glsl chunk globe_vert 严格一致）：
 *  - uGlobeMatrix       球面 projViewMatrix（球心 (0,0,r)，世界居中原点）
 *  - uGlobeTransition   mercator(0)↔globe(1) 过渡系数（随 zoom 在 11→12 回落）
 *  - uGlobeRadius       球体半径（GL 点）
 *  - uGlobeHorizonPlane 地平线平面 [nx, ny, nz, d]（球心坐标系，>=0 为可见侧）
 *  - uGlobeModelMatrix  per-mesh 透传 mesh.localTransform（function-uniform）
 */

// GLSL 常量镜像：mercator 世界 GL 尺寸必须与 packages/maptalks Map.Globe.ts 一致
const GLOBE_WORLD_SIZE = 524288.0;

const globeUniformValues = {
    uGlobeMatrix: mat4.identity([] as any),
    uGlobeTransition: 0,
    uGlobeRadius: GLOBE_WORLD_SIZE / (2 * Math.PI),
    uGlobeHorizonPlane: [0, 0, 1, 0]
};

/**
 * 取全局 globe uniform（单例对象，数值由 map._calcGlobeMatrices 每帧刷新）。
 * transition === 0 时着色器 morph 直接早退，供给无副作用。
 *
 * @param context 可选，VT painter 的 renderContext。terrain skin 离屏 pass
 *   （context.isRenderingTerrainSkin）绘制的是「瓦片局部 0..1 坐标 → 瓦片纹理」
 *   （projViewMatrix = Identity，positionMatrix = terrainTransform 归一化矩阵），
 *   这套坐标不是 mercator 坐标；若仍按 globe 形变，着色器会把 UV 当经纬度做球面
 *   投影，整张蒙皮纹理被抹成从瓦片中心向外的放射状条纹（并随地形网格铺满全屏）。
 *   该 pass 必须强制 transition = 0，走平面路径。
 */
export function getGlobeUniformValues(map: any, context?: any) {
    if (!map || !(map._globeTransition > 0)) {
        globeUniformValues.uGlobeTransition = 0;
        return globeUniformValues;
    }
    globeUniformValues.uGlobeTransition = map._globeTransitionAtZoom ? map._globeTransitionAtZoom() : 0;
    if (globeUniformValues.uGlobeTransition <= 0) {
        return globeUniformValues;
    }
    if (context && context.isRenderingTerrainSkin) {
        globeUniformValues.uGlobeTransition = 0;
        return globeUniformValues;
    }
    if (map._globeProjViewMatrix) {
        mat4.copy(globeUniformValues.uGlobeMatrix, map._globeProjViewMatrix);
    }
    if (map._globeHorizonPlane) {
        const p = map._globeHorizonPlane;
        globeUniformValues.uGlobeHorizonPlane[0] = p[0];
        globeUniformValues.uGlobeHorizonPlane[1] = p[1];
        globeUniformValues.uGlobeHorizonPlane[2] = p[2];
        globeUniformValues.uGlobeHorizonPlane[3] = p[3];
    }
    // 球半径随 zoom 增长（球面投影下按世界尺寸/2π/cos(lat) 计算），由 map._calcGlobeMatrices 每帧刷新；
    // 着色器用它把海拔（世界单位）换算为单位球空间的径向增量。
    globeUniformValues.uGlobeRadius = map._globeRadius || GLOBE_WORLD_SIZE / (2 * Math.PI);
    return globeUniformValues;
}

/**
 * painter 是否应按 globe 渲染（着色器形变生效）。
 * transition 为 0 时即使供给 uniforms 也无视觉差异。
 */
export function isGlobeRendering(map: any): boolean {
    return !!(map && map._globeTransition > 0 && (!map._globeTransitionAtZoom || map._globeTransitionAtZoom() > 0));
}

/**
 * globe 模式下应跳过的不兼容绘制分支（地形/3d/gltf/water 等平面特化路径）
 * 供 GroupGLLayerRenderer / painter 的 sceneFilter 使用。
 */
export function skipLayerOnGlobe(layer: any): boolean {
    if (!layer || !layer.options) {
        return false;
    }
    const type = layer.getType ? layer.getType() : '';
    return type === 'TerrainLayer' || type === '3dtiles';
}

/**
 * 生成 per-mesh 的 uGlobeModelMatrix function-uniform（透传 modelMatrix）。
 * 每个 painter 实例化一次，闭包数组零分配。
 */
export function createGlobeModelMatrixUniform() {
    const matrix = mat4.identity([] as any);
    return {
        name: 'uGlobeModelMatrix',
        type: 'function',
        fn: function (context: any, props: any) {
            return mat4.copy(matrix, props['modelMatrix']);
        }
    };
}
