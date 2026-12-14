import QuadShader from '../shader/QuadShader.js';
import frag from './glsl/globe_sky.frag';
import vert from './glsl/globe_sky.vert';

/**
 * globe 天空着色器（程序化天空配置）。
 * 全屏 quad，片元里按视线方向计算 天空/地平线/雾 渐变、大气辉光与程序化星空。
 * 仅 WebGL 路径（globe 投影目前不进 WebGPU），故不提供 WGSL。
 */
class GlobeSkyShader extends QuadShader {
    constructor() {
        super({
            name: 'globeSky',
            vert,
            frag,
            extraCommandProps: {
                // 天空永远在最底层：关闭深度写入与测试
                depth: {
                    enable: true,
                    mask: false,
                    func: 'always'
                },
                stencil: {
                    enable: false
                },
                blend: {
                    enable: false
                },
                viewport: {
                    x: 0,
                    y: 0,
                    width: (_, props) => props['resolution'][0],
                    height: (_, props) => props['resolution'][1]
                }
            }
        });
        // 必须声明 GLSL 版本：frag 使用了 GLSL ES 300 特性（textureLod / out / gl2_frag 块），
        // 而 Shader.getVersion 只在 this.version === 300 时才注入 `#version 300 es`。
        // 缺失时 vert/frag 版本不匹配 → link 失败（"Fragment shader version does not match"）
        // → aPosition 取不到 location(-1) → drawArrays 报 INVALID_OPERATION 且零片元。
        // 与 SkyboxShader / PhongShader 等的写法保持一致。
        this.version = 300;
    }
}

export default GlobeSkyShader;
