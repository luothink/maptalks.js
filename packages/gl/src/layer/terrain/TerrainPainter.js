import { getWGSLSource } from '../../reshader/gpu/WGSLSources';
import  { extend, hasOwn, isNil } from '../util/util';
import * as ContextUtil from '../util/context';
import { vec3, mat4 } from 'gl-matrix';
import * as reshader from '../../reshader';
import { EMPTY_TERRAIN_GEO } from './TerrainTileUtil.js';
import { ColorIn } from 'colorin';

import vert from './glsl/terrain.vert';
import frag from './glsl/terrain.frag';

const V3 = [];
const SCALE3 = [];

class TerrainPainter {
    constructor(layer) {
        this.layer = layer;
        const renderer = layer.getRenderer();
        this.device = renderer.regl || renderer.device;
        this.renderer = new reshader.Renderer(this.device);
        this._leafScene = new reshader.Scene();
        const pixels = new Uint8Array(16);
        pixels.fill(255);
        this._emptyTileTexture = this.device.texture({
            width: 2,
            height: 2,
            data: pixels
        });
        // 透明的 2x2 空纹理，专用于 skin 兜底：白色空纹理被采样时会渲染成
        // 一块纯白矩形（无内容的地形瓦片绝不输出白块）。
        // A transparent 2x2 texture dedicated to the skin fallback: sampling a
        // solid-white placeholder paints a white rectangle over the terrain.
        const transparentPixels = new Uint8Array(16);
        this._emptySkinTexture = this.device.texture({
            width: 2,
            height: 2,
            data: transparentPixels
        });
        this._resLoader = new reshader.ResourceLoader(this._emptyTileTexture);
        // 【性能】本帧被绘制到的 mesh 集合（复用，避免每帧分配）。
        // 用于把 _leafScene 从"每帧 clear + 全量重加"改为"保留式"：只有在本帧
        // 真正被 addTerrainImage 标记过的 mesh 才保留，其余在 endFrame 前剔除。
        // 这样场景成员不变时不会每帧 dirty / 重建 opaque/transparent 数组 / 重排序。
        // Retained-scene bookkeeping: the set of meshes actually drawn this frame.
        this._frameMeshSeen = new Set();
        this._createEmptyTerrainGeo();
    }

    setToRedraw() {
        this.layer.getRenderer().setToRedraw();
    }

    getMap() {
        return this.layer.getMap();
    }

    startFrame(context) {
        if (context && context.states && context.states.includesChanged) {
            this.shader.dispose();
            delete this.shader;
        }
        if (!this.shader) {
            this.initShader(context);
        }
        const layerColors = this.layer.options.colors;
        const defines = this.shader.shaderDefines || {};
        if (layerColors && layerColors.length && !compareColors(this.colors, layerColors)) {
            this.colors = layerColors;
            this._createColorsTexture();
            defines['HAS_COLORS'] = 1;
        } else if (!layerColors || !layerColors.length) {
            this.colors = null;
            delete defines['HAS_COLORS'];
        }
        this.shader.shaderDefines = defines;
        // 【性能】不再每帧 clear() 整个 scene：改为开始记录本帧可见 mesh，
        // 未在本帧被标记的 mesh 会在 endFrame 前被剔除（保留式场景）。
        // retain/update 机制：场景成员不变时不
        // 重复重建数组、不重排序。原实现每帧 clear + 全量 addMesh 会让
        // Scene 每帧 dirty，持续分配 opaque/transparent 数组并重排。
        // Retained scene: begin a new frame by clearing only the "seen" set.
        this._frameMeshSeen.clear();
    }

    // 【性能】把 mesh 加入本帧可见集合 + 场景（幂等）。替代直接 _leafScene.addMesh。
    // Mark a mesh as drawn this frame and ensure it is in the scene (idempotent).
    _addFrameMesh(mesh) {
        this._frameMeshSeen.add(mesh);
        this._leafScene.addMesh(mesh);
        return mesh;
    }

    // 【性能】剔除本帧未被标记的 mesh（瓦片已移除/不可见）。仅在确有陈旧 mesh 时
    // 才分配临时数组。Remove meshes that were not drawn this frame.
    _pruneUnseenMeshes() {
        const scene = this._leafScene;
        const meshes = scene.getMeshes();
        const seen = this._frameMeshSeen;
        let stale = null;
        for (let i = 0, len = meshes.length; i < len; i++) {
            if (!seen.has(meshes[i])) {
                (stale || (stale = [])).push(meshes[i]);
            }
        }
        if (stale) {
            scene.removeMesh(stale);
        }
    }

