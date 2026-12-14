import * as maptalks from 'maptalks';
import { RenderContext, Tile, TileLayer } from 'maptalks';
import * as reshader from '../reshader';
import TexturePoolable from './TexturePoolable';
import { createImageMesh, updateFilter, updateImageMeshLocalTransform } from './util/imageMesh';
import { isNil } from './util/util';
import { getGlobeUniformValues, isGlobeRendering } from './util/globe';
import { getTileMercatorParams } from 'maptalks';
import CanvasCompatible from './CanvasCompatible';

const { TileLayerRendererable, LayerAbstractRenderer, testNeedUpdateAltitude } = maptalks.renderer;

const positionData = new Int16Array([
    0, 0, 0, -1, 1, 0, 1, -1
]);

const texCoords = new Uint16Array([
    0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 1.0
]);

// globe 模式光栅瓦片细分网格：N×N 网格（三角形索引），让球面形变逐顶点发生，
// 避免低 zoom 时 4 顶点大瓦片直线穿过球面。
// 细分度随 zoom 在 128~32 段之间动态调整：
// 球面瓦片细分度：按瓦片的**角跨度**定，而不是只按 zoom 硬编码。
// 低 zoom 用 128（大瓦片覆盖数百度，边缘弯曲平滑无翘边）；zoom 升高后瓦片角跨度按 2^-z 收缩，
// 球面在瓦片尺度上迅速趋平，细分度随之下降，到 z10 及以上只需 4 段。
// 【为什么必须真的降下来】此前 z≤11 恒为 128：每块瓦片 (128+1)² 顶点、32768 个三角形，
// z11.5（125 块瓦片）一帧 ≈ 400 万个三角形；相机贴地时每块瓦片在屏幕上几乎是平面，
// 这些三角形全是浪费，GPU 被压到 1~2 fps（表现为整页卡死）。
// z3 一块瓦片跨 45° 大弧 → 128 段；z8 跨 1.4° → 16 段；z10 跨 0.35° → 4 段。
const GLOBE_GRID_SEGMENTS_MAX = 128;
const GLOBE_GRID_SEGMENTS_MIN = 4;
// 细分度从 z5 开始下降，到 z10 降到最小值（z5 时球占屏 ~74%，z6 起球撑满视口）
const GLOBE_GRID_ZOOM_START = 5;
const GLOBE_GRID_ZOOM_END = 10;

export function getGlobeGridSegments(zoom: number): number {
    const z = Math.max(0, Math.min(GLOBE_GRID_ZOOM_END, zoom || 0));
    const t = z <= GLOBE_GRID_ZOOM_START ? 0 : (z - GLOBE_GRID_ZOOM_START) / (GLOBE_GRID_ZOOM_END - GLOBE_GRID_ZOOM_START);
    // 按 2 的幂下降，几何缓存按细分度复用时只有少数几种，不会碎片化
    const segs = GLOBE_GRID_SEGMENTS_MAX * Math.pow(0.5, t * Math.log2(GLOBE_GRID_SEGMENTS_MAX / GLOBE_GRID_SEGMENTS_MIN));
    return Math.max(GLOBE_GRID_SEGMENTS_MIN, 1 << Math.round(Math.log2(segs)));
}

function createGlobeGridGeometryData(n: number) {
    const vertCount = (n + 1) * (n + 1);
    const positions = new Float32Array(vertCount * 2);
    const texcoords = new Float32Array(vertCount * 2);
    let p = 0;
    for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) {
            const u = i / n;
            const v = j / n;
            // 与平面 4 顶点条带**完全一致**的几何范围：aPosition.x ∈ [0,1]，
            // aPosition.y ∈ [0,−1]（y=0 是瓦片北边，与平面 positionData 的
            // [0,0, 0,−1, 1,0, 1,−1] 同向），localTransform 平移到 (xmin, ymax)
            // 再 scale(宽,高) 后恰好落在瓦片世界矩形内。
            // 【不能用 y ∈ [0,+1]】localTransform 是按 y 向下（负方向）设计的，
            // 正向会把顶点整体推到北边相邻瓦片的位置：纯球面分支不经
            // localTransform 不受影响，但过渡分支的 flat 坐标会偏北一格，
            // 与球面坐标 mix 后每块瓦片被压成顶部横条（z11.3 横条根因）。
            // mercator 映射用 −aPosition.y（见 image.vert），保证 y=0 → 北边。
            positions[p] = u;
            positions[p + 1] = -v;
            texcoords[p] = u;
            texcoords[p + 1] = v;
            p += 2;
        }
    }
    const indices = new Uint16Array(n * n * 6);
    let idx = 0;
    for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
            const v00 = j * (n + 1) + i;
            const v10 = v00 + 1;
            const v01 = v00 + (n + 1);
            const v11 = v01 + 1;
            indices[idx] = v00;
            indices[idx + 1] = v01;
            indices[idx + 2] = v10;
            indices[idx + 3] = v10;
            indices[idx + 4] = v01;
            indices[idx + 5] = v11;
            idx += 6;
        }
    }
    return { positions, texcoords, indices };
}

const MESH_TO_TEST = { properties: {} };


const DEBUG_POINT = new maptalks.Point(20, 20);

class TileLayerGLRenderer2 extends TexturePoolable(CanvasCompatible(TileLayerRendererable(LayerAbstractRenderer))) {
    //@internal
    _tileGeometry: reshader.Geometry;
    //@internal
    _shader: reshader.ImageShader;
    //@internal
    _tileScene: reshader.Scene;
    //@internal
    _tileMeshes: reshader.Mesh[];
    //@internal
    _renderer: reshader.Renderer;
    //@internal
    _globeGridGeometry: boolean;
    //@internal
    _globeGridSegments: number;
    _debugInfoCanvas: HTMLCanvasElement;

    constructor(layer: TileLayer) {
        super(layer);
        this.init();
    }

    onResize(param: any): void {
        super.onResize(param);
        this.resizeCanvas();
    }

    onDrawTileStart(context, parentContext: RenderContext) {
        const map = this.getMap();
        const wantGlobe = isGlobeRendering(map);
        // globe 细分度随 zoom 变化（128→32）：细分度变化时同样需要重建几何
        const wantSegments = wantGlobe ? getGlobeGridSegments(map.getZoom()) : 0;
        if (this._globeGridGeometry !== wantGlobe || this._globeGridSegments !== wantSegments) {
            this._disposeTileGeometry();
            this._globeGridSegments = wantSegments;
            // 同步切换 shader 的 HAS_GLOBE_MORPH define
            if (this._shader && this._shader.setDefines) {
                this._shader.setDefines(wantGlobe ? { 'HAS_GLOBE_MORPH': 1 } : {});
            }
        }
        if (!this._tileGeometry) {
            this._shader = new reshader.ImageShader({
                extraCommandProps: this._getCommandProps()
            });
            // globe 模式打开 HAS_GLOBE_MORPH（球面形变 + 片元级地平线裁剪）；
            // mercator 下不打 define，shader 与旧版（无 globe 代码）编译产物一致。
            if (this._shader.setDefines) {
                this._shader.setDefines(wantGlobe ? { 'HAS_GLOBE_MORPH': 1 } : {});
            }
            if (wantGlobe) {
                // globe 模式：细分网格几何（球面形变逐顶点发生，避免大瓦片直线穿过球面）
                const { positions, texcoords, indices } = createGlobeGridGeometryData(wantSegments);
                this._tileGeometry = new reshader.Geometry(
                    {
                        aPosition: positions,
                        aTexCoord: texcoords
                    },
                    indices,
                    undefined,
                    {
                        positionSize: 2,
                        primitive: 'triangles'
                    }
                );
                this._globeGridGeometry = true;
            } else {
                this._tileGeometry = new reshader.Geometry(
                    {
                        aPosition: positionData,
                        aTexCoord: texCoords
                    },
                    4,
                    0,
                    {
                        positionSize: 2,
                        primitive: 'triangle strip'
                    }
                );
                this._globeGridGeometry = false;
            }
            const { regl, device } = this.context as any;
            this._tileGeometry.generateBuffers(regl || device);
            this._tileMeshes = [];
            this._tileScene = new reshader.Scene(this._tileMeshes);
            this._renderer = new reshader.Renderer(regl || device);
        }
        this._tileMeshes.length = 0;
        this.clearStencil(parentContext);
    }

