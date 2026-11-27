import Shader from './Shader';
import { intersectsBox } from 'frustum-intersects';
import { mat4 } from 'gl-matrix';
import { GlobalConfig } from 'maptalks';

// scratch matrix for deriving a frustum from projMatrix * viewMatrix
const FRUSTUM_MAT = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

class MeshShader extends Shader {

    draw(device, meshes) {
        if (!meshes || !meshes.length) {
            return 0;
        }
        // 复用实例级数组，避免每帧每 draw 调用创建新的 props 数组（降低 GC 压力）。
        // draw 为同步执行，run 内部 command(props) 同步消费完后即可安全清空复用。
        // 复用实例级数组，避免每帧每 draw 调用创建新的 props 数组（降低 GC 压力）。
        // draw 为同步执行，run 内部 command(props) 同步消费完后即可安全清空复用。
        // 注意：props 是跨帧复用的实例级状态，必须保证任何异常（如某个 mesh 的
        // 纹理已销毁、uniform 取值失败等）都不能让残留条目跨帧存活——否则下一帧
        // 第一个 mesh 的 flush 会以 undefined 的 preCommand 调用 run，形成
        // "每帧必崩"的自维持中毒循环（表现为 t2 is not a function 刷屏 + 地图卡死）。
        // 用 try/finally 保证异常时也复位 props，让错误单帧隔离、地图保持可用。
        // The props array is instance-level and reused across frames; any mesh
        // error must not leak stale entries into the next frame, or the next
        // frame's first flush calls run(device, undefined, staleProps) and the
        // renderer enters a permanent crash loop. try/finally isolates errors
        // to a single frame.
        const props = this._drawProps || (this._drawProps = []);
        let count = 0;
        let preCommand;
        // frustum culling: skip meshes whose world-space AABB is fully outside the
        // current view. Guards against wrong culling below (see _meshInFrustum).
        const frustum = this._getCullFrustum();
        try {
            for (let i = 0, l = meshes.length; i < l; i++) {
                if (!meshes[i].isValid()) {
                    if (i === l - 1 && preCommand && props.length) {
                        this.run(device, preCommand, props);
                    }
                    continue;
                }
                //尽可能的不要用get 方法，性能损失较大
                const geometry = meshes[i]._geometry;
                if (!geometry.getDrawCount() || !this._runFilter(meshes[i]) || meshes[i].isInstancedMesh && !meshes[i].instanceCount) {
                    //此处device有个潜在的bug:
                    //如果count为0的geometry不过滤掉，device生成的函数中，bind的texture不会执行unbind
                    if (i === l - 1 && preCommand && props.length) {
                        this.run(device, preCommand, props);
                    }
                    continue;
                }
                if (frustum && !this._meshInFrustum(meshes[i], frustum)) {
                    if (i === l - 1 && preCommand && props.length) {
                        this.run(device, preCommand, props);
                    }
                    continue;
                }

                const v = meshes[i].getRenderProps(device);
                this._ensureContextDefines(v);
                v.shaderContext = this.context;
                v.meshObject = meshes[i];
                this.appendDescUniforms(device, v);

                const command = this.getMeshCommand(device, meshes[i], v);
                meshes[i].appendGeoAttributes(v, device, command.activeAttributes);

                //run command one by one, for debug
                // const props = extend({}, this.context, meshes[i].getRenderProps());
                // console.log(i);
                // command(props);

                if (props.length && preCommand !== command) {
                    //batch mode
                    this.run(device, preCommand, props);
                    props.length = 0;
                }

                props.push(v);
                count++;

                if (i < l - 1) {
                    preCommand = command;
                } else if (i === l - 1) {
                    this.run(device, command, props);
                }
            }
        } finally {
            props.length = 0;
        }
        return count;
    }

