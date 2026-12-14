#define SHADER_NAME TERRAIN_SKIN

precision mediump float;
uniform float tileSize;
uniform float skinScale;
uniform sampler2D skinTexture;
uniform vec3 skinDim;
uniform float opacity;

void main() {
    // 除以2是因为瓦片实际的fbo是tileSize的2倍大
    vec2 fragCoord = gl_FragCoord.xy / skinScale;
    vec2 resolution = vec2(tileSize);
    vec2 uv = (fragCoord - skinDim.xy) /  (resolution * skinDim.z);
    // 【贴合优化】半 texel 外扩采样：多张蒙皮瓦片拼进同一 skin FBO 时，
    // 精确浮点对齐在共享边界处容易出现 1px 裂缝/黑线（UV 刚好出界输出透明）。
    // 将判定边界外扩半 texel 并 clamp 采样，把相邻瓦片的边界 texel 延展过缝，
    // 消除 hairline gap（相邻蒙皮瓦片在 MVT buffer 内本就绘制了重叠的世界
    // 对齐内容，外扩不会引入错位）。maptalks 的世界对齐与 CLAMP_TO_EDGE 保证该处理有效。
    vec2 texel = 1.0 / (resolution * skinScale);
    vec2 halfTexel = 0.5 * texel;
    if (uv.x >= -halfTexel.x && uv.x <= 1.0 + halfTexel.x && uv.y >= -halfTexel.y && uv.y <= 1.0 + halfTexel.y) {
        vec2 suv = clamp(uv, halfTexel, 1.0 - halfTexel);
        gl_FragColor = texture2D(skinTexture, suv) * opacity;
    } else {
        gl_FragColor = vec4(0.0);
    }
}