    clearStencil(parentContext: RenderContext) {
        // globe：光栅不参与 stencil，且 stencil buffer 与 VT painter 共享，
        // 清除会抹掉 VT 已写入的 tile stencil，跳过。
        if (isGlobeRendering(this.getMap())) {
            return;
        }
        let fbo;
        if (parentContext && parentContext.renderTarget) {
            fbo = parentContext.renderTarget.fbo;
        }
        const { regl, device } = this.context as any;
        (regl || device).clear({
            stencil: 0xFF,
            fbo
        });
    }

    _drawCurrentTiles(tiles, parentTiles) {
        super._drawCurrentTiles(tiles, parentTiles);
        // Defer submission - meshes are accumulated and submitted once in onDrawTileEnd
        // to reduce WebGL draw calls from 3-4 per frame to 1.
        // The stencil test (per-mesh zoom ref) ensures correct depth ordering
        // even within a single batched draw call.
        // 延迟提交——网格先累积，统一在 onDrawTileEnd 中一次性提交，
        // 将每帧 WebGL 绘制调用从 3-4 次降为 1 次。
        // 模板测试（每个 mesh 的 zoom ref）保证即使在单次批量绘制中
        // 也能维持正确的深度顺序。
    }

    _drawChildTiles(childTiles, parentContext) {
        super._drawChildTiles(childTiles, parentContext);
        // 只做瓦片内容绘制，mesh 累积统一推迟到 onDrawTileEnd 批量提交。
        // Only paints child tile contents; mesh accumulation submission is deferred to onDrawTileEnd in one batched call.
    }

    _drawParentTiles(parentTiles, parentContext) {
        super._drawParentTiles(parentTiles, parentContext);
        // 同上，父瓦片 mesh 不单独提交，与 current/child 合并后批量绘制。
        // Same as child tiles — parent meshes aren't submitted alone; all three tile sets get batched together.
    }

    onDrawTileEnd(_, parentContext: RenderContext) {
        // Single batched draw call: all current + child + parent tile meshes
        // are accumulated in _tileMeshes and submitted together.
        // 单次批量绘制调用：current + child + parent 瓦片的所有网格
        // 先累积到 _tileMeshes 中，再统一提交。
        this._submitMeshes(parentContext);
    }

    /**
     * 释放瓦片 geometry（投影模式切换时重建：平面 4 顶点条带 ↔ globe 细分网格）。
     * 同时清空已缓存 mesh 的 geometry 引用（mesh 按瓦片缓存，会继续引用旧 geometry），
     * 下次 drawTile 时会按新 geometry 重建 mesh。
     */
    /**
     * 释放单个瓦片在几何重建后不再可用的 mesh 与纹理（不销毁瓦片图像本身，瓦片仍在缓存中）。
     *
     * 【纹理必须归还纹理池，不能跟着 mesh 一起丢】与 deleteTile 的顺序保持一致：
     *  1. saveTexture 把 Texture2D 交回 TexturePoolable（显存复用的唯一出口）；
     *  2. 置空 material 上的纹理引用——material 里的 texture 由纹理池集中管理，
     *     不能在 material.dispose 中销毁；
     *  3. mesh.dispose。
     * 此前这里直接 image.mesh.dispose() 后 delete image.texture：纹理既没回池也没销毁，
     * 成了无主 GPU 对象。投影每切换一次（globe↔mercator）就对本渲染器缓存里的全部瓦片
     * 走一遍（实测 72~128 张），频繁切换时持续泄漏显存，一段时间后渲染异常、整页卡死。
     * （JS 堆上看不出来，所以按堆快照查不到。）
     */
    _releaseTileMeshAndTexture(image: any) {
        if (!image) {
            return;
        }
        // 顺序与 deleteTile 严格一致：先把纹理交回纹理池，再置空 material 上的引用
        //（Material.dispose 会销毁所有带 dispose() 的 uniform，包括纹理），最后才 dispose。
        const texture = image.texture;
        if (texture) {
            const cfg = texture.config;
            if (cfg) {
                if (cfg.data && (cfg.data as any).close) {
                    cfg.data = null;
                }
                cfg.image = null;
            }
            this.saveTexture(texture);
        }
        const debugTexture = image.debugTexture;
        if (debugTexture) {
            const cfg = debugTexture.config;
            if (cfg) {
                if (cfg.data && (cfg.data as any).close) {
                    cfg.data = null;
                }
                cfg.image = null;
            }
            this.saveTexture(debugTexture);
        }
        delete image.texture;
        delete image.debugTexture;
        const mesh = image.mesh;
        if (mesh) {
            // 纹理在 TexturePoolable 中集中管理，不能在 material.dispose 中销毁
            mesh.material.set('baseColorTexture', null, false);
            mesh.material.set('debugTexture', null, false);
            mesh.material.dispose();
            mesh.dispose();
            delete image.mesh;
        }
    }

    _disposeTileGeometry() {
        if (this._tileGeometry) {
            this._tileGeometry.dispose();
            delete this._tileGeometry;
        }
        // 清空缓存 mesh 的 geometry 引用，避免继续使用已释放的 geometry。
        // 下次 drawTile 时会按新 geometry 重建 mesh；瓦片纹理归还纹理池以便复用。
        const cache = (this as any).tileCache;
        if (cache && typeof cache.keys === 'function' && typeof cache.get === 'function') {
            const keys = cache.keys();
            for (let i = 0; i < keys.length; i++) {
                const cached = cache.get(keys[i]);
                this._releaseTileMeshAndTexture(cached && cached.image);
            }
        }
        // tilesInView 里的瓦片同样要清（可能不在 cache 中）
        if (this.tilesInView) {
            for (const k of Object.keys(this.tilesInView)) {
                const t = this.tilesInView[k];
                this._releaseTileMeshAndTexture(t && t.image);
            }
        }
        this._globeGridGeometry = undefined;
    }

