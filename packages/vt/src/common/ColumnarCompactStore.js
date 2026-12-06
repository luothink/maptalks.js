/**
 * 【性能优化·B1（第十二轮）：compactStore 列式化 + typed array transfer】
 *
 * 背景：features:true 模式下，worker 为每个瓦片构建 compactStore
 * （{ __s, [featId]: [type, layer, val0...] } 行式数组）随瓦片数据回传主线程，
 * Actor.receive 的结构化克隆要逐行复制 2 万+ 个 JS 数组，是瓦片回传
 * 结构化克隆的剩余大头（§19 profile 中 t2.receive self 8.1% 的主要构成之一）。
 *
 * 方案：行式数组 → 列式 typed array + transfer：
 *   - 属性值按列字典编码（值去重 → Uint32Array 码列，行主序 vals[row * P + col]）；
 *   - type/layer 共享一个字符串字典（strDict + 两个码列）；
 *   - 所有码列的 ArrayBuffer 走 data.buffers transfer 通道（零拷贝，克隆成本趋近 0）；
 *   - ids/字典/schema 为去重后的稀疏 JS 对象，结构化克隆代价远小于逐行数组；
 *   - rowOfIdx（源 features 下标 → 行号，Int32Array）随码列一并 transfer，
 *     主线程 proxyFea 可用源下标 O(1) 定位行，避免 id→row 全量映射；
 *     id 缺失/重复的要素不再经 store[undefined] 串味（旧实现缺陷顺带修复），
 *     id 兜底仍保留（ids 列 + 惰性 Map，last-wins 与旧行为一致）。
 *
 * 兼容性：store 带 __v: 2 版本标记；proxyGetter 对旧格式（无 __v）走原行式路径。
 * onlyId 模式的 store 驻留 worker（_propertyStores），typed array transfer 会
 * detach buffer，故驻留路径仍使用 _createCompactStore 行式，不经过本模块。
 *
 * 注意：本模块刻意保持零依赖，以便 Node 环境单测直跑编码/读取对等性。
 */

// 列式格式版本标记（旧行式 store 无此字段）
export const COLUMNAR_STORE_VERSION = 2;
// null/缺失值的哨兵码（Uint32Array 无法存 null）
export const COLUMNAR_NULL_CODE = 0xFFFFFFFF;

/**
 * 从 worker 侧 features 构建列式 compactStore。
 * @param {Object|Array} features - 源 features（MVT 解析产物，键为源下标）
 * @param {Function} [intern] - 字符串驻留函数（worker StringPool.intern），可空
 * @returns {Object} 列式 store
 */
export function createColumnarCompactStore(features, intern) {
    if (!features) {
        return null;
    }
    const _intern = intern || (s => s);

    // Pass 1: 收集属性键 schema，同时统计行数与最大源下标
    const keysSet = new Set();
    let rowCount = 0;
    for (const index in features) {
        const f = features[index];
        if (!f || !f.properties) {
            continue;
        }
        rowCount++;
        const keys = Object.keys(f.properties);
        for (let k = 0; k < keys.length; k++) {
            keysSet.add(keys[k]);
        }
    }
    const propKeys = Array.from(keysSet);
    const keyMap = {};
    for (let i = 0; i < propKeys.length; i++) {
        keyMap[propKeys[i]] = i;
    }
    // 属性键名经 intern 跨瓦片去重（与旧行式行为一致）
    for (let i = 0; i < propKeys.length; i++) {
        propKeys[i] = _intern(propKeys[i]);
    }
    const P = propKeys.length;

    const ids = new Array(rowCount);
    const strDict = [];
    const strMap = new Map();
    const typeCodes = new Uint32Array(rowCount);
    const layerCodes = new Uint32Array(rowCount);
    const vals = new Uint32Array(rowCount * P);
    // 每列独立的值字典（值去重），字符串经 intern 跨瓦片去重
    const colDicts = new Array(P);
    const colMaps = new Array(P);
    for (let k = 0; k < P; k++) {
        colDicts[k] = [];
        colMaps[k] = new Map();
    }
    const strCode = s => {
        let c = strMap.get(s);
        if (c === undefined) {
            c = strDict.length;
            strDict.push(_intern(s));
            strMap.set(s, c);
        }
        return c;
    };

    // rowOfIdx：源下标 → 行号。仅当 features 是数组时可建（MVT 解析产物为数组）；
    // 含无 properties 的要素（稀疏行），-1 表示该源下标无行。
    let rowOfIdx = null;
    if (Array.isArray(features)) {
        rowOfIdx = new Int32Array(features.length).fill(-1);
    }

    const NULL_CODE = COLUMNAR_NULL_CODE;
    let row = 0;
    for (const index in features) {
        const f = features[index];
        if (!f || !f.properties) {
            continue;
        }
        ids[row] = f.id;
        typeCodes[row] = strCode(f.type || '');
        layerCodes[row] = strCode(f.layer || '');
        const props = f.properties;
        const base = row * P;
        for (let k = 0; k < P; k++) {
            const val = props[propKeys[k]];
            let code = NULL_CODE;
            if (val !== undefined && val !== null) {
                const dict = colDicts[k];
                const map = colMaps[k];
                code = map.get(val);
                if (code === undefined) {
                    code = dict.length;
                    dict.push(typeof val === 'string' ? _intern(val) : val);
                    map.set(val, code);
                }
            }
            vals[base + k] = code;
        }
        if (rowOfIdx) {
            const srcIdx = +index;
            if (srcIdx >= 0 && srcIdx < rowOfIdx.length && rowOfIdx[srcIdx] === -1) {
                rowOfIdx[srcIdx] = row;
            }
        }
        row++;
    }

    return {
        __v: COLUMNAR_STORE_VERSION,
        __s: { k: propKeys, m: keyMap },
        ids,
        n: rowCount,
        strDict,
        typeCodes,
        layerCodes,
        pdicts: colDicts,
        vals,
        rowOfIdx,
        // _idRowMap 由主线程 proxyGetter 惰性填充（id 兜底），worker 侧不使用
    };
}