    createTerrainMesh(tileInfo, terrainImage) {
        const { mesh: terrainGeo, image: heightTexture } = terrainImage;
        let mesh = terrainImage.terrainMesh;
        const { positions, texcoords, triangles, empty } = terrainGeo;
        if (mesh && mesh.geometry !== this._emptyTerrainGeometry) {
            mesh.geometry.updateData('aPosition', positions);
            mesh.geometry.updateData('aTexCoord', texcoords);
            mesh.geometry.setElements(triangles);
            mesh.geometry.generateBuffers(this.device);
        } else {
            const geo = empty ?
                this._emptyTerrainGeometry :
                new reshader.Geometry({
                    aPosition: positions,
                    aTexCoord: texcoords
                },
                triangles,
                0);
            if (geo !== this._emptyTerrainGeometry) {
                geo.generateBuffers(this.device);
            }
            if (mesh) {
                mesh.geometry = geo;
            } else {
                mesh = new reshader.Mesh(geo, null, {
                    disableVAO: true
                });
            }
        }
        if (!mesh.uniforms.skin) {
            // skin 兜底必须是透明而非白色：白色会把该地形瓦片渲染成一块纯白矩形。
            // The skin fallback must be transparent, not white; a white
            // placeholder renders the whole terrain tile as a solid white rectangle.
            mesh.setUniform('skin', this.getEmptySkinTexture());
        }
        if (!mesh.uniforms.flatMask) {
            const emptyTexture = this.getEmptyTexture();
            mesh.setUniform('flatMask', emptyTexture);
            mesh.setUniform('maskResolution', [emptyTexture.width, emptyTexture.height]);
        }

        mesh.setUniform('heightTexture', heightTexture);
        this.prepareMesh(mesh, tileInfo, terrainImage);
        mesh.setDefines({ IS_TERRAIN: 1 })
        return mesh;
    }

    _updateMaskDefines(mesh) {
        const renderer = this.layer.getRenderer();
        if (renderer) {
            renderer.updateMaskDefines(mesh);
        }
    }

    _getPositionMatrix(out) {
        const heightScale = this._getHeightScale();
        const positionMatrix = mat4.identity(out);
        mat4.scale(positionMatrix, positionMatrix, [1, 1, heightScale]);
        return positionMatrix;
    }

    _getHeightScale() {
        let exaggeration = this.layer.options.exaggeration;
        if (isNil(exaggeration)) {
            exaggeration = 1;
        }
        return this._getPointZ(100) / 100 * exaggeration;
    }

    _getLocalTransform(out, tileInfo, terrainWidth) {
        const map = this.getMap();
        const tileSize = this.layer.getTileSize().width;
        const scale = tileInfo.res / map.getGLRes();

        const terrainScale = tileSize / (terrainWidth - 1);

        const { extent2d, offset } = tileInfo;
        vec3.set(V3, (extent2d.xmin - offset[0]) * scale, (tileInfo.extent2d.ymax - offset[1]) * scale, 0);
        const localTransform = mat4.identity(out);
        mat4.translate(localTransform, localTransform, V3);

        vec3.set(SCALE3, scale * terrainScale, scale * terrainScale, 1);
        mat4.scale(localTransform, localTransform, SCALE3);
        return localTransform;
    }

    prepareMesh(mesh, tileInfo, terrainImage) {
        if (!mesh.isValid()) {
            return;
        }
        const { mesh: terrainGeo } = terrainImage;
        this._updateMaskDefines(mesh);
        const { triangles, numTrianglesWithoutSkirts, terrainWidth } = terrainGeo;
        mesh.localTransform = this._getLocalTransform(mesh.localTransform || [], tileInfo, terrainWidth);
        mesh.positionMatrix = this._getPositionMatrix(mesh.positionMatrix || []);
        mesh.properties.skirtOffset = numTrianglesWithoutSkirts * 3;
        mesh.properties.skirtCount = triangles.length - numTrianglesWithoutSkirts * 3;
        mesh.properties.z = tileInfo.z;
        mesh.properties.minHeight = terrainGeo.minHeight;
        mesh.properties.maxHeight = terrainGeo.maxHeight;
        mesh.properties.terrainWidth = terrainWidth;
        mesh.castShadow = false;
        if (!hasOwn(mesh.uniforms, 'minAltitude')) {
            // for empty terrain
            Object.defineProperty(mesh.uniforms, 'minAltitude', {
                enumerable: true,
                get: () => {
                    return terrainImage.minAltitude || 0;
                }
            });
        }
    }

