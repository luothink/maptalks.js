import GeoJSONLayerWorker from './layer/GeojsonLayerWorker';
import VectorTileLayerWorker from './layer/VectorTileLayerWorker';
import { getVectorPacker } from '../packer/inject';

const { LRUCache } = getVectorPacker();


let callbackId = 0;

//global level 1 cache for layers sharing the same urlTemplate
// 【性能优化·第十轮】worker 原始字节缓存从"128 条目数上限（最坏 128×2MB=256MB，
// get 不刷新位次、版本过期条目永占槽）"升级为"LRU 触达 + 字节预算有界缓存"：
// 默认条目上限 256、字节预算 64MB（可被图层选项 workerTileCacheMaxMB 覆盖，
// 0 = 关闭字节预算），与主线程 LRUCache source cache 的预算语义对齐。
const DEFAULT_TILE_CACHE_MAX_ENTRIES = 256;
const DEFAULT_TILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const TILE_CACHE = new LRUCache(DEFAULT_TILE_CACHE_MAX_ENTRIES, null, DEFAULT_TILE_CACHE_MAX_BYTES);

export default class Dispatcher {

    constructor(workerId) {
        this._layers = {};
        this._callbacks = {};
        this.workerId = workerId;
    }

    /**
     * Add a layer, create a layer worker
     * @param {String} mapId    - map id
     * @param {String} layerId  - layer id
     * @param {String} type     - layer type, geojson or server
     * @param {Object} options  - layer initialization options
     * @param {Function} callback - callback function
     */
    addLayer({ actorId, mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            return;
        }
        const key = this._genKey(mapId, layerId);
        const type = params.type;
        const options = params.options;
        // 字节预算可按图层覆盖（worker 内无法读取主线程运行时修改的
        // GlobalConfig，图层选项随 addLayer 参数下发）。0 = 关闭字节预算。
        const maxMB = options && typeof options.workerTileCacheMaxMB === 'number'
            ? options.workerTileCacheMaxMB
            : null;
        if (maxMB !== null) {
            TILE_CACHE.setMaxBytes(maxMB > 0 ? maxMB * 1048576 : 0);
        }
        const uploader = this.send.bind(this, actorId);
        if (type === 'GeoJSONVectorTileLayer') {
            this._layers[key] = new GeoJSONLayerWorker(layerId, options, uploader, TILE_CACHE, {}, callback);
        } else {
            this._layers[key] = new VectorTileLayerWorker(layerId, options, uploader, TILE_CACHE, {}, callback);
        }
    }

    /**
     * Remove a layer
     * @param {String} mapId    - map id
     * @param {String} layerId  - layer id
     * @param {Function} callback - callback function
     */
    removeLayer({ mapId, layerId }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        const key = this._genKey(mapId, layerId);
        delete this._layers[key];
        if (layer && layer.onRemove) {
            // 【修复】BaseLayerWorker.onRemove 历史上签名无参数、从不回调，
            // 导致主线程 WorkerConnection.removeLayer(cb) 的回调永不触发
            // （图层移除流程挂起 / WorkerConnection 无法完成清理）。
            // done() 保证回调恰好执行一次：子类若异步回调则去重，
            // 否则同步完成（严格优于旧的"永不回调"）。
            let called = false;
            const done = () => {
                if (called) {
                    return;
                }
                called = true;
                if (callback) {
                    callback();
                }
            };
            layer.onRemove(done);
            done();
        } else if (callback) {
            callback();
        }
    }

    /**
     * Load a tile, return webgl directives
     * @param {String} mapId    - map id
     * @param {String} layerId  - layer id
     * @param {Object} params   - params
     * @param {Function} callback - callback function
     */
    loadTile({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.loadTile(params, callback);
        }
    }

    abortTile({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer && layer.abortTile) {
            layer.abortTile(params.url, callback);
        }
    }

    /**
     * Remove a tile from the worker
     * @param {String} mapId    - map id
     * @param {String} layerId  - layer id
     * @param {Object} params   - params
     * @param {Function} callback - callback function
     */
    removeTile({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.removeTile(params, callback);
        }
    }

