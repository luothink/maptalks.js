import { extend, isNil, isNumber, isFunction, isSupportVAO, hasOwn, isTextureLike } from './common/Util.js';
import { mat4, vec3 } from 'gl-matrix';
import BoundingBox from './BoundingBox.js';
import Geometry from './Geometry';
import Material from './Material';
import { MatrixFunction, MeshOptions, ShaderDefines, ShaderUniformValue, ShaderUniforms } from './types/typings';
import DynamicBuffer from './webgpu/DynamicBuffer';
import DynamicOffsets from './webgpu/DynamicOffsets';
import BindGroupFormat, { BindGroupResult } from './webgpu/BindGroupFormat';
import DynamicBufferPool from './webgpu/DynamicBufferPool';

const tempMat4: mat4 = new Array(16) as mat4;

let uuid = 0;


/**
 * Config:
 *  transparent, castShadow
 */
export default class Mesh {
    //@internal
    _version: number
    //@internal
    _texVersion: number
    //@internal
    _geometry: Geometry
    //@internal
    _material: Material
    //@internal
    _localTransform: mat4 | MatrixFunction
    //@internal
    _positionMatrix: mat4 | MatrixFunction
    //@internal
    _currentTransform?: mat4
    //@internal
    _prevTMat?: mat4
    //@internal
    _prevPMat?: mat4
    //@internal
    _dirtyUniforms: boolean
    //@internal
    _dirtyGeometry: boolean
    //@internal
    _options?: MeshOptions
    //@internal
    _materialVer?: number
    //@internal
    _materialPropVer?: number
    //@internal
    _dirtyProps?: string[]
    //@internal
    _defines?: ShaderDefines
    //@internal
    _bakDefines?: ShaderDefines
    //@internal
    _commandKey?: string
    //@internal 上次计算 commandKey 时的 geometry.version（用于检测 attribute 布局变化）
    _geometryVersion?: number
    //@internal
    _materialKeys?: string
    //@internal
    _realUniforms?: ShaderUniforms
    //@internal
    _bbox?: BoundingBox
    //@internal
    _geoBox?: BoundingBox
    //@internal
    _bboxArr?: [vec3, vec3]
    //@internal
    _uniformDescriptors?: Set<string>
    //@internal
    _bindGroupCache?: Record<string, BindGroupResult>
    //@internal
    _commandKeyCache?: Record<number, GPUBindGroup>

    uuid: number;
    transparent: boolean
    bloom: boolean
    ssr: boolean
    //@internal
    _castShadow: boolean
    needUpdateShadow: boolean
    picking: boolean
    disableVAO: boolean
    properties: any
    uniforms: ShaderUniforms
    parent?: Mesh

    constructor(geometry: Geometry, material?: Material, config: MeshOptions = {}) {
        this._version = 0;
        this._texVersion = 0;
        this._geometry = geometry;
        this._material = material;
        // this._bindedOnMaterialUpdate = (...args) => {
        //     return this._OnMaterialUpdate.call(this, ...args);
        // };
        // if (material) {
        //     material.on('set', this._bindedOnMaterialUpdate);
        // }

        // this.config = config;
        this.transparent = !!config.transparent;
        this.bloom = !!config.bloom;
        this.ssr = !!config.ssr;
        this._castShadow = isNil(config.castShadow) || config.castShadow;
        this.needUpdateShadow = false;
        this.picking = !!config.picking;
        this.disableVAO = !!config.disableVAO;
        this.uniforms = {};
        this._localTransform = mat4.identity(new Array(16) as mat4);
        this._positionMatrix = mat4.identity(new Array(16) as mat4);
        this.properties = {};
        this._dirtyUniforms = true;
        this._dirtyGeometry = true;
        Object.defineProperty(this, 'uuid', {
            value: uuid++
        });
        if (uuid > Number.MAX_VALUE - 10) {
            uuid = 0;
        }
    }

    set material(v: Material) {
        if (this._material !== v) {
            // if (this._material) {
            //     this._material.off('set', this._bindedOnMaterialUpdate);
            // }
            // if (v) {
            //     v.on('set', this._bindedOnMaterialUpdate);
            // }

            this.setMaterial(v);
        }
    }

    get material() {
        return this._material;
    }

