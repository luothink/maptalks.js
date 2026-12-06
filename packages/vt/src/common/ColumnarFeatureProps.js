/**
 * 【§22 B3：features:false properties 列式回传 + 主线程惰性重建】
 *
 * 背景（§21 真机精确量化）：hook _onReceiveMVTData 实测 10 瓦片 /
 * 29,328 要素 / 245,953 属性键（avg 2933 要素、24,595 键/瓦片），
 * features 副本上的 properties 对象图是结构化克隆的回传大头
 * （§19 审计：features 壳克隆占 20–35%）。
 *
 * 方案（与 §20.4 BinaryGeometryStore 同构）：worker 回传前把 allFeas
 * 副本上的 properties 编码为列式 typed array（键名表 + per-feature
 * 入口指针 + 入口三元组 [keyIdx, tag, valIdx] + 数值列 + 字符串表），
 * 走 data.buffers transfer 零拷贝；删除副本上的 properties
 * （副本不被慢组插件引用，安全）。主线程收到瓦片后给每个 feature 挂
 * 惰性 getter：仅在 identify/pick/colorSymbol/fn-type 读取
 * feature.properties 时按列重建普通对象并缓存为数据属性，
 * 渲染主流程零开销、API 契约完整保留。
 *
 * 正确性要点：
 *  - allFeas 下标即源 features 下标（key 等价链），编码/安装均按此下标；
 *  - 无 own properties 的要素（featTags=0）不编码不安装，
 *    重建值 undefined 与旧克隆语义一致；
 *  - undefined/null/false/true/number/string 精确编码；
 *    其它值（数组/嵌套对象等）JSON 兜底（tag 7）；
 *  - JSON.stringify 失败（循环引用等）或 accessor 的要素整条跳过
 *    （featTags=5），properties 原样保留随克隆回传，不安装 getter；
 *  - partial 两段回传中 pointOnly 不携带 features，只有一次编码/安装。
 *
 * 注意：本模块刻意保持零依赖，以便 Node 环境单测直跑编码/重建对等性。
 */

export const COLUMNAR_PROPS_VERSION = 1;

// feature 级标记
const FEAT_NONE = 0;        // 无 own properties（重建 undefined）
const FEAT_UNDEFINED = 1;   // own properties 值为 undefined
const FEAT_NULL = 2;        // own properties 值为 null
const FEAT_COLUMNAR = 3;    // 列式条目（默认路径）
const FEAT_JSON = 4;        // 整体 JSON 兜底
const FEAT_KEEP = 5;        // 不可编码（accessor/JSON 失败），保留原属性

// 值级标记
const V_UNDEFINED = 1;
const V_NULL = 2;
const V_FALSE = 3;
const V_TRUE = 4;
const V_NUM = 5;
const V_STR = 6;
const V_JSON = 7;

/**
 * 把 features 数组（allFeas 副本）上的 properties 编码为列式 store，
 * 并删除副本的 properties 属性，使结构化克隆不再复制属性对象图。
 *
 * @param {Array|Object} features - data.data.features（allFeas）
 * @returns {Object|null} 列式 store；无有效要素时返回 null
 */
