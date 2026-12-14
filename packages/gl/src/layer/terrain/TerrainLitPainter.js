import * as reshader from '../../reshader';
import TerrainPainter from './TerrainPainter';
import { extend, isNil } from '../util/util';
import * as ContextUtil from '../util/context';
import { buildTangents, packTangentFrame } from '@maptalks/tbn-packer';

const { getIBLResOnCanvas, getPBRUniforms, loginIBLResOnCanvas, logoutIBLResOnCanvas } = reshader.pbr.PBRUtils;

const DEFAULT_MATERIAL = {
    baseColorFactor: [1, 1, 1, 1],
    emissiveFactor: [0, 0, 0],
    baseColorIntensity: 1,
    emitColorFactor: 1,
    roughnessFactor: 1,
    metallicFactor: 0,
    emitMultiplicative: 1,
    outputSRGB: 1,
    hsv: [0, 0, 0],
    contrast: 1,
    alphaTest: 0,
};

// 【性能】这两个 uniform 每帧都不变，提到模块级复用，避免 getUniformValues 每帧新建数组。
// Constant uniforms hoisted to module scope to avoid per-frame array allocation.
const POLYGON_FILL = [1, 1, 1, 1];
const TERRAIN_UNPACK_FACTORS = [6553.6, 25.6, 0.1, 10000.0];

// 【性能】lit/pbr 地形的法线由 martini 网格的裙边结构决定。瓦片数据变化时需要重算，
// 但结果可以直接写回已有 geometry 的缓冲区，无需重建整个几何体/GPU 资源。
// Lit terrain normals depend on the martini mesh skirt layout; they are recomputed
// on data change and written back into the existing buffers when the geometry is reused.
function createTerrainNormals(terrainGeo) {
    const { positions, leftSkirtIndex, rightSkirtIndex, bottomSkirtIndex, numVerticesWithoutSkirts } = terrainGeo;
    const normals = new Int8Array(positions.length);
    for (let i = 2; i < normals.length; i += 3) {
        if (i < numVerticesWithoutSkirts * 3) {
            normals[i] = 1;
        } else if (i < leftSkirtIndex / 2 * 3) {
            normals[i - 2] = -1;
        } else if (i < rightSkirtIndex / 2 * 3) {
            normals[i - 2] = 1;
        } else if (i < bottomSkirtIndex / 2 * 3) {
            normals[i - 1] = -1;
        } else {
            // top
            normals[i - 1] = 1;
        }
    }
    return normals;
}

// 【性能】与 reshader.Geometry#createTangent 的打包流程保持一致：buildTangents 求出切线后，
// 用 packTangentFrame 打包成 4 分量的切线帧。复用 geometry 时不能调用 createTangent
// （它要求 data.aNormal 存在，且会把 data.aTangent 覆盖成裸数组、丢掉 buffer 包装），
// 所以在此复现同样的计算，供 updateData 就地更新 aTangent 缓冲区。
function createPackedTangents(positions, texcoords, triangles, normals) {
    const tangents = buildTangents(positions, normals, texcoords, triangles);
    const aTangent = new Float32Array(tangents.length);
    const t = [0, 0, 0, 0], n = [0, 0, 0], q = [0, 0, 0, 0];
    for (let i = 0; i < tangents.length; i += 4) {
        const ni = i / 4 * 3;
        n[0] = normals[ni];
        n[1] = normals[ni + 1];
        n[2] = normals[ni + 2];
        t[0] = tangents[i];
        t[1] = tangents[i + 1];
        t[2] = tangents[i + 2];
        t[3] = tangents[i + 3];
        const packed = packTangentFrame(q, n, t);
        aTangent[i] = packed[0];
        aTangent[i + 1] = packed[1];
        aTangent[i + 2] = packed[2];
        aTangent[i + 3] = packed[3];
    }
    return aTangent;
}

function destroyTexture(texture) {
    if (!texture) {
        return;
    }
    if (typeof texture.dispose === 'function') {
        texture.dispose();
    } else if (typeof texture.destroy === 'function') {
        texture.destroy();
    }
}

class TerrainLitPainter extends TerrainPainter {
    constructor(...args) {
        super(...args);
        this.createIBLTextures();
        this._matVer = 0;
    }

    updateMaterial(mat, matVer) {
        this._matVer = matVer;
        this._material = this._material || {};
        extend(this._material, mat);
        this.setToRedraw();
    }

    setMaterial(mat, matVer) {
        this._matVer = matVer;
        this._material = extend({}, DEFAULT_MATERIAL, mat);
        this.setToRedraw();
    }

    createIBLTextures() {
        const canvas = this.getMap().getRenderer().canvas;
        loginIBLResOnCanvas(canvas, this.device, this.getMap());
        this.layer.fire('iblupdated');
    }

    disposeIBLTextures() {
        const canvas = this.getMap().getRenderer().canvas;
        logoutIBLResOnCanvas(canvas, this.getMap());
    }