    _submitMeshes(parentContext) {
        const uniformValues = this._getUniformValues();
        // [BISECT] mercator 下不混入 globe uniforms（保持与旧版一致的 props 结构）
        if (!isGlobeRendering(this.getMap())) {
            delete uniformValues['uGlobeMatrix'];
            delete uniformValues['uGlobeTransition'];
            delete uniformValues['uGlobeRadius'];
            delete uniformValues['uGlobeHorizonPlane'];
        }
        let fbo;
        if (parentContext && parentContext.renderTarget) {
            fbo = parentContext.renderTarget.fbo;
        }
        this._tileScene.setMeshes(this._tileMeshes);
        this._renderer.render(this._shader, uniformValues, this._tileScene, fbo);
        this._tileMeshes.length = 0;
    }

    _getUniformValues() {
        const map = this.getMap();
        return {
            'projViewMatrix': map.projViewMatrix,
            // globe：球面形变 uniforms（transition=0 时着色器 morph 早退）
            ...getGlobeUniformValues(map)
        };
    }

    consumeTile(tileImage: Tile['image'], tileInfo: Tile['info']) {
        let mesh: reshader.Mesh = (tileImage as any).mesh;
        const needUpdates = testNeedUpdateAltitude(this.layer, tileInfo);
        if (!mesh) {
            mesh = this._createTileMesh(tileInfo, tileImage);
            (tileImage as any).mesh = mesh;
        }
        const map = this.getMap();
        if (needUpdates && map) {
            updateImageMeshLocalTransform(mesh, tileInfo.extent2d, tileInfo.offset, tileInfo.res / map.getGLRes(), tileInfo);
        }
        return super.consumeTile(tileImage, tileInfo);
    }