export function encodeFeatureProperties(features) {
    if (!features || !Array.isArray(features)) {
        return null;
    }
    const n = features.length;
    const keyMap = new Map();
    const keys = [];
    const strMap = new Map();
    const strings = [];
    // 动态数组，结束时转 typed array
    const entryKeys = [];
    const entryTags = [];
    const entryVals = [];
    const nums = [];
    const featTags = new Uint8Array(n);
    const featFallback = new Uint32Array(n);
    const featPtr = new Uint32Array(n + 1);
    let encodedFeatures = 0;

    const internKey = k => {
        let idx = keyMap.get(k);
        if (idx === undefined) {
            idx = keys.length;
            keyMap.set(k, idx);
            keys.push(k);
        }
        return idx;
    };
    const internStr = s => {
        let idx = strMap.get(s);
        if (idx === undefined) {
            idx = strings.length;
            strMap.set(s, idx);
            strings.push(s);
        }
        return idx;
    };

    for (let i = 0; i < n; i++) {
        const f = features[i];
        featPtr[i] = entryKeys.length;
        if (!f || typeof f !== 'object') {
            continue;
        }
        const desc = Object.getOwnPropertyDescriptor(f, 'properties');
        if (!desc || desc.get || desc.set) {
            // 无 own properties 或 accessor：FEAT_NONE / 保守保留
            if (desc) {
                featTags[i] = FEAT_KEEP;
            }
            continue;
        }
        const props = f.properties;
        if (props === undefined) {
            featTags[i] = FEAT_UNDEFINED;
            delete f.properties;
            continue;
        }
        if (props === null) {
            featTags[i] = FEAT_NULL;
            delete f.properties;
            continue;
        }
        if (typeof props !== 'object') {
            // 标量 properties（罕见）：JSON 兜底
            try {
                featTags[i] = FEAT_JSON;
                featFallback[i] = internStr(JSON.stringify(props));
                delete f.properties;
            } catch (e) {
                featTags[i] = FEAT_KEEP;
            }
            continue;
        }
        const ptrStart = entryKeys.length;
        let ok = true;
        const propKeys = Object.keys(props);
        for (let p = 0; p < propKeys.length; p++) {
            const k = propKeys[p];
            const v = props[k];
            if (v === undefined) {
                entryKeys.push(internKey(k));
                entryTags.push(V_UNDEFINED);
                entryVals.push(0);
            } else if (v === null) {
                entryKeys.push(internKey(k));
                entryTags.push(V_NULL);
                entryVals.push(0);
            } else if (v === false) {
                entryKeys.push(internKey(k));
                entryTags.push(V_FALSE);
                entryVals.push(0);
            } else if (v === true) {
                entryKeys.push(internKey(k));
                entryTags.push(V_TRUE);
                entryVals.push(0);
            } else if (typeof v === 'number') {
                entryKeys.push(internKey(k));
                entryTags.push(V_NUM);
                entryVals.push(nums.length);
                nums.push(v);
            } else if (typeof v === 'string') {
                entryKeys.push(internKey(k));
                entryTags.push(V_STR);
                entryVals.push(internStr(v));
            } else {
                // 数组 / 嵌套对象：JSON 兜底，保持值语义
                try {
                    entryKeys.push(internKey(k));
                    entryTags.push(V_JSON);
                    entryVals.push(internStr(JSON.stringify(v)));
                } catch (e) {
                    // 循环引用等不可序列化值：整条 feature 回退保留原属性
                    ok = false;
                    break;
                }
            }
        }
        if (!ok) {
            // 回滚本 feature 的条目，保留原 properties（随克隆回传）
            entryKeys.length = ptrStart;
            entryTags.length = ptrStart;
            entryVals.length = ptrStart;
            featTags[i] = FEAT_KEEP;
            continue;
        }
        featTags[i] = FEAT_COLUMNAR;
        encodedFeatures++;
        delete f.properties;
    }
    featPtr[n] = entryKeys.length;
    if (!encodedFeatures && !strings.length && !nums.length) {
        // 没有任何可编码内容：仍可能存在 FEAT_UNDEFINED/NULL/JSON 特例。
        // 这些特例不带列数据，但删除副本属性后必须回传 store 才能还原，
        // 因此只要存在非 NONE/KEEP 标记就返回 store。
        let hasSpecial = false;
        for (let i = 0; i < n; i++) {
            const t = featTags[i];
            if (t !== FEAT_NONE && t !== FEAT_KEEP) {
                hasSpecial = true;
                break;
            }
        }
        if (!hasSpecial) {
            return null;
        }
    }
    return {
        __v: COLUMNAR_PROPS_VERSION,
        featTags,
        featFallback,
        featPtr,
        entryKeys: Uint32Array.from(entryKeys),
        entryTags: Uint8Array.from(entryTags),
        entryVals: Uint32Array.from(entryVals),
        nums: Float64Array.from(nums),
        strings,
        keys
    };
}

/**
 * 收集需要 transfer 的 ArrayBuffer（调用后 push 进 data.buffers）。
 * @param {Object} store
 * @returns {ArrayBuffer[]}
 */
export function getPropsTransferBuffers(store) {
    if (!store) {
        return [];
    }
    const buffers = [];
    const fields = ['featTags', 'featFallback', 'featPtr', 'entryKeys', 'entryTags', 'entryVals', 'nums'];
    for (let i = 0; i < fields.length; i++) {
        const arr = store[fields[i]];
        if (arr && arr.buffer) {
            buffers.push(arr.buffer);
        }
    }
    return buffers;
}

