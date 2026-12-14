precision mediump float;
#include <gl2_frag>

uniform sampler2D baseColorTexture;

uniform float opacity;
uniform vec4 baseColor;
uniform float alphaTest;

// cross-fade：淡入期间以已加载父级瓦片纹理
// 作为第二纹理做片元级 mix，进度 0 时整片显示父级内容（而非透出地图背景色），
// 进度 1 时完全切换到本级瓦片。父级 UV = offset + uv / scale（父级覆盖 2^k 倍面积）。
// cross-fade: mix the loaded parent tile texture under this tile
// at fragment level during fade-in; parent UV = offset + uv / scale.
#ifdef HAS_CROSSFADE
    uniform sampler2D fadeParentTexture;
    uniform float fadeMix;
    uniform vec2 fadeParentOffset;
    uniform float fadeParentScale;
#endif

#ifdef HAS_DEBUG
    uniform sampler2D debugTexture;
#endif

varying vec2 vTexCoord;

void main() {
    // globe：不做片元级地平线 discard（maptalks 让背面完全由顶点着色器的
    // 自定义裁剪 Z 承担）。片元级按插值后的球面向量 discard 会把地平线附近
    // 「部分顶点在背面」的大三角形可见部分也误裁掉，形成锯齿缺口。
    glFragColor = texture2D(baseColorTexture, vTexCoord);
    #ifdef HAS_CROSSFADE
        vec2 fadeParentUV = clamp(fadeParentOffset + vTexCoord / fadeParentScale, vec2(0.001), vec2(0.999));
        vec4 fadeParentColor = texture2D(fadeParentTexture, fadeParentUV);
        glFragColor = mix(fadeParentColor, glFragColor, fadeMix);
    #endif
    glFragColor *= baseColor;
    #ifdef HAS_DEBUG
        vec4 debugColor = texture2D(debugTexture, vTexCoord);
        glFragColor = vec4(debugColor.rgb + glFragColor.rgb * (1.0 - debugColor.a), debugColor.a + glFragColor.a * (1.0 - debugColor.a));
    #endif
    if (glFragColor.a < alphaTest) {
        discard;
    }
    glFragColor *= opacity;
    #if __VERSION__ == 100
        gl_FragColor = glFragColor;
    #endif
}
