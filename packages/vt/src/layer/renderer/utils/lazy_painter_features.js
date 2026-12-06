import { KEY_IDX } from '../../../common/Constant';
import { extend, isObject, isNil } from '../../../common/Util';
import { proxyFea, hasFeature } from './convert_to_painter_features';
import { COLUMNAR_STORE_VERSION, resolveColumnarRowByIndex } from '../../../common/ColumnarCompactStore';

const KEY_IDX_NAME = (KEY_IDX + '').trim();

/**
 * 【性能优化·解析下沉（阶段一）：painter feature 包装对象的惰性构建】
 *
 * 背景：worker 端已完成 pbf 解码、样式过滤（styledFeatures）、列式属性驻留
 * （compactStore）与几何打包；主线程解析阶段的 O(要素) 大头只剩
 * convertToPainterFeatures 的逐要素包装构建（proxyFea 的 extend 复制 + Proxy
 * 创建 + 字符串驻留）。50 万面场景下单瓦片可达数十万次包装构建，挤占
 * 每帧 3-8ms 的解析时间片，是"某块瓦片渲染慢、其他瓦片缺块"的直接来源。
 *
 * 消费面审计结论：painter-feature 包装映射（keyIdx -> {feature, symbol}）
 * 在主绘制路径（fill/line/extrusion）中只是被引用传递（存入
 * geometry.properties.features），逐要素读取仅发生在：
 *   1. pick / identify（低频）
 *   2. colorSymbol（native-line/wireframe）
 *   3. fn-type / pattern 等数据驱动符号（prepareFnTypeData、_preparePatternWidth 等）
 *   4. CollisionPainter 的 collision === false 检查（索引读取）
 *
 * 因此将包装构建惰性化：解析阶段每个 slot 只登记引用（O(1)），首次真正
 * 访问时才按 convertToPainterFeatures 的原逻辑构建对应包装并缓存。
 * 普通白膜绘制完全不触发包装构建，主线程解析降为 O(slot)。
 *
 * 兼容性：容器通过 Proxy 模拟普通对象的四类访问模式：
 *   - 索引读取   features[pickingId]
 *   - for-in     for (const p in feas)
 *   - Object.values / Object.keys（ownKeys + getOwnPropertyDescriptor）
 *   - .empty     isObjectEmpty（读/写/删除）
 */

function normalizeKey(key) {
    // aPickingId 传入 number，Object.keys / for-in 传入 string，统一为 number
    if (typeof key === 'string' && /^[0-9]+$/.test(key)) {
        return Number(key);
    }
    return key;
}

class LazyPainterFeatures {
    constructor(ctx) {
        this._ctx = ctx;
        this._cache = new Map();
        this._keyMap = null;
        this._tileInfo = null;
        this._empty = undefined;
        // 供 estimateTileDataMemory 等廉价读取包装数量
        this.styledCount = ctx.feaIndexes ? ctx.feaIndexes.length : 0;
    }

    setTile(tileInfo) {
        this._tileInfo = tileInfo;
    }

