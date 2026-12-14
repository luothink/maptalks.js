#if __VERSION__ == 100
  #ifdef GL_OES_standard_derivatives
    #extension GL_OES_standard_derivatives : enable
  #endif
  #ifdef GL_EXT_shader_texture_lod
    #extension GL_EXT_shader_texture_lod : enable
    #define skyboxTextureLod(tex, dir, lod) textureCubeLodEXT(tex, dir, lod)
  #else
    #define skyboxTextureLod(tex, dir, lod) textureCube(tex, dir, lod)
  #endif
#else
  #define skyboxTextureLod(tex, dir, lod) textureLod(tex, dir, lod)
#endif
precision highp float;
#include <gl2_frag>
#include <hsv_frag>

varying vec3 vViewDir;

// ---- 程序化天空的 7 个属性（CPU 侧解析后的值） ----
uniform vec3 uSkyColor;          // sky-color
uniform vec3 uHorizonColor;      // horizon-color
uniform vec3 uFogColor;          // fog-color
uniform float uSkyHorizonBlend;  // sky-horizon-blend  [0,1]
uniform float uHorizonFogBlend;  // horizon-fog-blend  [0,1]
uniform float uFogGroundBlend;   // fog-ground-blend   [0,1]
uniform float uAtmosphereBlend;  // atmosphere-blend   [0,1]

// ---- 球面相机（单位球空间） ----
uniform vec3 uGlobeCameraPos;    // 相机位置（球心在原点）
uniform float uSkyOpacity;       // 整体不透明度（相机升空后天空让位给大气/星空）

// ---- 星空 ----
uniform vec2 uResolution;
uniform float uStarIntensity;    // 星空强度 0 关闭
uniform float uTime;

// ---- maptalks 天空盒（lights.ambient.resource 存在时启用 HAS_SKYBOX） ----
#ifdef HAS_SKYBOX
    uniform samplerCube uSkyboxMap;
    // 偏移：0 为最低分辨率层（最模糊），用于背景更平滑；与 EnvironmentPainter 的 bias 一致
    uniform float uSkyboxBias;
    uniform float uSkyboxSize;
    uniform float uEnvironmentExposure;
    uniform float uBackgroundIntensity;
    uniform vec3 uHsv;
    // 天空盒朝向旋转（绕 z 轴），与 EnvironmentPainter 的 transformMatrix 同源
    uniform mat3 uSkyboxTransform;
#endif

// 大气层厚度 / 地球半径（100 km / 6371 km）
const float ATMOSPHERE_HEIGHT_TO_GLOBE_RADIUS = 100000.0 / 6371000.0;

// ---------- 程序化星空（hash 噪声，无需纹理） ----------
float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

// 基于视线方向的球面星空：把方向投到立方体的一个面再取网格，
// 保证视角旋转时星点稳定不滑动。
float starField(vec3 dir) {
    vec3 a = abs(dir);
    vec2 uv;
    float face;
    if (a.x >= a.y && a.x >= a.z) {
        uv = dir.yz / a.x; face = dir.x > 0.0 ? 0.0 : 1.0;
    } else if (a.y >= a.z) {
        uv = dir.xz / a.y; face = dir.y > 0.0 ? 2.0 : 3.0;
    } else {
        uv = dir.xy / a.z; face = dir.z > 0.0 ? 4.0 : 5.0;
    }
    float stars = 0.0;
    for (int layer = 0; layer < 2; layer++) {
        float scale = layer == 0 ? 220.0 : 480.0;
        float density = layer == 0 ? 0.085 : 0.16;
        vec2 g = (uv * 0.5 + 0.5) * scale + face * 97.0;
        vec2 cell = floor(g);
        vec2 f = fract(g);
        float h = hash12(cell + float(layer) * 13.7);
        if (h < density) {
            vec2 center = vec2(hash12(cell + 1.3), hash12(cell + 7.7)) * 0.6 + 0.2;
            float sizeHash = hash12(cell + 3.1);
            float size = mix(0.04, 0.11, sizeHash);
            float d = length(f - center);
            // 剖面用 pow(smoothstep, N) 把核心推向饱和、边缘锐利，
            // 而非原先从 size*0.5 起就衰减的软光斑（峰值仅 0.675，看起来灰暗）。
            // 指数取 2 而非 4：pow4 在 1080p 下星点会小到不足 1 像素而消失，
            // 需要 300 量级的 intensity 才能拉回；本引擎 star-intensity 语义是 0~几 的系数。
            float profile = pow(1.0 - smoothstep(0.0, size, d), 2.0);
            // 亮度随 size 哈希变化（大星更亮），与参考的 0.5 + 0.5 * sizeHash 一致
            float brightness = 0.5 + 0.5 * sizeHash;
            // 闪烁幅度收窄到 0.9~1.0，避免动画把平均亮度再压掉 25%
            float twinkle = 0.9 + 0.1 * sin(uTime * (1.5 + h * 4.0) + h * 40.0);
            // 第二层（远景小星）不再额外打 0.55 折，只靠更小的 size 自然变暗
            stars += profile * brightness * twinkle;
        }
    }
    return clamp(stars, 0.0, 1.0);
}

