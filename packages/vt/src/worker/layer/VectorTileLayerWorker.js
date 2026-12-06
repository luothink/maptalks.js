import LayerWorker from "./BaseLayerWorker";
import pbf from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import Ajax from "../util/Ajax";
import { isNil, hasOwn, isString } from "../../common/Util";
import { PROP_OMBB } from "../../common/Constant";
import { projectOMBB } from "../builder/Ombb.js";
import {
    calArrayBufferSize,
    isNumber,
    arraybufferIsGZip,
    decompressGzipWithBlob
} from "../util/index";

const ALTITUDE_ERRORS = {
    MISSING_ALTITUDE_ELEMENT: 2
};

const textDecode = new TextDecoder("utf-8");
const DEFAULT_LOAD_TILE_CACHE_MAX_SIZE = 2;

function getLoadTileCacheMaxSize(context) {
    const { loadTileCachMaxSize } = context;
    if (isNumber(loadTileCachMaxSize) && loadTileCachMaxSize > 0) {
        return loadTileCachMaxSize;
    }
    return DEFAULT_LOAD_TILE_CACHE_MAX_SIZE;
}

function shouldCacheTile(arrayBuffer, context, url) {
    if (!arrayBuffer) {
        return false;
    }
    const { loadTileCacheLog } = context;
    const maxSize = getLoadTileCacheMaxSize(context);
    const bufferSize = calArrayBufferSize(arrayBuffer);
    // worker cache 默认只保留较小的 tile 原始数据。
    // 对大 buffer 而言，缓存命中带来的收益往往小于长期驻留的内存成本，
    // 尤其在持续平移/缩放场景下更容易把 worker 推向高内存稳定态。
    if (bufferSize > maxSize) {
        if (loadTileCacheLog) {
            console.warn(
                `url:${url},loadTileCachMaxSize exceeded: ${bufferSize} > ${maxSize},the tile will not be cached.`
            );
        }
        return false;
    }
    return true;
}

export default class VectorTileLayerWorker extends LayerWorker {
    constructor(id, options, uploader, cache, loadings, callback) {
        super(id, options, uploader, cache, loadings);
        options = options || {};
        // 【§22 URL-MVT】本图层写入过缓存的 url 集合：TILE_CACHE 是按
        // urlTemplate 共享的全局缓存，expireTileCache 必须只清理本图层
        // 的过期条目，不能按 cacheIndex 全表扫描（会误删其它图层的有效条目）。
        this._cachedUrls = new Set();
        callback();
    }

    clearData() {
        this._abortRequests();
    }

    /**
     * 【§22 URL-MVT】按本图层写入过的 url 集合清理 cacheIndex 不匹配的
     * 过期条目（forceReload 后旧版本条目永不再命中，主动清理释放字节预算；
     * 惰性清理见 getTileFeatures 命中分支）。仅清理 _cachedUrls 内的条目，
     * 不影响共享 TILE_CACHE 中其它图层的条目。
     * @param {number} cacheIndex - 当前图层的缓存版本号
     * @param {Function} cb
     */
    expireTileCache(cacheIndex, cb) {
        const cache = this._cache;
        if (cache && typeof cacheIndex === 'number' && this._cachedUrls && this._cachedUrls.size) {
            for (const url of Array.from(this._cachedUrls)) {
                if (!cache.has(url)) {
                    this._cachedUrls.delete(url);
                    continue;
                }
                const entry = cache.get(url);
                if (entry && entry.cacheIndex !== cacheIndex) {
                    cache.remove(url);
                    this._cachedUrls.delete(url);
                }
            }
        }
        if (cb) {
            cb(null);
        }
    }

    /**
     * Load a tile, paint and return gl directives
     * @param {Object} tileInfo  - tileInfo, url, xyz, res, extent, etc
     * @param {Function} cb      - callback function when finished
     */
    getTileFeatures(context, cb) {
        const url = context.tileInfo.url;
        const fetchOptions = context.fetchOptions || {};
        const { altitudePropertyName, disableAltitudeWarning } = context;

        const doReadTile = (err, data) => {
            this._getStyleByCounter(context.styleCounter).then(
                (compiledStyle) => {
                    const layerFilter = this._getLayerFilter(
                        context.styleCounter,
                        compiledStyle.style
                    );
                    this._readTile(
                        url,
                        altitudePropertyName,
                        disableAltitudeWarning,
                        err,
                        data,
                        cb,
                        layerFilter
                    );
                }
            );
        };

        const cached = this._cache.get(url);
        if (cached && cached.cacheIndex === context.workerCacheIndex) {
            const { err, data } = cached;
            // setTimeout是因为该方法需要返回对象，否则BaseLayerWorker中的this.requests没有缓存，导致BaseLayerWorker不执行回调逻辑
            return setTimeout(() => {
                doReadTile(err, data);
            }, 1);
        }
        if (cached && cached.cacheIndex !== context.workerCacheIndex) {
            // 【性能优化·第十轮】版本过期条目清理：workerCacheIndex 只增不减
            // （forceReload 递增），旧版本条目永远无法再命中，却一直占用
            // 缓存条目/字节预算，把热数据挤出。命中失败即删，释放资源。
            this._cache.remove(url);
        }
        //data from laodTileArray for custom
        const { tileArrayBuffer } = context;
        if (tileArrayBuffer) {
            return setTimeout(() => {
                doReadTile(null, tileArrayBuffer);
            }, 1);
        }
        fetchOptions.referrer = context.referrer;
        fetchOptions.errorLog = context.loadTileErrorLog;
        return Ajax.getArrayBuffer(url, fetchOptions, (err, response) => {
            if (!this._cache) {
                // removed
                return;
            }
            let arrayBuffer,
                hasData = false;

            const readTile = () => {
                doReadTile(err, arrayBuffer);
            };

            if (err) {
                if (!err.loading) {
                    this._cache.add(url, {
                        err,
                        data: response && response.data,
                        cacheIndex: context.workerCacheIndex
                    });
                    this._cachedUrls.add(url);
                }
            } else if (response && response.data) {
                hasData = true;
                arrayBuffer = response.data;
                const isGZip = arraybufferIsGZip(arrayBuffer);

                const resolveTile = () => {
                    if (shouldCacheTile(arrayBuffer, context, url)) {
                        this._cache.add(url, {
                            err: null,
                            data: arrayBuffer,
                            cacheIndex: context.workerCacheIndex
                        });
                        this._cachedUrls.add(url);
                    }
                    readTile();
                };

                if (isGZip) {
                    decompressGzipWithBlob(arrayBuffer, (buffer) => {
                        if (buffer) {
                            arrayBuffer = buffer;
                        }
                        resolveTile();
                    });
                } else {
                    resolveTile();
                }
            }
            if (!hasData) {
                readTile();
            }
        });
    }