/**
 * 收集列式 store 中需要 transfer 的 ArrayBuffer（调用后 push 进 data.buffers）。
 * transfer 后 worker 侧 buffer 被 detach，store 不可再读——仅用于回传后不驻留
 * worker 的场景（features:true 模式）。
 * @param {Object} store - createColumnarCompactStore 的返回值
 * @returns {ArrayBuffer[]}
 */
export function getColumnarTransferBuffers(store) {
    if (!store) {
        return [];
    }
    const buffers = [];
    if (store.vals && store.vals.buffer) {
        buffers.push(store.vals.buffer);
    }
    if (store.typeCodes && store.typeCodes.buffer) {
        buffers.push(store.typeCodes.buffer);
    }
    if (store.layerCodes && store.layerCodes.buffer) {
        buffers.push(store.layerCodes.buffer);
    }
    if (store.rowOfIdx && store.rowOfIdx.buffer) {
        buffers.push(store.rowOfIdx.buffer);
    }
    return buffers;
}

/**
 * 源下标 → 行号（O(1)）。store 无 rowOfIdx（features 非数组）或下标越界时返回 undefined，
 * 调用方应退回 id 兜底。
 * @param {Object} store
 * @param {number} sourceIndex
 * @returns {number|undefined}
 */
export function resolveColumnarRowByIndex(store, sourceIndex) {
    const rowOfIdx = store && store.rowOfIdx;
    if (rowOfIdx && typeof sourceIndex === 'number' && sourceIndex >= 0 && sourceIndex < rowOfIdx.length) {
        return rowOfIdx[sourceIndex];
    }
    return undefined;
}

/**
 * proxyFea 阶段登记的行号（或 id 兜底）是否有效。
 * @param {Object} store
 * @param {*} row - properties 上登记的 featureRow 值（可能 undefined）
 * @param {*} fid - feature.id
 * @returns {number} 有效行号，无效返回 -1
 */
export function resolveColumnarRow(store, row, fid) {
    if (typeof row === 'number' && row >= 0 && row < store.n) {
        return row;
    }
    // id 兜底：ids 列惰性建 Map（last-wins，与旧 store[id] 覆盖语义一致）
    let map = store._idRowMap;
    if (!map) {
        map = new Map();
        const ids = store.ids;
        for (let i = 0; i < ids.length; i++) {
            map.set(ids[i], i);
        }
        store._idRowMap = map;
    }
    const r = map.get(fid);
    return r === undefined ? -1 : r;
}

