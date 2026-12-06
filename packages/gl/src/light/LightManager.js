import createREGL from '@maptalks/regl';
import * as reshader from '../reshader';
import { worker, Util, GlobalConfig } from 'maptalks';

let actor;
function getWorkerActor() {
    if (!actor) {
        actor = new worker.Actor('maplight');
    }
    return actor;
}

//cal projectEnvironmentMapCPU by worker
function projectEnvironmentMapCPU(params, callback) {
    const { cubePixels, width, height } = params;
    const buffers = cubePixels.map(face => {
        return face.buffer;
    });
    getWorkerActor().send({
        cubePixels: buffers,
        width,
        height,
    }, buffers, (err, data) => {
        if (err) {
            console.error(err);
            return;
        }
        callback(data.shList);
    })

}

const PREFILTER_CUBE_SIZE = 512;

class LightManager {

    constructor(map) {
        this._map = map;
        this._loader = new reshader.ResourceLoader();
        this.updateTime = Util.now();
    }

    getDirectionalLight() {
        return this._config && this._config.directional || {};
    }

    getAmbientLight() {
        return this._config && this._config.ambient || {};
    }

    getAmbientResource() {
        return this._iblMaps;
    }

    setConfig(config) {
        const oldConfig = this._config;
        this._urlModifier = config.urlModifier;
        this._config = JSON.parse(JSON.stringify(config));
        let ambientUpdate = false;
        if (!config || !config.ambient || !config.ambient.resource) {
            this._disposeCubeLight();
            ambientUpdate = oldConfig && oldConfig.ambient && oldConfig.ambient.resource;
        } else if (!oldConfig || !oldConfig.ambient || !ambientEqual(oldConfig.ambient, config.ambient)) {
            this._initAmbientResources();
            return;
        } else if (this._iblMaps) {
            const oldResource = oldConfig.ambient && oldConfig.ambient.resource;
            const resource = config.ambient.resource;
            if (resource && resource.prefilterCubeSize !== oldResource && oldResource.prefilterCubeSize) {
                this._onHDRLoaded();
            }
            ambientUpdate = true;
            if (config.ambient.resource.sh) {
                this._iblMaps.sh = config.ambient.resource.sh;
            }
        }
        this._map.fire('updatelights', { ambientUpdate });
    }

    _tryToGetREGLContext(map) {
        const layers = map.getLayers();
        for (let i = 0; i < layers.length; i++) {
            const renderer = layers[i] && layers[i].getRenderer();
            if (!renderer) {
                continue;
            }
            if (renderer.regl) {
                return renderer.regl;
            }
        }
        const canvas = document.createElement('canvas');
        const regl = createREGL({
            canvas,
            attributes: {
                depth: false,
                stencil: false,
                alpha: false
            },
            optionalExtensions: [
                'OES_standard_derivatives',
                'OES_texture_half_float',
                'OES_texture_half_float_linear',
                'OES_texture_float',
                'OES_texture_float_linear',
            ]
        });
        regl._temp = true;
        return regl;
    }

    _initAmbientResources() {
        const resource = this._config.ambient.resource;
        const url = resource && resource.url;
        if (!url) {
            return;
        }
        const images = [];
        let count = 0;
        let currentCount = 0;
        const onload = () => {
            currentCount++;
            if (currentCount >= count) {
                this._onSkyboxLoaded(images);
            }
        }
        const onerror = function () {
            throw new Error(`skybox image with url(${this.src}) failed to load, please check the image's url.`);
        }
        const urlModifier = this._urlModifier;
        if (url.top || url.nx) {
            // ambient with 6 images
            const { front, back, right, left, top, bottom } = url;
            const { nx, ny, px, py, nz, pz } = url;
            let envUrls;
            if (front) {
                envUrls = [left, right, back, front, top, bottom];
            } else {
                envUrls = [nx, px, nz, pz, py, ny];
            }
            count = envUrls.length;
            const crossOrigin = resource.crossOrigin;
            for (let i = 0; i < count; i++) {
                const img = new Image();
                img.onload = onload;
                img.onerror = onerror;
                if (!Util.isNil(crossOrigin)) {
                    img.crossOrigin = crossOrigin;
                }
                img.src = urlModifier && urlModifier(envUrls[i]) || envUrls[i];
                images[i] = img;
            }
        } else {
            const props = {
                url: resource.url,
                arrayBuffer: true,
                hdr: true,
                // type: 'uint8',
                // format: 'rgba',
                flipY: true
            };
            this._loader.setURLModifier(urlModifier);
            this._hdr = new reshader.Texture2D(
                props,
                this._loader
            );
            this._hdr.once('complete', () => {
                this._onHDRLoaded();
            });
            this._hdr.once('error', () => {
                this._onHDRError();
            });
        }
    }

