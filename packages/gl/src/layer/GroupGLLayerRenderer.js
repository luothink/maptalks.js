import * as maptalks from 'maptalks';
import { vec2, vec3, mat4 } from 'gl-matrix';
import ShadowProcess from './shadow/ShadowProcess';
import * as reshader from '../reshader';
import GroundPainter from './GroundPainter';
import EnvironmentPainter from './EnvironmentPainter';
import GlobeSkyPainter from './GlobeSkyPainter';
import WeatherPainter from './weather/WeatherPainter';
import PostProcess from './postprocess/PostProcess.js';
import AnalysisPainter from '../analysis/AnalysisPainter.js';
import ScanEffectPainter from './effect/ScanEffectPainter.js';
import CanvasCompatible from './CanvasCompatible';

const { LayerAbstractRenderer } = maptalks.renderer;

const DEFAULT_LIGHT_DIRECTION = [1, 1, -1];

const MIN_SSR_PITCH = -0.001;
const NO_JITTER = [0, 0];

const noPostFilter = m => !m.bloom && !m.ssr;
const noBloomFilter = m => !m.bloom;
const noSsrFilter = m => !m.ssr;

const SSR_STATIC = 1;
const SSR_IN_ONE_FRAME = 2;

/**
 * globe 模式下应跳过的图层（平面特化渲染）。
 *
 * 【不能按类名判定】生产聚合包经 minify 后类名会被改成单字母（TerrainLayer → go 等），
 * `constructor.name === 'TerrainLayer'` 在压缩产物里永不命中，守卫形同虚设：
 * 地形网格每帧照常绘制却套着球面相机矩阵，高俯仰下被拉成整片竖向梳齿。
 * 改用与压缩无关的判定（按可靠性从高到低）：
 *  1. 身份：就是本 GroupGLLayer 持有的地形图层实例（getTerrainLayer()）；
 *  2. JSON type：maptalks.registerJSONType 注册的字符串字面量（TerrainLayer /
 *     Geo3DTilesLayer），getJSONType 内部按「构造器引用 === 注册类」比对，不受压缩影响；
 *  3. 实例属性 type（maptalks.three 的 ThreeLayer 在构造器里显式赋 'ThreeLayer'）。
 */
const GLOBE_INCOMPATIBLE_JSON_TYPES = {
    'TerrainLayer': 1,
    'Geo3DTilesLayer': 1
};

function isGlobeIncompatibleLayer(layer, groupLayer) {
    if (!layer) {
        return false;
    }
    if (groupLayer && typeof groupLayer.getTerrainLayer === 'function' && groupLayer.getTerrainLayer() === layer) {
        return true;
    }
    if (typeof layer.getJSONType === 'function') {
        // getJSONType 对未注册的类会 throw（普通瓦片层多半未注册），必须包住
        try {
            if (GLOBE_INCOMPATIBLE_JSON_TYPES[layer.getJSONType()]) {
                return true;
            }
        } catch (e) {
            // 未注册类型：不是目标图层
        }
    }
    // ThreeLayer：按 mercator 平面坐标布设 three.js 几何并直接消费 map 的
    // projMatrix/viewMatrix，globe 下这些矩阵是球面相机语义，几何会被投影成
    // 横跨全屏的错误图元，整体跳过。
    if (layer.type === 'ThreeLayer') {
        return true;
    }
    // 兜底：按 options 里的类型标记
    const type = layer.options && layer.options['type'];
    return type === 'TerrainLayer' || type === '3dtiles';
}

class GroupGLLayerRenderer extends CanvasCompatible(LayerAbstractRenderer) {

    setToRedraw() {
        this.setRetireFrames();
        super.setToRedraw();
    }

    onAdd() {
        super.onAdd();
        const map = this.getMap();
        const mapRenderer = map.getRenderer();
        if (mapRenderer.ready) {
            this.prepareCanvas();
        }
    }

    updateSceneConfig() {
        if (this._groundPainter) {
            this._groundPainter.update();
        }
        if (this._envPainter) {
            this._envPainter.update();
        }
        if (this._globeSkyPainter) {
            this._globeSkyPainter.update();
        }
        if (this._weatherPainter) {
            this._weatherPainter.update();
        }
        this.setToRedraw();
    }

    /**
     * 卷帘裁剪配置变化（GroupGLLayer#setSwipeClip / setSwipeClipPosition 调用）：
     * 让 GroupGLLayer 整体重绘一次，把新的裁剪矩形应用到子图层上。
     * Swipe clip changed: repaint the whole group once so child layers pick up
     * the new clip rect.
     */
    updateSwipeClip() {
        this.setToRedraw();
    }

    /**
     * 计算当前帧的卷帘裁剪矩形（设备像素，y 轴以左下角为原点，与 gl.scissor 一致）。
     * 未开启卷帘、容器尺寸无效或裁剪矩形面积 为 0 时返回 null（表示不裁剪）。
     *
     * Compute the swipe clip rect in device pixels (origin at bottom-left, same
     * as gl.scissor). Returns null when swipe is off / the rect is empty.
     * @internal
     */
    _getSwipeClipRect() {
        const clip = this.layer['_swipeClip'];
        if (!clip || !clip.layers || !clip.layers.length) {
            return null;
        }
        const canvas = this.canvas;
        const width = canvas && canvas.width;
        const height = canvas && canvas.height;
        if (!width || !height) {
            return null;
        }
        // 分割线位置按设备像素取整，保证分割线落在物理像素上（不出现半像素缝隙）
        const x = Math.round(Math.min(1, Math.max(0, clip.position)) * width);
        if (clip.direction === 'right') {
            // 画右侧：[x, width]
            if (x >= width) {
                return null;
            }
            return [x, 0, width - x, height];
        }
        // 画左侧：[0, x]
        if (x <= 0) {
            return null;
        }
        return [0, 0, x, height];
    }

    /**
     * 判断子图层是否参与卷帘裁剪（是否在 _swipeClip.layers 里）。
     * @internal
     */
    _isSwipeClipLayer(layer) {
        const clip = this.layer['_swipeClip'];
        if (!clip || !clip.layers || !clip.layers.length || !layer) {
            return false;
        }
        return clip.layers.indexOf(layer.getId()) >= 0;
    }

    /**
     * 开启 GPU scissor 裁剪。
     *
     * 【为什么直接用 raw GL 而不是 regl 的 scissor 属性】regl 给每条 command 维护一份
     * 「期望状态」，命令开始时把期望值同步到 GL（emitPollState）。引擎里所有 command 都
     * 没有声明 scissor，期望值恒为 false 且与影子记录一致，因此 regl 永远不会主动发
     * gl.disable(SCISSOR_TEST)——外部设置的 scissor 会在各 command 之间原样保留。
     * 反之若把 scissor 做成 regl 属性，一旦某条命令声明过，影子会记住 enable=true，
     * 之后所有未声明的命令都会被 regl 主动关掉 scissor，卷帘开关前后的行为就不一致。
     * 因此 scissor 的开/关全部由本方法与 _disableSwipeClip 显式管理，
     * 并用 try/finally 保证任何异常都不会把 scissor 泄漏到后续绘制。
     *
     * Enable the GPU scissor test using raw GL calls (regl-agnostic, see comment).
     */
    _enableSwipeClip(rect) {
        const gl = this.gl;
        if (!gl || !rect) {
            return;
        }
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(rect[0], rect[1], rect[2], rect[3]);
    }

    /**
     * 关闭 GPU scissor 裁剪（与 _enableSwipeClip 成对出现）。
     * Disable the GPU scissor test (paired with _enableSwipeClip).
     */
    _disableSwipeClip() {
        const gl = this.gl;
        if (!gl) {
            return;
        }
        gl.disable(gl.SCISSOR_TEST);
    }


