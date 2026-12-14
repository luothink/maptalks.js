import * as reshader from '../../reshader';
import { extend } from '../util/util';

function renderExtentMap(extent, projViewMatrix, ratio, minHeight) {
    const maskMeshes = getMaskMeshes.call(this, ratio, minHeight);
    this['_projViewMatrix'] = projViewMatrix;
    const { colorExtent, modeExtent } = this['_extentPass'].render(maskMeshes, projViewMatrix);
    this['_maskUniforms'] = this['_maskUniforms'] || {};
    this['_maskUniforms']['mask_colorExtent'] = colorExtent;
    this['_maskUniforms']['mask_extent'] = extent;
    this['_maskUniforms']['mask_modeExtent'] = modeExtent;
    this['_maskUniforms']['mask_hasFlatOut'] = hasOutMask.call(this, 'flat-outside');
    this['_maskUniforms']['mask_hasClipOut'] = hasOutMask.call(this, 'clip-outside');
    this['_maskUniforms']['mask_hasVideo'] = hasOutMask.call(this, 'video');
    this['_maskUniforms']['mask_heightRatio'] = ratio;
    this['_maskUniforms']['mask_heightOffset'] = minHeight;
    this.setToRedraw();
}

function getMaskMeshes(ratio, minHeight) {
    const meshes = [];
    const masks = this.layer.getMasks();
    for (let i = 0; i < masks.length; i++) {
        const mesh = masks[i].getMesh(this.regl, ratio, minHeight);
        if (mesh) {
            meshes.push(mesh);
        }
    }
    return meshes;
}

function updateVideoMask() {
    if (!this['_extentPass'] || !this['_maskUniforms']) {
        return;
    }
    const ratio = this['_maskUniforms']['mask_heightRatio'];
    const minHeight = this['_maskUniforms']['mask_heightOffset'];
    const maskMeshes = getMaskMeshes.call(this, ratio, minHeight);
    this['_extentPass'].render(maskMeshes, this['_projViewMatrix']);
    const masks = this.layer.getMasks();
    for (let i = 0; i < masks.length; i++) {
        if (masks[i]._update) {
            masks[i]._update();
        }
    }
}

function hasOutMask(outType) {
    const masks = this.layer.getMasks();
    for (let i = 0; i < masks.length; i++) {
        if (masks[i].getMode() === outType) {
            return 1;
        }
    }
    return 0;
}


function hasPlayingVideoMask() {
    const masks = this.layer.getMasks();
    if (!masks) {
        return false;
    }
    for (let i = 0; i < masks.length; i++) {
        if (masks[i]._needUpdate) {
            return masks[i]._needUpdate();
        }
    }
    return false;
}

/**
 * 清除图层的屏幕空间掩膜通道（ExtentPass + mask uniforms + HAS_MASK_EXTENT defines）。
 *
 * 以模块级函数提供，供 MaskLayerMixin 直接调用：不要在图层 mixin 里按方法名
 * `renderer['_clearMask']()` 查找——子渲染器可以定义同名但语义不同的方法
 * （TerrainLayerRenderer._clearMask 曾用于复位瓦片高度图 FBO），原型链会优先
 * 命中子类版本，掩膜通道就永不回收，且把掩膜 FBO 清屏误打到当前帧缓冲上。
 */
export function clearRendererMask(renderer) {
    if (!renderer) {
        return;
    }
    renderer['_deleteMaskUniforms']();
    // clear the cached defines too: meshes that keep HAS_MASK_EXTENT
    // after the mask textures are disposed would sample stale data.
    if (renderer['_maskDefines']) {
        delete renderer['_maskDefines']['HAS_MASK_EXTENT'];
    }
    if (renderer['_extentPass']) {
        renderer['_extentPass'].dispose();
        delete renderer['_extentPass'];
    }
    renderer.setToRedraw();
}

export default function (Base) {
    return class extends Base {
        setMask(extent, projViewMatrix, ratio, minHeight) {
            if (!this.viewport) {
                this.viewport = {
                    x : 0,
                    y : 0,
                    width : () => {
                        return this.canvas ? this.canvas.width : 1;
                    },
                    height : () => {
                        return this.canvas ? this.canvas.height : 1;
                    }
                };
            }
            if (!this['_extentPass']) {
                if (this.regl) {
                    this['_extentPass'] = new reshader.ExtentPass(this.regl, this.viewport);
                    renderExtentMap.call(this, extent, projViewMatrix, ratio, minHeight);
                } else {
                    this.layer.once('contextcreate', () => {
                        this['_extentPass'] = new reshader.ExtentPass(this.regl, this.viewport);
                        renderExtentMap.call(this, extent, projViewMatrix, ratio, minHeight);
                    }, this);
                }
            } else {
                renderExtentMap.call(this, extent, projViewMatrix, ratio, minHeight);
            }
        }

        needToRedraw() {
            if (super.needToRedraw()) {
                return true;
            }
            if (hasPlayingVideoMask.call(this)) {
                return true;
            }
            return false;
        }

        getMaskUniforms() {
            if (hasPlayingVideoMask.call(this)) {
                updateVideoMask.call(this);
            }
            this.layer.updateMaskExtent();
            return this['_maskUniforms'];
        }

        getMaskDefines() {
            if (!this['_maskDefines']) {
                this['_maskDefines'] = {};
            }
            if (this['_maskUniforms'] && this['_maskUniforms']['mask_colorExtent']) {
                this['_maskDefines']['HAS_MASK_EXTENT'] = 1;
            } else {
                delete this['_maskDefines']['HAS_MASK_EXTENT'];
            }
            return this._maskDefines;
        }

        updateMaskDefines(mesh) {
            const defines = mesh.getDefines();
            delete defines['HAS_MASK_EXTENT'];
            const maskDefines = this.getMaskDefines();
            extend(defines, maskDefines);
            mesh.setDefines(defines);
        }

        _clearMask() {
            clearRendererMask(this);
        }

        _deleteMaskUniforms() {
            delete this._maskUniforms;
        }
    }
}