    set version(v: number) {
        throw new Error('Mesh.version is read only.');
    }

    get version() {
        return this._version;
    }

    get textureVersion() {
        return this._texVersion;
    }

    get geometry() {
        return this._geometry;
    }

    set geometry(geo: Geometry) {
        if (this._geometry !== geo) {
            this._incrVersion();
            this._dirtyGeometry = true;
        }
        this._geometry = geo;
    }

    set localTransform(m) {
        if (!this._prevTMat) {
            this._prevTMat = new Array(16) as mat4;
        }
        if (Array.isArray(m) && !mat4.exactEquals(this._prevTMat, m)) {
            this._incrVersion();
            this._prevTMat = mat4.copy(this._prevTMat, m);
        }
        this._localTransform = m;
    }

    get localTransform() {
        return isFunction(this._localTransform) ? (this._localTransform as MatrixFunction)() : this._localTransform as mat4;
    }

    set positionMatrix(m) {
        if (!this._prevPMat) {
            this._prevPMat = new Array(16) as mat4;
        }
        if (Array.isArray(m) && !mat4.exactEquals(this._prevPMat, m)) {
            this._incrVersion();
            this._prevPMat = mat4.copy(this._prevPMat, m);
        }
        this._positionMatrix = m;
    }

    get positionMatrix() {
        return isFunction(this._positionMatrix) ? (this._positionMatrix as MatrixFunction)() : this._positionMatrix as mat4;
    }

    get config() {
        if (!this._options) {
            this._options = {};
        }
        this._options['transparent'] = this.transparent;
        this._options['castShadow'] = this.castShadow;
        this._options['bloom'] = this.bloom;
        this._options['ssr'] = this.ssr;
        this._options['picking'] = this.picking;
        return this._options;
    }

    get defines(): ShaderDefines {
        return this.getDefines();
    }

    set defines(v: ShaderDefines) {
        this.setDefines(v);
    }

    get castShadow(): boolean {
        return this._castShadow && (!this.material || !this.material.unlit);
    }

    set castShadow(v: boolean) {
        this._castShadow = v;
    }

    setMaterial(material: Material) {
        this._material = material;
        this._dirtyUniforms = true;
        delete this._commandKey;
        return this;
    }

    setParent(parent: Mesh) {
        this.parent = parent;
        return this;
    }

    setLocalTransform(transform: mat4) {
        this.localTransform = transform;
        return this;
    }

    setPositionMatrix(matrix: mat4) {
        this.positionMatrix = matrix;
    }

    setUniform(k: string, v: ShaderUniformValue) {
        if (this.uniforms[k] === v) {
            return this;
        }
        if (isTextureLike(v)) {
            this._texVersion++;
        }
        this._updateUniformState(k);
        this.uniforms[k] = v;
        // this._updateGPUUniformFormat(k, v);
        return this;
    }

    setFunctionUniform(k: string, fn: () => ShaderUniformValue): this {
        // if (!Object.getOwnPropertyDescriptor(this.uniforms, k)) {
        //     if (this._meshUniformFormats) {
        //         this._meshUniformFormats = {};
        //     }
        // }

        this._updateUniformState(k);
        if (Object.prototype.hasOwnProperty.call(this.uniforms, k)) {
            delete this.uniforms[k];
        }
        Object.defineProperty(this.uniforms, k, {
            enumerable: true,
            configurable: true,
            get: fn
        });
        return this;
    }

    hasFunctionUniform(k: string): boolean {
        if (!this.uniforms) {
            return false;
        }
        return Object.prototype.hasOwnProperty.call(this.uniforms, k);
    }

    //@internal
    _updateUniformState(k: string) {
        if (this.uniforms[k] === undefined) {
            this._dirtyUniforms = true;
        } else {
            this._dirtyProps = this._dirtyProps || [];
            this._dirtyProps.push(k);
        }
    }

    hasUniform(k: string): boolean {
        const uniforms = this.uniforms;
        const materialUniforms = this._material && this._material.uniforms;
        return uniforms && hasOwn(uniforms, k) || materialUniforms && hasOwn(materialUniforms, k);
    }

    getUniform(k: string): ShaderUniformValue {
        return this.uniforms[k];
    }

