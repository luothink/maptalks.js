import { Coordinate, Extent } from "maptalks";
import { mat4, vec3 } from 'gl-matrix';
import Mask from "./Mask";
import { extend } from "../util/util";
import { MixinConstructor } from "maptalks";
import { intersectsBox } from 'frustum-intersects';
import { clearRendererMask } from './MaskRendererMixin';

// const maskLayerEvents = ['shapechange', 'heightrangechange', 'flatheightchange'];
const COORD_EXTENT = new Coordinate(0, 0);
const EXTENT_MIN: vec3 = [0, 0, 0], EXTENT_MAX: vec3 = [0, 0, 0];
const EMPTY_MAT4 = mat4.identity([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
function clearMasks() {
    if (!this['_maskList']) {
        return this;
    }
    // 先取出再清空列表：mask.remove() 会回调 layer.removeMask(this)，
    // 若仍在遍历同一个数组，边遍历边 splice 会漏删并错位。
    const masks = this['_maskList'];
    this['_maskList'] = [];
    masks.forEach(mask => {
        mask.remove();
    });
    this.updateMaskExtent();
    return this;
}

function normalizeHeight(minHeight, maxHeight) {
    const min = minHeight === Infinity ? 0 : minHeight;
    const max = maxHeight === -Infinity ? 0 : maxHeight;
    const range = Math.abs(max - min);
    if (range === 0) {
        return { ratio: 1, minHeight: 0};
    }
    const ratio = Math.pow(range, -1);
    return { ratio, minHeight: min };
}

function hasVisibleMask() {
    for (let i = 0; i < this['_maskList'].length; i++) {
        if (this['_maskList'][i].isVisible()) {
            return true;
        }
    }
    return false;
}

export default function <T extends MixinConstructor>(Base: T) {
    return class MaskLayerMixin extends Base {
        //@internal
        _maskProjViewMatrix: mat4;
        //@internal
        _maskExtentInWorld: [number, number, number, number];
        //@internal
        _maskExtentCache: string;

        removeMask(masks: undefined | null | any) {
            if (!this['_maskList']) {
                return this;
            }
            if (!masks) {
                clearMasks.call(this);
                return this;
            }
            const maskList = Array.isArray(masks) ? masks : [masks];
            for (let i = 0; i < maskList.length; i++) {
                const mask = maskList[i];
                const index = this['_maskList'].indexOf(mask);
                if (index > -1) {
                    this['_maskList'].splice(index, 1);
                }
            }
            this.updateMaskExtent();
            this['fire']('removemask', { masks });
            return this;
        }

        setMask(masks) {
            this['removeMask'](null);
            if (!this['_maskList']) {
                this['_maskList'] = [];
            }
            if (Array.isArray(masks)) {
                masks.forEach(mask => {
                    this['_maskList'].push(mask);
                });
            } else {
                this['_maskList'].push(masks);
            }
            this['_maskList'].forEach(mask => {
                mask['_bindLayer'](this);
                if (mask._updateCoordinates) {
                    mask._updateCoordinates();
                }
            });
            this.updateMaskExtent();
            this['fire']('setmask', { masks });
            return this;
        }

        /**
         * 清除图层的全部掩膜（挖方分析「清除挖方」应调用本方法，而不是塞一个
         * 远处的占位 mask）。会触发 removemask 并完整回收渲染器的掩膜通道。
         */
        clearMasks() {
            this['removeMask'](null);
            return this;
        }

        onAdd() {
            super['onAdd']();
            this.updateMaskExtent();
        }

        getMasks() {
            return this['_maskList'] || [];
        }

        //@internal
        onGeometryEvent(param) {
            if (!param || !param['target']) {
                return;
            }
            const type = param['type'];
            if (type === 'shapechange' && param['target'] instanceof Mask) {
                param['target'].clearMesh();
            }
            if (param['target'] instanceof Mask) {
                this.updateMaskExtent();
            }
            if (super['onGeometryEvent']) {
                super['onGeometryEvent'](param);
            }
        }

        identifyMask(point, options) {
            const map = this['getMap']();
            if (!map) {
                return [];
            }
            if (!this['_maskList'] || !this['_maskList'].length) {
                return [];
            }
            const opts = extend({}, options);
            opts['excludeMasks'] = true; //此处调用identifyAtPoint时，不需要去identifyMask
            const identifyData = this['identifyAtPoint'](point, opts);
            const coordinate = identifyData.length && identifyData[0].coordinate;
            if (coordinate) {
                const masks = this['_maskList'];
                if (!masks) {
                    return [];
                }
                const hits = [];
                for (let i = 0; i < masks.length; i++) {
                    const maskMode = masks[i].getMode();
                    if (masks[i].containsPoint(coordinate) && (maskMode === 'color' || maskMode === 'texture')) {
                        hits.push(masks[i]);
                    }
                }
                return hits;
            }
            return [];
        }

        remove() {
            if (this['_maskList'] && this['_maskList'].length) {
                this['_maskList'].forEach(mask => {
                    mask.remove();
                });
            }
            super['remove']();
        }

        updateMask(extent): { projViewMatrix: mat4, extentInWorld: [number, number, number, number]} {
            const map = this['getMap']();
            const { projViewMatrix, mapExtent } = this.getProjViewMatrixInOrtho(extent);
            COORD_EXTENT.x = mapExtent.xmin;
            COORD_EXTENT.y = mapExtent.ymin;
            const extentPointMin = coordinateToWorld(EXTENT_MIN, COORD_EXTENT, map);
            COORD_EXTENT.x = mapExtent.xmax;
            COORD_EXTENT.y = mapExtent.ymax;
            const extentPointMax = coordinateToWorld(EXTENT_MAX, COORD_EXTENT, map);
            const extentInWorld = [extentPointMin[0], extentPointMin[1], extentPointMax[0], extentPointMax[1]] as [number, number, number, number];
            return { projViewMatrix, extentInWorld };
        }

        getProjViewMatrixInOrtho(extent) {
            const map = this['getMap']();
            const preView = map.getView();
            const zoom = map.getFitZoom(extent);
            const center = extent.getCenter();
            map.setView({ center, zoom, pitch: 0, bearing: 0 });
            const mapExtent = map.getExtent();
            const pvMatrix = mat4.copy(EMPTY_MAT4, map.projViewMatrix);
            map.setView(preView);
            return { mapExtent, projViewMatrix: pvMatrix };
        }

        /**
         * 掩膜正射矩阵的缓存键：参与运算的掩膜集合签名 + 掩膜范围坐标。
         * 参与集合会随视锥变化（不在视野内的 mask 不参与），所以键里必须带可见性，
         * 否则平移后新进入视野的掩膜会被旧矩阵漏掉。
         */
        _maskExtentCacheKey(): string {
            const masks = this['_maskList'];
            if (!masks) {
                return '';
            }
            const parts = [];
            for (let i = 0; i < masks.length; i++) {
                const mask = masks[i];
                if (!mask.isVisible()) {
                    continue;
                }
                // 不在视锥内的 mask 不参与 extent 运算（见 getMaskExtent），只给个占位
                if (mask._mesh && mask.getBBox && !intersectsBox(this['getMap']().projViewMatrix, mask.getBBox())) {
                    continue;
                }
                const extent = mask.getExtent();
                if (!extent) {
                    continue;
                }
                parts.push([extent.xmin, extent.ymin, extent.xmax, extent.ymax].join(','));
            }
            return parts.join('|');
        }

        updateMaskExtent() {
            if (!this['_maskList']) {
                return;
            }
            const map = this['getMap']();
            if (!map) {
                return;
            }
            const renderer = this['getRenderer']();
            if (renderer && !this['_maskList'].length) {
                // 直接调用渲染器方法：TerrainLayerRenderer 曾用同名的 _clearMask(maskFBO)
                // 覆盖 mixin 版本，导致掩膜通道永不回收并把白色清屏打到画面上。
                clearRendererMask(renderer);
                return;
            }
            if (renderer && !hasVisibleMask.call(this)) {
                renderer['_deleteMaskUniforms']();
                renderer.setToRedraw();
                return;
            }
            const maskExtent = this.getMaskExtent();
            if (!maskExtent) {
                return;
            }
            const { extent, ratio, minHeight } = maskExtent;
            // 【掩膜抖动修复】旧实现每次都 map.setView(正射视角) 再 setView(原视角)。
            // updateMaskExtent 由渲染器每帧（getMaskUniforms）调用，于是地图每帧被
            // 切走再切回两次：视图抖动 → 瓦片调度/蒙皮始终判定"未就绪" →
            // GroupGLLayer 的底图兜底(_skinIncompleteInFrame)常开 → 平面栅格底图以
            // opacity=1 整张盖在地形上。开挖深度大于地表高程时，坑底(z<0) 就被
            // 这张位于 z=0 的平面底图盖住，表现为"坑底贴成了卫星底图"（山区地表高，
            // 坑底仍在 z=0 之上，故不出问题）。
            // 现在仅在缓存键变化（掩膜集合/范围/视锥内可见性变化）时重算正射矩阵。
            const cacheKey = this._maskExtentCacheKey();
            if (this['_maskExtentCache'] === cacheKey && this['_maskProjViewMatrix'] && this['_maskExtentInWorld']) {
                if (map.isInteracting && map.isInteracting()) {
                    // 交互期保底请求重绘，保证蒙皮追得上视图（静止时不空转）。
                    renderer && renderer.setToRedraw && renderer.setToRedraw();
                }
                return;
            }
            const { projViewMatrix, extentInWorld } = this.updateMask(extent);
            this._maskProjViewMatrix = projViewMatrix;
            this._maskExtentInWorld = extentInWorld;
            this['_maskExtentCache'] = cacheKey;
            if (renderer) {
                renderer.setMask(this._maskExtentInWorld, this._maskProjViewMatrix, ratio, minHeight);
            } else {
                this['once']('renderercreate', e => {
                    e.renderer.setMask(this._maskExtentInWorld, this._maskProjViewMatrix, ratio, minHeight);
                });
            }
        }

        getMaskExtent() {
            let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity, maxheight = -Infinity, minheight = Infinity;
            let hasMaskInExtent = false;
            const map = this['getMap']();
            for (let i = 0; i < this['_maskList'].length; i++) {
                const mask = this['_maskList'][i];
                if (!mask.isVisible()) {
                    continue;
                }
                const extent = mask.getExtent();
                if (!extent) {
                    continue;
                }
                //不在视野范围内的mask不参与运算，以免造成extent的增大，从而降低采样的精度
                if (mask._mesh && mask.getBBox) {
                    const bbox = mask.getBBox();
                    if (!intersectsBox(map.projViewMatrix, bbox)) {
                        continue;
                    }
                }
                hasMaskInExtent = true;
                if (extent.xmin < xmin) {
                    xmin = extent.xmin;
                }
                if (extent.ymin < ymin) {
                    ymin = extent.ymin;
                }
                if (extent.xmax > xmax) {
                    xmax = extent.xmax;
                }
                if (extent.ymax > ymax) {
                    ymax = extent.ymax;
                }
                if (mask._getHeightRange) {
                    const heightRange = mask._getHeightRange();
                    if (heightRange[0] < minheight) {
                        minheight = heightRange[0];
                    }
                    if (heightRange[1] > maxheight) {
                        maxheight = heightRange[1];
                    }
                }
            }
            if (!hasMaskInExtent) {
                return null;
            }
            const { ratio, minHeight } = normalizeHeight(minheight, maxheight);
            const extent = new Extent(xmin, ymin, xmax, ymax);
            return { extent, ratio, minHeight };
        }

    };
}

function coordinateToWorld(out: vec3, coordinate, map, z = 0) {
    if (!map || !(coordinate instanceof Coordinate)) {
        return null;
    }
    const p = map.coordinateToPointAtRes(coordinate, map.getGLRes());
    out[0] = p.x;
    out[1] = p.y;
    out[2] = z;
    return out;
}