    render(...args) {
        if (!this.getMap() || !this.layer.isVisible()) {
            return;
        }
        this.forEachRenderer((renderer) => {
            if (renderer['_replacedDrawFn']) {
                return;
            }
            renderer.draw = this._buildDrawFn(renderer.draw);
            renderer.drawOnInteracting = this._buildDrawOnInteractingFn(renderer.drawOnInteracting);
            renderer.setToRedraw = this._buildSetToRedrawFn(renderer.setToRedraw);
            renderer['_replacedDrawFn'] = true;
        });
        this.prepareRender();
        this.prepareCanvas();
        this.layer._updatePolygonOffset();
        this['_toRedraw'] = false;
        // 消费子层的重绘请求：本帧即将全量渲染所有子层，render() 之前收到的
        // _toRedraw 请求都已满足。若不清除，子层（如矢量切片管网）的一次性
        // _toRedraw 置位将永远无人消费——顶层 drawLayers 只消费顶层 layer 的
        // 标志，gl 子层的标志没有任何清理路径，testIfNeedRedraw 便每帧返回
        // true，造成缩放停止后整个 GL 场景呼吸式持续重绘。
        // Consume child layers' _toRedraw: this frame repaints every child layer,
        // so all requests made before it are satisfied. Child-layer flags would
        // otherwise never be cleared (top-level drawLayers only consumes the top
        // layer's flag), making testIfNeedRedraw return true forever and causing
        // perpetual "breathing" repaints after a zoom ends.
        const layers = this._getLayers();
        for (let i = 0, len = layers.length; i < len; i++) {
            const r = layers[i] && layers[i].getRenderer();
            if (r && r['_toRedraw']) {
                r['_toRedraw'] = false;
            }
        }
        this._renderChildLayers('render', args);
        this._renderOutlines();
        this._postProcess();
    }

    prepareCanvas() {
        super.prepareCanvas();
        this.resizeCanvas();
        this.forEachRenderer(renderer => {
            renderer.prepareCanvas();
        });
    }

    drawOnInteracting(...args) {
        if (!this.getMap() || !this.layer.isVisible()) {
            return;
        }
        // 记录交互帧绘制开始时间，用于计算真实 GL 渲染耗时。
        // Mark the start of this interacting-frame draw to measure actual GL render cost.
        const t = maptalks.Util.now();
        this.layer._updatePolygonOffset();
        this['_toRedraw'] = false;
        this._renderChildLayers('drawOnInteracting', args);
        this._renderOutlines();
        this._postProcess();
        //回写交互帧真实渲染耗时，供 MapCanvasRenderer 的 fpsOnInteracting 帧预算（inTime）判断使用，
        //避免 _drawTime 陈旧导致 inTime 恒 true 而每帧全量重绘 GL，让重绘耗时超过帧预算时自动降频
        // Write back the actual interacting-frame render duration so MapCanvasRenderer's fpsOnInteracting budget (inTime) uses fresh data;
        // stale _drawTime otherwise keeps inTime=true and forces a full GL repaint every frame, defeating the auto-throttle when rendering exceeds the frame budget.
        this._drawTime = maptalks.Util.now() - t;
    }

    _renderChildLayers(methodName, args) {
        this._renderMode = 'default';
        // 每帧推进地形开启/关闭的透明度淡入淡出（会自动请求重绘直到动画结束）
        // Advance the terrain enable/disable opacity fade every frame
        // (it schedules a redraw until the animation finishes).
        if (this.layer._updateTerrainFade) {
            this.layer._updateTerrainFade();
        }
        const hasRenderTarget = this.hasRenderTarget();
        const drawContext = this._getDrawContext(args);
        if (hasRenderTarget) {
            // reset renderTarget before drawing ground and child layers
            this._drawContext.renderTarget = this._getFramebufferTarget();
            // 离屏目标跨帧复用；在绘制天空、ground 和子层前统一重置 color/depth/stencil，
            // 避免上一帧的颜色、深度或模板状态泄漏到当前帧。
            this._clearFramebuffers(true);
        }
        // globe 投影下跳过环境背景（skybox quad）：它用 mercator 平面相机的
        // projMatrix·viewMatrix 投影全屏背景，而 globe 的图层走球面相机链，两者不匹配，
        // 平面 skybox 会以不透明方式铺满整屏、盖住球面（表现为切 globe 后整屏白）。
        // IBL 环境光照仍供 lit 图层使用，只是不绘制背景 quad。
        if (!this._isGlobeRendering()) {
            this._envPainter.paint(drawContext);
        } else if (this._globeSkyPainter) {
            // globe：改用球面相机的天空绘制器（maptalks 的 sky 配置：天空渐变 + 大气辉光 + 星空）。
            // 未配置 sceneConfig.sky 时 isEnable 为 false，球外区域维持透出页面背景。
            this._globeSkyPainter.paint(drawContext);
        }
        //如果放到图层后画，会出现透明图层下的ground消失的问题，#145
        this.drawGround(true);
        if (!hasRenderTarget) {
            // 直接渲染到默认帧缓冲时，先用可配置底色铺底，避免半透明图层透出页面白底
            // When rendering straight into the default framebuffer, lay down the
            // configurable background color first so semi-transparent layers reveal
            // the background instead of the page's white backface.
            this._clearBackgroundColor();
            this._renderInMode('default', null, methodName, args, true);
            return;
        }
        // const fGL = this.reglGL;

        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        const ssrMode = this.isSSROn();

        // const enableTAA = this.isEnableTAA();
        // const jitter = drawContext.jitter;
        drawContext.jitter = NO_JITTER;
        const groundConfig = this.layer.getGroundConfig();
        drawContext.hasSSRGround = !!(ssrMode && groundConfig && groundConfig.enable && groundConfig.symbol && groundConfig.symbol.ssr);
        // fGL.resetDrawCalls();
        // this._renderInMode(enableTAA ? 'fxaaBeforeTaa' : 'fxaa', this._targetFBO, methodName, args);
        this._renderInMode('default', this._targetFBO, methodName, args, true);
        // this._fxaaDrawCount = fGL.getDrawCalls();

        // 重用上一帧的深度纹理，先绘制ssr图形
        // 解决因TAA jitter偏转，造成的ssr图形与taa图形的空白缝隙问题
        // #1545 SSR_ONE_FRAME模式里，建筑透明时，ssr后画会造成建筑后的ssr图形丢失，改为永远在每帧的开始，都绘制ssr图形
        if (ssrMode) {
            this._postProcessor.drawSSR(this._blitDepthTex(), this._targetFBO);
        }



        // if (enableTAA) {
        //     const map = this.getMap();
        //     const needRefresh = this._postProcessor.isTaaNeedRedraw() || this._needRetireFrames || map.getRenderer().isViewChanged();
        //     drawContext.jitter = needRefresh ? jitter : this._jitGetter.getAverage();
        //     drawContext.onlyUpdateDepthInTaa = !needRefresh;
        //     let taaFBO = this._taaFBO;
        //     if (!taaFBO) {
        //         const regl = this.regl;
        //         const info = this.createFBOInfo(config, this._depthTex);
        //         taaFBO = this._taaFBO = regl.framebuffer(info);
        //     } else if (taaFBO.width !== this._targetFBO.width || taaFBO.height !== this._targetFBO.height) {
        //         taaFBO.resize(this._targetFBO.width, this._targetFBO.height);
        //     }
        //     fGL.resetDrawCalls();
        //     this._renderInMode('taa', taaFBO, methodName, args);
        //     this._taaDrawCount = fGL.getDrawCalls();
        //     delete drawContext.onlyUpdateDepthInTaa;
        //     drawContext.jitter = NO_JITTER;

        //     let fxaaFBO = this._fxaaFBO;
        //     if (!fxaaFBO) {
        //         const regl = this.regl;
        //         const info = this.createFBOInfo(config, this._depthTex);
        //         fxaaFBO = this._fxaaFBO = regl.framebuffer(info);
        //     } else if (fxaaFBO.width !== this._targetFBO.width || fxaaFBO.height !== this._targetFBO.height) {
        //         fxaaFBO.resize(this._targetFBO.width, this._targetFBO.height);
        //     }
        //     fGL.resetDrawCalls();
        //     this._renderInMode('fxaaAfterTaa', this._fxaaFBO, methodName, args);
        //     this._fxaaAfterTaaDrawCount = fGL.getDrawCalls();
        // } else if (this._taaFBO) {
        //     this._taaFBO.destroy();
        //     this._fxaaFBO.destroy();
        //     delete this._taaFBO;
        //     delete this._fxaaFBO;
        //     delete this._fxaaAfterTaaDrawCount;
        // }

        // let tex = this._fxaaFBO ? this._getFBOColor(this._fxaaFBO) : this._getFBOColor(this._targetFBO);

        // bloom的绘制放在ssr之前，更新深度缓冲，避免ssr绘制时，深度值不正确
        const enableBloom = config.bloom && config.bloom.enable;
        if (enableBloom) {
            this._bloomPainted = this._postProcessor.drawBloom(this._depthTex);
        }

        // ssr如果放到noAa之后，ssr图形会遮住noAa中的图形
        if (ssrMode === SSR_IN_ONE_FRAME) {
            this._postProcessor.drawSSR(this._blitDepthTex(), this._targetFBO, true);
        }

        // noAa的绘制放在bloom后，避免noAa的数据覆盖了bloom效果
        // this.resetDrawCalls();
        // this._renderInMode('noAa', this._noAaFBO, methodName, args);
        // this._noaaDrawCount = fGL.getDrawCalls();

        // this.resetDrawCalls();
        // this._renderInMode('point', this._pointFBO, methodName, args, true);
        this._weatherPainter.renderScene(drawContext);
        // this._pointDrawCount = fGL.getDrawCalls();

        // return tex;
    }