    drawTile(tileInfo: Tile['info'], tileImage: Tile['image'], parentContext: RenderContext): void {
        if (parentContext && parentContext.sceneFilter) {
            if (!parentContext.sceneFilter(MESH_TO_TEST)) {
                return;
            }
        }
        const map = this.getMap();
        if (!tileInfo || !map || !tileImage) {
            return;
        }
         const needUpdates = testNeedUpdateAltitude(this.layer, tileInfo);
        let mesh: reshader.Mesh = (tileImage as any).mesh;
        if (!mesh) {
            mesh = this._createTileMesh(tileInfo, tileImage);
            (tileImage as any).mesh = mesh;
        }
        if (needUpdates && map) {
            updateImageMeshLocalTransform(mesh, tileInfo.extent2d, tileInfo.offset, tileInfo.res / map.getGLRes(), tileInfo);
        }

        const defines = mesh.getDefines();
        if (this.layer.options['debug']) {
            let debugTexture = mesh.material.get('debugTexture');
            if (!debugTexture) {
                debugTexture = this._createDebugTexture(tileInfo, tileImage.width, tileImage.height);
                mesh.material.set('debugTexture', debugTexture);
                (tileImage as any).debugTexture = debugTexture;
            }
            if (!defines['HAS_DEBUG']) {
                mesh.setDefines({
                    'HAS_DEBUG': 1
                });
            }
        } else if (defines['HAS_DEBUG']) {
            mesh.setDefines({});
        }

        // 传入缩放/惯性态标志，让 imageMesh 的过滤器选择在视图变化期间保持稳定，
        // 避免 LINEAR ↔ NEAREST 逐帧切换造成的瓦片边缘闪烁。
        // Forward the zooming/settling flag so imageMesh's filter selection stays stable while the view is in motion.
        updateFilter(mesh, map, tileInfo.res, (this as any)._isZoomingOrSettling);

        let opacity = this.getTileOpacity(tileImage, tileInfo);
        let layerOpacity = this.layer.options['opacity'];
        if (isNil(layerOpacity)) {
            layerOpacity = 1;
        }
        opacity *= layerOpacity;

        // 瓦片淡入期间用 片元级双纹理混合替代"父级 mesh 叠加 + 子级 alpha 爬坡"。淡入中把
        // 已加载父级瓦片纹理作为第二纹理，mix(parent, child, fadeProgress)，
        // mesh 保持不透明：进度 0 时整片显示父级影像（不透出地图背景色），
        // 1 时完全切换到本级瓦片。仅在绘制当前瓦片集合时生效，父/子背景瓦片
        // 维持原透明度逻辑。
        // during fade-in of a current tile,
        // mix the loaded parent tile texture in the fragment shader; the mesh
        // stays opaque, so progress 0 fully shows parent imagery instead of
        // leaking the map background.
        const zoomTransition = !!(this as any)._isZoomingOrSettling;
        const rawFadeProgress = this.getTileFadingOpacity(tileImage);
        let fadeProgress = rawFadeProgress;
        const props = mesh.properties;
        // §25 单调淡入会话（单调 u_fade_t + _coveredTiles 父子共存）：
        // 会话按 tileImage.loadTime 分代，起始即锁定渲染模式与父级纹理，
        // 跨帧/跨 pass 保持一致，不因 zoomTransition true→false、父级缓存
        // 进出、current↔background pass 切换而回退可见度或撤销 HAS_CROSSFADE。
        // tileFadeMonotonic === false 时整段跳过，完全回退 §24 行为。
        const monotonic = (maptalks as any).GlobalConfig?.tileFadeMonotonic !== false;
        const fading = rawFadeProgress < 1;
        // 显式标注会话结构：TS 会从字面量推断 mode: null，后续赋值字符串会报错
        let session: {
            loadTime: number,
            mode: 'crossfade' | 'opaque' | 'alpha' | null,
            parent: reshader.Texture2D | null,
            offset: number[] | null,
            scale: number | null
        } | null | undefined = props._fadeSession;
        if (monotonic) {
            if (!session || session.loadTime !== tileImage.loadTime) {
                session = props._fadeSession = {
                    loadTime: tileImage.loadTime, mode: null, parent: null, offset: null, scale: null
                };
            }
            if (!fading) {
                session.mode = null;
                session.parent = null;
            }
        }
        // 每帧重新解析父级：父级瓦片可能在淡入期间被淘汰，其纹理会回池并在
        // 池溢出时被销毁。crossFade 为 null（父级消失）时必须立即解除 mesh 对
        // 该纹理的引用（define/uniform），否则 mesh 会带着已销毁纹理继续渲染，
        // 触发 regl "unbind is not a function" / "reading 'data'" 等连锁崩溃。
        // Re-resolve the parent every frame: it may be evicted mid-fade and its
        // texture pooled/disposed. If crossFade becomes null, release the mesh's
        // reference immediately, otherwise the mesh keeps rendering with a
        // disposed texture and crashes the regl pipeline.
        let crossFade: { texture: reshader.Texture2D, offset: number[], scale: number } | null = null;
        // 【§22 crossfade 纹理守护】GlobalConfig.crossFadeTextureGuard（默认 true）：
        // ① 引用计数：crossfade 建立时对父级纹理 _fadeRefCount++，解除时 --，
        //   TexturePoolable 溢出淘汰会跳过被引用纹理，防止父级中途淘汰后其纹理
        //   在池中被销毁而子级 mesh 仍持有（悬空引用连锁崩溃）；
        // ② 代号检测：Texture2D.setConfig 递增 _gen，若所引用的父级纹理被池回收
        //   复用（内容被替换为别的瓦片），本帧立即解除引用当作父级消失处理。
        const fadeGuard = (maptalks as any).GlobalConfig?.crossFadeTextureGuard !== false;
        const releaseFadeRef = (tex: any) => {
            if (!fadeGuard || !tex || !(tex._fadeRefCount > 0)) {
                return;
            }
            tex._fadeRefCount--;
        };
        // §25 会话锁定解析：会话首帧（当前瓦片 pass）解析一次父级并锁定模式，
        // 之后 crossfade 模式直接复用会话缓存的父级纹理/偏移/比例，不再逐帧
        // 重解析 _findParentTile——父级瓦片缓存的短暂进出不再导致 HAS_CROSSFADE
        // define 中途撤销（f13→f14 zs:true→false 时 mix=0.944 被撤销的根因）。
        // tileFadeMonotonic === false 时保持 §24 逐帧重解析行为。
        const inCurrentPass = !!(this.drawingCurrentTiles && !this.drawingChildTiles && !this.drawingParentTiles);
        // §25 补充：缩放过渡期间在背景 pass（parent/child pass）首帧淡入的瓦片
        // 也立即锁定 opaque——否则 zs:true→false 边界上这些瓦片依赖
        // zoomTransition 的临时补偿失效，op 从 1 掉回 raw（A 变体 f17 op 1→0.44）。
        if (monotonic && session && fading && !session.mode && zoomTransition && !inCurrentPass) {
            session.mode = 'opaque';
        }
        if (fadeProgress < 1 && inCurrentPass) {
            if (monotonic && session) {
                if (!session.mode) {
                    crossFade = this._getCrossFadeParent(tileInfo);
                    if (crossFade && fadeGuard && (props as any)._lastFadeParent === crossFade.texture
                        && (crossFade.texture as any)._gen !== (props as any)._lastFadeGen) {
                        // 纹理被池回收复用：内容已被替换，解除引用
                        crossFade = null;
                    }
                    if (crossFade) {
                        session.mode = 'crossfade';
                        session.parent = crossFade.texture;
                        session.offset = crossFade.offset;
                        session.scale = crossFade.scale;
                    } else {
                        // 起始无父级：缩放过渡期锁定不透明，平移期自然 alpha 淡入
                        session.mode = zoomTransition ? 'opaque' : 'alpha';
                    }
                } else if (session.mode === 'crossfade') {
                    // 会话内复用锁定的父级纹理，仅校验存活：config 被销毁（dispose）
                    // 或 _gen 变化（池回收复用）才判失效，降级为不透明而非回落半透明
                    const tex = session.parent as any;
                    const dead = !tex || !tex.config
                        || (fadeGuard && (props as any)._lastFadeParent === tex
                            && tex._gen !== (props as any)._lastFadeGen);
                    if (dead) {
                        session.mode = 'opaque';
                        session.parent = null;
                    } else {
                        crossFade = {
                            texture: tex,
                            offset: session.offset as number[],
                            scale: session.scale as number
                        };
                    }
                }
                // mode 'opaque' / 'alpha'：不解析父级，crossFade 保持 null
            } else {
                crossFade = this._getCrossFadeParent(tileInfo);
                if (crossFade && fadeGuard && (props as any)._lastFadeParent === crossFade.texture
                    && (crossFade.texture as any)._gen !== (props as any)._lastFadeGen) {
                    crossFade = null;
                }
            }
        }
        // §24 缩放期禁止"无父级纹理的 alpha 淡入"：新瓦片 0→1 与背景层
        // 0.72→0 同时衰减会产生旧版注释所述的明暗脉动/闪烁。
        // 有父级纹理时走片元级 mix(parent, child, progress)（mesh 保持不透明），
        // 没有父级纹理时直接按不透明上屏（在无 parent 时用整体 opacity
        // 淡入，但这里背景层已有自己的渐变，避免双重混合更稳定）。
        // §25 会话级 opaque 补偿：模式在会话首帧锁定后不依赖 zoomTransition 存续，
        // 缩放过渡结束（zs:true→false）不再把不透明度打回 raw 值（B/D 变体
        // opReversal/opJump 的根因）。会话尚未锁定（背景 pass 前置帧）时沿用
        // zoomTransition 判断，与 §24 行为一致。
        const opaqueCompensate = monotonic && session
            ? (session.mode === 'opaque' || (!session.mode && zoomTransition))
            : !!zoomTransition;
        if (opaqueCompensate && rawFadeProgress < 1 && !crossFade) {
            fadeProgress = 1;
            opacity = rawFadeProgress > 0 ? opacity / rawFadeProgress : layerOpacity;
        } else if (monotonic && session && session.mode === 'crossfade' && rawFadeProgress < 1 && !crossFade) {
            // crossfade 会话 mesh 在背景 pass 绘制：会话门槛让 HAS_CROSSFADE
            // define 保持生效，但本帧不走 crossFade 应用分支——若按 raw alpha
            // 上屏，与 define 叠加会造成近全透明闪帧（f20 op 1→0.023）。
            // 保持不透明并推进 fadeMix，视觉与当前 pass 一致。
            opacity = layerOpacity;
            mesh.setUniform('fadeMix', rawFadeProgress);
        }
        if (crossFade) {
            opacity = layerOpacity;
            if (!props._lastCrossFade) {
                props._lastCrossFade = true;
                mesh.setDefines({ 'HAS_CROSSFADE': 1 });
            }
            if (props._lastFadeParent !== crossFade.texture) {
                if (fadeGuard) {
                    releaseFadeRef((props as any)._lastFadeParent);
                    const tex = crossFade.texture as any;
                    tex._fadeRefCount = (tex._fadeRefCount || 0) + 1;
                    (props as any)._lastFadeGen = tex._gen;
                }
                props._lastFadeParent = crossFade.texture;
                // 关键：必须用 mesh 级 uniform 而非 material.set。
                // Material.set 默认会在覆盖同名纹理 uniform 时 dispose 旧值
                // （Material.ts set(k, v, isDispose=true)），而旧值通常是上一个
                // 父级瓦片的存活纹理（与父级 mesh 的 baseColorTexture 是同一
                // 实例）——dispose 会删除其 config/_texture，父级 mesh 后续
                // 渲染即崩溃（setting 'min' / reading 'data' / command 报错）。
                // mesh 级 uniform 无 dispose 语义，且不改变 material 的
                // uniform keys（不会触发命令缓存重建）。
                // CRITICAL: use a mesh-level uniform, NOT material.set.
                // Material.set disposes the previous texture uniform by
                // default, which is usually the previous parent tile's live
                // texture (same instance as its mesh's baseColorTexture).
                // 关键 2：uniform 值必须是 regl 纹理对象（getREGLTexture）而非
                // Texture2D 实例。regl 对 sampler uniform 的代码生成：动态路径
                // 绑定/解绑 value._texture（regl 内层绑定对象，有 bind/unbind）；
                // 若直接传 Texture2D 实例，regl 静态路径会链接 regl wrapper 本身
                // （regl.texture() 返回值），而该 wrapper 没有 unbind 方法，
                // 绘制退出阶段 `.unbind()` 必然抛 "unbind is not a function"。
                // CRITICAL 2: pass the raw regl texture object, not the Texture2D
                // instance — regl's static path links the wrapper itself (which
                // has no unbind) and throws on exit; the dynamic path used by
                // material textures resolves value._texture (inner binding object
                // with bind/unbind) and works.
                const { device } = (this.context as any);
                mesh.setUniform('fadeParentTexture', crossFade.texture.getREGLTexture(device));
            }
            mesh.setUniform('fadeMix', fadeProgress);
            if (props._lastFadeOffsetX !== crossFade.offset[0] || props._lastFadeOffsetY !== crossFade.offset[1]) {
                props._lastFadeOffsetX = crossFade.offset[0];
                props._lastFadeOffsetY = crossFade.offset[1];
                mesh.setUniform('fadeParentOffset', crossFade.offset);
            }
            if (props._lastFadeScale !== crossFade.scale) {
                props._lastFadeScale = crossFade.scale;
                mesh.setUniform('fadeParentScale', crossFade.scale);
            }
        } else if (props._lastCrossFade
            // §25：crossfade 会话进行中（本帧仅在背景 pass 绘制、或父级解析被
            // 会话跳过）不撤销 HAS_CROSSFADE define——撤销会让父级影像与本
            // 级瓦片在同一 fade 中途突变（cur:true→par:true / cfLoss 根因之一）。
            // 会话结束（rawFadeProgress 达 1）或父级失效降级（mode 已改写）后
            // 恢复原有解除逻辑。
            && !(monotonic && session && session.mode === 'crossfade' && rawFadeProgress < 1)) {
            // 淡入结束 / 不在当前瓦片集合 / 父级中途消失 / 纹理被池回收复用：
            // 立即解除对父级纹理的引用——父级瓦片随时可能被淘汰、其纹理被回收
            // 进纹理池并在池溢出时销毁，残留引用会让 mesh 长期持有已销毁纹理。
            // uniform 置 null 并移除 define，悬空引用即释放；§22 守护开启时
            // 同步递减 _fadeRefCount，让纹理重新可被池淘汰。
            // Fade finished / not in current-tile pass / parent evicted mid-fade:
            // release the parent texture reference immediately.
            props._lastCrossFade = false;
            releaseFadeRef((props as any)._lastFadeParent);
            delete (props as any)._lastFadeParent;
            delete (props as any)._lastFadeGen;
            mesh.setUniform('fadeParentTexture', null);
            mesh.setUniform('fadeParentOffset', null);
            mesh.setUniform('fadeParentScale', null);
            mesh.setUniform('fadeMix', null);
            mesh.setDefines({});
        }

        // 【缩小方向反向 crossfade（maptalks 子瓦片到父瓦片的过渡实现）】
        // 缩小时旧的**高层级子瓦片**走背景（child）pass。旧实现把它原样画到"新层级
        // 瓦片全部就绪、背景整体撤除"为止，撤除那一帧整屏从旧层级硬切到新层级
        // （实测连续跨 3 级缩回：单段 8 次亮度跳变、最大 23.2）。
        // maptalks 通过反向过渡实现：旧子瓦片片元内 mix(旧子纹理, 新父纹理, t)，t 由 0 推进到 1，
        // 推进期间子 mesh 不透明、到 1 后退出渲染。
        // 本引擎的 image.frag 已是 mix(fadeParent, self, fadeMix)，数学上对称：
        //   self = 旧子纹理，fadeParent = 新父纹理，fadeMix 由 1 递减到 0 即为反向 crossfade，
        //   shader 无需改动。
        // maptalks 的会话锚点在父级数据到达时建立：首次解析到已就绪的
        // 新父级纹理时记录 startTs；此前子瓦片不透明原样绘制（与旧行为一致，无回归）。
        // GlobalConfig.rasterReverseFade === false 关闭（回退为旧行为：子瓦片原样画到背景撤除）。
        const reverseFade = (maptalks as any).GlobalConfig?.rasterReverseFade !== false;
        // 【会话标记复位】瓦片不再处于"缩小过渡中的子瓦片"角色时（例如再次放大后
        // 重新成为正常瓦片），清除 _reverseFadeDone 并注销保活登记，
        // 保证它后续仍可正常参与渲染。
        const inChildRole = !!(this.drawingChildTiles && tileInfo.z > this.getCurrentTileZoom());
        if (!inChildRole) {
            // 瓦片已不在"缩小过渡中的子瓦片"角色：清理残留的反向会话与保活登记
            // （如用户在淡出途中又放大，它变回当前瓦片），避免登记泄漏与会话悬挂。
            if (props._reverseFadeSession) {
                this._releaseReverseFade(mesh, fadeGuard);
                props._reverseFadeSession = null;
                this._unregisterReverseFading(tileInfo.id);
            }
            if (props._reverseFadeDone) {
                delete props._reverseFadeDone;
                this._unregisterReverseFading(tileInfo.id);
            }
        }
        if (reverseFade && inChildRole) {
            let rf = props._reverseFadeSession as {
                startTs: number,
                parent: reshader.Texture2D | null,
                parentGen: number | undefined,
                offset: number[],
                scale: number
            } | null | undefined;
            if (!rf && !props._reverseFadeDone) {
                const parent = this._getCrossFadeParent(tileInfo);
                if (parent) {
                    rf = props._reverseFadeSession = {
                        startTs: performance.now(),
                        parent: parent.texture,
                        parentGen: (parent.texture as any)._gen,
                        offset: parent.offset,
                        scale: parent.scale
                    };
                    // 【子瓦片保活】登记到基类：新层级瓦片加载完成后基类仍会把它
                    // 纳入 childTiles，直到会话结束（maptalks 在淡出期间保留子瓦片）
                    if (!(this as any)._reverseFadingChildren) {
                        (this as any)._reverseFadingChildren = new Set();
                    }
                    (this as any)._reverseFadingChildren.add(tileInfo.id);
                }
            } else if (rf) {
                // 会话内校验父级纹理存活：被销毁 / 被池回收复用则结束会话并退出渲染
                const tex = rf.parent as any;
                const dead = !tex || !tex.config || (fadeGuard && tex._gen !== rf.parentGen);
                if (dead) {
                    this._releaseReverseFade(mesh, fadeGuard);
                    props._reverseFadeSession = null;
                    props._reverseFadeDone = true;
                    this._unregisterReverseFading(tileInfo.id);
                    rf = null;
                }
            }
            if (rf) {
                const dur = this.layer.options['fadeDuration'] || 300;
                const t = Math.min(1, Math.max(0, (performance.now() - rf.startTs) / dur));
                if (t >= 1) {
                    // 过渡完成：子瓦片内容已等于新父纹理，退出渲染集合
                    this._releaseReverseFade(mesh, fadeGuard);
                    props._reverseFadeSession = null;
                    props._reverseFadeDone = true;
                    this._unregisterReverseFading(tileInfo.id);
                    return;
                }
                // 绑定父级纹理。define 由反向会话自己管理（_rfActive），
                // 不借用放大方向的 _lastCrossFade，两套会话互不干扰。
                if (!(props as any)._rfActive) {
                    (props as any)._rfActive = true;
                    (props as any)._rfParent = rf.parent;
                    mesh.setDefines({ ...(mesh.getDefines ? mesh.getDefines() : {}), 'HAS_CROSSFADE': 1 });
                    if (fadeGuard) {
                        const tex = rf.parent as any;
                        tex._fadeRefCount = (tex._fadeRefCount || 0) + 1;
                    }
                    const { device } = (this.context as any);
                    mesh.setUniform('fadeParentTexture', rf.parent.getREGLTexture(device));
                    mesh.setUniform('fadeParentOffset', rf.offset);
                    mesh.setUniform('fadeParentScale', rf.scale);
                }
                // smoothstep 与基类 getTileFadingOpacity 同形；fadeMix 1 → 0
                const mix = 1 - t * t * (3 - 2 * t);
                mesh.setUniform('fadeMix', mix);
                opacity = layerOpacity;
                this._tileMeshes.push(mesh);
                this.setToRedraw();
                return;
            }
        }

        // Cache opacity per-mesh: only call material.set() when value actually changes.
        // Avoids triggering uniform dirty flags and recomputation every frame.
        // 逐网格缓存透明度：仅当值真正变化时才调用 material.set()，
        // 避免每帧都触发 uniform 脏标记和重复计算。
        if (props._lastOpacity !== opacity) {
            props._lastOpacity = opacity;
            mesh.material.set('opacity', opacity);
        }
        // 同样缓存 isCurrentTiles uniform，避免每帧都走一次 uniform 脏标记刷新路径。
        // Same caching pattern for isCurrentTiles uniform — skips the uniform dirty-flag refresh on unchanged frames.
        const isCurrent = +!!this.drawingCurrentTiles;
        if (props._lastIsCurrentTiles !== isCurrent) {
            props._lastIsCurrentTiles = isCurrent;
            mesh.setUniform('isCurrentTiles', isCurrent);
        }
        // 【stencil 层级化】记录 pass 优先级，供 stencil ref 计算（见 _getCommandProps）：
        // 当前瓦片 pass = 0，背景（父/子/快照）pass = 1。
        props._stencilPassPriority = isCurrent ? 0 : 1;
        this._tileMeshes.push(mesh);
        // §25：opaque 补偿把 fadeProgress 置 1 后，仍需以 rawFadeProgress 续跑
        // 重绘，直到淡入状态机走完（否则补偿帧后无人触发 setToRedraw，
        // fade 完成回调/会话复位可能被卡住）。
        if (fadeProgress < 1 || (monotonic && rawFadeProgress < 1)) {
            this.setToRedraw();
        }
    }