/**
 * 估算 store 的主线程稳态驻留字节（typed array 实际字节 +
 * 字符串表按 UTF-16 保守估算）。
 */
export function estimatePropsStoreBytes(store) {
    if (!store) {
        return 0;
    }
    let size = 0;
    const fields = ['featTags', 'featFallback', 'featPtr', 'entryKeys', 'entryTags', 'entryVals', 'nums'];
    for (let i = 0; i < fields.length; i++) {
        const arr = store[fields[i]];
        if (arr && arr.byteLength) {
            size += arr.byteLength;
        }
    }
    const strings = store.strings;
    if (strings) {
        for (let i = 0; i < strings.length; i++) {
            const s = strings[i];
            if (s) {
                size += s.length * 2 + 8;
            }
        }
    }
    const keys = store.keys;
    if (keys) {
        for (let i = 0; i < keys.length; i++) {
            const s = keys[i];
            if (s) {
                size += s.length * 2 + 8;
            }
        }
    }
    return size;
}

/**
 * 按 feature 下标从列式 store 重建 properties 普通对象。
 * @param {Object} store
 * @param {number} featureIndex - 源 features 下标
 * @returns {*} 与旧克隆语义一致的属性值
 */
export function reconstructProperties(store, featureIndex) {
    if (!store || featureIndex < 0 || featureIndex >= store.featTags.length) {
        return undefined;
    }
    const tag = store.featTags[featureIndex];
    if (tag === FEAT_UNDEFINED || tag === FEAT_NONE) {
        return undefined;
    }
    if (tag === FEAT_NULL) {
        return null;
    }
    if (tag === FEAT_JSON) {
        return JSON.parse(store.strings[store.featFallback[featureIndex]]);
    }
    if (tag !== FEAT_COLUMNAR) {
        // FEAT_KEEP 不应到达（属性未被删除，getter 不会安装）
        return undefined;
    }
    const { featPtr, entryKeys, entryTags, entryVals, nums, strings, keys } = store;
    const obj = {};
    const start = featPtr[featureIndex];
    const end = featPtr[featureIndex + 1];
    for (let e = start; e < end; e++) {
        const k = keys[entryKeys[e]];
        const t = entryTags[e];
        const v = entryVals[e];
        if (t === V_UNDEFINED) {
            obj[k] = undefined;
        } else if (t === V_NULL) {
            obj[k] = null;
        } else if (t === V_FALSE) {
            obj[k] = false;
        } else if (t === V_TRUE) {
            obj[k] = true;
        } else if (t === V_NUM) {
            obj[k] = nums[v];
        } else if (t === V_STR) {
            obj[k] = strings[v];
        } else if (t === V_JSON) {
            obj[k] = JSON.parse(strings[v]);
        }
    }
    return obj;
}

/**
 * 主线程收到瓦片后，为每个被编码的 feature 挂惰性 properties getter。
 * getter 首次读取时重建并把自身替换为数据属性（避免重复重建，且恢复
 * 旧行为中 enumerable 数据属性的形态）。
 *
 * @param {Array|Object} features - data.features（结构化克隆后的 allFeas）
 * @param {Object} store - data.propsStore
 * @returns {number} 安装数量
 */
export function installLazyProperties(features, store) {
    if (!features || !Array.isArray(features) || !store || store.__v !== COLUMNAR_PROPS_VERSION || !store.featTags) {
        return 0;
    }
    const n = Math.min(features.length, store.featTags.length);
    let installed = 0;
    for (let i = 0; i < n; i++) {
        const tag = store.featTags[i];
        if (tag === FEAT_NONE || tag === FEAT_KEEP) {
            // FEAT_NONE：旧克隆无 properties 键，不安装；
            // FEAT_KEEP：properties 原样保留，不能覆盖。
            continue;
        }
        const f = features[i];
        if (!f || typeof f !== 'object') {
            continue;
        }
        // 保守跳过：结构化克隆后不应存在（worker 侧已删除），防御性保留
        if (Object.prototype.hasOwnProperty.call(f, 'properties')) {
            continue;
        }
        const storeRef = store;
        const featureIdx = i;
        Object.defineProperty(f, 'properties', {
            get: function () {
                const value = reconstructProperties(storeRef, featureIdx);
                Object.defineProperty(this, 'properties', {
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