    /**
     * 构建 keyIdx -> ii 映射（首次真正访问时才执行，解析阶段保持 O(1)）。
     * keyIdx 语义与 convertToPainterFeatures 一致：
     *   - 有 styledFeatures（过滤）时 keyIdx = feaIndexes[ii]；
     *   - 无过滤时 keyIdx = feature[KEY_IDX_NAME] || ii。
     */
    _buildKeyMap() {
        if (this._keyMap) {
            return this._keyMap;
        }
        const ctx = this._ctx;
        const source = ctx.features || [];
        // 【§23】壳列式容器：KEY_IDX 恒等于源下标，无需遍历读取壳对象
        // （否则会把省下的反序列化成本搬回主线程）。
        if (source.getKeyIdx) {
            const map = new Map();
            if (ctx.feaIndexes) {
                const indexes = ctx.feaIndexes;
                for (let ii = 0; ii < indexes.length; ii++) {
                    map.set(normalizeKey(indexes[ii]), indexes[ii]);
                }
            } else {
                for (let ii = 0; ii < source.length; ii++) {
                    map.set(normalizeKey(source.getKeyIdx(ii)), ii);
                }
            }
            this._keyMap = map;
            return map;
        }
        const map = new Map();
        if (ctx.feaIndexes) {
            const indexes = ctx.feaIndexes;
            for (let ii = 0; ii < indexes.length; ii++) {
                // value 必须是源 features 数组的下标：过滤模式下 feaIndexes[ii]
                // 本身就是源数组下标（与旧路径 features[feaIndexes[ii]] 一致）
                map.set(normalizeKey(indexes[ii]), indexes[ii]);
            }
        } else {
            for (let ii = 0; ii < source.length; ii++) {
                const feature = source[ii];
                const k = isObject(feature) && !isNil(feature[KEY_IDX_NAME]) ? feature[KEY_IDX_NAME] : ii;
                map.set(normalizeKey(k), ii);
            }
        }
        this._keyMap = map;
        return map;
    }

    has(key) {
        const ctx = this._ctx;
        if (!ctx.features) {
            return false;
        }
        const source = ctx.features;
        // 【§23】壳列式容器且无过滤：数字 key 恒等于源下标
        if (source.__shellCount !== undefined && !ctx.feaIndexes) {
            const nk = normalizeKey(key);
            return typeof nk === 'number' && nk >= 0 && nk < source.__shellCount;
        }
        return this._buildKeyMap().has(normalizeKey(key));
    }

    keys() {
        if (!this._ctx.features) {
            return [];
        }
        // 【§23】壳列式容器：key 即 0..n-1，直接生成，避免构建 n 项 Map
        const source = this._ctx.features;
        if (source.__shellCount !== undefined && !this._ctx.feaIndexes) {
            const keys = new Array(source.__shellCount);
            for (let i = 0; i < keys.length; i++) {
                keys[i] = i;
            }
            return keys;
        }
        return Array.from(this._buildKeyMap().keys());
    }

    get(key) {
        const nk = normalizeKey(key);
        const cached = this._cache.get(nk);
        if (cached !== undefined) {
            return cached;
        }
        const ctx = this._ctx;
        const source = ctx.features;
        if (!source) {
            return undefined;
        }
        // 【§23】壳列式容器且无过滤：key 即源下标，省去 n 项 Map 构建
        const ii = (source.__shellCount !== undefined && !ctx.feaIndexes) ? nk : this._buildKeyMap().get(nk);
        if (ii === undefined) {
            return undefined;
        }
        const wrapper = this._buildWrapper(ii, nk);
        this._cache.set(nk, wrapper);
        return wrapper;
    }