    /** 注销子瓦片的反向淡出保活登记（会话结束 / 瓦片不再是子瓦片角色时调用） */
    _unregisterReverseFading(tileId: string) {
        const set = (this as any)._reverseFadingChildren as Set<string> | undefined;
        if (set) {
            set.delete(tileId);
        }
    }

    /**
     * 【缩小方向反向 crossfade】结束一次会话：解除 mesh 对新父级纹理的引用
     * （uniform 置 null、移除 HAS_CROSSFADE define），§22 守护开启时同步递减
     * 纹理引用计数，让其重新可被纹理池淘汰。
     * 会话的父级引用记在 props._rfParent 上（与放大方向的 _lastFadeParent 分离，
     * 两套会话不会同时存在于同一 mesh：放大作用于当前 pass，缩小作用于 child pass）。
     */
    _releaseReverseFade(mesh: reshader.Mesh, fadeGuard: boolean) {
        const props = mesh.properties;
        if (!(props as any)._rfActive) {
            return;
        }
        if (fadeGuard) {
            const tex = (props as any)._rfParent as any;
            if (tex && tex._fadeRefCount > 0) {
                tex._fadeRefCount--;
            }
        }
        delete (props as any)._rfActive;
        delete (props as any)._rfParent;
        // 只移除 HAS_CROSSFADE，保留其他 define（如 HAS_DEBUG / HAS_GLOBE_MORPH）
        const defs = Object.assign({}, mesh.getDefines ? mesh.getDefines() : {});
        delete defs['HAS_CROSSFADE'];
        mesh.setDefines(defs);
        mesh.setUniform('fadeParentTexture', null);
        mesh.setUniform('fadeParentOffset', null);
        mesh.setUniform('fadeParentScale', null);
        mesh.setUniform('fadeMix', null);
    }

