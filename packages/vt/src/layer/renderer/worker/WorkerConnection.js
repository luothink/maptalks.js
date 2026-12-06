import * as maptalks from 'maptalks';
import { extend, uid, toJSON } from '../../../common/Util';
import IconRequestor from '../../../common/IconRequestor';
import { getVectorPacker } from '../../../packer/inject';

const { GlyphRequestor } = getVectorPacker();

// GeoJSONVectorLayer caches data in memory, should use a dedicated worker.
const dedicatedLayers = ['GeoJSONVectorTileLayer'];

export default class WorkerConnection extends maptalks.worker.Actor {

    constructor(workerKey, layer) {
        super(workerKey);
        const mapId = layer.getMap().id;
        this._layer = layer;
        this._mapId = mapId;
        this._workerLayerId = 'vt_' + uid();
        const type = layer.getJSONType();
        this._isDedicated = dedicatedLayers.indexOf(type) >= 0;
        this._dedicatedVTWorkers = {};
        // 【VT-P1】least-loaded overflow routing 的在途 loadTile 计数
        this._inflightLoads = new Map();
        this._iconRequestor = new IconRequestor({
            iconErrorUrl: layer.options['iconErrorUrl'],
            maxSize: layer.options['maxIconSize'],
            urlModifier: (url) => {
                const modifier = layer.getURLModifier();
                return modifier && modifier(url) || url;
            }
        });
        const useCharBackBuffer = !layer.getRenderer().isEnableWorkAround('win-intel-gpu-crash');
          // Get sdfURL from layer options first, then from renderPlugin if not found
        const sdfURL = layer.options.sdfURL ;
        this._glyphRequestor = new GlyphRequestor(fn => {
            layer.getMap().getRenderer().callInNextFrame(fn);
        }, layer.options['glyphSdfLimitPerFrame'], useCharBackBuffer,sdfURL);
    }

    initialize(cb) {
        cb(null);
    }