    getDefines(): ShaderDefines {
        return this._defines || {};
    }

    getShaderDefines() {
        const defines = extend({}, this._defines || {});
        this._appendGeometryDefines(defines);
        if (this._material && this._geometry) {
            this._material.appendDefines(defines, this._geometry);
        }
        return defines;
    }

    setDefines(defines: ShaderDefines) {
        const currentDefines = this._bakDefines;
        this._defines = defines;
        if (currentDefines && equalDefine(currentDefines, defines)) {
            // 【性能】定义集未变化时直接返回：_bakDefines 与 defines 已深度相等，
            // 无需再复制一份快照。这消除了每帧、每个 mesh 上的一次对象分配
            // （典型热路径：TerrainPainter.endFrame / MaskRendererMixin.updateMaskDefines
            // 每帧对每个 mesh 调用 setDefines）。
            // Defines unchanged → _bakDefines already deep-equals defines, so the
            // per-call snapshot copy is skipped. Removes one object allocation per
            // mesh per frame on hot paths such as mask-define updates.
            return this;
        }
        delete this._commandKey;
        this._bakDefines = extend({}, defines);
        return this;
    }

    hasSkinAnimation(): boolean {
        return this._material && this._material.hasSkinAnimation();
    }

    //@internal
    _getDefinesKey(): string {
        const defines = this.getShaderDefines();
        return this._createDefinesKey(defines);
    }

    _appendGeometryDefines(defines: ShaderDefines) {
        const geometry = this._geometry;
        const { positionAttribute, uv0Attribute, normalAttribute } = geometry.desc;
        const position = geometry.data[positionAttribute],
            texcoord = geometry.data[uv0Attribute],
            normal = geometry.data[normalAttribute];
        if (position && position.quantization) {
            defines['HAS_DRACO_POSITION'] = 1;
        } else {
            delete defines['HAS_DRACO_POSITION'];
        }
        if (texcoord && texcoord.quantization) {
            defines['HAS_DRACO_TEXCOORD'] = 1;
        } else {
            delete defines['HAS_DRACO_TEXCOORD'];
        }
        if (normal && normal.quantization) {
            defines['HAS_DRACO_NORMAL'] = 1;
        } else {
            delete defines['HAS_DRACO_NORMAL'];
        }
        if (geometry.isPickingIDUInt()) {
            defines['PICKING_ID_IS_UINT'] = 1;
        } else {
            delete defines['PICKING_ID_IS_UINT'];
        }
    }

    //eslint-disable-next-line
    getCommandKey(device: any): string {
        // 【§23】已 dispose 的 mesh（_geometry 已删除）不得参与排序合批：
        // 返回固定兜底键，避免 this.geometry.getCommandKey 抛
        // "reading 'getCommandKey' of undefined" 每帧打断渲染。
        // A disposed mesh must not participate in command batching; return a
        // stable fallback key instead of throwing on the missing geometry.
        if (!this._geometry) {
            return 'mesh-disposed';
        }
        // regl 路径下 Geometry.getCommandKey() 恒返回 ''，attribute 布局不参与 command key；
        // 而 VT 管线会在 mesh 存活期间动态增删属性（fn_type_util.prepareAttr 在 zoom 变化 /
        // symbol 更新时 deleteData('aColor')、新增 aLinePattern 等）。若 commandKey 不随布局失效，
        // Scene._sortOpaquesByCommand 会把 attribute 布局不同的 mesh 聚成同一批，
        // MeshShader.draw 按批内首个 mesh 的 activeAttributes 绑定其余 mesh 的顶点 → 顶点读到
        // 错位属性，表现为管线被画成等间距的平行线束（"梳齿"）。
        // 这里在 geometry.version 变化时重算「布局签名」（属性名 + dimension/stride）并纳入 key：
        // 同布局复用同一 command（不每帧新建），布局变化才视为新 command。
        const geometryVersion = this.geometry.version;
        if (!this._commandKey || this._geometryVersion !== geometryVersion ||
            (this._material && this._materialKeys !== this._material.getUniformKeys())) {
            let dKey = this.geometry.getCommandKey(device) + '_' + this._getDefinesKey();
            const elementType = isNumber(this.getElements()) ? 'count' : 'elements';
            dKey += '_' + elementType;
            dKey += '_' + +(!!this.disableVAO);
            if (this._material) {
                dKey += '_' + +(!!this._material.doubleSided);
            }
            const gdata = this.geometry.data;
            if (gdata) {
                const names = [];
                for (const p in gdata) {
                    const attr = gdata[p];
                    if (attr) {
                        names.push(p + ':' + (attr.dimension === undefined ? '' : attr.dimension) + '/' + (attr.stride === undefined ? '' : attr.stride));
                    }
                }
                dKey += '_a[' + names.sort().join(',') + ']';
            }
            this._commandKey = dKey;
            this._geometryVersion = geometryVersion;
            if (this._material) {
                this._materialKeys = this._material.getUniformKeys();
            }
        }

        return this._commandKey;
    }