    _readTile(
        url,
        altitudePropertyName,
        disableAltitudeWarning,
        err,
        data,
        cb,
        layerFilter
    ) {
        if (err) {
            cb(err);
            return;
        }
        let tile;
        try {
            tile = new VectorTile(new pbf(data));
        } catch (err) {
            const content = textDecode.decode(data);
            err.message += "\n" + url + "\n" + content;
            cb(err.message, [], []);
            return;
        }
        const features = [];
        if (!tile.layers) {
            cb(null, features, []);
            return;
        }
        const layers = {};
        let feature;
        for (const layer in tile.layers) {
            if (layerFilter) {
                if (layerFilter.indexOf(layer) < 0) {
                    continue;
                }
            }
            if (hasOwn(tile.layers, layer)) {
                layers[layer] = {
                    types: {}
                };
                const types = layers[layer].types;
                for (let i = 0, l = tile.layers[layer].length; i < l; i++) {
                    try {
                        feature = tile.layers[layer].feature(i);
                        types[feature.type] = 1;
                        // feature.properties['$layer'] = layer;
                        // feature.properties['$type'] = feature.type;
                        const f = feature;
                        const fea = {
                            type: f.type,
                            layer: layer,
                            properties: f.properties,
                            extent: f.extent
                        };
                        Object.defineProperty(fea, "geometry", {
                            get: function () {
                                if (!this._geometry) {
                                    this._geometry = f.loadGeometry();
                                }
                                return this._geometry;
                            },
                            configurable: true,
                            enumerable: true
                        });
                        if (feature.id !== undefined) {
                            fea.id = feature.id;
                        }
                        let ombb = fea.properties[PROP_OMBB];
                        if (ombb) {
                            delete fea.properties[PROP_OMBB];
                            Object.defineProperty(fea.properties, PROP_OMBB, {
                                get: function () {
                                    if (!this._ombb_projected) {
                                        const parsed = isString(ombb)
                                            ? JSON.parse(ombb)
                                            : ombb;
                                        this._ombb_projected = projectOMBB(
                                            parsed,
                                            "EPSG:3857"
                                        );
                                    }
                                    return this._ombb_projected;
                                },
                                enumerable: false,
                                configurable: true
                            });
                        }
                        const altitudeBase64 =
                            altitudePropertyName &&
                            fea.properties[altitudePropertyName];
                        if (altitudeBase64) {
                            const altitudes = decodeAltitude(altitudeBase64);
                            const errors = [];
                            fillAltitude(fea.geometry, altitudes, errors);
                            if (errors.length && !disableAltitudeWarning) {
                                console.warn(
                                    "feature.geometry is not consistent with altitude values:"
                                );
                                console.warn(JSON.stringify(fea, null, 2));
                            }
                        }
                        features.push(fea);
                    } catch (err) {
                        console.warn("error when load vt geometry:", err);
                    }
                }
            }
        }

        for (const p in layers) {
            layers[p].types = Object.keys(layers[p].types).map((t) => +t);
        }

        cb(null, features, layers, { byteLength: data.byteLength });
    }

    abortTile(url, cb) {
        const xhr = this.requests[url];
        delete this.requests[url];
        //需要先从requests中删除url，再abort，触发cancel逻辑, 否则会被当成xhr的error处理掉
        if (xhr && xhr.abort) {
            xhr.abort();
        }
        this._cancelLoadings(url);
        cb();
    }

    onRemove() {
        super.onRemove();
        this._abortRequests();
    }

    _abortRequests() {
        for (const url in this.requests) {
            const xhr = this.requests[url];
            if (xhr && xhr.abort) {
                xhr.abort();
            }
        }
        this.requests = {};
    }
}

function decodeAltitude(base64) {
    const decoded = atob(base64);
    const arr = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
        arr[i] = decoded.charCodeAt(i);
    }
    return new Float32Array(arr.buffer);
}

function fillAltitude(geometry, altitudes, errors, iterator) {
    if (!iterator) {
        iterator = { index: 0 };
    }
    for (let i = 0; i < geometry.length; i++) {
        if (Array.isArray(geometry[i])) {
            fillAltitude(geometry[i], altitudes, errors, iterator);
        } else {
            const index = iterator.index;
            if (isNil(altitudes[index])) {
                errors.push(ALTITUDE_ERRORS["MISSING_ALTITUDE_ELEMENT"]);
            } else {
                // meter to centimeter, reason refers to convert.js
                geometry[i].z = altitudes[index] * 100;
            }
            iterator.index++;
        }
    }
}