    // 与 convertToPainterFeatures 的循环体逐行等价
    _buildWrapper(ii, keyIdx) {
        const ctx = this._ctx;
        const source = ctx.features;
        let feature = source[ii];
        const isObj = feature && isObject(feature);
        //is GeoJSONVectorTileLayer
        if (ctx.layer.getFeature && !isNil(feature)) {
            const featureId = isObj ? feature.id : feature;
            //query feature from layer data,it may be null
            const queryFeature = ctx.layer.getFeature(featureId);
            //it may be null
            if (queryFeature) {
                //customProperties
                let properties, customProps;
                if (isObj) {
                    //get properties from worker data
                    properties = feature.properties;
                    customProps = feature.customProps;
                }
                feature = queryFeature;
                feature.layer = ctx.layerId;
                //merge properties
                if (properties || customProps) {
                    feature.properties = feature.properties || {};
                    extend(feature.properties, properties || {}, customProps || {});
                }
            }
        }
        if (ctx.isTileLayer) {
            if (!isObj && !isNil(feature)) {
                feature = {
                    id: feature,
                    type: null,
                    properties: {},
                    customProps: {},
                    layer: ctx.layerId
                };
            } else {
                // 【B1】列式 compactStore：ii 即源 features 下标（_buildKeyMap 保证），
                // 用 rowOfIdx O(1) 定位行；无法确定时 proxyGetter 退回 id 兜底。
                const row = ctx.compactStore && ctx.compactStore.__v === COLUMNAR_STORE_VERSION ?
                    resolveColumnarRowByIndex(ctx.compactStore, ii) : undefined;
                feature = proxyFea(feature, ctx.copy, ctx.compactStore, row);
            }
        }
        const wrapper = {
            feature,
            symbol: ctx.symbol
        };
        // pick → identifyAsync 需要 wrapper.tile（features:'id' 模式下 wrapper.feature 是 id 字符串）
        if (this._tileInfo) {
            wrapper.tile = this._tileInfo;
        }
        // features:'id' 模式的 featureId → tileInfo 登记（原 _processTileBatch 逐 wrapper 循环的惰性化）
        if (ctx.onFeatureResolved) {
            ctx.onFeatureResolved(keyIdx, wrapper);
        }
        return wrapper;
    }

    _isEmpty() {
        if (this._empty !== undefined) {
            return this._empty;
        }
        const ctx = this._ctx;
        const source = ctx.features;
        // 【§19 修复】旧实现要求 ctx.features.length，而 worker 回传的 features
        // 曾是数字键普通对象（无 length），导致非空容器恒被判定为 empty，
        // BasicPainter._prepareFeatureIds / PainterPlugin colorSymbol / fn-type
        // 等以 isObjectEmpty 为门的路径在惰性模式下全部失效（round4 回归）。
        // 改为：有过滤用 feaIndexes 长度；无过滤用 for-in 枚举（数组跳过空洞、
        // 对象枚举数字键），与急切路径 isObjectEmpty 语义一致。
        if (!source) {
            this._empty = true;
        } else if (ctx.feaIndexes) {
            this._empty = ctx.feaIndexes.length === 0;
        } else if (source.__shellCount !== undefined) {
            // 【§23】壳列式容器：O(1) 判空，避免 for-in 触发全量壳物化
            this._empty = source.__shellCount === 0;
        } else {
            this._empty = !hasFeature(source);
        }
        return this._empty;
    }
}

/**
 * 创建单个 slot 的惰性 painter-feature 容器（Proxy 包装）。
 * ctx: { features, feaIndexes, layerId, symbol, layer, copy, compactStore, isTileLayer, onFeatureResolved }
 */
export function createLazyPainterFeatures(ctx) {
    const container = new LazyPainterFeatures(ctx);
    return new Proxy(container, {
        get(target, prop) {
            if (typeof prop === 'string') {
                if (prop in target) {
                    return target[prop];
                }
                if (prop === 'empty') {
                    return target._isEmpty();
                }
            }
            return target.get(prop);
        },
        has(target, prop) {
            if (prop in target) {
                return true;
            }
            if (prop === 'empty') {
                return true;
            }
            return target.has(prop);
        },
        ownKeys(target) {
            // Proxy 规范：ownKeys 只能返回 string/symbol；数字 key（feaIndexes 值）
            // 统一转为字符串，get/has 侧经 normalizeKey('0')→0 保持一致
            const keys = target.keys();
            const result = new Array(keys.length);
            for (let i = 0; i < keys.length; i++) {
                result[i] = typeof keys[i] === 'symbol' ? keys[i] : String(keys[i]);
            }
            return result;
        },
        getOwnPropertyDescriptor(target, prop) {
            if (prop in target) {
                return Object.getOwnPropertyDescriptor(target, prop);
            }
            if (prop === 'empty') {
                return {
                    enumerable: false,
                    configurable: true,
                    value: target._isEmpty()
                };
            }
            const v = target.get(prop);
            if (v === undefined) {
                return undefined;
            }
            return {
                enumerable: true,
                configurable: true,
                value: v
            };
        },
        set(target, prop, value) {
            target[prop] = value;
            return true;
        },
        deleteProperty(target, prop) {
            if (prop === 'empty') {
                // isObjectEmpty 缓存失效，下次重算
                target._empty = undefined;
                delete target.empty;
                return true;
            }
            delete target[prop];
            return true;
        }
    });
}