void main() {
    vec3 ray = normalize(vViewDir);
    float camDist = length(uGlobeCameraPos);
    float closestApproach = max(dot(ray, uGlobeCameraPos), 0.0);
    float lowestAltitude = sqrt(max(camDist * camDist - closestApproach * closestApproach, 0.0)) - 1.0;
    float atmosphereHeight = ATMOSPHERE_HEIGHT_TO_GLOBE_RADIUS;

    // 相机所处高度：在地表为 0，升到 10 倍大气厚度以外为 1
    float altitude = camDist - 1.0;
    float spaceFactor = smoothstep(atmosphereHeight, 10.0 * atmosphereHeight, altitude);

    // ---- 地平线带 ----
    float horizonBand = 1.0 - smoothstep(0.0, atmosphereHeight * 6.0, max(lowestAltitude, 0.0));

#ifdef HAS_SKYBOX
    // ===== maptalks 天空盒：按视线方向采样 cubemap（与 EnvironmentPainter 同一套参数语义） =====
    vec3 boxDir = uSkyboxTransform * ray;
    vec3 boxColor = skyboxTextureLod(uSkyboxMap, boxDir, uSkyboxBias).rgb;
    boxColor *= uEnvironmentExposure * uBackgroundIntensity;
    if (length(uHsv) > 0.0) {
        boxColor = hsv_apply(clamp(boxColor, 0.0, 1.0), uHsv);
    }
    vec3 sky = boxColor;
    // 相机升到太空后，天空盒是「地面视角的天空」，直接铺满会过曝成刺眼亮蓝。
    // 与 NO_SKYBOX 分支同口径：按 spaceFactor 压暗到深空色。
    vec3 spaceColor = mix(sky, vec3(0.012, 0.016, 0.035), spaceFactor * 0.92);
#else
    // ===== 程序化天空：天空 / 地平线 / 雾 三层渐变 =====
    vec3 horizon = mix(uHorizonColor, uFogColor, uHorizonFogBlend);
    float skyMix = pow(clamp(1.0 - horizonBand, 0.0, 1.0), 2.0);
    vec3 sky = mix(uSkyColor, horizon, 1.0 - skyMix);
    float fogBand = (1.0 - smoothstep(0.0, mix(0.35, 2.5, uFogGroundBlend), max(lowestAltitude, 0.0) / atmosphereHeight));
    sky = mix(sky, uFogColor, fogBand * uHorizonFogBlend * uFogGroundBlend);
    vec3 spaceColor = mix(sky, vec3(0.012, 0.016, 0.035), spaceFactor * 0.92);
#endif

    // ---- 大气辉光：球边缘向外衰减的亮边（atmosphere-blend） ----
    float glow = exp(-max(lowestAltitude, 0.0) / (atmosphereHeight * 1.6));
    glow *= step(0.0, lowestAltitude);
    vec3 atmosphere = mix(uHorizonColor, vec3(1.0), 0.35);
    sky = mix(sky, atmosphere, glow * uAtmosphereBlend * 0.85);
    spaceColor = mix(spaceColor, atmosphere, glow * uAtmosphereBlend * 0.9);

    // ---- 星空 ----
    // 注意：不要在 if 分支内调用 starField（程序在 swiftshader/ANGLE 下
    // 对「条件分支内的自定义函数调用 + 循环」编译产物 draw 时报 INVALID_OPERATION），
    // 无条件求值后按系数衰减。
    // uStarIntensity 允许 >1：放大后经 clamp 把星点核心顶到纯白，而暗星按比例提亮，整体观感更亮更锐。
    float stars = starField(ray) * uStarIntensity * spaceFactor * uSkyOpacity;
    spaceColor += vec3(clamp(stars, 0.0, 1.0));

    // 天空整体不透明度：相机贴近地面时 1，升空后让位（按空间因子衰减）
    float opacity = mix(1.0, 0.0, spaceFactor);
    vec3 color = mix(spaceColor, sky, opacity);

    // ---- 球体内像素不画天空 ----
    // lowestAltitude < 0 表示视线击中球面：此处应由瓦片覆盖，天空必须透明，
    // 否则极冠（mercator 投影 y=0 只到 85.05°，85°–90° 无瓦片数据）会透出天空色，
    // 表现为球顶的椭圆"缺口"。天空只应出现在球体轮廓之外。
    float outsideGlobe = smoothstep(-0.0005, 0.0005, lowestAltitude);
    // RGB 一并按 outsideGlobe 归零：天空 pass 关闭了 blend，直接写 FBO，
    // 预乘 alpha 管线要求透明像素的 RGB 也为 0。
    glFragColor = vec4(color * outsideGlobe, outsideGlobe);
}