    addTerrainImage(tileInfo, tileImage, opacity) {
        const mesh = tileImage.terrainMesh;
        if (mesh && mesh.geometry && tileImage.skin) {
            // 地形瓦片的 skin FBO 刚创建且尚未合成任何
            // 蒙皮内容时不允许上屏，否则蒙皮加载期间会采样到空白/白色 FBO，
            // 输出一块覆盖影像的纯白矩形。
            // never rasterize a terrain tile whose skin
            // FBO was freshly created and has no composited imagery yet.
            const skinCount = this.layer.getSkinCount();
            if (skinCount > 0 && tileImage.skinHasContent === false) {
                return;
            }
            const polygonOpacity = isNil(opacity) ? 1 : opacity;
            if (polygonOpacity <= 0) {
                return;
            }
            mesh.setUniform('skin', tileImage.skin.color[0]);
            // A missing mask (tile recycled / mask texture destroyed) must not
            // skip the whole terrain tile -- that leaves a white hole in the
            // map. The white 2x2 placeholder is a valid "no height mask" value
            // for terrain.vert (length == 2.0 -> altitude stays unchanged).
            const mask = tileImage.mask ? tileImage.mask.color[0] : this.getEmptyTexture();
            mesh.setUniform('flatMask', mask);
            mesh.setUniform('maskResolution', [mask.width, mask.height]);
            mesh.setUniform('polygonOpacity', polygonOpacity);
            // const { skirtOffset, skirtCount } = mesh.properties;
            // mesh.geometry.setDrawOffset(skirtOffset);
            // mesh.geometry.setDrawCount(skirtCount);
            this._addFrameMesh(mesh);
        }
    }

    endFrame(context) {
        // 【性能】先剔除本帧未被绘制到的 mesh（保留式场景），再做 mask defines 与渲染。
        this._pruneUnseenMeshes();
        this.updateIBLDefines(this.shader);
        let renderCount = 0;

        const uniforms = this.getUniformValues();

        const fbo = this._getRenderFBO(context);
        this.shader.filter = context && context.sceneFilter;
        ContextUtil.setIncludeUniformValues(uniforms, context);
        // 【性能】用普通 for 循环替代 getMeshes().forEach(closure)，避免每帧为回调分配闭包。
        // Plain for-loop instead of getMeshes().forEach(closure) to avoid a per-frame closure allocation.
        const meshes = this._leafScene.getMeshes();
        for (let i = 0, len = meshes.length; i < len; i++) {
            this._updateMaskDefines(meshes[i]);
        }
        renderCount += this.renderer.render(this.shader, uniforms, this._leafScene, fbo);
        return renderCount;
    }

    delete() {
        if (this.shader) {
            this.shader.dispose();
            delete this.shader;
        }
        if (this.colorsTexture) {
            this.colorsTexture.destroy();
            delete this.colorsTexture;
        }
        if (this._emptyTileTexture) {
            this._emptyTileTexture.destroy();
            delete this._emptyTileTexture;
        }
        if (this._emptySkinTexture) {
            this._emptySkinTexture.destroy();
            delete this._emptySkinTexture;
        }
        if (this._emptyTerrainGeometry) {
            this._emptyTerrainGeometry.dispose();
            delete this._emptyTerrainGeometry;
        }
    }

    deleteMesh(terrainMesh) {
        if (!terrainMesh) {
            return;
        }
        // 【性能】保留式场景下，mesh 被 dispose 前必须先从 scene 中移除，
        // 否则同一帧内 endFrame 渲染会访问已销毁的 geometry/纹理。
        // Retained scene: drop the mesh from the scene before disposing it, so the
        // frame-end render never touches a disposed geometry/texture.
        this._leafScene.removeMesh(terrainMesh);
        this._frameMeshSeen.delete(terrainMesh);
        const geo = terrainMesh.geometry;
        terrainMesh.dispose();
        if (geo !== this._emptyTerrainGeometry) {
            geo.dispose();
        }
    }

    initShader(context) {
        const projViewModelMatrix = [], modelViewMatrix = [];
        const defines = {};
        const uniformDeclares = [];
        ContextUtil.fillIncludes(defines, uniformDeclares, context);
        this.shader = new reshader.MeshShader({
            name: 'terrain-mesh',
            vert,
            frag,
            wgslVert: getWGSLSource('gl_terrain_vert'),
            wgslFrag: getWGSLSource('gl_terrain_frag'),
            uniforms: uniformDeclares.concat([
                {
                    name: 'modelViewMatrix',
                    type: 'function',
                    fn: function (context, props) {
                        return mat4.multiply(modelViewMatrix, props['viewMatrix'], props['modelMatrix']);
                    }
                },
                {
                    name: 'projViewModelMatrix',
                    type: 'function',
                    fn: function (context, props) {
                        return mat4.multiply(projViewModelMatrix, props['projViewMatrix'], props['modelMatrix']);
                    }
                }
            ]),
            defines,
            extraCommandProps: this.getExtraCommandProps()
        });
    }