    dispose() {
        this._disposeCubeLight();
    }

    _onHDRLoaded() {
        if (this._hdr) {
            this._deferIBL(() => {
                this._createIBLMaps(this._hdr).then(maps => {
                    this._iblMaps = maps;
                    this._map.fire('updatelights', { 'ambientUpdate': true });
                    if (this.getAmbientLight().debug) {
                        console.log(`ambientLight hdr loadend`);
                    }
                })
            });
        }
    }

    _onHDRError() {
        this._map.fire('hdrerror');
    }

    _onSkyboxLoaded(images) {
        this._deferIBL(() => {
            this._createIBLMaps(images).then(maps => {
                this._iblMaps = maps;
                this._map.fire('updatelights', { 'ambientUpdate': true });
                if (this.getAmbientLight().debug) {
                    console.log(`ambientLight skybox loadend`);
                }
            })
        });
    }

    /**
     * 【§31 首屏】IBL 预滤波延后：天空盒/HDR 图片就绪后不立即执行
     * createIBLMaps（prefilter 9 级 mipmap×6 面 readPixels + SH 球谐积分，
     * 同步阻塞主线程 3-4s——headless SwiftShader 下把 VT 首批瓦片的派发压到
     * 6s 之后，真机上也与瓦片解析抢主线程）。改为 setTimeout 延后
     * GlobalConfig.iblDeferMs（默认 3500ms）执行：此时首批瓦片请求已发往
     * worker，IBL 的重计算与瓦片网络传输/worker 解析并行，不再挡首帧。
     * 延迟窗口内 getAmbientResource() 为空，各 painter 已有空值兜底
     * （PBR 材质用无环境反射的默认光照，天空背景由 skybox 纹理单独绘制）。
     * ===0 / ===false 回退立即执行旧行为。
     */
    _deferIBL(fn) {
        const deferMs = GlobalConfig.iblDeferMs;
        if (deferMs === 0 || deferMs === false) {
            fn();
            return;
        }
        setTimeout(fn, deferMs > 0 ? deferMs : 3500);
    }

    _createIBLMaps(envTexture) {
        this.updateTime = Util.now();
        return new Promise((resolve) => {
            const config = this._config.ambient.resource;
            const cubeSize = config.prefilterCubeSize || PREFILTER_CUBE_SIZE;
            const regl = this._tryToGetREGLContext(this._map);
            // 【§30·F1】IBL 预滤波（prefilter 9 级 mipmap×6 面 readPixels + SH 球谐
            // 9×6×cubeSize² CPU 积分）原为同步主线程执行，真机 trace 实测
            // EventDispatch(load)→createIBLMapsAsync 单任务 ~3.9s，把首屏 VT 瓦片
            // 派发压到 6s 之后。SH 部分引擎已有
            // asynchronous worker 路径（LightWorker），此处默认改为 true，
            // 显式配置 ambient.resource.asynchronous=false 可回退旧行为；
            // GlobalConfig.iblAsyncSH === false 同样回退。
            const asynchronous = config.asynchronous !== false
                && GlobalConfig.iblAsyncSH !== false;
            reshader.pbr.PBRHelper.createIBLMapsAsync(regl, {
                updateTime: this.updateTime,
                asynchronous,
                envTexture: Array.isArray(envTexture) ? envTexture : envTexture.getREGLTexture(regl),
                ignoreSH: !!config['sh'],
                envCubeSize: cubeSize,
                prefilterCubeSize: cubeSize,
                environmentExposure: this._config.ambient.exposure,
                format: 'array',
                projectEnvironmentMapCPU: asynchronous ? projectEnvironmentMapCPU : null
            }).then((maps) => {
                //单位时间内多次更新，永远使用最新的
                if (maps.updateTime !== this.updateTime) {
                    return;
                }
                // hdr.dispose();
                if (config['sh']) {
                    maps.sh = config['sh'];
                    //兼容老的[[], [], ..]形式的sh
                    if (Array.isArray(maps['sh'][0])) {
                        const sh = maps['sh'];
                        const flatten = [];
                        for (let i = 0; i < sh.length; i++) {
                            flatten.push(...sh[i]);
                        }
                        maps['sh'] = flatten;
                    }
                }
                if (regl._temp) {
                    delete this._hdr;
                    regl.destroy();
                }
                resolve(maps);
            });

        });

    }

    _disposeCubeLight() {
        if (this._hdr) {
            this._hdr.dispose();
            delete this._hdr;
        }
        delete this._iblMaps;
    }

}

export default LightManager;

function ambientEqual(config0, config1) {
    if (!config0.resource) {
        return false;
    }
    if (config0.resource.url !== config1.resource.url) {
        return false;
    }
    return true;
}
