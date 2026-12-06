/**
 * from mapbox-gl-js
 * A [least-recently-used cache](http://en.wikipedia.org/wiki/Cache_algorithms)
 *
 * 【§22 URL-MVT 量化】
 * 相比旧实现（object + 平行 order 数组，仿旧版 mapbox）的三处修正：
 *  1. `get()` 触达（LRU touch）：旧实现 get 不刷新位次，热点条目反而会被
 *     当作"最旧"驱逐（128 条容量下，一次缩放往返产生数百个 url，正在使用的
 *     瓦片字节缓存被挤掉、回程必须重新下载）。改用 Map（迭代序即插入序，
 *     delete+set 移到最新位）后 get 触达为 O(1)，语义与主线程 LRUCache 一致。
 *  2. 字节预算（maxBytes）：旧实现只按条目数驱逐，单条准入上限 2MB 时
 *     理论驻留可达 128×2MB=256MB/worker 且与使用频率无关。加入字节预算后
 *     worker 缓存总量确定有界（默认 64MB，见 Dispatcher），与 mapbox 的
 *     source cache 尺寸预算语义对齐。
 *  3. 可选 onRemove 回调：驱逐时通知调用方（旧构造函数第二参数被忽略）。
 *
 * 兼容性：保留原有 add/get/has/keys/getAndRemove/remove/reset/clear/
 * setMaxSize API；keys() 仍返回数组；新增 setMaxBytes。
 *
 * @public
 */
class LRUCache {
    /**
     * @param {number} max number of permitted values
     * @param {Function} [onRemove] callback called with items when they expire
     * @param {number} [maxBytes] byte budget for cached values (0 = disabled)。
     *   字节按 value 的 `data.byteLength`（worker 瓦片缓存条目为
     *   `{ err, data: ArrayBuffer, cacheIndex }`）或 value 自身的
     *   `byteLength` 统计；无法计数的值按 0 处理。
     */
    constructor(max, onRemove, maxBytes) {
        this.max = max;
        this.onRemove = typeof onRemove === 'function' ? onRemove : null;
        this.maxBytes = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : 0;
        // 【§22 URL-MVT 量化】命中率统计：gets/hits/misses/adds/removes/
        // evicts/rejects（单条超预算拒入）。跨 reset 保留（统计缓存生命周期
        // 整体行为），getStats() 返回快照并附带 size/bytes 当前值。
        this._stats = {
            gets: 0,
            hits: 0,
            misses: 0,
            adds: 0,
            removes: 0,
            evicts: 0,
            rejects: 0,
            bytesPeak: 0
        };
        this.reset();
    }

    /**
     * 【§22 URL-MVT 量化】返回统计快照。
     * @returns {Object} { gets, hits, misses, adds, removes, evicts, rejects,
     *   bytesPeak, size, bytes, max, maxBytes }
     */
    getStats() {
        return Object.assign({}, this._stats, {
            size: this.data ? this.data.size : 0,
            bytes: this._bytes || 0,
            max: this.max,
            maxBytes: this.maxBytes
        });
    }

    /**
     * Clear the cache
     *
     * @returns {LRUCache} this cache
     */
    reset() {
        this.data = new Map();
        this._bytes = 0;

        return this;
    }

    clear() {
        return this.reset();
    }

    /**
     * Add a key, value combination to the cache, trimming its size if this pushes
     * it over max length / byte budget.
     *
     * @param {string} key lookup key for the item
     * @param {*} data any value
     *
     * @returns {LRUCache} this cache
     */
    add(key, data) {
        const size = this._sizeOf(data);
        if (this.maxBytes > 0 && size > this.maxBytes) {
            // 单条超过字节预算：不缓存（否则一条大记录会挤出全部热数据）。
            // 若 key 已有旧条目，一并移除（新值无法入缓存，旧值视为失效）。
            this._stats.rejects++;
            if (this.data.has(key)) {
                this.getAndRemove(key);
            }
            return this;
        }

        this._stats.adds++;
        if (this.data.has(key)) {
            this._bytes -= this._sizeOf(this.data.get(key));
            this.data.delete(key);
        }
        this.data.set(key, data);
        this._bytes += size;
        if (this._bytes > this._stats.bytesPeak) {
            this._stats.bytesPeak = this._bytes;
        }
        this._shrink();

        return this;
    }

    /**
     * Determine whether the value attached to `key` is present
     *
     * @param {String} key the key to be looked-up
     * @returns {Boolean} whether the cache has this value
     */
    has(key) {
        return this.data.has(key);
    }

    /**
     * List all keys in the cache (oldest first).
     *
     * @returns {Array<string>} an array of keys in this cache.
     */
    keys() {
        return Array.from(this.data.keys());
    }

    /**
     * Get the value attached to a specific key and remove data from cache.
     * If the key is not found, returns `null`
     *
     * @param {string} key the key to look up
     * @returns {*} the data, or null if it isn't found
     */
    getAndRemove(key) {
        if (!this.data.has(key)) { return null; }

        const data = this.data.get(key);
        this._bytes -= this._sizeOf(data);
        this.data.delete(key);
        if (this.onRemove) {
            this.onRemove(data);
        }

        return data;
    }

    /**
     * Get the value attached to a specific key without removing data
     * from the cache. Refreshes the LRU position (touch) so hot entries
     * are no longer evicted as "oldest".
     * If the key is not found, returns `null`
     *
     * @param {string} key the key to look up
     * @returns {*} the data, or null if it isn't found
     */
    get(key) {
        this._stats.gets++;
        if (!this.data.has(key)) {
            this._stats.misses++;
            return null;
        }

        this._stats.hits++;
        const data = this.data.get(key);
        // LRU touch：Map 的迭代顺序即插入顺序，delete + set 移到最新位（O(1)）
        this.data.delete(key);
        this.data.set(key, data);
        return data;
    }

    /**
     * Remove a key/value combination from the cache.
     *
     * @param {string} key the key for the pair to delete
     * @returns {LRUCache} this cache
     */
    remove(key) {
        if (!this.data.has(key)) { return this; }

        this._stats.removes++;
        this._bytes -= this._sizeOf(this.data.get(key));
        this.data.delete(key);

        return this;
    }

    /**
     * Change the max size of the cache.
     *
     * @param {number} max the max size of the cache
     * @returns {LRUCache} this cache
     */
    setMaxSize(max) {
        this.max = max;
        this._shrink();

        return this;
    }

    /**
     * Change the byte budget of the cache (0 = disabled), shrinking
     * immediately if current usage exceeds the new budget.
     *
     * @param {number} maxBytes byte budget
     * @returns {LRUCache} this cache
     */
    setMaxBytes(maxBytes) {
        this.maxBytes = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : 0;
        if (this.maxBytes > 0) {
            this._shrink();
        }

        return this;
    }

    _shrink() {
        while (this.data.size > 0) {
            const overCount = this.data.size > this.max;
            const overBytes = this.maxBytes > 0 && this._bytes > this.maxBytes;
            if (!overCount && !overBytes) {
                break;
            }
            const eldest = this.data.keys().next().value;
            if (eldest === undefined || !this.getAndRemove(eldest)) {
                break;
            }
            this._stats.evicts++;
        }
    }

    _sizeOf(data) {
        if (!data) {
            return 0;
        }
        // worker 瓦片缓存条目形如 { err, data: ArrayBuffer, cacheIndex }
        const inner = data.data !== undefined && data.data !== null ? data.data : data;
        if (inner && typeof inner.byteLength === 'number') {
            return inner.byteLength;
        }
        return 0;
    }
}

export default LRUCache;