/**
 * 读取列式 store 指定行指定属性列的值。
 * @param {Object} store
 * @param {number} row - 有效行号（>= 0）
 * @param {number} colIdx - 属性列号（store.__s.m[prop]）
 * @returns {*} 值（null 表示缺失，与旧行式 undefined→null 的行为一致）
 */
export function readColumnarValue(store, row, colIdx) {
    const P = store.__s.k.length;
    const code = store.vals[row * P + colIdx];
    if (code === COLUMNAR_NULL_CODE) {
        return null;
    }
    return store.pdicts[colIdx][code];
}

/* ------------------------------------------------------------------ *
 * 【§23】features:true（isDefault）壳列式化 + 主线程惰性重建
 *
 * 背景：§23 真机量化（water-infra-3d-gis，gw-* 图层 features:true）
 * 删除 _geometry 死重后，worker→主线程结构化克隆的剩余大头是 allFeas
 * features 数组本身：12 瓦片 147,506 个壳（type/layer/__fea_idx[/id]），
 * HeapProfiler 采样 12.5MB 仍全部落在 t.receive。isDefault 路径打包已在
 * worker 完成，主线程对这些壳只有 length / 索引 / for-in / KEY_IDX 读取
 * （convertToPainterFeatures、LazyPainterFeatures、内存记账），无写入。
 *
 * 方案：worker 把校验过的小壳集合编码为 5 个 typed array（transfer 零拷贝）
 * + 两个去重字符串表，删除 data.features 不再克隆；主线程挂 Array-like
 * 惰性 Proxy，壳对象只在真正被消费时按需构建并缓存。
 *
 * 保守性：任一壳含未知字段、稀疏空洞、非标准 type/layer/id、KEY_IDX 与
 * 下标不一致时编码返回 null，完全回退旧克隆路径。开关
 * GlobalConfig.columnarFeatureShells（经 getWorkerOptions 下发，默认 true）。
 * ------------------------------------------------------------------ */

export const FEATURE_SHELL_VERSION = 1;
const SHELL_NO_LAYER = 0xFFFFFFFF;

/**
 * 把 isDefault 的 features 壳数组编码为列式 store。
 * @param {Array} features - data.data.features（allFeas）
 * @param {string} keyIdxName - KEY_IDX 字符串名（__fea_idx）
 * @returns {Object|null} store；非数组/形态不符时 null（回退克隆）
 */
export function encodeFeatureShells(features, keyIdxName) {
    if (!Array.isArray(features) || !features.length) {
        return null;
    }
    const n = features.length;
    const allowed = Object.create(null);
    allowed.type = 1;
    allowed.layer = 1;
    allowed.id = 1;
    if (keyIdxName) {
        allowed[keyIdxName] = 1;
    }
    const typeCodes = new Uint8Array(n);       // 0 表示 type 缺失（MVT type 从 1 起）
    const layerCodes = new Uint32Array(n);     // SHELL_NO_LAYER 表示 layer 缺失
    const idTags = new Uint8Array(n);          // 0 无 id / 1 number / 2 string
    const idNums = new Float64Array(n);
    const idStrCodes = new Uint32Array(n);
    const layerNames = [];
    const layerMap = new Map();
    const idStrings = [];
    const idStrMap = new Map();
    for (let i = 0; i < n; i++) {
        const f = features[i];
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
            return null;
        }
        const keys = Object.keys(f);
        for (let j = 0; j < keys.length; j++) {
            if (!allowed[keys[j]]) {
                return null;
            }
        }
        const t = f.type;
        if (t !== undefined && (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 254)) {
            return null;
        }
        typeCodes[i] = t === undefined ? 0 : t;
        const layer = f.layer;
        if (layer !== undefined && typeof layer !== 'string') {
            return null;
        }
        if (layer === undefined) {
            layerCodes[i] = SHELL_NO_LAYER;
        } else {
            let c = layerMap.get(layer);
            if (c === undefined) {
                c = layerNames.length;
                layerNames.push(layer);
                layerMap.set(layer, c);
            }
            layerCodes[i] = c;
        }
        if (keyIdxName && f[keyIdxName] !== undefined && f[keyIdxName] !== i) {
            return null;
        }
        const id = f.id;
        if (id === undefined || id === null) {
            idTags[i] = 0;
        } else if (typeof id === 'number') {
            idTags[i] = 1;
            idNums[i] = id;
        } else if (typeof id === 'string') {
            idTags[i] = 2;
            let c = idStrMap.get(id);
            if (c === undefined) {
                c = idStrings.length;
                idStrings.push(id);
                idStrMap.set(id, c);
            }
            idStrCodes[i] = c;
        } else {
            return null;
        }
    }
    return {
        __v: FEATURE_SHELL_VERSION,
        n,
        keyIdxName,
        typeCodes,
        layerCodes,
        layerNames,
        idTags,
        idNums,
        idStrCodes,
        idStrings
    };
}