    //@internal
    _getCullFrustum() {
        // opt-in only: culling changes draw-call scheduling for every painter and
        // has caused missing tiles / blank screens in some terrain + post-process
        // combinations. Keep it disabled by default; apps can enable explicitly
        // with GlobalConfig.enableMeshFrustumCulling = true after validation.
        if (!GlobalConfig || GlobalConfig['enableMeshFrustumCulling'] !== true) {
            return null;
        }
        const uniforms = this.context;
        if (!uniforms) {
            return null;
        }
        if (uniforms['projViewMatrix']) {
            return uniforms['projViewMatrix'];
        }
        if (uniforms['projMatrix'] && uniforms['viewMatrix']) {
            return mat4.multiply(FRUSTUM_MAT, uniforms['projMatrix'], uniforms['viewMatrix']);
        }
        return null;
    }

    //@internal
    _meshInFrustum(mesh, frustum) {
        // never cull meshes that opt out or lack a usable bounding box: a wrong
        // cull here means missing pixels (black gaps), so this stays conservative
        if (mesh.frustumCulled === false) {
            return true;
        }
        const geometry = mesh._geometry;
        if (!geometry || !geometry.boundingBox || !mesh.getBoundingBox) {
            return true;
        }
        const bbox = mesh.getBoundingBox();
        if (!bbox || !bbox[0] || !bbox[1]) {
            return true;
        }
        const min = bbox[0], max = bbox[1];
        for (let i = 0; i < 3; i++) {
            if (!isFinite(min[i]) || !isFinite(max[i])) {
                return true;
            }
        }
        // degenerate box (fullscreen quads / identity meshes) — don't risk culling
        if (min[0] === max[0] && min[1] === max[1] && min[2] === max[2]) {
            return true;
        }
        return intersectsBox(frustum, bbox);
    }

    _ensureContextDefines(v) {
        if (!this.context) {
            return;
        }
        if (!v.contextKeys) {
            v.contextKeys = {};
        }
        if (v.contextKeys[this.uid] === this.contextKeys) {
            return;
        }
        for (const p in this.context) {
            if (p !== 'framebuffer' && !Object.getOwnPropertyDescriptor(v, p)) {
                Object.defineProperty(v, p, {
                    configurable: false,
                    enumerable: true,
                    get: function () {
                        return this.shaderContext[p];
                    }
                });
            }
        }

        if (!Object.getOwnPropertyDescriptor(v, 'framebuffer')) {
            Object.defineProperty(v, 'framebuffer', {
                configurable: false,
                enumerable: true,
                get: function () {
                    return this['targetFramebuffer'] || this.shaderContext && this.shaderContext['framebuffer'];
                }
            });
        }

        v.contextKeys[this.uid] = this.contextKeys;
    }

    // filter() {
    //     return true;
    // }

    _runFilter(m) {
        const filters = this.filter;
        if (!filters) {
            return true;
        }
        if (Array.isArray(filters)) {
            for (let i = 0; i < filters.length; i++) {
                if (!filters[i](m)) {
                    return false;
                }
            }
            return true;
        }
        return filters(m);
    }

    getMeshCommand(device, mesh, renderProps) {
        if (!this._cmdKeys) {
            this._cmdKeys = {};
        }
        const material = mesh.getMaterial();
        let doubleSided = false;
        if (material) {
            doubleSided = material.doubleSided;
        }
        const key = this.getShaderCommandKey(device, mesh, renderProps);
        let storedKeys = this._cmdKeys[key];
        if (!storedKeys) {
            storedKeys = this._cmdKeys[key] = {};
        }
        const meshKey = mesh.getCommandKey(device);
        if (!storedKeys[meshKey]) {
            storedKeys[meshKey] = key + '_' + meshKey;
        }
        const dKey = storedKeys[meshKey];
        // const key = this.dkey || '';
        // const dKey = key + '_' + mesh.getCommandKey();
        let command = this.commands[dKey];
        if (!command) {


            const commandProps = {};
            if (doubleSided && this.extraCommandProps) {
                commandProps.cull = { enable: false };
            }
            command = this.commands[dKey] = this.createMeshCommand(device, mesh, commandProps, renderProps);
        }
        return command;
    }
}

export default MeshShader;