    // getUniforms(regl) {
    //     const uniforms = {
    //         'modelMatrix': this._localTransform
    //     };
    //     if (this._material) {
    //         const materialUniforms = this._material.getUniforms(regl);
    //         extend(uniforms, materialUniforms);
    //     }
    //     extend(uniforms, this.uniforms);
    //     return uniforms;
    // }

    getRenderProps(device: any) {
        const props = this.getUniforms(device);
        props.meshProperties = this.properties;
        props.geometryProperties = this._geometry.properties;
        props.meshConfig = this.config;
        props.count = this._geometry.getDrawCount();
        props.offset = this._geometry.getDrawOffset();
        // command primitive : triangle, triangle strip, etc
        props.primitive = this._geometry.getPrimitive();
        return props;
    }

    //@internal
    _getGeometryAttributes(device, activeAttributes) {
        return this._geometry.getREGLData(device, activeAttributes, this.disableVAO);
    }

    appendGeoAttributes(props, device, activeAttributes) {
        extend(props, this._getGeometryAttributes(device, activeAttributes));
        if (!isSupportVAO(device) || this.disableVAO) {
            props.elements = this._geometry.getElements();
        }
    }

    getUniforms(device: any): ShaderUniforms {
        if (this._dirtyUniforms || this._dirtyGeometry || this._material && this._materialVer !== this._material.version) {
            this._uniformDescriptors = new Set<string>();
            this._realUniforms = {
            };
            this._prepareUniformsForDraco();
            const uniforms = this.uniforms;
            for (const p in this.uniforms) {
                if (hasOwn(this.uniforms, p)) {
                    const descriptor = Object.getOwnPropertyDescriptor(uniforms, p);
                    if (descriptor.get) {
                        this._uniformDescriptors.add(p);
                        Object.defineProperty(this._realUniforms, p, {
                            enumerable: true,
                            configurable: true,
                            get: function () {
                                return uniforms[p];
                            }
                        });
                    } else {
                        this._realUniforms[p] = uniforms[p];
                    }
                }
            }
            if (this._material) {
                const materialUniforms = this._material.getUniforms(device);
                for (const p in materialUniforms) {
                    if (hasOwn(materialUniforms, p) && !hasOwn(this._realUniforms, p)) {
                        const descriptor = Object.getOwnPropertyDescriptor(materialUniforms, p);
                        if (descriptor.get) {
                            this._uniformDescriptors.add(p);
                            Object.defineProperty(this._realUniforms, p, {
                                enumerable: true,
                                configurable: true,
                                get: function () {
                                    return materialUniforms[p];
                                }
                            });
                        } else if (this._realUniforms[p] === undefined) {
                            this._realUniforms[p] = materialUniforms[p];
                        }
                    }
                }
            }

            this._dirtyUniforms = false;
            this._dirtyGeometry = false;
            this._materialVer = this._material && this._material.version;
            this._materialPropVer = this._material && this._material.propVersion;
            this._dirtyProps = null;
        } else if (this._dirtyProps || this._material && this._material.propVersion !== this._materialPropVer) {
            if (this._dirtyProps) {
                for (const p of this._dirtyProps) {
                    this._realUniforms[p] = this.uniforms[p];
                }
            }
            if (this._material && this._material.propVersion !== this._materialPropVer) {
                const materialUniforms = this._material.getUniforms(device);
                for (const p in materialUniforms) {
                    if (hasOwn(materialUniforms, p) && !this._uniformDescriptors.has(p)) {
                        const descriptor = Object.getOwnPropertyDescriptor(materialUniforms, p);
                        if (!descriptor.get && this._realUniforms[p] !== materialUniforms[p]) {
                            this._realUniforms[p] = materialUniforms[p];
                        }
                    }
                }

                this._materialPropVer = this._material.propVersion;
            }
            this._dirtyProps = null;
        }
        this._realUniforms['modelMatrix'] = this.localTransform;
        this._realUniforms['positionMatrix'] = this.positionMatrix;
        return this._realUniforms;
    }