    createTerrainMesh(tileInfo, terrainImage) {
        const { mesh: terrainGeo, image: heightTexture } = terrainImage;
        const { positions, texcoords, triangles } = terrainGeo;
        const isWebGPU = !!this.device.wgpu;

        const normals = createTerrainNormals(terrainGeo);
        let mesh = terrainImage.terrainMesh;
        if (mesh && mesh.geometry && mesh.geometry !== this._emptyTerrainGeometry) {
            // 【性能】同一瓦片复用已有 geometry：就地更新顶点/UV/切线缓冲区和索引，
            // 不再 new Geometry / createTangent / generateBuffers，
            // 避免每次瓦片刷新都重新分配 GPU buffer（原实现同时会泄漏旧的 mesh 与纹理）。
            // Reuse the tile's geometry: update vertex/uv/tangent buffers and indices in place
            // instead of rebuilding the whole geometry and its GPU resources.
            const geo = mesh.geometry;
            geo.updateData('aPosition', positions);
            geo.updateData('aTexCoord', texcoords);
            geo.updateData('aTangent', createPackedTangents(positions, texcoords, triangles, normals));
            geo.setElements(triangles);
        } else {
            const geo = new reshader.Geometry({
                aPosition: positions,
                aTexCoord: texcoords,
                aNormal: normals
            }, triangles, 0);
            // 共用端点时，法线值会出现错误，造成视觉上不连续，所以需要唯一化
            // 唯一化后，三角形数量不变，但端点数组大概会膨胀5倍以上
            // geo.buildUniqueVertex();
            // geo.createNormal();
            geo.createTangent('aTangent', terrainGeo.tangents);
            delete geo.data.aNormal;
            geo.generateBuffers(this.device);
            if (mesh) {
                mesh.geometry = geo;
            } else {
                mesh = new reshader.Mesh(geo, null);
            }
        }

        const emptyTexture = this.getEmptyTexture();
        // 【性能】高度纹理逐瓦片变化：尺寸不变时原地更新像素，否则销毁旧的再新建，
        // 避免复用 mesh 时遗留未被释放的 GPU 纹理。
        // Height texture changes per tile: update in place when the size matches, otherwise
        // destroy the previous one before allocating a new one.
        const prevHeightTexture = mesh.material && mesh.material.uniforms && mesh.material.uniforms.terrainHeightTexture;
        const terrainHeightTexture = this._updateHeightTexture(prevHeightTexture, heightTexture, emptyTexture, isWebGPU);

        let material = mesh.material;
        if (material instanceof reshader.pbr.StandardMaterial) {
            if (prevHeightTexture !== terrainHeightTexture) {
                material.set('terrainHeightTexture', terrainHeightTexture, false);
            }
            material.set('terrainHeightMapResolution', [terrainHeightTexture.width, terrainHeightTexture.height], false);
        } else {
            const matInfo = extend({}, DEFAULT_MATERIAL, this.layer.options['material'] || {});
            matInfo.skinTexture = emptyTexture;
            matInfo.terrainHeightTexture = terrainHeightTexture;
            matInfo.terrainHeightMapResolution = [terrainHeightTexture.width, terrainHeightTexture.height];
            material = new reshader.pbr.StandardMaterial(matInfo);
            mesh.setMaterial(material);
            mesh.properties.matVer = this._matVer;
        }

        if (!mesh.uniforms.flatMask) {
            const emptyTex = this.getEmptyTexture();
            mesh.setUniform('flatMask', emptyTex);
            mesh.setUniform('maskResolution', [emptyTex.width, emptyTex.height]);
        }
        const defines = mesh.defines;
        defines['HAS_UV_FLIP'] = isWebGPU ? 0 : 1;
        defines['HAS_TERRAIN_NORMAL'] = 1;
        defines['HAS_MAP'] = 1;
        defines['HAS_LAYER_OPACITY'] = 1;
        defines['HAS_TERRAIN_FLAT_MASK'] = 1;
        mesh.defines = defines;
        // mesh.setUniform('terrainTileResolution', tileInfo.res);
        this.prepareMesh(mesh, tileInfo, terrainImage);
        return mesh;
    }

    // 【性能】返回可复用的高度纹理：尺寸一致时原地重传像素，否则销毁旧的并新建。
    _updateHeightTexture(prevTexture, heightTexture, emptyTexture, isWebGPU) {
        const reusable = !!heightTexture && prevTexture && prevTexture !== emptyTexture &&
            prevTexture.width === heightTexture.width &&
            prevTexture.height === heightTexture.height;
        if (reusable) {
            const config = {
                width: heightTexture.width,
                height: heightTexture.height,
                data: heightTexture,
                min: 'linear',
                mag: 'linear',
                flipY: isWebGPU
            };
            if (typeof prevTexture.update === 'function') {
                prevTexture.update(config);
                return prevTexture;
            }
            if (typeof prevTexture === 'function') {
                prevTexture(config);
                return prevTexture;
            }
        }
        const texture = heightTexture ? this.device.texture({
            width: heightTexture.width,
            height: heightTexture.height,
            data: heightTexture,
            min: 'linear',
            mag: 'linear',
            flipY: isWebGPU
        }) : emptyTexture;
        if (prevTexture && prevTexture !== emptyTexture && prevTexture !== texture) {
            destroyTexture(prevTexture);
        }
        return texture;
    }