    getExtraCommandProps() {
        const canvas = this.layer.getRenderer().canvas;
        const extraCommandProps = {
            viewport: {
                x : 0,
                y : 0,
                width : () => {
                    return canvas ? canvas.width : 1;
                },
                height : () => {
                    return canvas ? canvas.height : 1;
                }
            },
            cull: {
                enable: true,
                face: 'back'
            },
            depth: {
                enable: true,
                mask: () => {
                    const depthMask = this.layer.options['depthMask'];
                    // 过渡期间透明地形不能写深度，否则会提前遮挡仍在显示的平面底图。
                    return !!depthMask && !this.layer._terrainTransitioning;
                },
                func: this.layer.options['depthFunc'] || '<='
                // func: (_, props) => {
                //     if (props['depthFunc']) {
                //         return props['depthFunc'];
                //     }
                //     return this.layer.options['depthFunc'] || '<=';
                // },
            },
            blend: {
                enable: true,
                func: { src: this.layer.options.blendSrc, dst: this.layer.options.blendDst },
                equation: 'add'
            },
        };
        return extraCommandProps;
    }

    _getRenderFBO(context) {
        //优先采用不aa的fbo
        return context && context.renderTarget && context.renderTarget.fbo;
    }

    getUniformValues() {
        const map = this.getMap();
        const projViewMatrix = map.projViewMatrix;
        const renderer = this.layer.getRenderer();
        const maskUniforms = renderer.getMaskUniforms();
        let layerOpacity = this.layer.options['opacity'];
        if (isNil(layerOpacity)) {
            layerOpacity = 1;
        }
        const uniforms = {
            viewMatrix: map.viewMatrix,
            projMatrix: map.projMatrix,
            projViewMatrix,
            layerOpacity,
            colorsTexture: this.colorsTexture,
            colorsMin: this.colorsMin,
            colorsMax: this.colorsMax
        };
        extend(uniforms, maskUniforms);
        return uniforms;
    }

    _getPointZ(height) {
        const map = this.layer.getMap();
        if (!map) {
            return null;
        }
        const altitude = map.altitudeToPoint(height, map.getGLRes());
        return altitude;
    }

    getEmptyTexture() {
        return this._emptyTileTexture;
    }

    getEmptySkinTexture() {
        return this._emptySkinTexture;
    }

    hasIBL() {
        const lightManager = this.getMap().getLightManager();
        const resource = lightManager && lightManager.getAmbientResource();
        return !!resource;
    }

    updateIBLDefines(shader) {
        const shaderDefines = shader.shaderDefines;
        let updated = false;
        if (this.hasIBL()) {
            if (!shaderDefines[['HAS_IBL_LIGHTING']]) {
                shaderDefines['HAS_IBL_LIGHTING'] = 1;
                updated = true;
            }
        } else if (shaderDefines[['HAS_IBL_LIGHTING']]) {
            delete shaderDefines['HAS_IBL_LIGHTING'];
            updated = true;
        }
        if (updated) {
            shader.shaderDefines = shaderDefines;
        }
    }

    _createEmptyTerrainGeo() {
        const emptyTerrainGeo = EMPTY_TERRAIN_GEO;
        const { positions, texcoords, triangles } = emptyTerrainGeo;
        this._emptyTerrainGeometry = new reshader.Geometry({
            aPosition: positions,
            aTexCoord: texcoords
        },
        triangles,
        0);
        this._emptyTerrainGeometry.generateBuffers(this.device);
    }

    _createColorsTexture() {
        const ci = new ColorIn(this.colors);
        const canvas = document.createElement('canvas');
        canvas.width = ci.options.width;
        canvas.height = ci.options.height;
        const ctx = canvas.getContext('2d');
        const data = ci.getImageData();
        ctx.putImageData(data, 0, 0);
        const config = {
            data: canvas,
            width: ci.options.width,
            height: ci.options.height,
            min: 'linear',
            mag: 'linear'
        };
        if (this.colorsTexture) {
            this.colorsTexture.destroy();
            this.colorsTexture = null;
        }
        const texture = this.device.texture(config);
        this.colorsTexture = texture;
        this.colorsMin = ci.min;
        this.colorsMax = ci.max;
    }
}

export default TerrainPainter;

// function terrainMeshCompare(m0, m1) {
//     return m1.properties.z - m0.properties.z;
// }

function compareColors(colors, layerColors) {
    if (!colors) {
        return false;
    }
    if (colors.length !== layerColors.length) {
        return false;
    }
    for (let i = 0; i < colors.length; i++) {
        if (colors[i] !== layerColors[i]) {
            return false;
        }
    }
    return true;
}
