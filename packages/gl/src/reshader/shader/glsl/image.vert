#include <gl2_vert>
attribute vec2 aPosition;
attribute vec2 aTexCoord;
uniform mat4 projViewModelMatrix;
varying vec2 vTexCoord;

// globe（球面投影）：HAS_GLOBE_MORPH 门控——mercator 下 shader 与旧版完全一致
// （uniform 未使用会被编译器剔除，不参与渲染路径），globe 下由 CPU 打开 define。
#ifdef HAS_GLOBE_MORPH
uniform mat4 uGlobeMatrix;
uniform float uGlobeTransition;
uniform float uGlobeRadius;
// 地平线裁剪平面（单位球空间，n·p + d >= 0 为可见侧）
uniform vec4 uGlobeHorizonPlane;
// 瓦片 mercator 原点 + 局部坐标缩放（vec4）；光栅瓦片的 aPosition 是 [0,1]²
uniform vec4 uGlobeTileMercator;

const float GLOBE_PI = 3.141592653589793;
const float GLOBE_TWO_PI = 6.283185307179586;

/**
 * mercator [0,1]² → ENU 单位球面向量。
 * Weierstrass 半角恒等式消去 atan/sin/cos（maptalks 的 mercator 到球面转换），
 * 避免 float32 在赤道附近因 2·atan(t) − π/2 抵消损失精度。
 */
vec3 globe_mercatorToSphere(vec2 m01) {
    float lng = m01.x * GLOBE_TWO_PI - GLOBE_PI;
    float sinLng = sin(lng);
    float cosLng = cos(lng);
    float my = clamp(m01.y, 0.0, 1.0);
    float e = exp(GLOBE_PI - GLOBE_TWO_PI * my);
    float e2 = e * e;
    float denom = e2 + 1.0;
    float sinPhi = (e2 - 1.0) / denom;
    float cosPhi = 2.0 * e / denom;
    return vec3(cosPhi * sinLng, sinPhi, cosPhi * cosLng);
}

/**
 * 地平线裁剪 Z（maptalks 的球面裁剪）：用自定义 Z 把背面半球
 * 推出深度范围。planeDist ≥ 0 可见 → Z = 1 − min(planeDist, 0.5) ∈ [0.5, 1]；
 * planeDist < 0（背面）→ Z > 1 被裁掉。maptalks 把平面值在可见侧钳到 0.5，
 * 让跨越相机前后的大三角形插值稳定，避免近地物体被远平面误裁。
 *
 * 【可见侧上限压到 0.995】相机贴近球面（z≥9，camDist≈1.05R）时可见区域几乎全在
 * 地平线附近，planeDist→0 使 Z→1.0，恰好卡在 far 平面边界，浮点误差下大片像素
 * 被误裁（表现为整屏只剩深色背景、边缘锯齿）。留 0.5% 余量避免贴边。
 */
float globeComputeClippingZ(vec3 sphere) {
    float z = 1.0 - min(dot(uGlobeHorizonPlane, vec4(sphere, 1.0)), 0.5);
    // 只钳可见侧（z ≤ 1）；背面 z > 1 保持不变，仍被深度范围裁掉
    return z > 1.0 ? z : min(z, 0.995);
}
#endif

void main() {
    gl_Position = projViewModelMatrix * vec4(aPosition, 0., 1.);
    vTexCoord = aTexCoord;
#ifdef HAS_GLOBE_MORPH
    if (uGlobeTransition > 0.0) {
        // 瓦片局部坐标 → mercator 归一化（瓦片原点 + 局部偏移，小量运算）。
        // aPosition.x ∈ [0,1]，aPosition.y ∈ [0,−1]（与平面 positionData 同向：
        // y=0 是瓦片北边，y=−1 是南边），故 mercator y 用 −aPosition.y。
        vec2 m01 = uGlobeTileMercator.xy + vec2(aPosition.x, -aPosition.y) * uGlobeTileMercator.zw;
        vec3 sphere = globe_mercatorToSphere(m01);
        // 单位球面向量（球心在原点），由 uGlobeMatrix 链末的 scale(R) 放大
        vec4 clipGlobe = uGlobeMatrix * vec4(sphere, 1.0);
        // 地平线裁剪：自定义 Z 覆盖投影 Z（背面半球 Z > 1 被深度范围裁掉）
        clipGlobe.z = globeComputeClippingZ(sphere) * clipGlobe.w;
        if (uGlobeTransition >= 0.999) {
            // 纯球面：直接输出
            gl_Position = clipGlobe;
        } else {
            // 过渡：在 **NDC（屏幕空间）** 按过渡系数混合平面与球面位置，再用球面 w 重组。
            // 直接 mix clip 四分量只在 flat/globe 共用同一投影矩阵时成立
            //（只有视图链不同），w 语义一致；maptalks 的 projViewModelMatrix（平面透视）与
            // uGlobeMatrix（球面透视）是两套独立相机（near/far、位置都不同），直接 mix
            // 齐次坐标无物理意义，故在 NDC 空间混合。
            // 【w 取球面】深度测试与地平线裁剪都以球面语义为准；z 用球面裁剪 Z，否则过渡区
            // 背面瓦片会在平面位置漏出来。光栅化的透视校正插值只要求同一三角形内各顶点
            // w 自洽（这里都是球面 w），不要求 w 与 xy 来自同一相机。
            vec2 ndcFlat = gl_Position.xy / gl_Position.w;
            vec2 ndcGlobe = clipGlobe.xy / clipGlobe.w;
            float w = clipGlobe.w;
            gl_Position = vec4(mix(ndcFlat, ndcGlobe, uGlobeTransition) * w, clipGlobe.z, w);
        }
    }
#endif
}