    _getCrossFadeParent(tileInfo: Tile['info']): { texture: reshader.Texture2D, offset: number[], scale: number } | null {
        const parentTile = this._findParentTile(tileInfo);
        if (!parentTile || !parentTile.image) {
            return null;
        }
        const parentImage = parentTile.image as any;
        // 父级纹理在父瓦片首次被 GL 绘制时创建；errored 父级（loadTime === 0）不可用。
        // texture.config 缺失说明纹理已被销毁（dispose 会 delete config），
        // 防御纹理池溢出销毁等极端时序，避免把已销毁纹理送进渲染管线。
        const texture = parentImage.texture as reshader.Texture2D;
        if (!texture || !texture.config || parentImage.loadTime === 0) {
            return null;
        }
        const pInfo = parentTile.info;
        const scale = Math.pow(2, tileInfo.z - pInfo.z);
        if (!Number.isInteger(scale) || scale < 1) {
            return null;
        }
        const offsetX = (tileInfo.x - pInfo.x * scale) / scale;
        const offsetY = (tileInfo.y - pInfo.y * scale) / scale;
        // 父级必须完整覆盖本级瓦片（repeat world 等场景下超出覆盖范围则跳过）
        if (offsetX < 0 || offsetX >= 1 || offsetY < 0 || offsetY >= 1) {
            return null;
        }
        return {
            texture,
            offset: [offsetX, offsetY],
            scale
        };
    }

    _createDebugTexture(tileInfo: Tile['info'], width, height) {
        const debugInfo = this.getDebugInfo(tileInfo.id);
        const dpr = this.getMap().getDevicePixelRatio() > 1 ? 2 : 1;
        // reuse debug canvas to avoid per-frame canvas allocation.
        // Previously a new canvas was created every frame, leaking 256KB+ per debug tile.
        // 复用 debug canvas，避免每帧新建 canvas。
        // 之前每帧都会创建一个新 canvas，每个 debug 瓦片泄漏 256KB+ 内存。
        let canvas = this._debugInfoCanvas;
        if (!canvas || canvas.width !== width * dpr || canvas.height !== height * dpr) {
            canvas = this._debugInfoCanvas = document.createElement('canvas');
            canvas.width = width * dpr;
            canvas.height = height * dpr;
        }
        const ctx = canvas.getContext('2d');
        // 复用 canvas 前必须清空，否则上一帧 debug 文字/边框会残留在新帧。
        // Mandatory clear before reusing the canvas; otherwise the previous frame's debug text and border bleed through.
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = '20px monospace';
        ctx.scale(dpr, dpr);
        const color = this.layer.options['debugOutline'];
        ctx.fillStyle = color;
        ctx.strokeStyle = color;
        ctx.lineWidth = 3;
        ctx.fillText(debugInfo, 20, height - 12);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(width, 0);
        ctx.lineTo(width, height);
        ctx.lineTo(0, height);
        ctx.lineTo(0, 0);
        ctx.stroke();
        const config = {
            data: canvas,
            width: canvas.width,
            height: canvas.height
        };
        let texture = this.getTexture();
        if (!texture) {
            texture = new reshader.Texture2D(config);
        } else {
            texture.setConfig(config);
        }
        const { device, regl } = (this.context as any);
        texture.getREGLTexture(device || regl);
        return texture;
    }