    addLayer(cb) {
        const layer = this._layer;
        const workerOptions = layer.getWorkerOptions() || {};
        // 内联 GeoJSON 大数据时，跳过对 data 的 JSON 深拷贝。
        // 180MB 级数据 JSON.stringify + parse 会阻塞主线程数秒并产生双倍内存峰值；
        // data 直接以引用挂回 options，由 postMessage 的 structured clone 一次性拷贝到 Worker。
        // 其余 options 仍做 JSON 深拷贝，用于剥离函数/循环引用，保持与旧行为一致。
        const raw = workerOptions.data;
        const inlineData = raw && typeof raw !== 'string' && !raw.url;
        let options;
        if (inlineData) {
            options = JSON.parse(JSON.stringify(extend({}, workerOptions, { data: null })));
            options.data = raw;
        } else {
            options = JSON.parse(JSON.stringify(workerOptions));
        }
        const layerId = this._workerLayerId, type = layer.getJSONType();
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'addLayer',
            params: {
                type: type,
                options: options
            }
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] === undefined) {
                this._dedicatedVTWorkers[layerId] = this.getDedicatedWorker();
            }
            this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
        } else {
            this.broadcast(data, null, cb);
        }
    }

    abortTile(url, cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'abortTile',
            params: {
                url
            }
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] === undefined) {
                this._dedicatedVTWorkers[layerId] = this.getDedicatedWorker();
            }
            this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
        } else {
            this.broadcast(data, null, cb);
        }
    }

    removeLayer(cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'removeLayer'
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] !== undefined) {
                this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
            }
            delete this._dedicatedVTWorkers[layerId];
        } else {
            this.broadcast(data, null, cb);
        }
    }

    updateOptions(options, cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'updateOptions',
            params: JSON.parse(JSON.stringify(options))
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] !== undefined) {
                this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
            }
        } else {
            this.broadcast(data, null, cb);
        }
    }

    //send(layerId, command, data, buffers, callback, workerId)
    loadTile(context, cb) {
        const params = extend({}, context);
        params.tileInfo = toJSON(context.tileInfo);
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'loadTile',
            params
        };
        const { x, y } = context.tileInfo;
        const buffers = [];
        const tileArrayBuffer = params.tileArrayBuffer;
        if (tileArrayBuffer && tileArrayBuffer instanceof ArrayBuffer) {
            buffers.push(tileArrayBuffer);
        }
        const workerId = this._selectLoadTileWorker(x, y, layerId);
        if (!this._inflightLoads) {
            this._inflightLoads = new Map();
        }
        this._inflightLoads.set(workerId, (this._inflightLoads.get(workerId) || 0) + 1);
        this.send(data, buffers, (err, resData) => {
            this._inflightLoads.set(workerId, Math.max(0, (this._inflightLoads.get(workerId) || 1) - 1));
            if (resData) {
                resData.workerId = workerId;
            }
            cb(err, resData);
        }, workerId);
    }

    /**
     * 【VT-P1】瓦片加载 worker 路由：最少负载溢出。
     * 旧行为固定 (x+y)%N：缩放一批 4-8 片常有两片撞到同一 worker，
     * 重瓦片（2-3MB MVT，单片 parse+pack 1-3s）在同 worker 内串行排队，
     * 第二片的 onReceiveMVTData 比 第一片晚 1-3s，直接拉长父级简化图形的
     * 上屏暂留时间。这里改为：同 url 恒定首选 worker（保持 TILE_CACHE
     * 字节缓存与 _propertyStores 的局部性）；仅当首选 worker 已有在途
     * loadTile 且存在空闲 worker 时溢出到空闲 worker。溢出仅影响本次
     * 请求的路由，不改变缓存归属语义：
     * - TILE_CACHE 是各 worker 独立实例，溢出 worker 解析后把字节写入
     *   自己的缓存，首选 worker 缓存缺失时会重新 fetch 字节（网络层
     *   HTTP 缓存可命中），不会出现脏读；
     * - abortTile 沿用 broadcast 全员清理，与路由无关；
     * - features:'id' 的 _propertyStores 查询走 getFeatureProperties 的
     *   (x+y)%N 哈希，溢出路径解析的瓦片其 store 落在溢出 worker，
     *   查询可能 miss（返回空属性）。本平台三层 gw 均 features:false，
     *   不受影响；features:'id' 图层可通过 GlobalConfig.vtLoadOverflowRouting=false 回退。
     * @param {number} x tile x
     * @param {number} y tile y
     * @param {string} layerId worker layer id
     * @returns {number} worker id
     */
    _selectLoadTileWorker(x, y, layerId) {
        const dedicated = this._dedicatedVTWorkers[layerId];
        if (dedicated !== undefined) {
            return dedicated;
        }
        const length = this.workers.length;
        if (length <= 1 || maptalks.GlobalConfig.vtLoadOverflowRouting === false) {
            return this.workers[(x + y) % length].id;
        }
        const primary = this.workers[(x + y) % length];
        if (!this._inflightLoads) {
            this._inflightLoads = new Map();
        }
        const primaryLoad = this._inflightLoads.get(primary.id) || 0;
        if (primaryLoad === 0) {
            return primary.id;
        }
        // find an idle worker (0 in-flight), preferring deterministic order
        for (let i = 0; i < length; i++) {
            const w = this.workers[i];
            if ((this._inflightLoads.get(w.id) || 0) === 0) {
                return w.id;
            }
        }
        // all busy: fall back to primary (queueing matches old behavior)
        return primary.id;
    }

    returnBuffers(buffers, workerId) {
        const data = {
            command: 'returnBuffers',
            params: {
                buffers
            }
        };
        const layerId = this._workerLayerId;
        const targetWorkerId = (workerId !== undefined) ? workerId : this._dedicatedVTWorkers[layerId];
        if (targetWorkerId !== undefined) {
            this.send(data, buffers, null, targetWorkerId);
        }
    }

    remove() {
        super.remove();
        this._dedicatedVTWorkers = {};
        this._inflightLoads = new Map();
    }

    fetchIconGlyphs({ icons, glyphs }, cb) {
        //error, data, buffers
        this._glyphRequestor.getGlyphs(glyphs, (err, glyphData) => {
            if (err) {
                throw err;
            }
            const dataBuffers = glyphData.buffers || [];
            this._iconRequestor.getIcons(icons, (err, data) => {
                if (err) {
                    throw err;
                }
                if (data.buffers && data.buffers.length) {
                    dataBuffers.push(...data.buffers);
                }
                cb(null, { icons: data.icons, glyphs: glyphData.glyphs }, dataBuffers);
            });
        });

        //error, data, buffers

    }

    getStyleByCounter({ styleCounter }, cb) {
        const styles = this._layer.getRenderer().getStyleByCounter(styleCounter);
        cb(null, styles);
    }

    setData(geojson, cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'setData',
            params: {
                data: geojson
            }
        };
        this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
    }

    clearData(cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'clearData'
        };
        this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
    }

    /**
     * 【§22 URL-MVT】通知各 worker 清理本图层 forceReload 后的过期缓存条目。
     * 图层在每个 worker 都有实例（非 dedicated 通过 broadcast 下发），
     * 各 worker 按自己的 _cachedUrls 精确清理。
     * @param {number} cacheIndex - 当前图层缓存版本号
     * @param {Function} cb - broadcast 聚合回调（results 为每个 worker 的结果）
     */
    expireTileCache(cacheIndex, cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'expireTileCache',
            params: {
                cacheIndex
            }
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] !== undefined) {
                this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
            }
        } else {
            this.broadcast(data, null, cb);
        }
    }

    /**
     * 【§22 URL-MVT 量化】收集各 worker 的瓦片字节缓存统计。
     * @param {Function} cb - (err, statsPerWorker[])，元素为 LRUCache.getStats() 快照
     */
    getTileCacheStats(cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'getTileCacheStats'
        };
        if (this._isDedicated) {
            if (this._dedicatedVTWorkers[layerId] !== undefined) {
                this.send(data, null, cb, this._dedicatedVTWorkers[layerId]);
            } else if (cb) {
                cb(null, []);
            }
        } else {
            this.broadcast(data, null, cb);
        }
    }

    /**
     * Lazily fetch feature properties for features:'id' mode.
     * Must use the same worker as loadTile to find the stored properties.
     * @param {string} tileKey - the tile key used by the worker's property store
     * @param {string[]} featureIds - array of feature IDs to look up
     * @param {number} workerX - tile x coordinate (for worker selection hash)
     * @param {number} workerY - tile y coordinate (for worker selection hash)
     * @param {Function} cb - (err, propsById)
     */
    getFeatureProperties(tileKey, featureIds, workerX, workerY, cb) {
        const layerId = this._workerLayerId;
        const data = {
            mapId: this._mapId,
            layerId,
            command: 'getFeatureProperties',
            params: {
                tileKey,
                featureIds
            }
        };
        const dedicatedWorkerId = this._dedicatedVTWorkers[layerId];
        if (this._isDedicated && dedicatedWorkerId !== undefined) {
            this.send(data, null, cb, dedicatedWorkerId);
        } else {
            // Must use the same scheduling hash as loadTile: (x + y) % length.
            const s = (workerX + workerY) % this.workers.length;
            this.send(data, null, cb, this.workers[s].id);
        }
    }

    _getTileKey(tileInfo) {
        return tileInfo.id;
    }
}
