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
        const length = this.workers.length;
        const s = (x + y) % length;
        const buffers = [];
        const tileArrayBuffer = params.tileArrayBuffer;
        if (tileArrayBuffer && tileArrayBuffer instanceof ArrayBuffer) {
            buffers.push(tileArrayBuffer);
        }
        const workerId = this._dedicatedVTWorkers[layerId] === undefined ? this.workers[s].id : this._dedicatedVTWorkers[layerId];
        this.send(data, buffers, (err, resData) => {
            if (resData) {
                resData.workerId = workerId;
            }
            cb(err, resData);
        }, workerId);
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
