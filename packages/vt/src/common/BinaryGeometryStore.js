/**
 * 【性能优化·第十二轮后半段：features:false 几何二进制化 + 主线程惰性重建】
 *
 * 背景（§20.1 真机探针）：features:false 模式下 _buildAllFeas 产出的
 * allFeas 是 `extend({}, feature)` 副本；extend 会读取 feature 上
 * enumerable 的 geometry getter，把 `loadGeometry()` 的点对象数组与
 * `_geometry` 缓存一并复制成 enumerable 数据属性。结构化克隆因此把
 * 每瓦片数万个点对象整份复制到主线程（探针：11 瓦片 / 75,364 要素 /
 * 120,502 点对象），是 Actor.receive self 8.1% 的主要构成。
 *
 * 方案：worker 回传前把副本上的几何编码为列式 typed array（坐标流 +
 * ring/feature offsets），走 data.buffers transfer 零拷贝；删除副本上
 * 的 geometry/_geometry 数据属性（副本不被慢组插件引用，安全）。
 * 主线程收到瓦片后给每个 feature 挂惰性 getter：仅在 identify/pick
 * 读取 feature.geometry 时按 MVT 点对象数组格式重建并缓存为数据属性，
 * 渲染主流程零开销、identify API 契约完整保留。
 *
 * 正确性要点：
 *  - allFeas 的下标即源 features 下标（key 等价链），编码/安装均按此下标；
 *  - 稀疏空洞、无几何要素、非 MVT 数组几何（保守跳过）均保持旧语义；
 *  - 点对象可能带 z（altitude），Float64Array 三元组保留，NaN 表示无 z；
 *  - partial 两段回传中 pointOnly 不携带 features，只有一次编码/安装。
 *
 * 注意：本模块刻意保持零依赖，以便 Node 环境单测直跑编码/重建对等性。
 */

export const BINARY_GEOMETRY_VERSION = 1;

function _pointCoords(point, out) {
    if (Array.isArray(point)) {
        const z = point[2];
        out.push(point[0], point[1], z === undefined ? NaN : z);
        return;
    }
    if (point && typeof point === 'object') {
        const z = point.z;
        out.push(point.x, point.y, z === undefined ? NaN : z);
        return;
    }
    out.push(NaN, NaN, NaN);
}

/**
 * 把 features 数组（allFeas 副本）上的几何编码为二进制 store，并删除副本
 * 的 geometry/_geometry 属性，使结构化克隆不再复制点对象数组。
 * 仅处理数组形态的 MVT 几何；其它形态保守跳过（属性原样保留）。
 *
 * @param {Array|Object} features - data.data.features（allFeas）
 * @returns {Object|null} 二进制 store；无有效要素时返回 null
 */
export function encodeFeatureGeometries(features) {
    // allFeas 由 §19 B5' 保证为 Array；非数组形态（旧路径的数字键对象）
    // 保守跳过：数字键可能远超 n，无法按连续下标写入 featureRings。
    if (!features || !Array.isArray(features)) {
        return null;
    }
    const isArray = true;
    const indexes = null;
    const n = features.length;
    // [ringStart, ringCount] per feature；ringCount < 0 表示扁平点数组（单 ring）
    // ringStart < 0 表示无几何 / 保守跳过。
    const featureRings = new Int32Array(n * 2).fill(-1);
    const ringOffsets = [];
    const ringSizes = [];
    const coords = [];
    let ringCount = 0;
    let pointCount = 0;
    let encoded = 0;
    const at = i => (isArray ? i : indexes[i]);
    for (let i = 0; i < n; i++) {
        const key = at(i);
        const f = features[key];
        if (!f || !isObjectSafe(f)) {
            continue;
        }
        const desc = Object.getOwnPropertyDescriptor(f, 'geometry');
        if (!desc) {
            continue;
        }
        // 读取几何（getter 或数据属性），随后删除副本上的两份引用
        const g = f.geometry;
        if (g === undefined || g === null) {
            // 旧行为：clone 后 geometry 为 undefined；删除属性后由主线程
            // installLazyGeometries 挂返回 undefined 的 getter 保持等价
            deleteIfPossible(f, 'geometry');
            deleteIfPossible(f, '_geometry');
            continue;
        }
        if (!Array.isArray(g)) {
            // 非 MVT 数组几何（GeoJSON 风格对象等）：保守跳过，不改动
            continue;
        }
        const nested = g.length > 0 && Array.isArray(g[0]);
        const rings = nested ? g : [g];
        // 只编码 MVT loadGeometry 的标准点对象 {x,y[,z]}；其它形态
        // （坐标 tuple、GeoJSON 对象等）保守跳过，几何原样随 clone 回传，
        // 保证 identify 读到的值与旧实现逐字段一致。
        let unsupported = false;
        for (let r = 0; r < rings.length && !unsupported; r++) {
            const ring = rings[r];
            if (!Array.isArray(ring)) {
                unsupported = true;
                break;
            }
            for (let p = 0; p < ring.length; p++) {
                const pt = ring[p];
                if (!pt || typeof pt !== 'object' || Array.isArray(pt) || !('x' in pt)) {
                    unsupported = true;
                    break;
                }
            }
        }
        if (unsupported) {
            continue;
        }
        const start = ringCount;
        for (let r = 0; r < rings.length; r++) {
            const ring = rings[r];
            const size = Array.isArray(ring) ? ring.length : 0;
            ringOffsets.push(pointCount);
            ringSizes.push(size);
            if (Array.isArray(ring)) {
                for (let p = 0; p < size; p++) {
                    _pointCoords(ring[p], coords);
                }
            }
            pointCount += size;
            ringCount++;
        }
        featureRings[key * 2] = start;
        featureRings[key * 2 + 1] = nested ? rings.length : -1;
        encoded++;
        // 副本对象：可安全删除；慢组插件引用的是源 features，不受影响
        deleteIfPossible(f, 'geometry');
        deleteIfPossible(f, '_geometry');
    }
    if (!encoded) {
        return null;
    }
    return {
        __v: BINARY_GEOMETRY_VERSION,
        featureRings,
        ringOffsets: Int32Array.from(ringOffsets),
        ringSizes: Int32Array.from(ringSizes),
        coords: Float64Array.from(coords)
    };
}