/** 收集壳 store 需要 transfer 的 ArrayBuffer。 */
export function getFeatureShellTransferBuffers(store) {
    if (!store) {
        return [];
    }
    const buffers = [];
    const keys = ['typeCodes', 'layerCodes', 'idTags', 'idNums', 'idStrCodes'];
    for (let i = 0; i < keys.length; i++) {
        const arr = store[keys[i]];
        if (arr && arr.buffer) {
            buffers.push(arr.buffer);
        }
    }
    return buffers;
}

/** 壳 store 稳态字节（主线程 LRU 记账用）。 */
export function estimateFeatureShellStoreBytes(store) {
    if (!store) {
        return 0;
    }
    let size = 0;
    const keys = ['typeCodes', 'layerCodes', 'idTags', 'idNums', 'idStrCodes'];
    for (let i = 0; i < keys.length; i++) {
        size += _viewBytes(store[keys[i]]);
    }
    const strings = (store.layerNames || []).concat(store.idStrings || []);
    for (let i = 0; i < strings.length; i++) {
        size += (strings[i] || '').length * 2;
    }
    return size;
}

function _viewBytes(v) {
    return v && typeof v.byteLength === 'number' ? v.byteLength : 0;
}

/**
 * 主线程：把壳 store 包装成 Array-like 惰性容器。
 * 访问面：length、索引 get、for-in / Object.keys（ownKeys + 描述符）、
 * has、__shellCount（LazyPainterFeatures O(1) 判空）、getKeyIdx(i)。
 * 壳对象按索引构建一次并缓存，未消费的要素永不分配壳对象。
 */
export function createLazyFeatureShells(store) {
    if (!store || store.__v !== FEATURE_SHELL_VERSION) {
        return null;
    }
    const n = store.n;
    const cache = new Array(n);
    const target = Object.create(null);
    Object.defineProperty(target, 'length', {
        value: n, writable: false, enumerable: false, configurable: false
    });
    const build = i => {
        let f = cache[i];
        if (f) {
            return f;
        }
        f = {};
        const t = store.typeCodes[i];
        if (t !== 0) {
            f.type = t;
        }
        const lc = store.layerCodes[i];
        if (lc !== SHELL_NO_LAYER) {
            f.layer = store.layerNames[lc];
        }
        if (store.keyIdxName) {
            f[store.keyIdxName] = i;
        }
        const tag = store.idTags[i];
        if (tag === 1) {
            f.id = store.idNums[i];
        } else if (tag === 2) {
            f.id = store.idStrings[store.idStrCodes[i]];
        }
        cache[i] = f;
        return f;
    };
    const isIndex = prop => typeof prop === 'string' && /^[0-9]+$/.test(prop);
    return new Proxy(target, {
        get(t, prop) {
            if (prop === 'length' || prop === '__shellCount') {
                return n;
            }
            if (prop === 'getKeyIdx') {
                return i => i;
            }
            if (isIndex(prop)) {
                const i = +prop;
                return i < n ? build(i) : undefined;
            }
            return t[prop];
        },
        has(t, prop) {
            return prop === 'length' || prop === '__shellCount' || (isIndex(prop) && +prop < n) || prop in t;
        },
        ownKeys() {
            const keys = new Array(n + 1);
            for (let i = 0; i < n; i++) {
                keys[i] = String(i);
            }
            keys[n] = 'length';
            return keys;
        },
        getOwnPropertyDescriptor(t, prop) {
            if (prop === 'length') {
                return Object.getOwnPropertyDescriptor(t, 'length');
            }
            if (isIndex(prop) && +prop < n) {
                return { enumerable: true, configurable: true, value: build(+prop) };
            }
            return Object.getOwnPropertyDescriptor(t, prop);
        },
        set(t, prop, value) {
            if (prop === 'length') {
                return true;
            }
            t[prop] = value;
            return true;
        },
        deleteProperty(t, prop) {
            delete t[prop];
            return true;
        }
    });
}