    _createTileMesh(tileInfo: Tile['info'], tileImage: Tile['image']): any {
        const map = this.getMap();

        const scale = tileInfo.res / map.getGLRes();
        const uniforms = {
            zoom: tileInfo.z,
        };
        const mesh = createImageMesh.call(this, this._tileGeometry, tileImage, tileInfo.extent2d, tileInfo.offset, scale, uniforms, tileInfo);
        const texture = mesh.material.get('baseColorTexture') as reshader.Texture2D;
        (tileImage as any).texture = texture;
        // globe：瓦片级 mercator 归一化参数（per-mesh uniform）。
        // 顶点着色器用「瓦片原点 + 局部坐标 × 缩放」还原 mercator 坐标，
        // 避免用世界坐标（量级 1e5）在 float32 下产生边界错位。
        // 光栅瓦片的 aPosition 是 [0,1]²，故 tileExtent 取 1。
        mesh.setUniform('uGlobeTileMercator', getTileMercatorParams(tileInfo.x, tileInfo.y, tileInfo.z, 1));
        return mesh;
    }

    loadTileImage(tileImage: HTMLImageElement, url: string) {
        // image must set cors in webgl
        const crossOrigin = this.layer.options['crossOrigin'];
        tileImage.crossOrigin = crossOrigin !== null ? crossOrigin : '';
        tileImage.src = url;
        return;
    }

    deleteTile(tile: Tile) {
        if (!tile || !tile.image) {
            return super.deleteTile(tile);
        }
        const image = tile.image as any;
        if (image.texture) {
            // Prevent pooled textures from retaining the closed tile ImageBitmap reference.
            // The GPU data is uploaded; clearing CPU-side image refs saves JS heap.
            // 防止纹理池中的纹理保留已关闭的瓦片 ImageBitmap 引用。
            // GPU 数据已上传完毕，清除 CPU 侧的图像引用可节省 JS 堆内存。
            const cfg = image.texture.config;
            if (cfg) {
                if (cfg.data && (cfg.data as any).close) {
                    cfg.data = null;
                }
                cfg.image = null;
            }
            this.saveTexture(image.texture as any);
        }
        if (image.debugTexture) {
            const cfg = image.debugTexture.config;
            if (cfg) {
                if (cfg.data && (cfg.data as any).close) {
                    cfg.data = null;
                }
                cfg.image = null;
            }
            this.saveTexture(image.debugTexture as any);
        }
        delete image.texture;
        delete image.debugTexture;
        const mesh = image.mesh;
        if (mesh) {
            // 因为meterial中的texture是在TexturePoolable中集中管理的，不能在material.dispose中销毁
            mesh.material.set('baseColorTexture', null, false);
            mesh.material.set('debugTexture', null, false);
            mesh.material.dispose();
            mesh.dispose();
            delete image.mesh;
        }
        return super.deleteTile(tile);
    }

    onRemove(): void {
        if (this._tileGeometry) {
            this._shader.dispose();
            this._tileGeometry.dispose();
            delete this._shader;
            delete this._tileGeometry;
            delete this._renderer;
            delete this._tileScene;
            delete this._tileMeshes;
        }
        this.disposeTexturePool();
        super.onRemove();
    }

    _getCommandProps() {
        const canvas = this.getMap().getRenderer().canvas;
        const viewport = {
            x: 0,
            y: 0,
            width: () => {
                return canvas ? canvas.width : 1;
            },
            height: () => {
                return canvas ? canvas.height : 1;
            }
        };
        const offsetFactor = {
            units: 0,
            factor: 0
        };
        return {
            stencil: {
                // globe：光栅球面瓦片**不参与 stencil**（maptalks 的球面光栅瓦片不带
                // stencil，遮挡完全由地平线裁剪 Z + 深度测试承担）。光栅与 VT painter 共享
                // GroupGLLayer 同一 _targetFBO 的 stencil buffer，VT 的 tile stencil 写入会让
                // 光栅的 cmp/ref 比较被污染（表现为球面光栅整层不上屏）。
                // mercator：保留原有 stencil 方案（瓦片 zoom 层叠 / 羽化时序）。
                enable: () => !isGlobeRendering(this.getMap()),
                func: {
                    cmp: '<=',
                    ref: (_, props) => {
                        // globe：球面瓦片无平面层叠/羽化时序问题，统一 ref=0
                        //（zpass replace 后写 0，后续 mesh ref=0<=0 通过）。
                        // mercator：ref = |当前瓦片zoom − mesh.zoom|。
                        // 防御：props.zoom 缺失时 ref=0（NaN 会让 stencil 比较
                        // 恒 false，所有片元被拒——表现为整层白屏）。
                        if (isGlobeRendering(this.getMap())) {
                            return 0;
                        }
                        const z = props && props.zoom;
                        if (z == null || isNaN(z)) {
                            return 0;
                        }
                        // 【缩放闪烁修复·stencil 层级化（maptalks 按层级分配 ref）】
                        // 旧实现 ref = |tileZoom - z|：z-1（父）与 z+1（子）的 ref 相同，
                        // 缩小时"旧高层瓦片（快照）"与"低层父级"ref 相等，后画者会整片
                        // 盖住先画者而不是只填空洞，层级切换时覆盖关系在帧间翻转。
                        // maptalks 的 ref 按 z 顺序分配，保证
                        // "高层级（精细）优先、低层级只填空洞"。
                        // 本引擎的绘制顺序是「背景 pass（父/子/快照）先、当前瓦片 pass 后」，
                        // 两个 pass 共用同一 stencil 且中途不清，因此 ref 取 **z 的减函数**：
                        //   背景 z 低 → ref 大、先画并写入；当前瓦片 z 高 → ref 小，
                        //   满足 cmp '<=' 通过并 replace 成小 ref，其后更粗的瓦片被拒绝。
                        // 这样不论绘制顺序如何，覆盖关系恒为"层级高者胜"。
                        // 同层级瓦片 ref 相同，行为与旧版一致（接缝处双重绘制不变）。
                        // GlobalConfig.rasterStencilMonotonic === false 回退旧的绝对值方案。
                        if ((maptalks as any).GlobalConfig?.rasterStencilMonotonic === false) {
                            return Math.abs(this.getCurrentTileZoom() - z);
                        }
                        // 取值分区（stencil 8 位，帧首清为 255）：
                        //   当前瓦片 pass：1..64   背景 pass：65..255
                        // GL 语义 `ref <= 已写值 → 通过并写入 ref` 等价于"ref 最小者胜、与绘制
                        // 顺序无关"。当前 pass 的 ref 恒小于背景 pass，因此当前瓦片总能覆盖
                        // 背景（含缩小时旧的高层级子瓦片）；pass 内 ref = maxZoom − z + 1，
                        // 层级越高（越精细）ref 越小、优先级越高，粗瓦片只填空洞。
                        const maxZoom = this.layer.getMaxZoom ? (this.layer.getMaxZoom() || 0) : 0;
                        const levelRef = Math.max(1, Math.min(64, Math.round(maxZoom - z) + 1));
                        const pass = (props && props._stencilPassPriority) || 0;
                        return pass === 0 ? levelRef : Math.min(255, 64 + levelRef);
                    }
                },
                op: {
                    fail: 'keep',
                    zfail: 'keep',
                    zpass: 'replace'
                }
            },
            depth: {
                enable: true,
                func: '<=',
                mask: () => {
                    return !!this.layer.options['depthMask'];
                }
            },
            blend: {
                enable: true,
                func: {
                    src: 1,
                    dst: 'one minus src alpha'
                },
                equation: 'add'
            },
            viewport,
            polygonOffset: {
                // globe：**当前级**瓦片 offset=0（不偏移），**非当前级**（父级/祖先级背景）
                // 保留偏移。父级与子级瓦片贴在同一球面上，深度几乎相同，不偏移会互相
                // 深度打架——缩放动画中父级（低 zoom）与子级（高 zoom）同帧绘制时，
                // 子级像素被父级覆盖、父级像素被子级覆盖，呈阶梯状撕裂（z11 块叠在 z10
                // 底图上）。当前级瓦片之间互不重叠，不加偏移：球面边缘深度梯度陡，偏移量
                // 不一致会在瓦片边界产生竖向裂缝。
                // mercator：全部启用原有偏移（瓦片 zoom 层叠 / 羽化时序）。
                // regl 的 enable 不保证传入 props，故这里恒为 true，用 offset=0 表达「不偏移」。
                enable: true,
                offset: (_, props) => {
                    const isCurrent = props && props.isCurrentTiles;
                    if (isGlobeRendering(this.getMap()) && isCurrent) {
                        offsetFactor.factor = 0;
                        offsetFactor.units = 0;
                        return offsetFactor;
                    }
                    let polygonOffset = this.layer.getPolygonOffset();
                    polygonOffset = isCurrent ? polygonOffset : polygonOffset + 1;
                    offsetFactor.factor = polygonOffset;
                    offsetFactor.units = polygonOffset;
                    return offsetFactor;
                }
            }
        }
    }