function isObjectSafe(v) {
    return typeof v === 'object' || typeof v === 'function';
}

function deleteIfPossible(obj, prop) {
    try {
        delete obj[prop];
    } catch (e) {
        // 非 configurable 的极端情况：退化为 value undefined + 不可枚举
        try {
            Object.defineProperty(obj, prop, {
                value: undefined,
                writable: true,
                enumerable: false,
                configurable: true
            });
        } catch (e2) {
            // ignore: 保留原属性，最多少一次优化，不影响正确性
        }
    }
}

/**
 * 收集需要 transfer 的 ArrayBuffer（调用后 push 进 data.buffers）。
 * @param {Object} store
 * @returns {ArrayBuffer[]}
 */
export function getGeometryTransferBuffers(store) {
    if (!store) {
        return [];
    }
    const buffers = [];
    const keys = ['featureRings', 'ringOffsets', 'ringSizes', 'coords'];
    for (let i = 0; i < keys.length; i++) {
        const arr = store[keys[i]];
        if (arr && arr.buffer) {
            buffers.push(arr.buffer);
        }
    }
    return buffers;
}

/**
 * 按 feature 下标从二进制 store 重建 MVT 点对象数组（ring 列表）。
 * @param {Object} store
 * @param {number} featureIndex - 源 features 下标
 * @returns {Array|undefined}
 */
export function reconstructGeometry(store, featureIndex) {
    if (!store || featureIndex < 0 || featureIndex * 2 + 1 >= store.featureRings.length) {
        return undefined;
    }
    const start = store.featureRings[featureIndex * 2];
    const count = store.featureRings[featureIndex * 2 + 1];
    if (start < 0) {
        return undefined;
    }
    const flat = count < 0;
    const ringTotal = flat ? 1 : count;
    const rings = new Array(ringTotal);
    const { ringOffsets, ringSizes, coords } = store;
    for (let r = 0; r < ringTotal; r++) {
        const ri = start + r;
        const size = ringSizes[ri];
        const off = ringOffsets[ri];
        const ring = new Array(size);
        for (let p = 0; p < size; p++) {
            const b = (off + p) * 3;
            const point = { x: coords[b], y: coords[b + 1] };
            const z = coords[b + 2];
            if (!Number.isNaN(z)) {
                point.z = z;
            }
            ring[p] = point;
        }
        rings[r] = ring;
    }
    return flat ? rings[0] : rings;
}

/**
 * 主线程收到瓦片后，为每个被编码的 feature 挂惰性 geometry getter。
 * getter 首次读取时重建并把自身替换为数据属性（避免重复重建，且恢复
 * 旧行为中 enumerable 数据属性的形态）。
 *
 * @param {Array|Object} features - data.features（结构化克隆后的 allFeas）
 * @param {Object} store - data.geometryStore
 * @returns {number} 安装数量
 */
export function installLazyGeometries(features, store) {
    if (!features || !store || !store.featureRings) {
        return 0;
    }
    const isArray = Array.isArray(features);
    if (!isArray) {
        return 0;
    }
    const n = Math.min(features.length, store.featureRings.length / 2);
    let installed = 0;
    for (let i = 0; i < n; i++) {
        const key = i;
        const f = features[key];
        if (!f || typeof f !== 'object') {
            continue;
        }
        // 保守跳过（非 MVT 几何）时属性仍在，不能覆盖
        if (Object.prototype.hasOwnProperty.call(f, 'geometry')) {
            continue;
        }
        const fi = key;
        const geometryStoreRef = store;
        const featureIdx = fi;
        Object.defineProperty(f, 'geometry', {
            get: function () {
                const value = reconstructGeometry(geometryStoreRef, featureIdx);
                Object.defineProperty(this, 'geometry', {
                    value,
                    writable: true,
                    enumerable: true,
                    configurable: true
                });
                return value;
            },
            enumerable: true,
            configurable: true
        });
        installed++;
    }
    return installed;
}