    //@internal
    _prepareUniformsForDraco() {
        const geometry = this._geometry;
        const position = geometry.data[geometry.desc.positionAttribute],
            texcoord = geometry.data[geometry.desc.uv0Attribute],
            normal = geometry.data[geometry.desc.normalAttribute];
        if (position && position.quantization) {
            const quantization = position.quantization;
            const gltf_u_dec_position_normConstant = quantization.range / (1 << quantization.quantizationBits)
            this._realUniforms['minValues_pos'] = quantization.minValues;
            this._realUniforms['gltf_u_dec_position_normConstant'] = gltf_u_dec_position_normConstant;
        }
        if (texcoord && texcoord.quantization) {
            const quantization = texcoord.quantization;
            this._realUniforms['minValues_tex'] = quantization.minValues;
            const gltf_u_dec_texcoord_0_normConstant = quantization.range / (1 << quantization.quantizationBits)
            this._realUniforms['gltf_u_dec_texcoord_0_normConstant'] = gltf_u_dec_texcoord_0_normConstant;
        }
        if (normal && normal.quantization) {
            const quantization = normal.quantization;
            const gltf_u_dec_normal_rangeConstant = (1 << quantization.quantizationBits) - 1.0;
            this._realUniforms['gltf_u_dec_normal_rangeConstant'] = gltf_u_dec_normal_rangeConstant;
        }
    }

    getMaterial() {
        return this._material;
    }

    getElements() {
        return this._geometry.getElements();
    }


    dispose() {
        delete this._geometry;
        // if (this._material) {
        //     this._material.off('set', this._bindedOnMaterialUpdate);
        // }

        delete this._material;
        delete this._bindGroupCache;
        delete this._commandKeyCache;
        this.uniforms = null;
        // Drop per-tile properties (e.g. symbolIndex, feature binding) so closures
        // and temporary objects don't keep the tile data alive.
        // 释放逐瓦片的属性（如 symbolIndex、要素绑定），避免闭包
        // 和临时对象长期持有瓦片数据导致其无法被回收。
        this.properties = null;
        if (this._meshBuffer) {
            for (const key in this._meshBuffer) {
                this._meshBuffer[key].dispose();
            }

            delete this._meshBuffer;
        }
        return this;
    }

    isValid() {
        return this._geometry && !this._geometry.isDisposed() && (!this._material || !this._material.isDisposed());
    }

    getBoundingBox() {
        if (!this._geometry) {
            return null;
        }
        if (!this._bbox) {
            this.updateBoundingBox();
        }
        mat4.multiply(tempMat4, this.localTransform, this.positionMatrix);
        //如果Mesh的localTransform * positionMatrix发生了变化，或者geometry的boundingBox发生变化，则需要更新bbox
        if (!mat4.exactEquals(tempMat4, this._currentTransform) || !this._geometry.boundingBox.equals(this._geoBox)) {
            this.updateBoundingBox();
        }
        return this._bboxArr;
    }

    updateBoundingBox() {
        const box = this._geometry.boundingBox;
        if (!this._bbox) {
            this._bbox = new BoundingBox();
        }
        if (!this._bboxArr) {
            this._bboxArr = [[0, 0, 0], [0, 0, 0]];
        }
        if (!this._geoBox) {
            this._geoBox = new BoundingBox();
        }
        BoundingBox.copy(this._bbox, box);
        this._bbox.updateVertex();
        if (this.constructor.name === 'InstancedMesh') {
            this._bbox.transform(this.localTransform, this.positionMatrix);
            this._currentTransform = mat4.multiply(this._currentTransform || new Array(16) as mat4, this.positionMatrix, this.localTransform);
        } else {
            this._bbox.transform(this.positionMatrix, this.localTransform);
            this._currentTransform = mat4.multiply(this._currentTransform || new Array(16) as mat4, this.localTransform, this.positionMatrix);
        }
        BoundingBox.copy(this._geoBox, box);
        vec3.copy(this._bboxArr[0], this._bbox.min);
        vec3.copy(this._bboxArr[1], this._bbox.max);

    }