    renderTerrainSkin(regl, terrainLayer, skinImages) {
        const tileSize = this.layer.getTileSize().width;
        const debug = terrainLayer.options['debug'];
        for (let i = 0; i < skinImages.length; i++) {
            const { tile, texture } = skinImages[i];
            if (!tile.image) {
                // 这块 skinTexture 已经上传过有效影像（本帧瓦片刚被淘汰或正在
                // 重新加载）。保留上一帧内容，不要清成透明：地形完全淡入后
                // 栅格底图不再直接绘制，清空等于在地面上挖一个白洞。
                // Keep the last uploaded image when the tile is momentarily
                // evicted/reloading; clearing it exposes the white background.
                if (skinImages[i].textureReady === true) {
                    continue;
                }
                // createTerrainTexture() returns an uninitialized texture; on
                // many WebGL drivers sampling it yields solid white, which is
                // composited onto the terrain as a white tile rectangle.
                // Upload a transparent placeholder once and mark the entry as
                // not ready so it is excluded from skin composition entirely.
                if (skinImages[i].textureReady !== false) {
                    const config = {
                        data: new Uint8Array(tileSize * tileSize * 4),
                        width: tileSize,
                        height: tileSize,
                        flipY: true,
                        premultiplyAlpha: true,
                        min: 'linear mipmap linear',
                        mag: 'linear'
                    };
                    if (texture.update) {
                        texture.update(config);
                    } else {
                        texture(config);
                    }
                    skinImages[i].textureReady = false;
                }
                continue;
            }
            // 优化：重用已有的 canvas，避免每帧创建新对象导致 GC 压力
            let canvas = skinImages[i].canvas;
            if (!canvas || canvas.width !== tileSize || canvas.height !== tileSize) {
                canvas = document.createElement('canvas');
                canvas.width = tileSize;
                canvas.height = tileSize;
                skinImages[i].canvas = canvas;
            }
            const ctx = canvas.getContext('2d');
            // 复用皮肤 canvas 前清空，防止旧瓦片图像与新瓦片叠加出脏像素。
            // Clear the reused skin canvas before drawing so pixels from the previous tile don't composite with the new one.
            ctx.clearRect(0, 0, tileSize, tileSize);
            ctx.drawImage(tile.image, 0, 0);
            if (debug) {
                const { x, y, z } = tile.info;
                drawDebug(ctx, `${x}/${y}/${z}`, 'yellow', 1, 0, 0, tileSize, tileSize, -18);
            }
            const config = {
                data: canvas,
                width: tileSize,
                height: tileSize,
                flipY: true,
                // 皮肤合成使用 src: one 的预乘混合，纹理数据必须显式预乘 alpha，
                // 否则注记等透明图层的透明像素/抗锯齿边缘会被整值叠加，产生亮度不一致。
                // Premultiply alpha explicitly required because skin composite uses src=ONE blending;
                // without it transparent pixels / anti-aliased edges on labels get additively doubled
                // and brightness varies across frames.
                premultiplyAlpha: true,
                min: 'linear mipmap linear',
                mag: 'linear'
            };
            if (texture.update) {
                //webgpu
                texture.update(config);
            } else {
                //webgl
                texture(config);
            }
            skinImages[i].textureReady = true;

        }
    }

    createTerrainTexture(regl) {
        const tileSize = this.layer.getTileSize().width;
        const config = {
            width: tileSize,
            height: tileSize,
            flipY: true,
            min: 'linear mipmap linear',
            mag: 'linear',
            depthStencil: false,
            depth: false,
            stencil: false
        };
        return regl.texture(config);
    }

    deleteTerrainTexture(texture) {
        texture.destroy();
    }

    clear() {
        this.clearTileCaches();
        super.clear();
    }
}

// 标记为「标准取图」实现（仅设置 crossOrigin + src，无自定义逻辑），
// 参与跨图层在途请求共享，见 TileLayerRendererable#loadTile
(TileLayerGLRenderer2.prototype.loadTileImage as any).isStandardTileImageLoader = true;

maptalks.TileLayer.registerRenderer<typeof TileLayerGLRenderer2>('gl', TileLayerGLRenderer2);
maptalks.TileLayer.registerRenderer<typeof TileLayerGLRenderer2>('gpu', TileLayerGLRenderer2);

export default TileLayerGLRenderer2;


function drawDebug(ctx, debugInfo, color, lineWidth, left, top, width, height, textOffsetY = 0) {
    ctx.font = '20px monospace';
    ctx.fillStyle = color;
    DEBUG_POINT.y = height - 30;
    ctx.globalAlpha = 1;
    ctx.fillText(debugInfo, DEBUG_POINT.x + left, DEBUG_POINT.y + top + textOffsetY);
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(left + width, top);
    ctx.lineTo(left + width, top + height);
    ctx.lineTo(left, top + height);
    ctx.lineTo(left, top);
    ctx.stroke();
    ctx.globalAlpha = 1;
}