    updateOptions({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.updateOptions(params, callback);
            // 【§22 修复】workerTileCacheMaxMB 变更随 updateOptions 下发：
            // 原实现只在 addLayer 读取一次，运行时调整字节预算不生效（断链）。
            if (params && typeof params.workerTileCacheMaxMB === 'number') {
                const maxMB = params.workerTileCacheMaxMB;
                TILE_CACHE.setMaxBytes(maxMB > 0 ? maxMB * 1048576 : 0);
            }
        }
    }

    /**
     * 【§22 URL-MVT 量化】返回本 worker 的瓦片字节缓存统计快照。
     * 主线程通过 WorkerConnection.getTileCacheStats（broadcast）聚合各 worker。
     */
    getTileCacheStats(params, callback) {
        if (callback) {
            callback(null, TILE_CACHE.getStats());
        }
    }

    /**
     * 【§22 URL-MVT】forceReload 递增 workerCacheIndex 后，旧版本条目永不再
     * 命中却占着字节预算直到被 LRU 挤出。图层 worker 按自己写入过的 url
     * 集合（_cachedUrls）精确清理本图层的过期条目，不影响共享缓存中
     * 其它图层（不同 urlTemplate）的条目。
     */
    expireTileCache({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer && layer.expireTileCache) {
            layer.expireTileCache(params && params.cacheIndex, callback);
        } else if (callback) {
            callback(null);
        }
    }

    setData({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.setData(params.data, callback);
            // this._resetCache();
        }
    }

    clearData({ mapId, layerId },callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.clearData(callback);
            this._resetCache();
        }
    }

    // Lazy property fetch for features:'id' mode.
    // The worker stores property snapshots and sends them back on demand.
    getFeatureProperties({ mapId, layerId, params }, callback) {
        const layer = this._getLayerById(mapId, layerId);
        if (layer) {
            layer.getFeatureProperties(params, callback);
        } else {
            callback(null, {});
        }
    }

    /**
     * Receive response from main thread and call callback
     * @param {Object} data
     */
    receive(data) {
        const id = data.callback;
        const callback = this._callbacks[id];
        delete this._callbacks[id];
        if (callback && data.error) {
            callback(new Error(data.error));
        } else if (callback) {
            callback(null, data.data);
        }
    }

    /**
     * Send a request to main thread
     * @param {String} actorId - actor's id
     * @param {String} command - actor's method name to call
     * @param {Object} params - parameters
     * @param {ArrayBuffer[]} buffers - transferable buffers
     * @param {Function} callback - callback of main thread's reponse
     */
    send(actorId, command, params, buffers, callback) {
        const id = callback ? `${actorId}-${callbackId++}` : null;
        if (callback) this._callbacks[id] = callback;
        postMessage({
            type: '<request>',
            workerId: this.workerId,
            actorId,
            command,
            params,
            callback: String(id)
        }, buffers || []);
    }

    returnBuffers({ params }) {
        if (params && params.buffers) {
            const ArrayBufferPool = getVectorPacker().ArrayBufferPool;
            if (ArrayBufferPool) {
                params.buffers.forEach(buffer => {
                    ArrayBufferPool.return(buffer);
                });
            }
        }
    }

    _genKey(mapId, layerId) {
        return `${mapId}-${layerId}`;
    }

    _getLayerById(mapId, layerId) {
        const key = this._genKey(mapId, layerId);
        return this._layers[key];
    }

    _resetCache() {
        // const keys = Object.keys(TILE_LOADINGS);
        // for (let i = 0; i < keys.length; i++) {
        //     delete TILE_LOADINGS[keys[i]];
        // }
        TILE_CACHE.reset();
        const ArrayBufferPool = getVectorPacker().ArrayBufferPool;
        if (ArrayBufferPool && ArrayBufferPool.clear) {
            ArrayBufferPool.clear();
        }
    }
}