/**
 * features:'id' 模式的瓦片级 features：把多个 slot 容器合并为一个惰性复合容器。
 * 访问语义与旧的 mergedFeatures 逐 slot for-in 拷贝等价，但包装对象仍按需构建。
 */
export function mergeLazyFeatures(parts) {
    const list = parts || [];
    const target = {};
    let empty;
    const resolveEmpty = () => {
        if (empty !== undefined) {
            return empty;
        }
        empty = true;
        for (let i = 0; i < list.length; i++) {
            const part = list[i];
            if (!part) {
                continue;
            }
            // 必须经属性访问（走 Proxy get 陷阱）而非 part.get('empty')：
            // 容器的 'empty' 特殊分支在 get 陷阱里，get() 方法本身只查真实 key
            const v = part.empty;
            if (v === false) {
                empty = false;
                break;
            }
        }
        return empty;
    };
    const getValue = (prop) => {
        for (let i = 0; i < list.length; i++) {
            const part = list[i];
            if (!part) {
                continue;
            }
            const v = part.get ? part.get(prop) : part[prop];
            if (v !== undefined) {
                return v;
            }
        }
        return undefined;
    };
    const hasValue = (prop) => {
        for (let i = 0; i < list.length; i++) {
            const part = list[i];
            if (!part) {
                continue;
            }
            if (part.has ? part.has(prop) : part[prop] !== undefined) {
                return true;
            }
        }
        return false;
    };
    const keysOf = () => {
        const seen = new Set();
        const keys = [];
        for (let i = 0; i < list.length; i++) {
            const part = list[i];
            if (!part) {
                continue;
            }
            const ks = part.keys ? part.keys() : Object.keys(part);
            for (let k = 0; k < ks.length; k++) {
                const nk = normalizeKey(ks[k]);
                const sk = String(ks[k]);
                if (!seen.has(nk)) {
                    seen.add(nk);
                    keys.push(sk);
                }
            }
        }
        return keys;
    };
    let styledCount;
    return new Proxy(target, {
        get(t, prop) {
            if (typeof prop === 'string') {
                if (prop in t) {
                    return t[prop];
                }
                if (prop === 'empty') {
                    return resolveEmpty();
                }
                if (prop === 'styledCount') {
                    if (styledCount === undefined) {
                        styledCount = 0;
                        for (let i = 0; i < list.length; i++) {
                            const part = list[i];
                            if (part && part.styledCount) {
                                styledCount += part.styledCount;
                            }
                        }
                    }
                    return styledCount;
                }
            }
            return getValue(prop);
        },
        has(t, prop) {
            if (prop in t) {
                return true;
            }
            if (prop === 'empty' || prop === 'styledCount') {
                return true;
            }
            return hasValue(prop);
        },
        ownKeys() {
            return keysOf();
        },
        getOwnPropertyDescriptor(t, prop) {
            if (prop in t) {
                return Object.getOwnPropertyDescriptor(t, prop);
            }
            if (prop === 'empty') {
                return { enumerable: false, configurable: true, value: resolveEmpty() };
            }
            const v = getValue(prop);
            if (v === undefined) {
                return undefined;
            }
            return { enumerable: true, configurable: true, value: v };
        },
        set(t, prop, value) {
            t[prop] = value;
            return true;
        },
        deleteProperty(t, prop) {
            if (prop === 'empty') {
                empty = undefined;
                delete t.empty;
                return true;
            }
            delete t[prop];
            return true;
        }
    });
}
