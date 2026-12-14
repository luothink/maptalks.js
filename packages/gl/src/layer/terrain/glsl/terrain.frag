#define SHADER_NAME TERRAIN_MESH

precision mediump float;

uniform sampler2D skin;
uniform float polygonOpacity;
uniform float layerOpacity;
varying vec2 vUv;
// 【卷帘】卷帘蒙皮：分割线一侧改用第二张蒙皮纹理（swipeSkin）。
// 分割线在屏幕空间，用片元的 FBO 像素坐标 gl_FragCoord.x 与之比较：
//   swipeDir = +1：卷帘图层画在分割线左侧（x < swipeSplitX）
//   swipeDir = -1：卷帘图层画在分割线右侧（x > swipeSplitX）
#ifdef HAS_SWIPE_SKIN
    uniform sampler2D swipeSkin;
    uniform float swipeSplitX;
    uniform float swipeDir;
#endif
#include <mask_frag>
#if defined(HAS_SHADOWING) && !defined(HAS_BLOOM)
    #include <vsm_shadow_frag>
#endif
#if defined(HAS_COLORS)
    uniform sampler2D colorsTexture;
    uniform float colorsMin;
    uniform float colorsMax;
    varying float vAltitude;

    vec4 getColor() {
        float stop = clamp(vAltitude, colorsMin, colorsMax);
        float s = (stop - colorsMin) / (colorsMax - colorsMin);
        return texture2D(colorsTexture, vec2(s, 0.5));
    }
#else

#endif
void main() {
    vec2 uv = vec2(vUv);
    uv.y = 1.0 - uv.y;
    vec4 color = texture2D(skin, uv);
    #ifdef HAS_SWIPE_SKIN
        // 卷帘：片元落在卷帘一侧时改用卷帘蒙皮。
        // 蒙皮纹理是预乘 alpha 合成结果（terrain-skin: src one / dst one-minus-src-alpha），
        // 故用预乘 over 算子把卷帘蒙皮叠在主蒙皮之上：卷帘蒙皮中不透明的对比底图完整
        // 覆盖当前底图；尚未合成/未加载的透明区域自然透出主蒙皮（不会发黑发白）。
        float onSwipeSide = step(swipeDir * gl_FragCoord.x, swipeDir * swipeSplitX);
        vec4 swipeColor = texture2D(swipeSkin, uv);
        vec4 composited = swipeColor + color * (1.0 - swipeColor.a);
        color = mix(color, composited, onSwipeSide);
    #endif
    #if defined(HAS_COLORS)
        vec4 colors = getColor();
        color *= colors;
    #endif
    #if defined(HAS_SHADOWING) && !defined(HAS_BLOOM)
        float shadowCoeff = shadow_computeShadow();
        color.rgb = shadow_blend(color.rgb, shadowCoeff).rgb;
    #endif
    gl_FragColor = color * polygonOpacity * layerOpacity;
    #ifdef HAS_MASK_EXTENT
      gl_FragColor = setMask(gl_FragColor);
    #endif
}