    _renderInMode(mode, fbo, methodName, args, isFinalRender) {
        //noAA需要最后绘制，如果有noAa的图层，分为aa和noAa两个阶段分别绘制
        this._renderMode = mode;
        const drawContext = this._getDrawContext(args);
        drawContext.renderMode = this._renderMode;
        if (drawContext.renderTarget) {
            drawContext.renderTarget.fbo = fbo;
        }
        if (isFinalRender) {
            drawContext.isFinalRender = true;
        }
        // globe 投影：地形与 3dtiles 为平面特化渲染（mercator 平面网格/相机），
        // 球面下几何语义错误，整个跳过（maptalks 在 globe 下跳过 terrain/3dtiles 的守卫）
        const globeOn = this._isGlobeRendering();

        // 卷帘：clipLayers 中的子图层只在分割线一侧绘制（GPU scissor），其余子图层两侧照常绘制。
        // 【每个图层都显式设置 scissor，不依赖上一图层留下的状态】子图层内部可能用各自的
        // 状态管理重置 GL（three.js 渲染前会 disable(SCISSOR_TEST) 并重置 scissor box，
        // regl 在部分路径也会重置），所以被裁剪图层每次绘制前都重新 enable + scissor，
        // 普通图层每次绘制前都 disable。每图层仅 2 次 GL 调用，开销可忽略。
        const swipeClipRect = this._getSwipeClipRect();
        const clipEnabled = !!swipeClipRect;
        try {
            this.forEachRenderer((renderer, layer) => {
                if (!layer || !layer.isVisible()) {
                    return;
                }
                if (globeOn && isGlobeIncompatibleLayer(layer, this.layer)) {
                    // 被跳过的图层本帧不绘制，其 _toRedraw 标志没人消费（正常是在 draw 开头清零的），
                    // 会一直挂着：切回平面的瞬间触发一次多余的全量重绘，任何读到它的路径也会被误触发。
                    // 这里替 draw 把它消费掉。
                    if (renderer && renderer['_toRedraw']) {
                        renderer['_toRedraw'] = false;
                    }
                    return;
                }
                const clipThisLayer = clipEnabled && this._isSwipeClipLayer(layer);
                if (clipThisLayer) {
                    this._enableSwipeClip(swipeClipRect);
                } else if (clipEnabled) {
                    this._disableSwipeClip();
                }
                this.clearStencil(renderer, fbo);
                renderer[methodName].apply(renderer, args);
            });
        } finally {
            // 循环结束（含子图层抛异常）必须关闭 scissor，否则会泄漏到后续的
            // 后处理 / 上屏 / 其它 GroupGLLayer，画面被永久裁掉一块
            if (clipEnabled) {
                this._disableSwipeClip();
            }
        }
    }

    getDepthTexture() {
        const renderTarget = this._drawContext && this._drawContext.renderTarget;
        const fbo = renderTarget && renderTarget.fbo;
        return fbo && getDepthTexture(fbo);
    }

    _getDrawContext(args) {
        let timestamp = args[0];
        if (!isNumber(timestamp)) {
            timestamp = args[1];
        }
        if (timestamp !== this._contextFrameTime) {
            this.forEachRenderer((renderer, layer) => {
                if (!layer.isVisible()) {
                    return;
                }
                if (renderer.needRetireFrames && renderer.needRetireFrames()) {
                    this.setRetireFrames();
                }
            });
            this._drawContext = this._prepareDrawContext(timestamp);
            this._contextFrameTime = timestamp;
            this._frameEvent = isNumber(args[0]) ? null : args[0];
        }
        return this._drawContext;
    }

    _renderOutlines() {
        if (!this.isEnableOutline()) {
            return;
        }
        const fbo = this._getOutlineFBO();

        this.resetDrawCalls();
        this.forEachRenderer((renderer, layer) => {
            if (!layer.isVisible()) {
                return;
            }
            if (renderer.drawOutline) {
                renderer.drawOutline(fbo);
            }
        });
        this._outlineCounts = this.getDrawCalls();
    }

    _getOutlineFBO() {
        const { width, height } = this.canvas;
        let fbo = this._outlineFBO;
        if (!fbo) {
            const isWebGPU = this.device && this.device.wgpu;
            const format = isWebGPU ? 'rgba' : 'rgba4';
            const isAntialias = this.layer.options.antialias;
            const sampleCount = isAntialias ? 4 : 1;
            const outlineTex = this.device.texture({
                width: width,
                height: height,
                format,
                // needed by webgpu
                sampleCount
            });
            fbo = this._outlineFBO = this.device.framebuffer({
                width: width,
                height: height,
                colors: [outlineTex],
                depth: false,
                stencil: false
            });
        } else if (width !== fbo.width || height !== fbo.height) {
            fbo.resize(width, height);
        }
        return fbo;
    }

    _getFBOColor(fbo) {
        if (this._isUseMultiSample()) {
            const blitFBO = this._getBlitFBO(fbo);
            if (blitFBO.width !== fbo.width || blitFBO.height !== fbo.height) {
                blitFBO.resize(fbo.width, fbo.height);
            } else {
                this.regl.clear({
                    color: [0, 0, 0, 0],
                    framebuffer: blitFBO
                });
            }
            blitFBO.blit(fbo);
            return blitFBO.color[0];
        } else {
            return fbo.color[0];
        }
    }

    _blitDepthTex() {
        const isWebGPU = !!this.device.wgpu;
        if (isWebGPU || this._depthTex.subimage) {
            return this._depthTex;
        }
        const { width, height } = this._depthTex;
        // multi sampled depth stencil renderbuffer
        if (!this._blitDepthFBO) {
            const regl = this.regl;
            const depthStencilTexture = regl.texture({
                min: 'nearest',
                mag: 'nearest',
                mipmap: false,
                type: 'depth stencil',
                width,
                height,
                format: 'depth stencil'
            });
            const rb = regl.renderbuffer({
                width,
                height,
                format: 'rgba4'
            });
            const info = {
                depthStencil: depthStencilTexture,
                colors: [rb],
                colorFormat: 'rgba4',
                width,
                height
            };
            this._blitDepthFBO = regl.framebuffer(info);
        }
        if (this._blitDepthFBO.width !== width || this._blitDepthFBO.height !== height) {
            this._blitDepthFBO.resize(width, height);
        }
        this.regl.clear({
            color: [0, 0, 0, 0],
            depth: 1,
            framebuffer: this._blitDepthFBO
        });
        this._blitDepthFBO.blit(this._targetFBO, 0x00000100, 'nearest');
        return this._blitDepthFBO.depthStencil;
    }

    _getBlitFBO(fbo) {
        if (!this._blitFBOs) {
            this._blitFBOs = [];
        }
        if (!fbo._blitFBO) {
            const info = this._createSimpleFBOInfo(true, fbo.width, fbo.height);
            const blitFbo = this.regl.framebuffer(info);
            this._blitFBOs.push(blitFbo);
            fbo._blitFBO = blitFbo;
        }
        return fbo._blitFBO;
    }