    //@internal
    _createDefinesKey(defines) {
        const v = [];
        for (const p in defines) {
            v.push(p, defines[p]);
        }
        return v.join(',');
    }

    //@internal
    _incrVersion() {
        this._version++;
    }

    getMemorySize() {
        return (this.geometry && this.geometry.getMemorySize() || 0) + (this.material && this.material.getMemorySize() || 0);
    }

    getWorldTransform() {
        const parent = this.parent;
        if (parent) {
            return mat4.multiply(new Array(16) as mat4, parent.getWorldTransform(), this.localTransform);
        }
        return this.localTransform;
    }

    _meshBuffer: Record<number, DynamicBuffer>;
    // 实现webgpu相关的逻辑
    writeDynamicBuffer(commandUID: number, renderProps, bindGroupMapping: BindGroupFormat, pool: DynamicBufferPool, dynamicOffsets: DynamicOffsets) {
        if (!this._meshBuffer) {
            this._meshBuffer = {};
        }
        let meshBuffer = this._meshBuffer[commandUID];
        if (!meshBuffer) {
            meshBuffer = this._meshBuffer[commandUID] = new DynamicBuffer(bindGroupMapping, pool);
        }

        // this.setGPUUniformFormat(commandUID, bindGroupMapping);
        // meshBuffer.writeMeshBuffer(renderProps, dynamicOffsets, commandUID, this);
        meshBuffer.writeBuffer(renderProps, dynamicOffsets);
        return meshBuffer;
    }

    getBindGroup(key) {
        if (!this._bindGroupCache) {
            this._bindGroupCache = {};
        }
        return this._bindGroupCache[key];
    }

    setBindGroup(key, bindGroup) {
        this._bindGroupCache[key] = bindGroup;
        return this;
    }

    getShaderFnValues(shaderUID: number) {
        if (!this._commandKeyCache) {
            return null;
        }
        return this._commandKeyCache[shaderUID];
    }

    setShaderFnValues(shaderUID: number, fnValues: any) {
        if (!this._commandKeyCache) {
            this._commandKeyCache = {};
        }
        this._commandKeyCache[shaderUID] = fnValues;
        return this;
    }


    // getGPUUniformFormat(commandUID: number, name: string) {
    //     const format = this._meshUniformFormats[commandUID][name];
    //     return format;
    // }

    // setGPUUniformFormat(commandUID: number, uniformFormats: any) {
    //     if (!this._meshUniformFormats) {
    //         this._meshUniformFormats = {
    //         };
    //     }
    //     if (!this._meshUniformFormats[commandUID]) {
    //         this._fillGPUUniformValues(commandUID, uniformFormats);
    //     }
    // }

    // _updateGPUUniformFormat(k: string, v: ShaderUniformValue) {
    //     if (!this._meshUniformFormats) {
    //         return;
    //     }
    //     if (v && ((v as any).dispose || (v as any).destroy)) {
    //         // ignore textures
    //         return;
    //     }
    //     for (const commandID in this._meshUniformFormats) {
    //         const format = this._meshUniformFormats[commandID];
    //         for (const p in format) {
    //             const uniform = format[p];
    //             uniform.alloc = null;
    //             if (uniform.members) {
    //                 const member = uniform.members[k];
    //                 if (!member) {
    //                     break;
    //                 }
    //                 const { type, offset, size } = uniform.members[k];
    //                 this._fillGPUValue(type, uniform.view, offset, size, v);
    //             } else if (p === k) {
    //                 const { type, offset, size } = uniform;
    //                 this._fillGPUValue(type, uniform.view, offset, size, v);
    //             }
    //         }
    //     }
    // }

    // _OnMaterialUpdate(e) {
    //     const { k, v } = e;
    //     this._updateGPUUniformFormat(k, v);
    // }