    addTerrainImage(tileInfo, tileImage, opacity) {
        const mesh = tileImage.terrainMesh;
        if (mesh) {
            // 与 TerrainPainter 保持一致：skin FBO 刚创建且无合成内容时不上屏，
            // 避免蒙皮加载期间采样空白 FBO 输出纯白矩形。
            const skinCount = this.layer.getSkinCount();
            if (skinCount > 0 && tileImage.skinHasContent === false) {
                return;
            }
            const polygonOpacity = isNil(opacity) ? 1 : opacity;
            if (polygonOpacity <= 0) {
                return;
            }
            if (this._material && mesh.properties.matVer !== this._matVer) {
                for (const p in this._material) {
                    mesh.material.set(p, this._material[p]);
                }
                mesh.properties.matVer = this._matVer;
            }
            if (tileImage.skin) {
                mesh.material.set('skinTexture', tileImage.skin.color[0]);
            }
            // 【卷帘】卷帘蒙皮：尚未合成出内容时绑定全透明占位纹理（预乘 over 下
            // 透明 = 不改变主蒙皮，卷帘侧回退为主蒙皮内容）
            if (this._swipeSkinEnabled()) {
                const swipeReady = tileImage.swipeSkin && tileImage.swipeSkinHasContent === true;
                mesh.material.set('terrainSwipeSkin', swipeReady ? tileImage.swipeSkin.color[0] : this.getEmptySkinTexture());
            }
            if (tileImage.mask) {
                const mask = tileImage.mask.color[0];
                mesh.setUniform('flatMask', mask);
                mesh.setUniform('maskResolution', [mask.width, mask.height]);
            }
            mesh.setUniform('polygonOpacity', polygonOpacity);
            this._updateSkirtDrawRange(mesh, polygonOpacity);
            // 【性能】标记本帧可见 + 幂等加入保留式 scene（替代直接 addMesh）。
            this._addFrameMesh(mesh);
        }
    }

    // 【性能】复用 mesh 时，销毁前必须释放本 painter 独占的高度纹理，
    // 否则会被复用后的新纹理顶替而泄漏（Mesh.dispose 不销毁材质）。
    // Release the painter-owned height texture before the mesh is disposed.
    deleteMesh(terrainMesh) {
        if (terrainMesh) {
            const material = terrainMesh.material;
            const heightTexture = material && material.uniforms && material.uniforms.terrainHeightTexture;
            if (heightTexture && heightTexture !== this.getEmptyTexture()) {
                destroyTexture(heightTexture);
            }
        }
        return super.deleteMesh(terrainMesh);
    }

    getUniformValues() {
        const map = this.getMap();
        // const layer = this.layer;
        const canvas = map.getRenderer().canvas;
        const { iblTexes, dfgLUT } = getIBLResOnCanvas(canvas);
        const uniforms = getPBRUniforms(map, iblTexes, dfgLUT);
        const renderer = this.layer.getRenderer();
        const maskUniforms = renderer.getMaskUniforms();
        let layerOpacity = this.layer.options['opacity'];
        if (isNil(layerOpacity)) {
            layerOpacity = 1;
        }
        // 【性能】outSize / terrainResolution 复用实例数组，其余为模块级常量，
        // 避免每帧新建数组。Reuse instance arrays / module constants instead of
        // allocating new ones every frame.
        const outSize = this._outSize || (this._outSize = [0, 0]);
        outSize[0] = canvas.width;
        outSize[1] = canvas.height;
        const terrainResolution = this._terrainResolution || (this._terrainResolution = [0, 0]);
        terrainResolution[0] = canvas.width;
        terrainResolution[1] = canvas.height;
        extend(uniforms, {
            viewMatrix: map.viewMatrix,
            projMatrix: map.projMatrix,
            projViewMatrix: map.projViewMatrix,
            outSize,
            polygonFill: POLYGON_FILL,
            terrainResolution,
            terrainUnpackFactors: TERRAIN_UNPACK_FACTORS,
            layerOpacity
        });
        extend(uniforms, maskUniforms);
        return uniforms;
    }


    initShader(context) {
        const defines = {};
        const uniformDeclares = [];
        ContextUtil.fillIncludes(defines, uniformDeclares, context);
        this.shader = new reshader.pbr.StandardShader({
            uniforms: uniformDeclares,
            defines,
            extraCommandProps: this.getExtraCommandProps()
        });
    }

    delete() {
        this.disposeIBLTextures();
        return super.delete();
    }
}

export default TerrainLitPainter;
