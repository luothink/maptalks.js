/**
 * globe（球面）投影顶点形变 chunk。
 *
 * 坐标与精度方案（采用瓦片局部坐标方案）：
 *  - 顶点着色器输入是**瓦片局部坐标**（vt: EXTENT 单位 0..8192；
 *    raster: [0,1]²），而不是世界坐标 —— 世界坐标量级 1e5，
 *    float32 的 ULP 达 0.0156（≈1.2 m），会在瓦片边界产生可见错位。
 *  - per-mesh uniform `uGlobeTileMercator` = vec4(瓦片 mercator 原点 x,
 *    瓦片 mercator 原点 y, 局部坐标 → mercator 的缩放 x, 缩放 y)，
 *    由 CPU 侧按瓦片精确计算（float64），着色器只做小量运算：
 *    mercator01 = uGlobeTileMercator.xy + local * uGlobeTileMercator.zw
 *  - mercator [0,1]² → ENU 单位球面向量（Weierstrass 半角恒等式消去
 *    float32 下 atan/exp 的精度损失，只保留 exp 与有理运算）。
 *  - 球心在 GL 世界原点，地球半径 R = worldSize / 2π（worldSize = 2^19 点），
 *    顶点着色器输出**单位球面向量**，由 uGlobeMatrix 链末的 scale(R) 放大。
 *  - 平面/球面双投影按 uGlobeTransition 插值（mercator↔globe 切换动画）。
 *
 * uniform 供给：
 *  - map 级：uGlobeMatrix（球面 projView）、uGlobeTransition、uGlobeRadius、
 *    uGlobeHorizonPlane（地平线平面 n·p + d ≥ 0 为可见侧）
 *  - mesh 级：uGlobeTileMercator（上面说明的 vec4）、uGlobeModelMatrix
 *    （瓦片 modelMatrix，用于取海拔 z）
 *
 * uGlobeTransition === 0 时 morph 直接返回平面裁剪坐标，无额外 GPU 开销；
 * 全链路 uniforms 常驻供给（regl 要求声明即供给），无 define 门控。
 *
 * 球面几何换算采用公开的标准公式推导实现，无第三方引擎代码依赖。
 */

uniform mat4 uGlobeMatrix;
uniform float uGlobeTransition;
uniform float uGlobeRadius;
uniform vec4 uGlobeHorizonPlane;
uniform mat4 uGlobeModelMatrix;
// 瓦片 mercator 原点 + 局部坐标缩放（vec4）
uniform vec4 uGlobeTileMercator;

const float GLOBE_PI = 3.141592653589793;
const float GLOBE_TWO_PI = 6.283185307179586;

/**
 * mercator [0,1]² → ENU 单位球面向量（x=东, y=北, z=朝向 lng=0 大圆）。
 * Weierstrass 恒等式：对 E = exp(π − 2π·my)，
 *   sinφ = (E² − 1) / (E² + 1)，cosφ = 2E / (E² + 1)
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
 * 核心：mercator↔globe 双投影插值。
 * @param clipFlat 平面渲染的最终裁剪坐标
 * @param tileLocal 瓦片局部坐标（与 uGlobeTileMercator 的约定一致）
 * @param positionMatrix mesh 的 positionMatrix
 */
vec4 globe_morph(vec4 clipFlat, vec2 tileLocal, mat4 positionMatrix) {
    if (uGlobeTransition <= 0.0) {
        return clipFlat;
    }
    // mercator [0,1]：瓦片原点 + 局部偏移（小量运算，float32 精度充足）
    vec2 m01 = uGlobeTileMercator.xy + tileLocal * uGlobeTileMercator.zw;
    vec3 sphere = globe_mercatorToSphere(m01);
    // 海拔（世界单位）：从 modelMatrix 与 positionMatrix 取 z
    vec4 local = vec4(tileLocal, 0.0, 1.0);
    float worldZ = (uGlobeModelMatrix * positionMatrix * local).z;
    // 海拔在**单位球空间**沿径向叠加（按 1 + 海拔/R 放大）：
    // 单位球面向量按该系数放大，uGlobeMatrix 链末的 scale(R) 统一放大到渲染单位。
    // 注意：这里必须传单位球面向量——uGlobeMatrix 已含 scale(R)，若先乘 R 会
    // 被二次放大到 R²（≈7e9），所有顶点被视锥裁掉，表现为整屏空白。
    vec3 elevated = sphere * (1.0 + worldZ / uGlobeRadius);
    vec4 clipGlobe = uGlobeMatrix * vec4(elevated, 1.0);
    // 地平线裁剪：自定义 Z（按地平线平面距离计算）——
    //   planeDist ≥ 0：可见半球，Z = 1 − min(planeDist, 0.5) ∈ [0.5, 1]
    //   planeDist < 0：背面半球，Z > 1 → 被深度范围裁掉
    // 可见侧钳到 0.5 的用意：跨越相机前后的大三角形在角点处
    // planeDist 差异大，若不钳制，近地内容会被插值推到远平面之外。
    // 【可见侧上限压到 0.995】相机贴近球面（z≥9）时可见区几乎全在地平线附近，
    // planeDist→0 使 Z→1.0 恰好卡在 far 边界，浮点误差下大片像素被误裁。
    // 只钳可见侧，背面 Z>1 保持被裁。
    float clipZ = 1.0 - min(dot(uGlobeHorizonPlane, vec4(elevated, 1.0)), 0.5);
    clipGlobe.z = (clipZ > 1.0 ? clipZ : min(clipZ, 0.995)) * clipGlobe.w;
    if (uGlobeTransition >= 0.999) {
        // 纯球面：无过渡，只做 globe 投影（直接返回球面裁剪结果）
        return clipGlobe;
    }
    // 过渡：采用分阶段插值方案——Z 只在过渡的**后半段**才引入
    // 球面剔除值（z_globeness_threshold = 0.2），否则过渡初期会把地平线附近
    // 的内容提前裁掉，出现「切换瞬间内容闪没」。
    const float z_globeness_threshold = 0.2;
    vec4 result = clipGlobe;
    result.z = mix(0.0, clipGlobe.z, clamp((uGlobeTransition - z_globeness_threshold) / (1.0 - z_globeness_threshold), 0.0, 1.0));
    result.xyw = mix(clipFlat.xyw, clipGlobe.xyw, uGlobeTransition);
    return result;
}

/**
 * 球面锚点 + 平面增量合成。
 * 用于「锚点在球面上、而屏幕空间偏移/挤出增量仍在平面裁剪空间」的图层
 * （线宽挤出、文字/图标偏移）：先算平面最终位置 flatFinal 与平面锚点 flatAnchor，
 * 再把二者的裁剪空间差值加到球面锚点上。
 * transition = 0 时结果恒等于 flatFinal（无副作用）。
 */
vec4 globe_morphWithOffset(vec4 flatFinal, vec4 flatAnchor, vec2 tileLocal, mat4 positionMatrix) {
    if (uGlobeTransition <= 0.0) {
        return flatFinal;
    }
    vec4 globeAnchor = globe_morph(flatAnchor, tileLocal, positionMatrix);
    return globeAnchor + (flatFinal - flatAnchor);
}