    // _fillGPUUniformValues(commandUID: number, uniformFormats) {
    //     const format = {};
    //     for (let i = 0; i < uniformFormats.length; i++) {
    //         const uniform = uniformFormats[i];
    //         const size = uniform.size;
    //         const buffer = new ArrayBuffer(size);
    //         const key = uniform.group + '-' + uniform.binding;
    //         format[key] = { buffer, data: new Float32Array(buffer), outsideUniforms: [] };
    //         const outsideUniforms = format[key].outsideUniforms;
    //         const members = uniform.members;
    //         if (members) {
    //             format[key].members = {};
    //             for (let j = 0; j < members.length; j++) {
    //                 const member = members[j];
    //                 const { type, offset, size } = member;
    //                 const descriptor = Object.getOwnPropertyDescriptor(this.uniforms, member.name);
    //                 const isFnUniform = !!descriptor;
    //                 if (isFnUniform) {
    //                     outsideUniforms.push({
    //                         name: member.name,
    //                         type, offset, size
    //                     });
    //                     continue;
    //                 }
    //                 let value = this.getUniform(member.name);
    //                 if (value === undefined) {
    //                     value = this.material && this.material.get(member.name);
    //                 }
    //                 if (value === undefined) {
    //                     outsideUniforms.push({
    //                         name: member.name,
    //                         type, offset, size
    //                     });
    //                     continue;
    //                 }
    //                 format[key].members[member.name] = { type, offset, size };
    //                 this._fillGPUValue(member.type, buffer, offset, size, value);
    //             }
    //         } else {
    //             const { type, offset, size } = uniform;
    //             const descriptor = Object.getOwnPropertyDescriptor(this.uniforms, uniform.name);
    //             const isFnUniform = !!descriptor;
    //             if (isFnUniform) {
    //                 outsideUniforms.push({
    //                     name: uniform.name,
    //                     type, offset, size
    //                 });
    //                 continue;
    //             }
    //             const value = this.getUniform(uniform.name);
    //             if (value === undefined) {
    //                 outsideUniforms.push({
    //                     name: uniform.name,
    //                     type, offset, size
    //                 });
    //                 continue;
    //             }
    //             format[key].type = type;
    //             format[key].offset = offset;
    //             format[key].size = size;
    //             this._fillGPUValue(type, buffer, offset, size, value);
    //         }
    //     }
    //     this._meshUniformFormats[commandUID] = format;
    // }

    // _fillGPUValue(type, buffer, offset, size, value) {
    //         // we always use f32 in WGSL
    //     const view = new Float32Array(buffer, offset, size / 4);
    //     if (isArray(value)) {
    //         const padding = isPaddingType(type);
    //         // 需要padding的类型参考:
    //         // https://github.com/greggman/webgpu-utils/blob/dev/src/wgsl-types.ts
    //         // wgsl 1.0中只会隔3个字节，pad一个字节
    //         for (let i = 0; i < value.length; i++) {
    //             if (padding) {
    //                 const col = Math.floor(i / 3);
    //                 const row = i % 3;
    //                 view[col * 4 + row] = value[i];
    //             } else {
    //                 view[i] = value[i];
    //             }
    //         }
    //     } else {
    //         view[0] = value;
    //     }
    // }

}


function equalDefine(obj0, obj1) {
    if (!obj0 || !obj1) {
        return !obj0 && !obj1;
    }
    // 【性能】用 for-in + hasOwn 计数比较，避免 Object.getOwnPropertyNames
    // 每次调用分配两个属性名数组。setDefines 在每帧每个 mesh 上都会被调用，
    // 这里的数组分配是持续的 GC 压力来源。
    // Allocation-free comparison: for-in with hasOwn counting instead of
    // Object.getOwnPropertyNames (which allocated two arrays per call).
    // setDefines runs per mesh per frame, so this allocation mattered.
    // Shader defines 都是普通对象字面量，无继承的可枚举属性，语义等价。
    let count0 = 0;
    for (const k in obj0) {
        if (!hasOwn(obj1, k) || obj0[k] !== obj1[k]) {
            return false;
        }
        count0++;
    }
    let count1 = 0;
    for (const k in obj1) {
        if (hasOwn(obj1, k)) {
            count1++;
        }
    }
    return count0 === count1;
}