    _isUseMultiSample() {
        if (this.device && this.device.wgpu) {
            // in webgpu, multisample is set in device.createPipeline, doesn't need further more setup.
            return false;
        }
        const regl = this.regl;
        const isWebGL2 = regl.limits['version'].indexOf('WebGL 2.0') === 0;
        return isWebGL2 && this.layer.options.antialias;
    }

    hasRenderTarget() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        if (!config || !config.enable) {
            return false;
        }
        return true;
    }

    testIfNeedRedraw() {
        if (this.layer.options['forceRedrawPerFrame']) {
            return true;
        }
        if (this['_toRedraw']) {
            this['_toRedraw'] = false;
            return true;
        }
        const map = this.getMap();
        if (map.isInteracting() && (this._groundPainter && this._groundPainter.isEnable() || this._envPainter && this._envPainter.isEnable())) {
            return true;
        }
        if (this._weatherPainter && this._weatherPainter.isAnimating()) {
            return true;
        }
        if (this.isEnableScanEffect()) {
            return true;
        }
        // globe 渲染中不向地形渲染器询问重绘需求：globe 下地形的 draw 被整体跳过
        // （见 _renderInMode 的 isGlobeIncompatibleLayer），它「瓦片在加载 / 蒙皮未完成」的
        // 重绘请求永远不会被 draw 消费清零。若仍在此处询问，就会每帧都被告知要重绘、
        // 每帧都不画地形、永远停不下来——画面完全静止却持续以 ~5fps 全量重绘
        // （实测地形开启后 renders 15 次/3s、掉到 7fps；地形关闭后为 0 次、27fps）。
        const globeOn = this._isGlobeRendering();
        const terrainLayer = this.layer.getTerrainLayer();
        if (terrainLayer && !globeOn) {
            const renderer = terrainLayer.getRenderer();
            if (renderer && renderer.testIfNeedRedraw()) {
                this._needUpdateSSR = true;
                return true;
            }
        }
        const layers = this._getLayers();
        for (const layer of layers) {
            if (!layer) {
                continue;
            }
            // 跳过不可见子层：drawLayers 不会绘制它，其渲染器上的 _toRedraw
            // 请求永远得不到消费清零。若让隐藏子层参与本判定，一条陈旧的
            // _toRedraw（例如隐藏的标注/蒙皮层）就会让 GroupGLLayer 每帧
            // 全量重绘所有子层（含 three.js 场景），空闲时帧率骤降。
            // Skip invisible child layers: drawLayers skips them, so their
            // _toRedraw flag is never consumed. A stale flag on a hidden
            // layer (labels/skin) would otherwise force a full-scene repaint
            // every frame and tank the idle FPS.
            if (!layer.isVisible()) {
                continue;
            }
            // 同理：globe 下被守卫跳过的平面特化图层本帧不会绘制，其重绘请求同样无人消费
            if (globeOn && isGlobeIncompatibleLayer(layer, this.layer)) {
                continue;
            }
            const renderer = layer.getRenderer();
            if (renderer && renderer.testIfNeedRedraw()) {
                // 如果图层发生变化，保存的depthTexture可能发生变化，所以ssr需要多重绘一次，更新depthTexture
                this._needUpdateSSR = true;
                return true;
            }
        }
        return false;
    }

    // _isLayerEnableTAA(renderer) {
    //     return this.isEnableTAA() && renderer.supportRenderMode && renderer.supportRenderMode('taa');
    // }

    isRenderComplete() {
        const layers = this._getLayers();
        for (const layer of layers) {
            const renderer = layer.getRenderer();
            if (renderer && !renderer.isRenderComplete()) {
                return false;
            }
        }
        return true;
    }

    mustRenderOnInteracting() {
        const layers = this._getLayers();
        for (const layer of layers) {
            const renderer = layer.getRenderer();
            if (renderer && renderer.mustRenderOnInteracting()) {
                return true;
            }
        }
        return false;
    }

    isCanvasUpdated() {
        if (super.isCanvasUpdated()) {
            return true;
        }
        const layers = this._getLayers();
        for (const layer of layers) {
            const renderer = layer.getRenderer();
            if (renderer && renderer.isCanvasUpdated()) {
                return true;
            }
        }
        return false;
    }

    isBlank() {
        if (this._groundPainter && this._groundPainter.isEnable()) {
            return false;
        }
        if (this._envPainter && this._envPainter.isEnable()) {
            return false;
        }
        if (this._globeSkyPainter && this._globeSkyPainter.isEnable()) {
            return false;
        }
        const terrainLayer = this.layer.getTerrainLayer();
        if (terrainLayer) {
            const renderer = terrainLayer.getRenderer();
            if (renderer && !renderer.isBlank()) {
                return false;
            }
        }
        const layers = this._getLayers();
        for (const layer of layers) {
            const renderer = layer.getRenderer();
            if (renderer && !renderer.isBlank()) {
                return false;
            }
        }
        return true;
    }

    initContext() {
        super.initContext();
        if (!this.context) {
            return;
        }
        this.forEachRenderer(renderer => {
            if (renderer.canvas) {
                renderer.initContext();
            }
        });
        const layer = this.layer;
        const { regl, gl, reglGL, device } = this.context;
        this.device = device || regl;
        this.regl = regl;
        this.reglGL = reglGL;
        this.gl = gl;
        // 为老的webgl插件提供兼容性
        this.canvas.gl = this.gl;
        this._jitter = [0, 0];
        const graphics = regl || device;
        this._groundPainter = new GroundPainter(graphics, this.layer);
        this._envPainter = new EnvironmentPainter(graphics, this.layer);
        this._globeSkyPainter = new GlobeSkyPainter(graphics, this.layer);
        const weatherConfig = this.layer.getWeatherConfig();
        this._weatherPainter = new WeatherPainter(graphics, layer, weatherConfig);
        this._analysisPainter = new AnalysisPainter(graphics, layer);
        this._scanEffectPainter = new ScanEffectPainter(graphics, layer);

        const sceneConfig = this.layer._getSceneConfig() || {};
        const config = sceneConfig && sceneConfig.postProcess;
        const ratio = config && config.antialias && config.antialias.jitterRatio || 0.2;
        this._jitGetter = new reshader.Jitter(ratio);
        this._postProcessor = new PostProcess(graphics, this.layer, this._jitGetter);

        this._shadowProcess = new ShadowProcess(graphics, this.layer);
    }

    clearContext() {
        super.clearContext();
        this._clearFramebuffers();
    }


    _clearFramebuffers(forceClearColor) {
        const device = this.device;
        const mapRenderer = this.getMap().getRenderer();
        let clearOptions = {
            color: [0, 0, 0, 0],
            depth: 1,
            stencil: 0
        };
        // 配置了底色时始终用它清屏（替代透明黑），否则维持原有透明清屏行为
        // Always clear with the configured background color when present
        // (instead of transparent black); otherwise keep the original behaviour.
        const bgColor = this.layer._getBackgroundColor && this.layer._getBackgroundColor();
        if (bgColor) {
            clearOptions.color = bgColor;
        } else if (!forceClearColor && (mapRenderer.isWebGL() || mapRenderer.isWebGPU())) {
            delete clearOptions.color;
        }
        if (this._targetFBO) {
            clearOptions.framebuffer = this._targetFBO;
            device.clear(clearOptions);
        }
        if (this._outlineFBO) {
            clearOptions.framebuffer = this._outlineFBO;
            device.clear(clearOptions);
        }
    }

    /**
     * 用可配置底色清屏当前绑定的帧缓冲（无底色或全透明时不做任何事）。
     * Clear the currently bound framebuffer with the configurable background
     * color (no-op when unset or fully transparent).
     */
    _clearBackgroundColor() {
        const bgColor = this.layer._getBackgroundColor && this.layer._getBackgroundColor();
        if (!bgColor || bgColor[3] <= 0) {
            return;
        }
        this.device.clear({
            color: bgColor,
            depth: 1,
            stencil: 0
        });
    }

    resizeCanvas() {
        const width = this.canvas.width;
        const height = this.canvas.height;
        if (this._targetFBO && (this._targetFBO.width !== width ||
            this._targetFBO.height !== height)) {
            super.resizeCanvas();
            this._targetFBO.resize(width, height);
            // this._noAaFBO.resize(width, height);
            // this._pointFBO.resize(width, height);
            // if (this._taaFBO) {
            //     this._taaFBO.resize(width, height);
            // }
            // if (this._fxaaFBO) {
            //     this._fxaaFBO.resize(width, height);
            // }
            this._clearFramebuffers();
            this.forEachRenderer(renderer => {
                if (renderer.canvas) {
                    renderer.resizeCanvas();
                }
            });
        }

    }

    _getLayers() {
        return this.layer._getLayers();
    }

    forEachRenderer(fn) {
        const layers = this._getLayers();
        for (const layer of layers) {
            if (!layer.isVisible() || !layer.options['renderBeforeTerrain']) {
                continue;
            }
            const renderer = layer.getRenderer();
            if (renderer) {
                fn(renderer, layer);
            }
        }
        const terrainLayer = this.layer.getTerrainLayer();
        if (terrainLayer) {
            const renderer = terrainLayer.getRenderer();
            if (renderer) {
                fn(renderer, terrainLayer);
            }
        }
        for (const layer of layers) {
            if (!layer.isVisible() || layer.options['renderBeforeTerrain']) {
                continue;
            }
            const renderer = layer.getRenderer();
            if (renderer) {
                fn(renderer, layer);
            }
        }

    }

    clearStencil(renderer, fbo) {
        const stencilValue = renderer.getStencilValue ? renderer.getStencilValue() : 0xFF;
        const config = {
            stencil: stencilValue
        };
        if (fbo) {
            config['framebuffer'] = fbo;
        }
        this.device.clear(config);
    }

    onRemove() {
        //regl framebuffer for picking created by children layers
        if (!this.canvas) {
            super.onRemove();
            return;
        }
        const pickingFBO = this.canvas.pickingFBO;
        if (pickingFBO && pickingFBO.destroy && !pickingFBO['___disposed']) {
            pickingFBO['___disposed'] = true;
            pickingFBO.destroy();
        }
        this._destroyFramebuffers();
        if (this._groundPainter) {
            this._groundPainter.dispose();
            delete this._groundPainter;
        }
        if (this._envPainter) {
            this._envPainter.dispose();
            delete this._envPainter;
        }
        if (this._globeSkyPainter) {
            this._globeSkyPainter.dispose();
            delete this._globeSkyPainter;
        }
        if (this._shadowProcess) {
            this._shadowProcess.dispose();
            delete this._shadowProcess;
        }
        if (this._postProcessor) {
            this._postProcessor.dispose();
            delete this._postProcessor;
        }
        if (this._outlineFBO) {
            this._outlineFBO.destroy();
            delete this._outlineFBO;
        }
        if (this._weatherPainter) {
            this._weatherPainter.dispose();
            delete this._weatherPainter;
        }
        delete this.gl;
        delete this.regl;
        super.onRemove();
    }

    hitDetect(/* point */) {
        return false;
    }

    _destroyFramebuffers() {
        if (this._targetFBO) {
            this._targetFBO.destroy();
            // this._noAaFBO.destroy();
            // this._pointFBO.destroy();
            // if (this._taaFBO) {
            //     this._taaFBO.destroy();
            //     delete this._taaFBO;
            // }
            // if (this._fxaaFBO) {
            //     this._fxaaFBO.destroy();
            //     delete this._fxaaFBO;
            // }
            delete this._targetFBO;
            // delete this._noAaFBO;
            // delete this._pointFBO;
            if (this._postFBO) {
                this._postFBO.destroy();
                delete this._postFBO;
            }
            if (this._blitDepthFBO) {
                this._blitDepthFBO.destroy();
                delete this._blitDepthFBO;
            }
            if (this._blitFBOs) {
                for (let i = 0; i < this._blitFBOs.length; i++) {
                    if (this._blitFBOs[i]) {
                        this._blitFBOs[i].destroy();
                    }
                }
                delete this._blitFBOs;
            }
        }
    }

    setRetireFrames() {
        this._needRetireFrames = true;
    }

    getFrameTime() {
        return this._contextFrameTime;
    }

    getFrameEvent() {
        return this._frameEvent;
    }

    getFrameContext() {
        return this._drawContext;
    }

    /**
     * 当前是否按 globe（球面）渲染。globe 下以下平面特化绘制需跳过：
     * 环境背景 skybox、ground（见各自方法注释）。
     */
    _isGlobeRendering() {
        const map = this.map || this.layer && this.layer.getMap();
        return !!(map && map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0);
    }

    drawGround(forceRender) {
        // globe 投影下 ground 是平面特化（Plane 贴 mercator 地面），球面下语义错误，跳过
        if (this._isGlobeRendering()) {
            return false;
        }
        const config = this.layer.getGroundConfig();
        if (!config || !config.enable) {
            return false;
        }
        if (!this._groundPainter) {
            return false;
        }
        const context = this.getFrameContext();
        const jitter = context.jitter;
        //地面绘制不用引入jitter，会导致地面的晃动
        context.jitter = NO_JITTER;
        // 1 是留给开启了ssr的图形的
        const polygonOffsetCount = this.layer.getPolygonOffsetCount();
        // 加一是为了防止有ssr的图形的polygonOffset被设置成1
        context.offsetFactor = polygonOffsetCount + 1;
        context.offsetUnits = polygonOffsetCount + 1;
        let sceneFilter;
        if (forceRender) {
            // 第一次绘制 ground 应该忽略 sceneFilter
            // 否则 noSSRFilter 会把 ground 过滤掉
            // 但当场景有透明物体时，物体背后没画ground，出现绘制问题。
            sceneFilter = context.sceneFilter;
            delete context.sceneFilter;
        }
        const drawn = this._groundPainter.paint(context);
        if (this._groundPainter.needToRedraw()) {
            this.setToRedraw();
        }
        if (sceneFilter) {
            context.sceneFilter = sceneFilter;
        }
        context.jitter = jitter;
        return drawn;
    }

    _buildDrawFn(drawMethod) {
        const me = this;
        //drawBloom中会手动创建context
        return function (timestamp, context) {
            context = context || me._drawContext;
            const hasRenderTarget = context && context.renderTarget;
            if (hasRenderTarget) {
                context.renderTarget.getFramebuffer = getFramebuffer;
                context.renderTarget.getDepthTexture = getDepthTexture;
            }
            return drawMethod.call(this, timestamp, context);
        };
    }

    _buildDrawOnInteractingFn(drawMethod) {
        const me = this;
        //drawBloom中会手动创建context
        return function (event, timestamp, context) {
            context = context || me._drawContext;
            const hasRenderTarget = context && context.renderTarget;
            if (hasRenderTarget) {
                context.renderTarget.getFramebuffer = getFramebuffer;
                context.renderTarget.getDepthTexture = getDepthTexture;
            }
            return drawMethod.call(this, event, timestamp, context);
        };
    }

    _buildSetToRedrawFn(fn) {
        return function (...args) {
            return fn.apply(this, args);
        };
    }

    isEnableSSR() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        return config && config.enable && config.ssr && config.ssr.enable;
    }

    isSSROn() {
        const enable = this.isEnableSSR();
        const map = this.getMap();
        if (!enable || map.getPitch() <= MIN_SSR_PITCH) {
            return 0;
        }
        const projViewMat = map.projViewMatrix;
        const prevSsrMat = this._postProcessor.getPrevSsrProjViewMatrix();
        return prevSsrMat && mat4.exactEquals(prevSsrMat, projViewMat) ? SSR_STATIC : SSR_IN_ONE_FRAME;
        // return SSR_IN_ONE_FRAME;
        // SSR_STATIC的思路是直接利用上一帧的深度纹理，来绘制ssr，这样无需额外的ssr pass。
        // 但当场景里有透明的物体时，被物体遮住的倒影会在SSR_STATIC阶段中绘制，但在SSR_IN_ONE_FRAME中不绘制，出现闪烁，故取消SSR_STATIC
        // 2021-01-11 fuzhen 该问题通过在ssr shader中，通过手动比较深度值，决定是否绘制解决
        // 2021-02-05 fuzhen 通过在drawSSR前copyDepth，ssr统一在StandardShader中绘制，不再需要ssr后处理, 之后SSR_IN_ONE_FRAME相比SSR_STATIC，只是多了drawSSR
        // 2021-02-07 fuzhen ssr绘制顺序不同，会导致一些绘制问题，改为统一用SSR_IN_ONE_FRAME
        // 2021-02-11 fuzhen 重新分为SSR_STATIC和SSR_IN_ONE_FRAME，SSR_STATIC时重用上一帧depth纹理，在taa前绘制ssr图形，解决taa抖动造成的ssr图形边缘缝隙问题
    }

    isEnableTAA() {
        // const sceneConfig =  this.layer._getSceneConfig();
        // const config = sceneConfig && sceneConfig.postProcess;
        // return config && config.antialias && config.antialias.enable && config.antialias.taa;
        return false;
    }

    isEnableSSAO() {
        // const sceneConfig =  this.layer._getSceneConfig();
        // const config = sceneConfig && sceneConfig.postProcess;
        // return config && config.enable && config.ssao && config.ssao.enable;
        return false;
    }

    isEnableOutline() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        return config && config.enable && config.outline && config.outline.enable;
    }

    isEnableWeather() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.weather;
        return config && config.enable;
    }

    _getViewStates() {
        const map = this.layer.getMap();

        const renderedView = this._renderedView;
        if (!renderedView) {
            this._renderedView = {
                center: map.getCenter(),
                bearing: map.getBearing(),
                pitch: map.getPitch(),
                res: map.getResolution()
                // count: scene.getMeshes().length - (displayShadow ? 1 : 0)
            };
            let lightDirectionChanged = false;
            if (map.options.lights) {
                const lightManager = map.getLightManager();
                const lightDirection = lightManager.getDirectionalLight().direction || DEFAULT_LIGHT_DIRECTION;
                this._renderedView.lightDirection = vec3.copy([], lightDirection);
                lightDirectionChanged = true;
            }
            return {
                viewChanged: true,
                lightDirectionChanged
            };
        }
        const res = map.getResolution();
        const scale = res / this._renderedView.res;
        // const maxPitch = map.options['cascadePitches'][2];
        // const pitch = map.getPitch();
        const cp = map.coordToContainerPoint(this._renderedView.center);
        const viewMoveThreshold = this.layer.options['viewMoveThreshold'];
        // const viewPitchThreshold = this.layer.options['viewPitchThreshold'];
        const viewChanged = (cp['_sub'](map.width / 2, map.height / 2).mag() > viewMoveThreshold) || scale < 0.95 || scale > 1.05;
        // Math.abs(renderedView.bearing - map.getBearing()) > 30 ||
        // (renderedView.pitch < maxPitch || pitch < maxPitch) && Math.abs(renderedView.pitch - pitch) > viewPitchThreshold;
        let lightDirectionChanged = false;
        if (map.options.lights) {
            const lightManager = map.getLightManager();
            const lightDirection = lightManager.getDirectionalLight().direction || DEFAULT_LIGHT_DIRECTION;
            lightDirectionChanged = !vec3.equals(this._renderedView.lightDirection || [], lightDirection);
            if (lightDirectionChanged) {
                this._renderedView.lightDirection = vec3.copy([], lightDirection);
            }
        }
        //update renderView
        if (viewChanged) {
            this._renderedView.center = map.getCenter();
            this._renderedView.bearing = map.getBearing();
            this._renderedView.pitch = map.getPitch();
            this._renderedView.res = map.getResolution();
        }
        return {
            viewChanged,
            lightDirectionChanged
        };
    }



    _prepareDrawContext(timestamp) {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        const weatherConfig = sceneConfig && sceneConfig.weather;
        const context = {
            timestamp,
            renderMode: this._renderMode || 'default',
            includes: {},
            states: this._getViewStates(),
            testSceneFilter: mesh => {
                return !context.sceneFilter || context.sceneFilter(mesh);
            },
            isFinalRender: false,
            weather: {//drawContext传递到各个子图层中，用来渲染天气相关
                fog: weatherConfig && weatherConfig.fog
            }
        };

        const ratio = config && config.antialias && config.antialias.jitterRatio || 0.2;
        const jitGetter = this._jitGetter;
        if (jitGetter) {
            jitGetter.setRatio(ratio);
        }

        const ssrMode = this.isSSROn();
        let renderTarget;
        if (!config || !config.enable) {
            this._destroyFramebuffers();
        } else {
            const hasJitter = this.isEnableTAA();
            if (hasJitter) {
                const map = this.getMap();
                if (map.isInteracting() || this._needRetireFrames) {
                    jitGetter.reset();
                }
                jitGetter.getJitter(this._jitter);
                jitGetter.frame();
            } else {
                vec2.set(this._jitter, 0, 0);
            }
            context['jitter'] = this._jitter;
            const enableBloom = config.bloom && config.bloom.enable;
            if (enableBloom && ssrMode) {
                context['bloom'] = 1;
                context['sceneFilter'] = noPostFilter;
            } else if (enableBloom) {
                context['bloom'] = 1;
                context['sceneFilter'] = noBloomFilter;
            } else if (ssrMode) {
                context['sceneFilter'] = noSsrFilter;
            }

            renderTarget = this._getFramebufferTarget();
            if (renderTarget) {
                context.renderTarget = renderTarget;
            }
        }
        if (this._renderMode !== 'noAa') {

            this._shadowContext = this._prepareShadowContext(context);
            if (this._shadowContext) {
                context.includes.shadow = 1;
            }
            this._includesState = this._updateIncludesState(context);
        }
        if (this._shadowContext) {
            context.shadow = this._shadowContext;
            context.includes.shadow = 1;
        }
        context.states.includesChanged = this._includesState;
        if (config && config.enable && this._postProcessor) {
            this._postProcessor.setContextIncludes(context);
        }
        // 2021-02-20 ssr的绘制全部统一到了drawSSR中，而不会在平时的绘制阶段绘制ssr了
        // if (ssrMode === SSR_STATIC) {
        //     const ssr = this._postProcessor.getSSRContext();
        //     if (ssr) {
        //         context.ssr = ssr;
        //     }
        // }
        return context;
    }

    _renderAnalysis(tex) {
        const layers = this._getLayers().filter(layer => {
            return layer.isVisible();
        });
        if (this.layer.getTerrainLayer()) {
            layers.push(this.layer.getTerrainLayer());
        }
        return this._analysisPainter.paint(tex, layers);
    }

    _updateIncludesState(context) {
        let state = false;
        const includeKeys = Object.keys(context.includes);
        const prevKeys = this._prevIncludeKeys;
        if (prevKeys) {
            const difference = includeKeys
                .filter(x => prevKeys.indexOf(x) === -1)
                .concat(prevKeys.filter(x => includeKeys.indexOf(x) === -1));
            if (difference.length) {
                state = difference.reduce((accumulator, currentValue) => {
                    accumulator[currentValue] = 1;
                    return accumulator;
                }, {});
            }
        }
        this._prevIncludeKeys = includeKeys;
        return state;
    }

    _prepareShadowContext(context) {
        const sceneConfig = this.layer._getSceneConfig();
        if (!sceneConfig || !sceneConfig.shadow || !sceneConfig.shadow.enable) {
            if (this._shadowProcess) {
                this._shadowProcess.dispose();
                delete this._shadowProcess;
            }
            return null;
        }
        if (!this._shadowProcess) {
            this._shadowProcess = new ShadowProcess(this.device, this.layer);
        }
        const shadow = {
            config: sceneConfig.shadow,
            defines: this._shadowProcess.getDefines(),
            uniformDeclares: ShadowProcess.getUniformDeclares()
        };
        shadow.renderUniforms = this._renderShadow(context);
        return shadow;
    }

    _renderShadow(context) {
        const fbo = context.renderTarget && context.renderTarget.fbo;
        const sceneConfig = this.layer._getSceneConfig();
        // 强制刷新阴影：光照方向变化或视图矩阵变化时必须重新计算阴影贴图。
        // Force shadow re-render when light direction or the view matrix has changed.
        let forceUpdate = context.states.lightDirectionChanged || context.states.viewChanged;
        // 每次使用新的临时数组收集 mesh，避免修改 Scene 已持有的引用
        // Collect mesh refs into a fresh temporary array each pass — never mutate the Scene's held array in-place.
        const newMeshes = [];
        // 没有上次快照时直接视为 mesh 集合已变化，跳过无意义的逐项比对。
        // When there is no previous snapshot, treat the mesh set as changed and skip the per-index compare.
        let meshesChanged = !this._shadowMeshesPrev;
        this.forEachRenderer((renderer, layer) => {
            if (!renderer.getShadowMeshes || !layer.isVisible()) {
                return;
            }
            const shadowMeshes = renderer.getShadowMeshes();
            if (Array.isArray(shadowMeshes)) {
                for (let i = 0; i < shadowMeshes.length; i++) {
                    const sm = shadowMeshes[i];
                    if (!sm) {
                        continue;
                    }
                    // 单体 mesh 标记自身需要刷新（例如高度改变），消费后立即清除。
                    // Per-mesh dirty flag consumed on this pass and reset immediately (set once by the mesh owner when altitude/geometry changes).
                    if (sm.needUpdateShadow) {
                        forceUpdate = true;
                        sm.needUpdateShadow = false;
                    }
                    // 阴影贴图只绘制带函数 uniform 的 mesh，跳过不参与高度投影的静态几何体。
                    // Only meshes that carry the function uniform pipeline participate in shadow projection; skip static geometry here.
                    if (!sm.hasFunctionUniform) {
                        continue;
                    }
                    // 用 _hasMinAltitude 标记位替代每帧的 hasFunctionUniform 调用，避免重复属性查找
                    if (!sm._hasMinAltitude) {
                        sm.setFunctionUniform('minAltitude', () => {
                            return layer && layer.options.altitude || 0;
                        });
                        sm._hasMinAltitude = true;
                    }
                    // 与上一次的 mesh 列表做引用比对，一旦发现不一致即标记变化
                    if (!meshesChanged) {
                        const idx = newMeshes.length;
                        if (idx >= this._shadowMeshesPrev.length || this._shadowMeshesPrev[idx] !== sm) {
                            meshesChanged = true;
                        }
                    }
                    newMeshes.push(sm);
                }
            }
        });
        // 当内容未变且长度匹配时，复用上一次的数组引用，使 Scene.setMeshes 的引用比较生效，避免 Scene 重建
        let meshes;
        if (!meshesChanged && newMeshes.length === this._shadowMeshesPrev.length) {
            meshes = this._shadowMeshesPrev;
        } else {
            meshes = newMeshes;
            this._shadowMeshesPrev = newMeshes;
        }
        if (!this._shadowScene) {
            this._shadowScene = new reshader.Scene();
        }
        this._shadowScene.setMeshes(meshes);
        const map = this.getMap();
        const shadowConfig = sceneConfig.shadow;
        const lightManager = map.getLightManager();
        const lightDirection = lightManager && lightManager.getDirectionalLight().direction || DEFAULT_LIGHT_DIRECTION;
        const displayShadow = !sceneConfig.ground || !sceneConfig.ground.enable;
        const uniforms = this._shadowProcess.render(displayShadow, map.projMatrix, map.viewMatrix, shadowConfig.color, shadowConfig.opacity, lightDirection, this._shadowScene, this._jitter, fbo, forceUpdate);
        // if (this._shadowProcess.isUpdated()) {
        //     this.setRetireFrames();
        // }
        return uniforms;
    }

    _renderWeather(tex) {
        let meshes = [];
        this.forEachRenderer((renderer, layer) => {
            if (!renderer.getAnalysisMeshes || !layer.isVisible()) {
                return;
            }
            const renderMeshes = renderer.getAnalysisMeshes();
            meshes = meshes.concat(renderMeshes);
        });
        if (this._groundPainter) {
            const groundMesh = this._groundPainter.getRenderMeshes();
            meshes = meshes.concat(groundMesh);
        }
        const weatherConfig = this.layer.getWeatherConfig();
        return this._weatherPainter.paint(tex, meshes, weatherConfig);
    }

    _renderScanEffect(tex) {
        let meshes = [];
        this.forEachRenderer((renderer, layer) => {
            if (!renderer.getAnalysisMeshes || !layer.isVisible()) {
                return;
            }
            const renderMeshes = renderer.getAnalysisMeshes();
            meshes = meshes.concat(renderMeshes);
        });
        if (this._groundPainter) {
            const groundMesh = this._groundPainter.getRenderMeshes();
            meshes = meshes.concat(groundMesh);
        }
        return this._scanEffectPainter.paint(tex, meshes);
    }

    getGroundMesh() {
        if (this._groundPainter) {
            const groundMesh = this._groundPainter.getRenderMeshes();
            return groundMesh;
        }
        return [];
    }

    _getFramebufferTarget() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        if (!this._targetFBO) {
            const device = this.device;
            let depthTex = this._depthTex;
            if (!depthTex || !depthTex['_texture'] || depthTex['_texture'].refCount <= 0) {
                depthTex = null;
            }
            const fboInfo = this.createFBOInfo(config, depthTex);
            this._depthTex = fboInfo.depth || fboInfo.depthStencil;
            this._targetFBO = device.framebuffer(fboInfo);
            // const noAaInfo = this.createFBOInfo(config, this._depthTex);
            // this._noAaFBO = regl.framebuffer(noAaInfo);
            // const pointInfo = this.createFBOInfo(config, this._depthTex);
            // this._pointFBO = regl.framebuffer(pointInfo);
            this._clearFramebuffers();
        }
        return {
            fbo: this._targetFBO
        };
    }

    _createSimpleFBOInfo(forceTexture, width, height) {
        width = width || this.canvas.width, height = height || this.canvas.height;
        const regl = this.device;
        const useMultiSamples = this._isUseMultiSample();
        const isAntialias = this.layer.options.antialias;
        let color;
        if (!forceTexture && useMultiSamples) {
            // rgba8 是webgl中的格式，regl支持，对应的还有rgba4
            color = regl.renderbuffer({
                width,
                height,
                samples: this.layer.options['multiSamples'],
                format: 'rgba8'
            });
        } else {
            const sampleCount = isAntialias ? 4 : 1;
            const type = 'uint8';//colorType || regl.hasExtension('OES_texture_half_float') ? 'float16' : 'float';
            color = regl.texture({
                min: 'nearest',
                mag: 'nearest',
                type,
                width,
                height,
                // needed by webgpu
                sampleCount
            });
        }
        const fboInfo = {
            width,
            height,
            colors: [color],
            // stencil: true,
            // colorCount,
            colorFormat: useMultiSamples ? 'rgba8' : 'rgba'
        };

        return fboInfo;
    }

    createFBOInfo(config, depthTex) {
        let { width, height } = this.canvas;
        width = width || 1;
        height = height || 1;
        const regl = this.device;
        const fboInfo = this._createSimpleFBOInfo();
        const useMultiSamples = this._isUseMultiSample();
        const enableDepthTex = !this.regl || regl.hasExtension('WEBGL_depth_texture');
        if (useMultiSamples) {
            const renderbuffer = depthTex || regl.renderbuffer({
                width,
                height,
                format: 'depth24 stencil8',
                samples: this.layer.options['multiSamples']
            });
            fboInfo.depthStencil = renderbuffer;
        } else {
            //depth(stencil) buffer 是可以共享的
            if (enableDepthTex) {
                const isAntialias = this.layer.options.antialias;
                const sampleCount = isAntialias ? 4 : 1;
                const depthStencilTexture = depthTex || regl.texture({
                    min: 'nearest',
                    mag: 'nearest',
                    mipmap: false,
                    type: 'depth stencil',
                    width,
                    height,
                    format: 'depth stencil',
                    // needed by webgpu
                    sampleCount
                });
                fboInfo.depthStencil = depthStencilTexture;
            } else {
                const renderbuffer = depthTex || regl.renderbuffer({
                    width,
                    height,
                    format: 'depth stencil'
                });
                fboInfo.depthStencil = renderbuffer;
            }
        }

        return fboInfo;
    }

    _postProcess() {
        if (!this._targetFBO) {
            this._needRetireFrames = false;
            return;
        }
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess;
        if (!config || !config.enable) {
            if (this.isEnableWeather()) {
                throw new Error('you must enable the post process to turn on weather');
            }
            return;
        }
        this.layer.fire('postprocessstart');
        const map = this.layer.getMap();

        // const enableTAA = this.isEnableTAA();
        // let taaTex;
        // if (enableTAA) {
        //     const needClear = this._needRetireFrames || map.getRenderer().isViewChanged();
        //     if (needClear) {
        //         this.layer.fire('taastart');
        //     }
        //     const { outputTex, redraw } = this._postProcessor.taa(this._getFBOColor(this._taaFBO), this._blitDepthTex(), {
        //         projMatrix: map.projMatrix,
        //         needClear
        //     });
        //     taaTex = outputTex;
        //     if (redraw) {
        //         this.setToRedraw();
        //     } else {
        //         this.layer.fire('taaend');
        //     }
        //     this._needRetireFrames = false;
        // }

        let sharpFactor = config.sharpen && config.sharpen.factor;
        if (!sharpFactor && sharpFactor !== 0) {
            sharpFactor = 0.2;// 0 - 5
        }

        let enableOutline = 0;
        let highlightFactor = 0.2;
        let outlineFactor = 0.3;
        let outlineWidth = 1;
        let outlineColor = [1, 1, 0];
        if (config.outline) {
            enableOutline = +!!config.outline.enable;
            highlightFactor = getValueOrDefault(config.outline, 'highlightFactor', highlightFactor);
            outlineFactor = getValueOrDefault(config.outline, 'outlineFactor', outlineFactor);
            outlineWidth = getValueOrDefault(config.outline, 'outlineWidth', outlineWidth);
            outlineColor = getValueOrDefault(config.outline, 'outlineColor', outlineColor);
        }

        // const enableSSAO = this.isEnableSSAO();
        const enableSSR = config.ssr && config.ssr.enable;
        const enableBloom = config.bloom && config.bloom.enable;
        // const bloomPainted = enableBloom && this._bloomPainted;
        // const enableAntialias = +!!(config.antialias && config.antialias.enable);
        const enableAnalysis = this._analysisPainter._hasAnalysis();
        const enableWeather = this._weatherPainter._hasWeather();
        const enableScanEffect = this.isEnableScanEffect();
        const hasPost = /*enableSSAO || */enableBloom || enableSSR || enableAnalysis || enableWeather || enableScanEffect;

        let postFBO = this._postFBO;
        if (hasPost) {
            if (!postFBO) {
                const info = this._createSimpleFBOInfo();
                if (this._isUseMultiSample()) {
                    info.depthStencil = this.regl.renderbuffer({
                        width: this.canvas.width,
                        height: this.canvas.height,
                        samples: this.layer.options['multiSamples'],
                        format: 'depth24 stencil8'
                    });
                }
                postFBO = this._postFBO = this.device.framebuffer(info);
            }
            const { width, height } = this.canvas;
            if (postFBO.width !== width || postFBO.height !== height) {
                postFBO.resize(width, height);
            }
        } else {
            postFBO = null;
            if (this._postFBO) {
                this._postFBO.destroy();
                delete this._postFBO;
            }
        }

        let tex = this._getFBOColor(this._targetFBO);
        // const noAaTex = this._noaaDrawCount && this._getFBOColor(this._noAaFBO);
        // const pointTex = this._pointDrawCount && this._getFBOColor(this._pointFBO);

        // FXAA 现在只是一个纯全屏滤波 pass：图层统一以 'default' 模式绘制到
        // _targetFBO（见 _renderChildLayers），不会像早期 'fxaa' renderMode 那样
        // 过滤图层，maptalks/issues#750 的图层顺序问题不再存在。
        // 由业务显式开启 sceneConfig.postProcess.antialias.enable 才生效，
        // 可用 antialias.fxaa=false 单独关闭以保留旧行为。
        const antialiasConfig = config.antialias;
        const enableFXAA = +(!!(antialiasConfig && antialiasConfig.enable && antialiasConfig.fxaa !== false));
        this._postProcessor.fxaa(
            postFBO,
            tex,
            enableFXAA,
            +!!(config.toneMapping && config.toneMapping.enable),
            +!!(!hasPost && config.sharpen && config.sharpen.enable),
            map.getDevicePixelRatio(),
            sharpFactor,
            enableOutline && this._outlineCounts > 0 && this._getOutlineFBO(),
            highlightFactor,
            outlineFactor,
            outlineWidth,
            outlineColor
        );

        if (postFBO) {
            tex = this._getFBOColor(postFBO);
        }

        // if (enableSSAO && (this._fxaaAfterTaaDrawCount || this._taaDrawCount || this._fxaaDrawCount)) {
        //     //TODO 合成时，SSAO可能会被fxaaFBO上的像素遮住
        //     //generate ssao texture for the next frame
        //     tex = this._postProcessor.ssao(tex, this._blitDepthTex(), {
        //         projMatrix: map.projMatrix,
        //         cameraNear: map.cameraNear,
        //         cameraFar: map.cameraFar,
        //         ssaoBias: config.ssao && config.ssao.bias || 10,
        //         ssaoRadius: config.ssao && config.ssao.radius || 100,
        //         ssaoIntensity: config.ssao && config.ssao.intensity || 0.5
        //     });
        // }

        if (enableBloom && this._bloomPainted) {
            const bloomConfig = config.bloom;
            const threshold = +bloomConfig.threshold || 0;
            const factor = getValueOrDefault(bloomConfig, 'factor', 1);
            const radius = getValueOrDefault(bloomConfig, 'radius', 1);
            tex = this._postProcessor.bloom(tex, null, null, threshold, factor, radius, 0);
        }

        if (enableSSR) {
            // 性能优化：仅当视图变化或需刷新SSR时才重新生成 mipmap，避免每帧7次 fullscreen blit
            // Perf guard: SSR mipmap is regenerated only when the view / light / dirty flag actually changes,
            // otherwise we skip the 7 fullscreen blits per frame that genSsrMipmap spends on each level.
            const viewStates = this._getViewStates && this._getViewStates();
            const viewChanged = viewStates && viewStates.viewChanged;
            const lightDirectionChanged = viewStates && viewStates.lightDirectionChanged;
            if (this._needUpdateSSR || viewChanged || lightDirectionChanged) {
                this._postProcessor.genSsrMipmap(tex, this._blitDepthTex());
            }
            if (this._needUpdateSSR) {
                // 需要触发下一帧重绘（一般因 SSR 材质参数改变），同时保留外部传入的帧退休配额不被覆盖。
                // Kick one more redraw (typically because SSR material params changed) but preserve
                // any pre-existing retire-frames count set by an outer caller.
                const needRetireFrames = this._needRetireFrames;
                this.setToRedraw();
                this._needRetireFrames = needRetireFrames;
                this._needUpdateSSR = false;
            }
        }
        if (this._scanEffectPainter && this.isEnableScanEffect()) {
            tex = this._renderScanEffect(tex);
        }
        if (this._analysisPainter) {
            tex = this._renderAnalysis(tex);
        }
        if (this.isEnableWeather()) {
            tex = this._renderWeather(tex);
        }

        if (hasPost) {
            this._postProcessor.renderFBOToScreen(tex, +!!(config.sharpen && config.sharpen.enable), sharpFactor, map.getDevicePixelRatio());
        }
        this.layer.fire('postprocessend');
    }

    isEnableScanEffect() {
        const sceneConfig = this.layer._getSceneConfig();
        const config = sceneConfig && sceneConfig.postProcess && sceneConfig.postProcess.scanEffect;
        return config && config.enable && config.effects.length;
    }

    resetDrawCalls() {
        if (this.reglGL) {
            this.reglGL.resetDrawCalls();
        }
        if (this.device && this.device.wgpu) {
            this.device.resetDrawCalls();
        }
    }

    getDrawCalls() {
        if (this.reglGL) {
            return this.reglGL.getDrawCalls();
        }
        if (this.device && this.device.wgpu) {
            return this.device.getDrawCalls();
        }
    }
}


function isNil(obj) {
    return obj == null;
}

function isNumber(val) {
    return (typeof val === 'number') && !isNaN(val);
}

function getFramebuffer(fbo) {
    return fbo['_framebuffer'].framebuffer;
}

function getDepthTexture(fbo) {
    //TODO 也可能是renderbuffer
    return fbo.depthStencil && fbo.depthStencil._texture && fbo.depthStencil._texture.texture || fbo.depthTexture;
}

export default GroupGLLayerRenderer;


function getValueOrDefault(v, key, defaultValue) {
    if (isNil(v[key])) {
        return defaultValue;
    }
    return v[key];
}
