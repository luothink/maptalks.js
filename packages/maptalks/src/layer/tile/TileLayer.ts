/* eslint-disable @typescript-eslint/ban-ts-comment */
import {
    IS_NODE,
    isNil,
    isNumber,
    isArrayHasData,
    isFunction,
    isInteger,
    toRadian,
    isString,
    extend,
    Vector3,
    Matrix4,
    pushIn
} from '../../core/util';
import LRUCache from '../../core/util/LRUCache';
import Browser from '../../core/Browser';
import Size from '../../geo/Size';
import Point from '../../geo/Point';
import PointExtent from '../../geo/PointExtent';
import GlobalConfig from '../../GlobalConfig';
import TileConfig from './tileinfo/TileConfig';
import TileSystem from './tileinfo/TileSystem';
import Layer, { LayerJSONType, LayerOptionsType } from '../Layer';
import SpatialReference, { SpatialReferenceType } from '../../map/spatial-reference/SpatialReference';
import { intersectsBox } from 'frustum-intersects';
import * as vec3 from '../../core/util/vec3';
import { formatResourceUrl } from '../../core/ResourceProxy';
import { Coordinate, Extent } from '../../geo';
import { type TileLayerCanvasRenderer } from '../../renderer';
import { Tile } from '../../renderer/layer/tilelayer/TileLayerRendererable';
import { BBOX, bboxInMask } from '../../core/util/bbox';
import { MapStateCache } from '../../map/MapStateCache';
import { mercator01ToSphereVector, sphereVectorToLngLat } from '../../map/Map.Globe';

const DEFAULT_MAXERROR = 1;
const TEMP_POINT = new Point(0, 0);
const GLOBE_TMP_VEC: Vector3 = [0, 0, 0];
const GLOBE_TMP_COORD2 = new Coordinate(0, 0);
const GLOBE_TMP_COORD3 = new Coordinate(0, 0);
// globe 瓦片扫描范围的左上/右下两角（_getTiles 的 globe 分支），两角必须各用独立对象，见该方法注释。
// project() 的 out 接受 Coordinate；_project(pcoord, out) 的 out 类型是 Point，两种不能混用。
const GLOBE_TILE_PRJ_MIN = new Coordinate(0, 0);
const GLOBE_TILE_PRJ_MAX = new Coordinate(0, 0);
const GLOBE_TILE_PMIN = new Point(0, 0);
const GLOBE_TILE_PMAX = new Point(0, 0);
// globe 瓦片扫描的中心瓦片（_getPrjCenter 的独立拷贝）
const GLOBE_TILE_CENTER = new Coordinate(0, 0);
const GLOBE_TILE_CENTER_OUT = new Point(0, 0);
// _isTileInGlobeExtent 屏幕空间兜底用的临时点
const GLOBE_SCREEN_PT = new Point(0, 0);

const MAX_ROOT_NODES = 32;

const isSetAvailable: boolean = typeof Set !== 'undefined';
class TileHashset {
    //@internal
    _table: Set<any> | any;
    constructor() {
        this._table = isSetAvailable ? new Set() : {};
    }

    add(key: string | number) {
        if (isSetAvailable) {
            this._table.add(key);
        } else {
            this._table[key] = true;
        }
    }

    has(key: string | number) {
        if (isSetAvailable) {
            return this._table.has(key);
        } else {
            return this._table[key];
        }
    }

    reset() {
        if (isSetAvailable) {
            this._table.clear();
        } else {
            this._table = {};
        }

    }
}

/**
 * @property              options                     - TileLayer's options
 * @property     options.urlTemplate         - url templates
 * @property   [options.subdomains=null]   - subdomains to replace '{s}' in urlTemplate
 * @property              [options.spatialReference=null] - TileLayer's spatial reference
 * @property            [options.tileSize=[256, 256]] - size of the tile image, [width, height]
 * @property   [options.offset=[0, 0]]       - overall tile offset, [dx, dy], useful for tile sources from difference coordinate systems, e.g. (wgs84 and gcj02)
 * @property            [options.tileSystem=null]     - tile system number arrays
 * @property              [options.maxAvailableZoom=null] - Maximum zoom level for which tiles are available. Data from tiles at the maxAvailableZoom are used when displaying the map at higher zoom levels.
 * @property             [options.repeatWorld=true]  - tiles will be loaded repeatedly outside the world.
 * @property             [options.background=true]   - whether to draw a background during or after interacting, true by default
 * @property    [options.placeholder=false]    - a placeholder image to replace loading tile, can be a function with a parameter of the tile canvas
 * @property              [options.fragmentShader=null]  - custom fragment shader, replace <a href="https://github.com/maptalks/maptalks.js/blob/master/src/renderer/layer/tilelayer/TileLayerGLRenderer.js#L8">the default fragment shader</a>
 * @property              [options.crossOrigin=null]    - tile image's corssOrigin
 * @property             [options.fadeAnimation=true]  - fade animation when loading tiles
 * @property              [options.fadeDuration=300]    - fading animation duration in ms, default is 300 (18 frames)
 * @property              [options.maxBackgroundTileZoomGap=0] - max zoom gap of parent/stale background tiles (0 = unlimited); set 1 on raster label layers to avoid magnified text while zooming in
 * @property             [options.debug=false]         - if set to true, tiles will have borders and a title of its coordinates.
 * @property              [options.renderer=gl]         - TileLayer's renderer, canvas or gl. gl tiles requires image CORS that canvas doesn't. canvas tiles can't pitch.
 * @property              [options.maxCacheSize=256]    - maximum number of tiles to cache
 * @property              [options.dynamicCache=true]   - whether tile cache can auto-grow with visible tile count
 *                                                          瓦片缓存是否可随可见瓦片数自动扩容
 * @property             [options.cascadeTiles=true]      - draw cascaded tiles of different zooms to reduce tiles
 * @property              [options.zoomOffset=0]           - offset from map's zoom to tile's zoom
 * @property              [options.tileRetryCount=0]       - retry count of tiles
 * @property              [options.errorUrl=null]       - image to replace when encountering error on loading tile image
 * @property              [options.customTags=null]    - custom tag values in urlTemplate, e.g. { foo: 'bar' } for http://path/to/{z}/{x}/{y}?foo={foo}
 * @property             [options.decodeImageInWorker=false]  - decode image in worker, for better performance if the server support
 * @property              [options.token=null]       - token to replace {token} in template http://foo/bar/{z}/{x}/{y}?token={token}
 * @property              [options.fetchOptions=object]       - fetch params,such as fetchOptions: { 'headers': { 'accept': '' } }, about accept value more info https://developer.mozilla.org/en-US/docs/Web/HTTP/Content_negotiation/List_of_default_Accept_values
 * @property             [options.awareOfTerrain=true]       - if the tile layer is aware of terrain.
 * @property             [options.bufferPixel=0.5]       - tile buffer size,the unit is pixel
 * @property             [options.depthMask=true]       - mask to decide whether to write depth buffer
 * @property             [options.tileErrorScale=1]     - scale for tile's geometric error, default is 1
 * @memberOf TileLayer
 * @instance
 */
const options: TileLayerOptionsType = {

    'urlTemplate': null,
    'subdomains': null,

    'errorUrl': null,

    'repeatWorld': true,

    'background': true,

    'loadingLimitOnInteracting': 16,
    'loadingLimit': 0,

    // 'tileRetryCount': 0,

    'placeholder': false,

    'crossOrigin': null,

    'tileSize': [256, 256],

    'offset': [0, 0],

    'tileSystem': null,

    'fadeAnimation': !IS_NODE,

    'fadeDuration': 300,

    // §24 0 = 不限制；由 GlobalConfig.maxBackgroundTileZoomGap 提供全局默认，
    // 注记等"文字烤进瓦片"的图层可单独设置较小值（见 TileLayerOptionsType）。
    'maxBackgroundTileZoomGap': 0,

    'debug': false,

    'spatialReference': null,

    'maxCacheSize': 256,
    'dynamicCache': true,

    'renderer': (() => {
        return Browser.webgl ? 'gl' : 'canvas';
    })(),

    'clipByPitch': true,

    'maxAvailableZoom': null,

    'cascadeTiles': true,

    'zoomOffset': 0,

    'pyramidMode': 1,

    'decodeImageInWorker': false,

    'tileLimitPerFrame': 0,

    'tileStackStartDepth': 7,
    'tileStackDepth': 6,

    'awareOfTerrain': true,
    'bufferPixel': 0.5,
    'mipmapTexture': true,
    'depthMask': true,
    'currentTilesFirst': true,
    'forceRenderOnMoving': true,
    'tileErrorScale': 1
};

const URL_PATTERN = /\{ *([\w_]+) *\}/g;

// const MAX_VISIBLE_SIZE = 5;

const TEMP_POINT0 = new Point(0, 0);
const TEMP_POINT1 = new Point(0, 0);
const TEMP_POINT2 = new Point(0, 0);
const TEMP_POINT3 = new Point(0, 0);
const TEMP_POINT4 = new Point(0, 0);
const TEMP_POINT6 = new Point(0, 0);
// const TEMP_POINT_EXTENT = new PointExtent();
const TILE_BOX = [[0, 0, 0], [0, 0, 0]];
const TILE_MIN = [0, 0, 0];
const TILE_MAX = [0, 0, 0];
const ARR3: Vector3 = [0, 0, 0];

/**
 * A layer used to display tiled map services, such as [google maps](http://maps.google.com), [open street maps](http://www.osm.org)
 * @category layer
 * @example
 *  new TileLayer("tile",{
        urlTemplate : 'http://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        subdomains:['a','b','c']
    })
 */
class TileLayer extends Layer {
    tileInfoCache: LRUCache;
    //@internal
    _tileSize: Size;
    //@internal
    _coordCache: Record<string, Point>;
    //@internal
    _disablePyramid: boolean;
    //@internal
    _hasOwnSR: boolean;
    //@internal
    _tileFullExtent: PointExtent;
    //@internal
    _rootNodes: any;
    //@internal
    _visitedTiles: TileHashset;
    //@internal
    _zScale: number;
    //@internal
    _zScaleGLRes: number;
    //@internal
    _sr: SpatialReference;
    //@internal
    _srMinZoom: number;
    //@internal
    _srMaxZoom: number;
    //@internal
    _defaultTileConfig: TileConfig;
    //@internal
    _tileConfig: TileConfig;
    //@internal
    _polygonOffset: number;
    //@internal
    _renderer: any;
    //record spatial reference in current rendering frame
    //@internal
    _spatialRef: SpatialReference;
    options: TileLayerOptionsType;

    /**
     *
     * @param id - tile layer's id
     * @param options - options defined in TileLayerOptionsType
     */
    constructor(id: string, options?: TileLayerOptionsType) {
        super(id, options);
    }

    /**
     * Reproduce a TileLayer from layer's profile JSON.
     * @param layerJSON - layer's profile JSON
     * @return
     * @static
     * @protected
     * @function
     */
    static fromJSON(layerJSON: Record<string, any>): TileLayer {
        if (!layerJSON || layerJSON['type'] !== 'TileLayer') {
            return null;
        }
        return new TileLayer(layerJSON['id'], layerJSON['options']);
    }

    onAdd() {
        this._prepareOptions();
    }

    _prepareOptions() {
        const options = this.options as any;
        if (!options.tileSystem && options.tms) {
            const sr = this.getSpatialReference();
            const projection = sr.getProjection();
            const is4326 = projection.code === "EPSG:4326" || projection.code === "EPSG:4490";
            const is3857 = projection.code === "EPSG:3857";

            if (is3857) {
                options.tileSystem = TileSystem['tms-global-mercator'];
            } else if (is4326) {
                options.tileSystem = TileSystem['tms-global-geodetic'];
            }
        }
    }

    /**
     * force Reload tilelayer.
     * Note that this method will clear all cached tiles and reload them. It shouldn't be called frequently for performance reason.

     * @return this
     */
    forceReload() {
        this.fire('forcereloadstart');
        this.clear();
        if (this._renderer) {
            this._renderer.setToRedraw();
        }
        this.fire('forcereloadend');
        return this;
    }


    /**
     * Get tile size of the tile layer
     * @return
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    getTileSize(id?: string): Size {
        if (this._tileSize) {
            return this._tileSize;
        }
        let size = this.options['tileSize'];
        if (isNumber(size)) {
            size = [size, size];
        }
        this._tileSize = new Size(size);
        return this._tileSize;
    }

    getTiles(z: number, parentLayer: Layer) {
        this._coordCache = {};
        let result;
        if (this._isPyramidMode()) {
            result = this._getPyramidTiles(z, parentLayer);
        } else {
            result = this._getCascadeTiles(z, parentLayer);
        }
        if (!this._maskGeoJSON) {
            return result;
        }
        const tileGrids: Array<TileGridType> = result.tileGrids || [];
        let count = 0;
        //filter tiles by mask
        tileGrids.forEach(tileGrid => {
            const tiles = tileGrid.tiles || [];
            tileGrid.tiles = tiles.filter(tile => {
                return this._tileInMask(tile);
            });
            count += tileGrid.tiles.length;
            const parentIds = tileGrid.tiles.map(tile => {
                return tile.parent;
            });
            tileGrid.parents = (tileGrid.parents || []).filter(parent => {
                return parentIds.indexOf(parent.id) > -1;
            });
        });
        result.count = count;
        return result;
    }



    //@internal
    _isPyramidMode() {
        const sr = this._spatialRef || this.getSpatialReference();
        // globe 投影：金字塔模式按平面视锥递归分割（_splitNode 用 projViewMatrix），
        // 球面下语义错误 → 退回级联模式（_getCascadeTiles 有 globe 分支）
        const map = this.getMap && this.getMap();
        if (map && map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
            return false;
        }
        return !this._disablePyramid && !this._hasOwnSR && this.options['pyramidMode'] && sr && sr.isPyramid();
    }

    //@internal
    _getTileFullExtent(): Extent {
        if (this._tileFullExtent) {
            return this._tileFullExtent;
        }
        const sr = this.getSpatialReference();
        const fullExtent = sr.getFullExtent();
        const res = sr.getResolution(0);
        const map = this.getMap();
        this._tileFullExtent = fullExtent.convertTo(c => map._prjToPointAtRes(c, res, TEMP_POINT));
        return this._tileFullExtent;
    }


    //@internal
    _getRootNodes(offset0: TileOffsetType): TileRootType {
        const map = this.getMap();
        if (this._rootNodes) {
            const { tiles, mapWidth, mapHeight } = this._rootNodes;
            if (map.width !== mapWidth || map.height !== mapHeight) {
                const error = this._getRootError();
                for (let i = 0; i < tiles.length; i++) {
                    tiles[i].error = error;
                }
                this._rootNodes.mapWidth = map.width;
                this._rootNodes.mapHeight = map.height;
            }
            for (let i = 0; i < tiles.length; i++) {
                tiles[i].offset[0] = offset0[0];
                tiles[i].offset[1] = offset0[1];
            }
            return this._rootNodes;
        }
        const sr = this._spatialRef || this.getSpatialReference();
        const res = sr.getResolution(0);
        const tileConfig = this._getTileConfig();
        const fullExtent = sr.getFullExtent();

        const { origin, scale } = tileConfig.tileSystem;
        const extent000 = tileConfig.getTilePrjExtent(0, 0, res);
        const w = extent000.getWidth();
        const h = extent000.getHeight();
        const delta = 1E-5;
        let left = Math.abs((origin.x - fullExtent.left) / w);
        left = Math.ceil(left - delta);
        let right = Math.abs((fullExtent.right - origin.x) / w);
        right = Math.ceil(right - delta);
        let top = Math.ceil(Math.abs(fullExtent.top - origin.y) / h);
        top = Math.ceil(top - delta);
        let bottom = Math.ceil(Math.abs(fullExtent.bottom - origin.y) / h);
        bottom = Math.ceil(bottom - delta);
        if ((right + left) * (bottom + top) > MAX_ROOT_NODES) {
            return {
                status: 0,
                error: 'Too many root nodes'
            };
        }
        const error = this._getRootError();
        const tiles = [];
        const z = 0;
        for (let i = -left; i < right; i++) {
            for (let j = -top; j < bottom; j++) {
                const y = scale.y < 0 ? j : -(j + 1);
                tiles.push(this.createTileNode(i, y, z, i, y, res, error));
            }
        }

        this._rootNodes = {
            status: 1,
            tiles,
            mapWidth: map.width,
            mapHeight: map.height
        };
        return this._getRootNodes(offset0);
    }

    createTileNode(
        x: number,
        y: number,
        z: number,
        idx: number,
        idy: number,
        res: number,
        error: number,
        parentId?: string,
        extent2d?: PointExtent,
        tileId?: string
    ): TileNodeType {
        const map = this.map;
        const zoomOffset = this.options['zoomOffset'];
        if (!extent2d) {
            const tileConfig = this._getTileConfig();
            extent2d = tileConfig.getTilePrjExtent(x, y, res).convertTo(c => map._prjToPointAtRes(c, res, TEMP_POINT));
        }
        const offset = this._getTileOffset(z);
        const url = this.getTileUrl(x, y, z + zoomOffset);

        return {
            parent: parentId,
            layer: this.getId(),
            x: x,
            y,
            z,
            idx,
            idy,
            res,
            extent2d,
            id: tileId || this._getTileId(x, y, z),
            url: formatResourceUrl(url),
            offset,
            error,
            children: []
        };
    }

    //@internal
    _getRootError() {
        const map = this.getMap();
        const fov = toRadian(map.getFov());
        const aspectRatio = map.width / map.height;
        // @ts-ignore
        const cameraZ = map.cameraPosition[2];
        const heightZ = cameraZ * Math.tan(0.5 * fov);
        const widthZ = heightZ * aspectRatio;
        // 相机到容器右上角，斜对角线的距离
        const diagonalZ = Math.sqrt(cameraZ * cameraZ + heightZ * heightZ + widthZ * widthZ);
        // @ts-ignore
        const fov0 = map._getFovZ(0);
        const error = fov0 * (diagonalZ / cameraZ);

        const sr = this._spatialRef || this.getSpatialReference();
        const res = sr.getResolution(0);

        return error * res / map.getResolution(0);
    }


    //@internal
    _getPyramidTiles(z: number, layer: Layer): TilesType {
        const map = this.map;
        if (isNaN(+z)) {
            z = this._getTileZoom(map.getZoom());
        }
        const sr = this._spatialRef || this.getSpatialReference();
        const maxZoom = Math.min(z, this.getMaxZoom(), this.getMaxAvailableZoom() || Infinity);
        // @ts-ignore
        const projectionView = map.projViewMatrix;
        const fullExtent = this._getTileFullExtent();

        const offset0 = this._getTileOffset(0);

        let queue;

        if (this.options['repeatWorld']) {
            const mapContainerExtent = map.getContainerExtent();
            const mapExtent2D = this._convertToExtent2d(mapContainerExtent);
            const scale = sr.getResolution(0) / map.getResolution();
            if (!mapExtent2D.within(fullExtent.copy()._scale(scale))) {
                const pitch = map.getPitch();
                const cascadePitch1 = map.options['cascadePitches'][1];
                const visualHeight1 = Math.floor(map._getVisualHeight(cascadePitch1));
                const visualContainerExtent = pitch <= cascadePitch1 ? mapContainerExtent : new PointExtent(0, map.height - visualHeight1, map.width, map.height);
                this._visitedTiles = new TileHashset();
                const tileGrid = this._getTiles(0 - this.options['zoomOffset'], visualContainerExtent, 2, layer && layer.getRenderer(), true);
                const error = this._getRootError() * Math.pow(2, this.options['zoomOffset']);
                tileGrid.tiles.forEach(t => {
                    t.error = error;
                });
                queue = tileGrid.tiles;
            } else {
                const rootNodes = this._getRootNodes(offset0);
                if (rootNodes.status !== 1) {
                    console.warn(rootNodes.error);
                    this._disablePyramid = true;
                    return this.getTiles(z, layer);
                }
                queue = [...rootNodes.tiles];
            }
        } else {
            const rootNodes = this._getRootNodes(offset0);
            if (rootNodes.status !== 1) {
                console.warn(rootNodes.error);
                this._disablePyramid = true;
                return this.getTiles(z, layer);
            }
            queue = [...rootNodes.tiles];
        }
        const glRes = map.getGLRes();
        const offsets = {
            0: offset0
        };

        const extent = new PointExtent();
        const tiles = [];
        const parents = [];
        const parentRenderer = layer && layer.getRenderer();
        while (queue.length > 0) {
            const node = queue.pop();
            if (node.z === maxZoom) {
                extent._combine(node.extent2d);
                tiles.push(node);
                continue;
            }
            if (!offsets[node.z + 1]) {
                offsets[node.z + 1] = this._getTileOffset(node.z + 1);
            }
            this._splitNode(node, projectionView, queue, tiles, parents, z, extent, maxZoom, offsets[node.z + 1], parentRenderer, glRes);
        }
        parents.sort(sortingTiles);
        this._debugTile(tiles, '_getPyramidTiles');

        return {
            tileGrids: [
                {
                    extent,
                    count: tiles.length,
                    tiles,
                    parents,
                    offset: [0, 0],
                    zoom: z
                }
            ],
            count: tiles.length
        } as TilesType;
    }

    isParentTile(currentTileZoom: number, maxZoom: number, tile: TileNodeType) {
        const stackMinZoom = Math.max(this.getMinZoom(), currentTileZoom - this.options['tileStackStartDepth']);
        const stackMaxZoom = stackMinZoom + this.options['tileStackDepth'];
        if (tile.z >= stackMinZoom && tile.z < stackMaxZoom && tile.z < maxZoom) {
            return true;
        }
        // 【最近父级恒包含（默认关闭）】
        // 上面的区间是 [tileZoom - tileStackStartDepth, tileZoom - tileStackStartDepth
        // + tileStackDepth)，按上游默认值 7 / 6 计算为 [tileZoom-7, tileZoom-1)，
        // **开区间不含 tileZoom-1**——最近的父级不在 parents 里，不会被主动请求：
        // 本级缺失时只能用 z-2 及更粗的祖先垫底，注记层配置
        // maxBackgroundTileZoomGap=1 时更是没有任何背景。
        // 瓦片金字塔的父链回退总是从当前层级 - 1 开始。开启后 z-1 恒包含：
        // 背景更清晰、注记层有回退；但 z-1 节点会进入每帧的请求候选，旋转/倾斜
        // （视锥大）时数量可观，与本级争抢请求预算——**真机反馈开启后 FPS 明显
        // 下降，故 GlobalConfig.tileNearestParentAlways 默认 false**。
        if (GlobalConfig.tileNearestParentAlways === true && tile.z === currentTileZoom - 1 && tile.z < maxZoom) {
            return true;
        }
        // 【§48 最近父级收集（默认开启）】
        // z-1 恒包含进 parents，但与 tileNearestParentAlways 的区别在于**请求侧**：
        // 未缓存的 z-1 节点只有在"其某个 z 级子节点在本帧视口网格内且此刻未缓存"
        // （本级确实缺这一块）时才进入请求候选，且走独立的小预算，不占本级配额；
        // 本级子节点已全覆盖的 z-1 不请求。已缓存的 z-1 则立即作为背景垫底。
        // 解决的问题：注记层 maxBackgroundTileZoomGap=1 时 _findParentTile 只查 z-1，
        // 而 z-1 从不进 parents → 本级缺失处零背景（hole=grid），表现为
        // 「初始化后注记部分地方没渲染、缩放一下才出来」。
        // 请求侧筛选见 TileLayerRendererable._getTilesInCurrentFrame 的 parentUnderlay 分支。
        if (GlobalConfig.tileParentUnderlay !== false && tile.z === currentTileZoom - 1 && tile.z < maxZoom) {
            return true;
        }
        return false;
    }

    //@internal
    _splitNode(
        node: TileNodeType,
        projectionView: Matrix4,
        queue: TileNodeType[],
        tiles: TileNodeType[],
        parents: TileNodeType[],
        currentTileZoom: number,
        gridExtent: PointExtent,
        maxZoom: number,
        offset: TileOffsetType,
        parentRenderer: any,
        glRes: number
    ) {

        const z = node.z + 1;
        const sr = this._spatialRef || this.getSpatialReference();
        const { idx, idy } = node;

        const renderer = parentRenderer || this.getRenderer();

        let hasCurrentIn = false;
        const children = [];
        const res = sr.getResolution(z);
        const glScale = res / glRes;
        if (!this.tileInfoCache) {
            this.tileInfoCache = new LRUCache(this.options['maxCacheSize'] * 4);
        }
        for (let i = 0; i < 4; i++) {
            const dx = (i % 2);
            const dy = (i >> 1);

            // const tileId = this._getTileId(childIdx, childIdy, z);
            if (!node.children) {
                node.children = [];
            }
            let tileId = node.children[i];
            if (!tileId) {
                const childIdx = (idx << 1) + dx;
                const childIdy = (idy << 1) + dy;
                tileId = this._getTileId(childIdx, childIdy, z);
                node.children[i] = tileId;
            }
            const cached = renderer.isTileCachedOrLoading(tileId);
            let childNode = cached && cached.info;
            if (!childNode) {
                childNode = this.tileInfoCache.get(tileId);
                if (!childNode) {
                    childNode = this._createChildNode(node, dx, dy, offset, tileId);
                }
            }
            childNode.error = node.error / 2;
            childNode.offset[0] = offset[0];
            childNode.offset[1] = offset[1];
            const visible = this._isTileVisible(childNode, projectionView, glScale, maxZoom, offset);
            if (visible === TileVisibility.VISIBLE) {
                hasCurrentIn = true;
            } else if (visible === TileVisibility.OUT_OF_FRUSTUM) {
                continue;
            } else if (visible === TileVisibility.SCREEN_ERROR_TOO_SMALL && z !== maxZoom) {
                // 任意子瓦片的error低于maxError，则添加父级瓦片，不再遍历子瓦片
                tiles.push(node);
                gridExtent._combine(node.extent2d);
                return;
            }
            children.push(childNode);
        }
        if (z === maxZoom) {
            if (hasCurrentIn) {
                pushIn(queue, children);
            } else {
                tiles.push(node);
                gridExtent._combine(node.extent2d);
            }
        } else {
            pushIn(queue, children);
        }
        if (this.isParentTile(currentTileZoom, maxZoom, node)) {
            parents.push(node);
        }

    }

    //@internal
    _createChildNode(node: TileNodeType, dx: number, dy: number, offset?: TileOffsetType, tileId?: string) {
        // const zoomOffset = this.options['zoomOffset'];
        const { x, y, idx, idy, extent2d } = node;
        const z = node.z + 1;
        const childX = (x << 1) + dx;
        const childY = (y << 1) + dy;
        const childIdx = (idx << 1) + dx;
        const childIdy = (idy << 1) + dy;
        const childScale = 2;
        const width = extent2d.getWidth() / 2 * childScale;
        const height = extent2d.getHeight() / 2 * childScale;
        const minx = extent2d.xmin * childScale;
        const maxy = extent2d.ymax * childScale;
        const miny = extent2d.ymin * childScale;
        const tileSystem = this._getTileConfig().tileSystem;
        const scaleY = tileSystem.scale.y;
        tileId = tileId || this._getTileId(childIdx, childIdy, z);
        let extent;
        if (scaleY < 0) {
            const nwx = minx + dx * width;
            const nwy = maxy - dy * height;
            // extent2d 是 node.z 级别上的 extent
            extent = new PointExtent(nwx, nwy - height, nwx + width, nwy);

        } else {
            const swx = minx + dx * width;
            const swy = miny + dy * height;
            extent = new PointExtent(swx, swy, swx + width, swy + height);
        }
        const childNode = this.createTileNode(childX, childY, z, childIdx, childIdy, node.res / 2, node.error / 2, node.id, extent, tileId);
        this.tileInfoCache.add(tileId, childNode);
        return childNode;
    }

    //@internal
    _isTileVisible(node: TileNodeType, projectionView: Matrix4, glScale: number, maxZoom: number, offset: TileOffsetType) {
        if (node.z === 0) {
            return TileVisibility.VISIBLE;
        }
        if (!this._isTileInFrustum(node, projectionView, glScale, offset)/* || this._isTileTooSmall(node, projectionView, glScale, maxZoom, offset)*/) {
            return TileVisibility.OUT_OF_FRUSTUM;
        }
        let maxError = this.options['maxError'];
        if (isNil(maxError)) {
            maxError = DEFAULT_MAXERROR;
        }
        // 【§30·F4】首屏金字塔 LOD 偏置：maptalks 金字塔模式按屏幕空间误差
        // 自顶向下细分，首帧大误差下整个视口会被选成低 zoom 的「整城大瓦片」。
        // **默认关闭（false）**：headless 软渲染下 bias=8 有收益，但真机反馈
        // 更慢——「粗内容先出、到货裂化」渐进显示，跳过它意味着
        // 首屏干等本级瓦片洪峰（烘焙粒度服务下关键路径不变），且挤占 worker
        // 解析队列。软渲染环境可显式设 8；===false 或图层
        // options.pyramidBootBias===false 回退标准 LOD。
        const __pyrBias = GlobalConfig.firstFramePyramidBias;
        if (typeof __pyrBias === 'number' && __pyrBias > 1) {
            const bootReserveMs = GlobalConfig.firstFramePyramidBootMs || 0;
            const renderer = this.getRenderer();
            const bootStart = renderer && renderer._bootTimestamp;
            if (bootReserveMs > 0 && bootStart && (Date.now() - bootStart) < bootReserveMs) {
                maxError = maxError / __pyrBias;
            }
        }
        const error = this._getScreenSpaceError(node, glScale, maxZoom, offset);

        return error >= maxError ? TileVisibility.VISIBLE : TileVisibility.SCREEN_ERROR_TOO_SMALL;
    }

    // _isTileTooSmall(node, projectionView, glScale, maxZoom, offset) {
    //     if (Math.abs(node.z - maxZoom) <= 3) {
    //         return false;
    //     }
    //     const { xmin, ymin, xmax, ymax } = node.extent2d;
    //     TILE_MIN[0] = (xmin - offset[0]) * glScale;
    //     TILE_MIN[1] = (ymin - offset[1]) * glScale;
    //     TILE_MAX[0] = (xmax - offset[0]) * glScale;
    //     TILE_MAX[1] = (ymax - offset[1]) * glScale;
    //     const ndcMin = applyMatrix(TILE_MIN, TILE_MIN, projectionView);
    //     const ndcMax = applyMatrix(TILE_MAX, TILE_MAX, projectionView);
    //     const map = this.getMap();
    //     const w2 = map.width / 2, h2 = map.height / 2;
    //     const cp0 = this._toCP(ndcMin, w2, h2);
    //     const cp1 = this._toCP(ndcMax, w2, h2);
    //     const vh = map.height - map._getVisualHeight(map.getPitch());
    //     if (cp0[1] <= vh && cp1[1] <= vh) {
    //         this._tooSmall++;
    //         return true;
    //     }
    //     const t = [ndcMin[0] - ndcMax[0], ndcMin[1] - ndcMax[1]];
    //     const w = Math.abs((t[0] * w2) + w2);
    //     const h = Math.abs(-(t[1] * h2) + h2);
    //     // const w = map.width / 2 * (ndcMin[0] - ndcMax[0]);
    //     // const h = map.height / 2 * (ndcMin[1] - ndcMax[1]);
    //     if (w <= 5 || h <= 5) {
    //         this._tooSmall++;
    //     }
    //     return w <= 5 || h <= 5;
    // }

    // _toCP(t, w2, h2) {
    //     const w = (t[0] * w2) + w2;
    //     const h = -(t[1] * h2) + h2;
    //     return [w, h];
    // }

    //@internal
    _isTileInFrustum(node: TileNodeType, projectionView: Matrix4, glScale: number, offset: TileOffsetType): boolean {
        const map = this.getMap();
        const glRes = map.getGLRes();
        if (!this._zScale || this._zScaleGLRes !== glRes) {
            this._zScaleGLRes = glRes;
            this._zScale = (map.altitudeToPoint(100, glRes) as any) / 100;
        }
        const renderer = this.getRenderer();
        let { xmin, ymin, xmax, ymax } = node.extent2d;
        if (node.offset && (node.offset[0] !== 0 && node.offset[1] !== 0) && !isFunction(this.options.offset)) {
            const [x, y] = node.offset;
            xmin += x;
            xmax += x;
            ymin += y;
            ymax += y;
        }
        TILE_BOX[0][0] = (xmin - offset[0]) * glScale;
        TILE_BOX[0][1] = (ymin - offset[1]) * glScale;
        const minAltitude = node.minAltitude || renderer && renderer.avgMinAltitude || 0;
        TILE_BOX[0][2] = minAltitude * this._zScale;
        TILE_BOX[1][0] = (xmax - offset[0]) * glScale;
        TILE_BOX[1][1] = (ymax - offset[1]) * glScale;
        const maxAltitude = node.maxAltitude || renderer && renderer.avgMaxAltitude || 0;
        TILE_BOX[1][2] = maxAltitude * this._zScale;
        return intersectsBox(projectionView, TILE_BOX);
    }

    /**
     * Compute tile's SSE
     * from Cesium
     * 与cesium不同的是，我们用boundingVolume顶面的四个顶点中的最小值作为distanceToCamera
     */
    //@internal
    _getScreenSpaceError(node: TileNodeType, glScale: number, maxZoom: number, offset: TileOffsetType) {
        // const fovDenominator = this._fovDenominator;
        const geometricError = node.error;
        const map = this.map;
        const { xmin, ymin, xmax, ymax } = node.extent2d;
        TILE_MIN[0] = (xmin - offset[0]) * glScale;
        TILE_MIN[1] = (ymin - offset[1]) * glScale;
        TILE_MAX[0] = (xmax - offset[0]) * glScale;
        TILE_MAX[1] = (ymax - offset[1]) * glScale;
        // @ts-ignore
        const distanceToCamera = distanceToRect(TILE_MIN, TILE_MAX, map.cameraPosition);
        const distance = Math.max(Math.abs(distanceToCamera), 1E-7);
        // const r = Math.abs(node.z - maxZoom) === 0 ? 1.3 : Math.abs(node.z - maxZoom) <= 1 ? 1 : 0.505;
        const gap = Math.abs(node.z - maxZoom);
        let r;
        // 地图容器高度小于1000时，因为影响到camera高度，原有的error乘数会让低级别瓦片优先级太高，造成瓦片缺失
        // 所以在高度<1000像素时，乘数重置为1
        if (map.height < 1000) {
            r = 1;
        } else {
            r = gap <= 1 ? 1 : gap <= 2 ? 0.7 : 0.605;
        }
        // const r = 1;
        const error = geometricError * r / distance * this.options['tileErrorScale'];
        const cache = MapStateCache[map.id];
        const pitch = cache ? cache.pitch : map.getPitch();
        if (pitch <= 60) {
            return error * 1.45;
        }
        return error;
    }

    /**
     * Get tiles at zoom z (or current zoom)
     * @param z - zoom
     * @return tile descriptors
     */
    //@internal
    _getCascadeTiles(z: number, parentLayer: Layer): TilesType {
        const map = this.getMap();
        const pitch = map.getPitch();
        const parentRenderer = parentLayer && parentLayer.getRenderer();
        let mapExtent = map.getContainerExtent();
        // Preload margin: expand viewport by tileSize * margin to
        // prefetch tiles just outside the visible area. This eliminates white gaps
        // during panning because newly-visible tiles are already loaded in cache.
        // Only active during interaction (pan/zoom/rotate) to avoid inflating the
        // loading count when the map is idle.
        // 预加载边距：将视口按 tileSize × margin 扩展，
        // 预取可视区域外侧的瓦片。这能消除平移时的白缝，
        // 因为新进入视口的瓦片已在缓存中。
        // 仅在交互（平移/缩放/旋转）期间生效，避免地图空闲时
        // 膨胀加载计数。
        const isInteracting = map.isInteracting && map.isInteracting();
        const preloadMargin = isInteracting ? (GlobalConfig.preloadMarginTiles || 0) : 0;
        if (preloadMargin > 0) {
            const marginW = preloadMargin * this.getTileSize().width;
            const marginH = preloadMargin * this.getTileSize().height;
            mapExtent = new PointExtent(
                Math.max(mapExtent.xmin - marginW, 0),
                Math.max(mapExtent.ymin - marginH, 0),
                mapExtent.xmax + marginW,
                mapExtent.ymax + marginH
            );
        }
        const tileGrids = [];
        let count = 0;
        const minZoom = this.getMinZoom();
        const tileZoom = isNil(z) ? this._getTileZoom(map.getZoom()) : z;
        // globe 投影：不做级联（低 zoom 全球可见，级联切分失去意义），单 zoom 带调度
        if (map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
            // 【调度范围】平面 containerExtent 两角经线性反算只能覆盖球心附近一小块，
            // 球边缘（地平线附近）的瓦片不会进入调度 → 低 zoom 下球渲染不完整。
            // 改用球面可见经纬度包围盒反推「虚拟容器范围」（按 z 层分辨率构造，
            // 与 _getTiles 内部的 point 换算口径一致），保证整个可见半球都被扫描。
            let globeExtent = mapExtent;
            if (map._globeVisibleContainerExtent) {
                const sr = this._spatialRef || this.getSpatialReference();
                const resZ = sr.getResolution(tileZoom);
                globeExtent = map._globeVisibleContainerExtent(resZ);
                // 与预加载边距后的平面范围合并（保留交互中的预取语义）
                globeExtent = globeExtent.combine(mapExtent);
            }
            const currentTiles = this._getTiles(tileZoom, globeExtent, 2, parentRenderer);
            if (currentTiles) {
                count += currentTiles.tiles.length;
                tileGrids.push(currentTiles);
            }
            return {
                tileGrids, count
            };
        }
        const cascadePitch0 = map.options['cascadePitches'][0];
        const cascadePitch1 = map.options['cascadePitches'][1];
        const visualHeight1 = Math.floor(map._getVisualHeight(cascadePitch1));
        this._visitedTiles = new TileHashset();
        if (
            !isNil(z) ||
            !this.options['cascadeTiles'] ||
            pitch <= cascadePitch0 ||
            !isNil(minZoom) && tileZoom <= minZoom
        ) {
            const containerExtent = pitch <= cascadePitch1 ? mapExtent : new PointExtent(0, map.height - visualHeight1, map.width, map.height);
            const currentTiles = this._getTiles(tileZoom, containerExtent, 2, parentRenderer);
            if (currentTiles) {
                count += currentTiles.tiles.length;
                tileGrids.push(currentTiles);
            }
            return {
                tileGrids, count
            };
        }
        const visualHeight0 = Math.floor(map._getVisualHeight(cascadePitch0));
        const extent0 = new PointExtent(0, map.height - visualHeight0, map.width, map.height);
        const currentTiles = this._getTiles(tileZoom, extent0, 0, parentRenderer);
        count += currentTiles ? currentTiles.tiles.length : 0;
        tileGrids.push(currentTiles);

        let cascadeHeight = extent0.ymin;

        const d = map.getSpatialReference().getZoomDirection();
        let cascadeLevels = d;
        let cascadeTiles1;
        if (pitch > cascadePitch1) {
            if (tileZoom - cascadeLevels <= minZoom) {
                cascadeLevels = 0;
            }
            const extent1 = new PointExtent(0, map.height - visualHeight1, map.width, cascadeHeight);
            cascadeTiles1 = this._getTiles(tileZoom - cascadeLevels, extent1, 1, parentRenderer);
            count += cascadeTiles1 ? cascadeTiles1.tiles.length : 0;
            cascadeHeight = extent1.ymin;
            cascadeLevels += 4 * d;
            tileGrids.push(cascadeTiles1);
        }

        let cascadeTiles2;
        if (tileZoom - cascadeLevels >= minZoom) {
            const extent2 = new PointExtent(0, mapExtent.ymin, map.width, cascadeHeight);
            cascadeTiles2 = this._getTiles(tileZoom - cascadeLevels, extent2, 2, parentRenderer);
            count += cascadeTiles2 ? cascadeTiles2.tiles.length : 0;
            tileGrids.push(cascadeTiles2);
        }

        if (cascadeTiles1 && cascadeTiles2) {
            tileGrids[1] = cascadeTiles2;
            tileGrids[2] = cascadeTiles1;
        }

        // console.log(currentTiles && currentTiles.tiles.length, cascadeTiles1 && cascadeTiles1.tiles.length, cascadeTiles2 && cascadeTiles2.tiles.length);
        return {
            tileGrids, count
        } as TilesType;
    }

    /**
     * Get tile's url
     * @param x
     * @param y
     * @param z
     * @returns url
     */
    getTileUrl(x: number, y: number, z: number): string {
        const urlTemplate = this.options['urlTemplate'];
        let domain = '';
        const subdomains = this.options['subdomains'];
        if (subdomains) {
            if (isArrayHasData(subdomains)) {
                const length = subdomains.length;
                let s = (x + y) % length;
                if (s < 0) {
                    s = 0;
                }
                domain = subdomains[s];
            }
        }
        if (isFunction(urlTemplate)) {
            return urlTemplate(x, y, z, domain);
        }
        const data = {
            'x': x,
            'y': y,
            'z': z,
            's': domain
        };
        // @ts-ignore
        if (this.options.token) {
            // @ts-ignore
            data.token = this.options.token;
        }
        // @ts-ignore
        if (this.options.customTags) {
            // @ts-ignore
            extend(data, this.options.customTags);
        }
        return urlTemplate.replace(URL_PATTERN, function (str: string, key: string | number) {
            let value = data[key];

            if (value === undefined) {
                throw new Error('No value provided for variable ' + str);

            } else if (typeof value === 'function') {
                value = value(data);
            }
            return value;
        });
    }

    /**
     * Clear the layer
     * @return this
     */
    clear() {
        if (this._renderer) {
            this._renderer.clear();
        }
        if (this.tileInfoCache) {
            this.tileInfoCache.reset();
        }
        /**
         * clear event, fired when tile layer is cleared.
         *
         * @event TileLayer#clear
         * @type {Object}
         * @property {String} type - clear
         * @property {TileLayer} target - tile layer
         */
        this.fire('clear');
        return this;
    }

    /**
     * Export the tile layer's profile json. <br>
     * Layer's profile is a snapshot of the layer in JSON format. <br>
     * It can be used to reproduce the instance by [fromJSON]{@link Layer#fromJSON} method
     * @return layer's profile JSON
     */
    toJSON(): LayerJSONType {
        const profile = {
            'type': this.getJSONType(),
            'id': this.getId(),
            'options': this.config()
        };
        return profile;
    }

    /**
     * Get tilelayer's spatial reference.
     * @returns spatial reference
     */
    getSpatialReference(): SpatialReference {
        const map = this.getMap();
        if (map && (!this.options['spatialReference'] || SpatialReference.equals(this.options['spatialReference'], map.options['spatialReference']))) {
            return map.getSpatialReference();
        }
        if (this._sr) {
            return this._sr;
        }
        let config = this.options['spatialReference'];
        if (isString(config)) {
            config = SpatialReference.getPreset(config);
            if (!config) {
                throw new Error(`Unsupported spatial reference: ${this.options['spatialReference']}, possible values: ${SpatialReference.getAllPresets().join()}`);
            }
        }
        this._sr = new SpatialReference(config);
        this._srMinZoom = this._sr.getMinZoom();
        this._srMaxZoom = this._sr.getMaxZoom();
        this._hasOwnSR = this._sr.toJSON().projection !== map.getSpatialReference().toJSON().projection;
        return this._sr;
    }

    getMinZoom(): number {
        const minZoom = this.options['minZoom'] || 0;
        const sr = this._spatialRef || this.getSpatialReference();
        if (sr !== this.getMap().getSpatialReference()) {
            return Math.max(minZoom, this._srMinZoom);
        }
        return minZoom;
    }

    getMaxZoom(): number {
        const sr = this._spatialRef || this.getSpatialReference();
        if (sr !== this.getMap().getSpatialReference()) {
            return Math.min(super.getMaxZoom(), this._srMaxZoom);
        }
        return super.getMaxZoom();
    }

    //@internal
    _getTileZoom(zoom: number): number {
        if (!this._hasOwnSR) {
            const res0 = this.getMap().getResolution(zoom);
            const res1 = this.getSpatialReference().getResolution(zoom);
            const dz = Math.log(res1 / res0) * Math.LOG2E; // polyfill of Math.log2
            zoom += dz;
        }
        const maxZoom = this.getMaxAvailableZoom();
        if (!isNil(maxZoom) && zoom > maxZoom) {
            zoom = maxZoom;
        }
        if (!isInteger(zoom)) {
            zoom = Math.round(zoom);
        }
        zoom = Math.max(0, zoom);
        return zoom;
    }

    /**
     * Get tileLayer's max available zoom, either options['maxAvailableZoom'] or spatialReference's maxZoom
     *
     * @returns
     **/
    getMaxAvailableZoom(): number {
        const sr = this._spatialRef || this.getSpatialReference();
        return this.options['maxAvailableZoom'] || sr && sr.getMaxZoom();
    }

    //@internal
    _getTiles(
        tileZoom: number,
        containerExtent: PointExtent,
        cascadeLevel: number,
        parentRenderer: any,
        ignoreMinZoom?: boolean
    ): TileGridType {
        // rendWhenReady = false;
        const map = this.getMap();
        let z = tileZoom;
        // @ts-ignore
        let frustumMatrix = map.projViewMatrix;
        const canSplitTile = map.getResolution(tileZoom) / map.getResolution(tileZoom - 1) === 0.5;
        if (cascadeLevel < 2) {
            if (cascadeLevel === 0 && canSplitTile) {
                // cascadeLevel为0时，查询父级瓦片，再对父级瓦片split
                z -= 1;
            }
            // @ts-ignore
            frustumMatrix = cascadeLevel === 0 ? map.cascadeFrustumMatrix0 : cascadeLevel === 1 ? map.cascadeFrustumMatrix1 : map.projViewMatrix;
        }
        const zoom = z + this.options['zoomOffset'];
        const offset: any = this._getTileOffset(z),
            hasOffset = offset[0] || offset[1];
        const emptyGrid: TileGridType = {
            'zoom': z,
            'extent': null,
            'offset': offset,
            'tiles': []
        };
        if (zoom < 0) {
            return emptyGrid;
        }
        if (!map || !this.isVisible() || !map.width || !map.height) {
            return emptyGrid;
        }
        if (!ignoreMinZoom) {
            const minZoom = this.getMinZoom(),
                maxZoom = this.getMaxZoom();
            if (!isNil(minZoom) && z < minZoom ||
                !isNil(maxZoom) && z > maxZoom) {
                return emptyGrid;
            }
        }
        const tileConfig = this._getTileConfig();
        if (!tileConfig) {
            return emptyGrid;
        }
        //$$$
        const tileOffsets = {
            zoom: offset
        };
        const sr = this._spatialRef || this.getSpatialReference();
        const res = sr.getResolution(z);
        // const glScale = res / map.getGLRes();
        let glScale;
        if (this._hasOwnSR) {
            glScale = map.getGLScale(z);
        } else {
            glScale = res / map.getGLRes();
        }

        const repeatWorld = !this._hasOwnSR && this.options['repeatWorld'] &&
            // globe 模式禁用世界副本：球面上只有一个世界
            !(map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0);

        const extent2d = this._convertToExtent2d(containerExtent);
        // const innerExtent2D = this._getInnerExtent(z, containerExtent, extent2d)._add(offset);
        // extent2d._add(offset);

        const maskExtent = this._getMask2DExtent();
        if (maskExtent) {
            const intersection = maskExtent.intersection(extent2d);
            if (!intersection) {
                return emptyGrid;
            }
            // @ts-ignore
            containerExtent = intersection.convertTo(c => map._pointToContainerPoint(c, undefined, 0, TEMP_POINT));
        }
        //Get description of center tile including left and top offset
        const prjCenter = map._containerPointToPrj(containerExtent.getCenter() as Point, TEMP_POINT0);
        const centerPoint = map._prjToPoint(prjCenter, z, TEMP_POINT1);
        let c;
        if (hasOffset) {
            c = this._project(map._pointToPrj(centerPoint._add(offset), z, TEMP_POINT1), TEMP_POINT1);
        } else {
            c = this._project(prjCenter, TEMP_POINT1);
        }
        // globe 投影：上面的 prjCenter 由 containerExtent 中心反算而来，而 globe 分支传入的是
        // 可能失真的「虚拟容器范围」（高俯仰下膨胀几十倍），中心会偏离真实地图中心。
        // 直接取地图中心，保证与下方 pmin/pmax（球面可见经纬度包围盒）同一口径。
        const isGlobeOn = !!(map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0);
        if (isGlobeOn && !hasOffset) {
            // _getPrjCenter() 不接受 out 参数，直接返回地图内部复用的 this._prjCenter；
            // 拷贝一份再往下传，避免下游误改地图中心。
            const prjCenter = map._getPrjCenter();
            GLOBE_TILE_CENTER.set(prjCenter.x, prjCenter.y);
            c = this._project(GLOBE_TILE_CENTER, GLOBE_TILE_CENTER_OUT);
        }

        const extentScale = map.getGLScale() / map.getGLScale(z);
        // globe 投影：扫描范围直接取「球面可见经纬度包围盒」，不经过容器坐标。
        // 原路径是 containerExtent 两角 → _containerPointToPoint（**带 pitch 的透视反算，非线性**）
        // → ltTile/rbTile。_globeVisibleContainerExtent 是按「平面反算线性」的假设把经纬度包围盒
        // 反推成容器矩形的，该假设只在 pitch=0 成立：pitch 71° 时反推出的容器范围会膨胀到屏幕的
        // 几十倍（-47660,-57117 → 26949,13171），再经非线性反算外推后完全失真，最后只扫出中心
        // 正下方一行瓦片（17 块 vs 俯视 145 块），屏幕上方大片区域没有任何瓦片可画。
        let pmin, pmax;
        if (isGlobeOn && map._globeVisibleLngLatExtent) {
            const ll = map._globeVisibleLngLatExtent();
            // 经纬度 → 地图投影坐标 →（_project，与原路径同一口径）→ 图层自身的投影坐标。
            // getTileIndex 内部自己做 transformation.transform(pCoord, 1)，输入必须是投影坐标（不是 point）。
            // 【角点约定与原路径一致】pmin 取**左上**(xmin, ymax)、pmax 取**右下**(xmax, ymin)：
            // 下方 top/bottom 的扫描方向推导依赖「lt 在上、rb 在下」，颠倒后两个方向都被
            // Math.max(0, …) 截成 0，只剩中心一行瓦片。
            // 经纬度包围盒 x 跨反经线时（xmin > xmax）_globeVisibleLngLatExtent 已归一为全经度范围。
            // 【两角必须各用独立的临时对象】_project 在图层无自有 SR 时**原样返回入参**，若两路的
            // out 共用同一个对象，第二次赋值会覆盖第一次，lt/rb 得到同一个点 → top/left 恒为 0，
            // 只剩中心往右下的一小块瓦片（实测 z11.5 俯视 44 块，应为 125 块）。
            pmin = this._project(map.getProjection().project(new Coordinate(ll.xmin, ll.ymax), GLOBE_TILE_PRJ_MIN), GLOBE_TILE_PMIN);
            pmax = this._project(map.getProjection().project(new Coordinate(ll.xmax, ll.ymin), GLOBE_TILE_PRJ_MAX), GLOBE_TILE_PMAX);
        } else {
            TEMP_POINT2.x = extent2d.xmin * extentScale;
            TEMP_POINT2.y = extent2d.ymax * extentScale;
            TEMP_POINT3.x = extent2d.xmax * extentScale;
            TEMP_POINT3.y = extent2d.ymin * extentScale;
            pmin = this._project(map._pointToPrj(TEMP_POINT2._add(offset), z, TEMP_POINT2), TEMP_POINT2);
            pmax = this._project(map._pointToPrj(TEMP_POINT3._add(offset), z, TEMP_POINT3), TEMP_POINT3);
        }

        const centerTile = tileConfig.getTileIndex(c, res, repeatWorld);
        const ltTile = tileConfig.getTileIndex(pmin, res, repeatWorld);
        const rbTile = tileConfig.getTileIndex(pmax, res, repeatWorld);

        // globe 投影：球面可见范围的虚拟容器范围可能**跨越中心**（ltTile 在中心下方、
        // rbTile 在中心上方），此时用 Math.abs 推算 top/bottom 会丢失方向，扫描到错误一侧
        // （表现为南半球瓦片行完全不被扫描、球体下半部缺失）。
        // globe 下直接用 ltTile/rbTile 的实际索引范围（带符号）。
        let top, bottom, left, right;
        if (isGlobeOn) {
            // getNeighorTileIndex 的 y = tileY - scale.y * offsetY，即 i 为正 → y 减小。
            // 因此 i=-top 对应 y 增大（下方），i=+bottom 对应 y 减小（上方）。
            top = Math.max(0, rbTile.idy - centerTile.idy);      // 向下（y 增大）
            bottom = Math.max(0, centerTile.idy - ltTile.idy);   // 向上（y 减小）
            left = Math.max(0, centerTile.idx - ltTile.idx);
            right = Math.max(0, rbTile.idx - centerTile.idx);
        } else {
            // Number of tiles around the center tile
            top = Math.ceil(Math.abs(centerTile.idy - ltTile.idy));
            left = Math.ceil(Math.abs(centerTile.idx - ltTile.idx));
            bottom = Math.ceil(Math.abs(centerTile.idy - rbTile.idy));
            right = Math.ceil(Math.abs(centerTile.idx - rbTile.idx));
        }
        const allCount = (top + bottom + 1) * (left + right + 1);
        const tileSize = this.getTileSize();
        const renderer = this.getRenderer() || parentRenderer,
            scale = this._getTileConfig().tileSystem.scale;
        const tiles = [], extent = new PointExtent();
        const tilePoint = new Point(0, 0);
        // globe 投影：球面上一行瓦片的可见性**不是连续区间**（地平线背面、极点附近都会
        // 造成中间可见两侧不可见、或左侧可见右侧被裁）。下面的「从左往右找到第一块可见
        // 就跳到最右、再从右往左」双向扫描优化假设连续区间，会漏掉中间/左侧的可见瓦片，
        // 表现为球体下半部大片缺失（z3 的 y=3 行只调度到中间 3 块）。globe 下改为逐块判定。
        for (let i = -top; i <= bottom; i++) {
            let j = -left;
            let leftVisitEnd = -Infinity;
            let rightVisitEnd = false;
            while (j >= leftVisitEnd && j <= right) {
                const idx = tileConfig.getNeighorTileIndex(centerTile.idx, centerTile.idy, j, i, res, repeatWorld);
                if (leftVisitEnd === -Infinity) {
                    //从左往右遍历中
                    j++;
                } else {
                    //从右往左遍历中
                    j--;
                }
                const tileId = this._getTileId(idx.idx, idx.idy, z);
                if (idx.out || this._visitedTiles && this._visitedTiles.has(tileId)) {
                    continue;
                }
                //unique id of the tile
                let tileInfo = renderer && renderer.isTileCachedOrLoading(tileId);
                if (tileInfo) {
                    tileInfo = tileInfo.info;
                }

                let p;
                if (tileInfo) {
                    const { extent2d } = tileInfo;
                    tilePoint.set(extent2d.xmin, extent2d.ymax);
                    p = tilePoint;
                } else if (!this._hasOwnSR) {
                    p = tileConfig.getTilePointNW(idx.x, idx.y, res);
                    // const pnw = tileConfig.getTilePrjNW(idx.x, idx.y, res);
                    // p = map._prjToPoint(this._unproject(pnw, TEMP_POINT3), z);
                } else {
                    const pnw = tileConfig.getTilePrjNW(idx.x, idx.y, res);
                    p = map._prjToPoint(this._unproject(pnw, TEMP_POINT3), z);
                }

                let width, height;
                if (!this._hasOwnSR) {
                    width = tileSize.width;
                    height = tileSize.height;
                } else {
                    let pp;
                    if (!this._hasOwnSR) {
                        pp = tileConfig.getTilePointSE(idx.x, idx.y, res);
                    } else {
                        const pse = tileConfig.getTilePrjSE(idx.x, idx.y, res);
                        pp = map._prjToPoint(this._unproject(pse, TEMP_POINT3), z, TEMP_POINT3);
                    }
                    width = Math.ceil(Math.abs(pp.x - p.x));
                    height = Math.ceil(Math.abs(pp.y - p.y));
                }
                const dx = scale.x * (idx.idx - idx.x) * width,
                    dy = scale.y * (idx.idy - idx.y) * height;
                if (!tileInfo && (dx || dy)) {
                    p._add(dx, dy);
                }


                const tileExtent = tileInfo && tileInfo.extent2d || new PointExtent(p.x, p.y - height, p.x + width, p.y);
                // if (hasOffset) {
                //     tileExtent.set(p.x, p.y - height, p.x + width, p.y);
                // }
                if (isGlobeOn) {
                    // globe：逐块判定，不走双向扫描（见上方注释）
                    if (this._isTileInExtent(frustumMatrix, tileExtent, offset, glScale)) {
                        const tileRes = this._hasOwnSR ? map._getResolution(z) : res;
                        if (this._visitedTiles && cascadeLevel === 0) {
                            this._visitedTiles.add(tileId);
                        }
                        if (!tileInfo) {
                            tileInfo = this.createTileNode(idx.x, idx.y, z, idx.idx, idx.idy, tileRes, 0, null, tileExtent, tileId);
                        } else {
                            tileInfo.offset[0] = offset[0];
                            tileInfo.offset[1] = offset[1];
                        }
                        tiles.push(tileInfo);
                        extent._combine(tileExtent);
                    }
                    continue;
                }
                if (allCount <= 4 || rightVisitEnd || this._isTileInExtent(frustumMatrix, tileExtent, offset, glScale)) {
                    const tileRes = this._hasOwnSR ? map._getResolution(z) : res;
                    if (this._visitedTiles && cascadeLevel === 0) {
                        this._visitedTiles.add(tileId);
                    }
                    if (canSplitTile && cascadeLevel === 0) {
                        this._splitTiles(frustumMatrix, tiles, renderer, idx as unknown as TileNodeType, z + 1, tileRes, tileExtent, dx, dy, tileOffsets);
                        extent._combine(tileExtent);
                    } else {
                        if (!tileInfo) {
                            tileInfo = this.createTileNode(idx.x, idx.y, z, idx.idx, idx.idy, tileRes, 0, null, tileExtent, tileId);
                        } else {
                            tileInfo.offset[0] = offset[0];
                            tileInfo.offset[1] = offset[1];
                        }

                        tiles.push(tileInfo);
                        extent._combine(tileExtent);
                    }
                    if (leftVisitEnd === -Infinity) {
                        //从左往右第一次遇到可视的瓦片，改为从右往左遍历
                        leftVisitEnd = j;
                        j = right;// - Math.max(j - -left - 4, 0);
                        // rightVisitEnd = true;
                    } else if (!rightVisitEnd) {
                        //从右往左第一次遇到可视瓦片，之后的瓦片全部可视
                        rightVisitEnd = true;
                    }
                }
            }
        }

        if (tiles.length) {
            //sort tiles according to tile's distance to center
            const center = map._containerPointToPoint(containerExtent.getCenter() as Point, z, TEMP_POINT)._add(offset);
            const point0 = new Point(0, 0);
            const point1 = new Point(0, 0);
            tiles.sort(function (a, b) {
                point0.set((a.extent2d.xmin + a.extent2d.xmax) / 2, (a.extent2d.ymin + a.extent2d.ymax) / 2);
                point1.set((b.extent2d.xmin + b.extent2d.xmax) / 2, (b.extent2d.ymin + b.extent2d.ymax) / 2);
                return point0.distanceTo(center) - point1.distanceTo(center);
            });
        }
        return {
            'offset': offset,
            'zoom': tileZoom,
            'extent': extent,
            'tiles': tiles
        } as TileGridType;
    }

    //@internal
    _convertToExtent2d(containerExtent: PointExtent) {
        const map = this.getMap();
        return containerExtent.convertTo(c => {
            let result;
            if (c.y > 0 && c.y < map.height) {
                const key = (c.x === 0 ? 0 : 1) + c.y;
                if (!this._coordCache[key]) {
                    this._coordCache[key] = map._containerPointToPoint(c);
                }
                result = this._coordCache[key];
            }
            result = map._containerPointToPoint(c, undefined, TEMP_POINT);
            return result;
        });
    }

    //@internal
    _splitTiles(
        frustumMatrix: Matrix4,
        tiles: TileNodeType[],
        renderer: any,
        tileIdx: TileNodeType,
        z: number,
        res: number,
        tileExtent: PointExtent,
        dx?: number,
        dy?: number,
        tileOffsets?: Record<string, TileOffsetType>
    ) {
        // const hasOffset = offset[0] || offset[1];
        const yOrder = this._getTileConfig().tileSystem.scale.y;
        const glScale = this.getMap().getGLScale(z);
        //yOrder < 0，用左上角，大于0时，用左下角
        const corner = TEMP_POINT4.set(tileExtent.xmin * 2, yOrder < 0 ? tileExtent.ymax * 2 : tileExtent.ymin * 2);
        const w = tileExtent.getWidth();
        const h = tileExtent.getHeight();
        const idx = tileIdx.idx * 2;
        const idy = tileIdx.idy * 2;
        const x = tileIdx.x * 2;
        const y = tileIdx.y * 2;

        let tile = this._checkAndAddTile(frustumMatrix, renderer, idx, idy, x, y, z, res, 0, 0, w, h, corner, glScale, tileOffsets);
        if (tile) tiles.push(tile);
        tile = this._checkAndAddTile(frustumMatrix, renderer, idx, idy, x, y, z, res, 0, 1, w, h, corner, glScale, tileOffsets);
        if (tile) tiles.push(tile);
        tile = this._checkAndAddTile(frustumMatrix, renderer, idx, idy, x, y, z, res, 1, 0, w, h, corner, glScale, tileOffsets);
        if (tile) tiles.push(tile);
        tile = this._checkAndAddTile(frustumMatrix, renderer, idx, idy, x, y, z, res, 1, 1, w, h, corner, glScale, tileOffsets);
        if (tile) tiles.push(tile);
    }

    //@internal
    _checkAndAddTile(
        frustumMatrix: Matrix4,
        renderer: any,
        idx: number,
        idy: number,
        x: number,
        y: number,
        z: number,
        res: number,
        i: number,
        j: number,
        w: number,
        h: number,
        corner: Point,
        glScale: number,
        tileOffsets: Record<string, TileOffsetType>
    ) {
        const tileId = this._getTileId(idx + i, idy + j, z);
        if (this._visitedTiles && this._visitedTiles.has(tileId)) {
            return null;
        }
        let offset = tileOffsets[z];
        if (!offset) {
            offset = tileOffsets[z] = this._getTileOffset(z);
        }
        const yOrder = this._getTileConfig().tileSystem.scale.y;
        const childExtent = new PointExtent(corner.x + i * w, corner.y + yOrder * j * h, corner.x + (i + 1) * w, corner.y + yOrder * (j + 1) * h);
        if (/*!rightVisitEnd && */
            !this._isSplittedTileInExtent(frustumMatrix, childExtent, offset, glScale)) {
            return null;
        }
        const childRes = res / 2;
        const tileCache: TileCacheType = renderer && renderer.isTileCachedOrLoading(tileId);
        let tileInfo: TileNodeType;
        if (!tileCache) {
            //reserve point caculated by tileConfig
            //so add offset because we have p._sub(offset) and p._add(dx, dy) if hasOffset
            tileInfo = this.createTileNode(x + i, y + j, z, idx + i, idx + y, childRes, 0, null, childExtent, tileId);
        } else {
            tileInfo = tileCache.info;
        }
        return tileInfo;
    }

    //@internal
    _getTileOffset(...params: number[]): TileOffsetType {
        // offset result can't be cached, as it varies with map's center.
        let offset = this.options['offset'];
        if (!offset) {
            return [0, 0];
        }
        if (isFunction(offset)) {
            offset = offset.call(this, ...params);
        }
        if (isNumber(offset)) {
            offset = [offset, offset];
        }
        return (offset as [number, number]) || [0, 0];
    }

    getTileId(x: number, y: number, zoom: number, id: string): string {
        return this._getTileId(x, y, zoom, id);
    }

    //@internal
    _getTileId(x: number, y: number, zoom: number, id?: string): string {
        //id is to mark GroupTileLayer's child layers
        return `${id || this.getId()}_${x}_${y}_${zoom}`;
    }


    //@internal
    _project(pcoord: Coordinate, out: Point) {
        if (this._hasOwnSR) {
            const map = this.getMap();
            const mapProjection = map.getProjection();
            const sr = this._spatialRef || this.getSpatialReference();
            const projection = sr.getProjection();
            return projection.project(mapProjection.unproject(pcoord, out), out);
        } else {
            return pcoord;
        }
    }

    //@internal
    _unproject(pcoord: Coordinate, out: Point) {
        if (this._hasOwnSR) {
            const map = this.getMap();
            const sr = this._spatialRef || this.getSpatialReference();
            const mapProjection = map.getProjection();
            const projection = sr.getProjection();
            return mapProjection.project(projection.unproject(pcoord, out), out);
        } else {
            return pcoord;
        }
    }

    /**
     * initialize [tileConfig]{@link TileConfig} for the tilelayer
     * @private
     */
    //@internal
    _initTileConfig() {
        const map = this.getMap(),
            tileSize = this.getTileSize();
        const sr = this.getSpatialReference();
        const projection = sr.getProjection(),
            fullExtent = sr.getFullExtent();
        // @ts-ignore
        this._defaultTileConfig = new TileConfig(map, TileSystem.getDefault(projection), fullExtent, tileSize);
        if (this.options.hasOwnProperty('tileSystem')) {
            // @ts-ignore
            this._tileConfig = new TileConfig(map, this.options['tileSystem'], fullExtent, tileSize);
        }
        //inherit baselayer's tileconfig
        // if (map && !this._tileConfig &&
        //     mapSr === sr &&
        //     map.getBaseLayer() &&
        //     map.getBaseLayer() !== this &&
        //     map.getBaseLayer()._getTileConfig &&
        //     map.getBaseLayer().getSpatialReference() === mapSr) {
        //     const base = map.getBaseLayer()._getTileConfig();
        //     this._tileConfig = new TileConfig(map, base.tileSystem, base.fullExtent, tileSize);
        // }
        delete this._rootNodes;
        delete this._tileFullExtent;
        delete this._disablePyramid;
    }

    //@internal
    _getTileConfig(): TileConfig {
        if (!this._defaultTileConfig) {
            this._initTileConfig();
        }
        return this._tileConfig || this._defaultTileConfig;
    }

    //@internal
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _bindMap(args?: any) {
        this._onSpatialReferenceChange();
        // eslint-disable-next-line prefer-rest-params
        return super._bindMap.apply(this, arguments);
    }

    //@internal
    _isTileInExtent(frustumMatrix: Matrix4, tileExtent: PointExtent, offset: TileOffsetType, glScale: number) {
        const map = this.getMap();

        // globe 投影：平面 AABB 盒剔除无意义（球面形变在 GPU 完成），改用
        // 「视锥粗剔除（球面矩阵）+ 地平线平面精确剔除」，按球面瓦片覆盖判定；
        // TILE_BOX 的 xy 为 mercator 平面坐标，
        // 球面位置由 _tileCornersToSphere 现场求出。
        if (map._globeTransition > 0 && map._globeTransitionAtZoom && map._globeTransitionAtZoom() > 0) {
            return this._isTileInGlobeExtent(tileExtent, offset, glScale);
        }

        let matrix: Matrix4;
        if (frustumMatrix !== map.projViewMatrix) {
            const tileCenter = tileExtent.getCenter(TEMP_POINT6)._sub(offset[0], offset[1])._multi(glScale);
            vec3.set((ARR3 as Vector3), tileCenter.x, tileCenter.y, 0);
            const ndc = vec3.transformMat4(ARR3, ARR3, map.projViewMatrix);
            //地图中心下方的瓦片与 map.projViewMatrix 比较
            //地图中心上方的瓦片与 map.cascadeFrustumMatrix 比较
            matrix = ndc[1] < 0 ? map.projViewMatrix : frustumMatrix;
        } else {
            matrix = map.projViewMatrix;
        }

        TILE_BOX[0][0] = (tileExtent.xmin - offset[0]) * glScale;
        TILE_BOX[0][1] = (tileExtent.ymin - offset[1]) * glScale;
        TILE_BOX[0][2] = 0;
        TILE_BOX[1][0] = (tileExtent.xmax - offset[0]) * glScale;
        TILE_BOX[1][1] = (tileExtent.ymax - offset[1]) * glScale;
        TILE_BOX[1][2] = 0;
        return intersectsBox(matrix, TILE_BOX);
    }

    /**
     * globe 投影下的瓦片可见性判定：
     * 1. 瓦片四角球面点过地平线裁剪平面（背面剔除，按地平线平面判定）；
     * 2. 通过者再过球面矩阵视锥剔除（防极点边缘误留）。
     */
    //@internal
    _isTileInGlobeExtent(tileExtent: PointExtent, offset: TileOffsetType, glScale: number, _zoom?: number): boolean {
        const map = this.getMap();
        const plane = map._globeHorizonPlane;
        const matrix = map._globeProjViewMatrix;
        if (!plane || !matrix) {
            // globe 矩阵尚未就绪，退回平面剔除避免整层消失
            TILE_BOX[0][0] = (tileExtent.xmin - offset[0]) * glScale;
            TILE_BOX[0][1] = (tileExtent.ymin - offset[1]) * glScale;
            TILE_BOX[0][2] = 0;
            TILE_BOX[1][0] = (tileExtent.xmax - offset[0]) * glScale;
            TILE_BOX[1][1] = (tileExtent.ymax - offset[1]) * glScale;
            TILE_BOX[1][2] = 0;
            return intersectsBox(map.projViewMatrix, TILE_BOX);
        }
        const V = GLOBE_TMP_VEC;
        // 瓦片采样点 → mercator 归一化坐标 [0,1]²：
        // tileExtent 是 2D point 空间（当前 tile zoom 分辨率下的像素坐标），
        // 必须经 map._pointToPrj 转成 mercator 投影坐标（米）再归一化，
        // 不能直接除以 fullExtent 尺寸（point 与 mercator 米差一个分辨率系数）。
        const fullExtent = map.getFullExtent();
        const extentWidth = (fullExtent.right - fullExtent.left) || 1;
        const extentHeight = (fullExtent.top - fullExtent.bottom) || 1;
        // 【世界副本守卫】球面上只有一个世界：TileConfig._getTileFullIndex 把世界右/下边界
        // 所在的瓦片索引也计入合法范围（z3 的 x=8、y=8），平面模式下它们在视锥外自然被剔除，
        // 但 globe 下 x=8 经 mercator 归一化后会绕回 x=0 的经度区间——与 x=0 瓦片在同一位置
        // 双重绘制，在球体掠射边缘叠成一圈亮边（反经线侧从极到极的锯齿弧）。
        // 瓦片任一角超出世界范围即剔除（留半像素容差吸收浮点误差）。
        const prjRes = glScale * map.getGLRes();
        const prjNW = map._pointToPrjAtRes(TEMP_POINT0.set(tileExtent.xmin, tileExtent.ymax), prjRes, GLOBE_TMP_COORD2);
        const prjSE = map._pointToPrjAtRes(TEMP_POINT0.set(tileExtent.xmax, tileExtent.ymin), prjRes, GLOBE_TMP_COORD3);
        const tol = prjRes * 0.5;
        if (prjNW.x < fullExtent.left - tol || prjSE.x > fullExtent.right + tol ||
            prjNW.y > fullExtent.top + tol || prjSE.y < fullExtent.bottom - tol) {
            return false;
        }
        // 【必须用 5×5 采样而非仅四角】低 zoom 的瓦片很大（z3 一块跨 45° 经度、
        // 纬度跨 25°），球面上是显著弯曲的曲面：四角可能全在地平线背面或视口之外，
        // 而瓦片中部（如跨越赤道/南纬 30° 的部分）明明可见。仅判四角会整块误杀，
        // 表现为球体下半部大片缺失（y=3/4/5 行瓦片大量漏调度）。
        const SAMPLES = 5;
        const samplePts: number[] = [];
        for (let si = 0; si < SAMPLES; si++) {
            for (let sj = 0; sj < SAMPLES; sj++) {
                samplePts.push(
                    tileExtent.xmin + (tileExtent.xmax - tileExtent.xmin) * si / (SAMPLES - 1),
                    tileExtent.ymin + (tileExtent.ymax - tileExtent.ymin) * sj / (SAMPLES - 1)
                );
            }
        }
        // 地平线剔除：顶点着色器在单位球空间用地平线平面裁掉背面半球，
        // CPU 侧用同一判据（单位球面向量 n·p + d >= 0 为可见侧）
        let anyVisible = false;
        for (let i = 0; i < samplePts.length; i += 2) {
            const prj = map._pointToPrjAtRes(new Point(samplePts[i], samplePts[i + 1]), glScale * map.getGLRes(), GLOBE_TMP_COORD2);
            const mx = (prj.x - fullExtent.left) / extentWidth;
            const my = (fullExtent.top - prj.y) / extentHeight;
            mercator01ToSphereVector(mx, my, 1, 1, V);
            const d = plane[0] * V[0] + plane[1] * V[1] + plane[2] * V[2] + plane[3];
            if (d >= 0) {
                anyVisible = true;
                break;
            }
        }
        if (!anyVisible) {
            return false;
        }
        // 视锥粗剔除：球面点变换到 NDC，采样点全部在一侧时剔除。
        // 【输入必须是单位球向量，不能再乘 R】_globeProjViewMatrix 的链末已含 scale(R)
        // （见 Map._calcGlobeMatrices：顶点着色器输出单位球向量、由矩阵放大到渲染单位）。
        // 此前这里写成 V * R，经矩阵再放大一次 R → 顶点被放大到 R²（≈7e9），投影到 NDC 后
        // 几乎全部落在 ±1.2 之外，可见瓦片被整块误杀（z3 下 y≥5 行与 y=3/4 行大半被剔除，
        // 表现为球体南半球/右下方大片缺失、轮廓呈瓦片状缺口）。
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        // 是否有采样点落在相机后方（w ≤ 0）。有的话下面的 NDC 包围盒不完整，不能据此放行
        let anyBehind = false;
        for (let i = 0; i < samplePts.length; i += 2) {
            const prj = map._pointToPrjAtRes(new Point(samplePts[i], samplePts[i + 1]), glScale * map.getGLRes(), GLOBE_TMP_COORD2);
            const mx = (prj.x - fullExtent.left) / extentWidth;
            const my = (fullExtent.top - prj.y) / extentHeight;
            mercator01ToSphereVector(mx, my, 1, 1, V);
            const x = V[0];
            const y = V[1];
            const z = V[2];
            const cw = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
            if (cw <= 0) {
                // 顶点在相机后方：NDC 无意义，跳过，但记下来（见下方兜底）
                anyBehind = true;
                continue;
            }
            const cx = (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / cw;
            const cy = (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / cw;
            if (cx < minX) {
                minX = cx;
            }
            if (cx > maxX) {
                maxX = cx;
            }
            if (cy < minY) {
                minY = cy;
            }
            if (cy > maxY) {
                maxY = cy;
            }
        }
        if (minX === Infinity || anyBehind) {
            // 【屏幕空间兜底】有采样点在相机后方时，上面的 NDC 包围盒不完整，不能据此下结论。
            // 此前这里是「保守保留」：贴地相机 + 高俯仰（z11.5 / pitch 71°）下大量屏幕外瓦片的
            // 采样点恰好落在相机后方，被跳过后剩下的点看着都在屏内 → 全部放行，调度集从真实
            // 可见的 251 块膨胀到 1435 块，塞不进容量 ~192 的瓦片缓存，互相驱逐（thrashing），
            // 一张都加载不完（loaded=0），主线程每帧 800ms+，表现为整页卡死。
            // 改用球面正投影把采样点投到屏幕像素，任一点落在视口（留 10% 余量）即视为可见。
            const mapW = map.width || 1, mapH = map.height || 1;
            const marginX = mapW * 0.1, marginY = mapH * 0.1;
            for (let i = 0; i < samplePts.length; i += 2) {
                const prj = map._pointToPrjAtRes(new Point(samplePts[i], samplePts[i + 1]), glScale * map.getGLRes(), GLOBE_TMP_COORD2);
                const mx = (prj.x - fullExtent.left) / extentWidth;
                const my = (fullExtent.top - prj.y) / extentHeight;
                mercator01ToSphereVector(mx, my, 1, 1, V);
                const lngLat = sphereVectorToLngLat(V, GLOBE_TMP_COORD3);
                if (!map._sphereCoordToContainerPoint) {
                    return true;
                }
                const sp = map._sphereCoordToContainerPoint(lngLat, GLOBE_SCREEN_PT);
                if (sp && isFinite(sp.x) && isFinite(sp.y) &&
                    sp.x > -marginX && sp.x < mapW + marginX &&
                    sp.y > -marginY && sp.y < mapH + marginY) {
                    return true;
                }
            }
            return minX === Infinity ? false : !(maxX < -1.2 || minX > 1.2 || maxY < -1.2 || minY > 1.2);
        }
        if (maxX < -1.2 || minX > 1.2 || maxY < -1.2 || minY > 1.2) {
            return false;
        }
        return true;
    }

    //@internal
    _isSplittedTileInExtent(frustumMatrix: any, tileExtent: PointExtent, offset: TileOffsetType, glScale: number): boolean {
        const map = this.getMap();
        TILE_BOX[0][0] = (tileExtent.xmin - offset[0]) * glScale;
        TILE_BOX[0][1] = (tileExtent.ymin - offset[1]) * glScale;
        TILE_BOX[0][2] = 0;
        TILE_BOX[1][0] = (tileExtent.xmax - offset[0]) * glScale;
        TILE_BOX[1][1] = (tileExtent.ymax - offset[1]) * glScale;
        TILE_BOX[1][2] = 0;
        return intersectsBox(map.projViewMatrix, TILE_BOX);
    }

    getEvents() {
        return {
            'spatialreferencechange': this._onSpatialReferenceChange
        };
    }

    //@internal
    _onSpatialReferenceChange() {
        delete this._tileConfig;
        delete this._defaultTileConfig;
        delete this._sr;
        delete this._srMinZoom;
        delete this._hasOwnSR;
        delete this._rootNodes;
        if (this.tileInfoCache) {
            this.tileInfoCache.reset();
        }
        const renderer = this.getRenderer();
        if (renderer) {
            renderer.clear();
        }
    }

    /**
     * Get layer's polygonOffset count
     * @return
     */
    getPolygonOffsetCount(): number {
        return 2;
    }

    /**
     * Get layer's base polygon offset
     * @return
     */
    getPolygonOffset(): number {
        return this._polygonOffset || 0;
    }

    /**
     * Set layer's base polygon offset, called by GroupGLLayer
     * @param offset polygon offset
     * @return
     */
    setPolygonOffset(offset: number) {
        this._polygonOffset = offset;
        return this;
    }

    getRenderer() {
        return super.getRenderer() as TileLayerCanvasRenderer;
    }

    //@internal
    _getTileBBox(tile: TileNodeType): BBOX | null {
        const map = this.getMap();
        if (!map) {
            return;
        }

        const extent2d = tile.extent2d;
        const offset = tile.offset || [0, 0];
        if (!extent2d) {
            return;
        }
        const res = tile.res;
        const [offsetX, offsetY] = offset;

        let { xmin, ymin, xmax, ymax } = extent2d;
        xmin -= offsetX;
        xmax -= offsetX;
        ymin -= offsetY;
        ymax -= offsetY;
        const pmin = new Point(xmin, ymin),
            pmax = new Point(xmax, ymax);
        const min = map.pointAtResToCoordinate(pmin, res, TEMP_POINT0),
            max = map.pointAtResToCoordinate(pmax, res, TEMP_POINT1);
        return [min.x, min.y, max.x, max.y];

    }

    //@internal
    _tileInMask(tile: TileNodeType): boolean {
        const mask = this.getMask();
        if (!mask) {
            return true;
        }
        const maskType = mask.type;
        if (!maskType || maskType.indexOf('Polygon') === -1) {
            return true;
        }
        const maskGeoJSON = this._maskGeoJSON;
        if (!maskGeoJSON || !maskGeoJSON.geometry) {
            return true;
        }
        const { coordinates, type } = maskGeoJSON.geometry;
        if (!coordinates || !type) {
            return true;
        }
        if (type.indexOf('Polygon') === -1) {
            return true;
        }
        if (!maskGeoJSON.bbox) {
            const extent = mask.getExtent();
            if (!extent) {
                return true;
            }
            maskGeoJSON.bbox = [extent.xmin, extent.ymin, extent.xmax, extent.ymax];
        }
        const tileBBOX = this._getTileBBox(tile);
        if (!tileBBOX) {
            return true;
        }
        return bboxInMask(tileBBOX, this._maskGeoJSON);
    }

    //@internal
    _debugTile(tile: TileNodeType | TileNodeType[], name?: string, debugOn?: boolean) {
        if (this.options['debugTile']) {
            if (Array.isArray(tile)) {
                for (let i = 0; i < tile.length; i++) {
                    if (!tile[i]) {
                        continue;
                    }
                    this._debugTile(tile[i], name + ' at ' + i, debugOn);
                }
                return;
            }
            if (!tile) {
                return;
            }
            const { x, y, z } = this.options['debugTile'];
            if (tile.x === x && tile.y === y && tile.z === z) {
                console.log(`Debug Tile Found in TileLayer.${name}:`, tile);
                if (debugOn) {
                    // eslint-disable-next-line no-debugger
                    debugger
                }
            }
        }
    }
}

TileLayer.registerJSONType('TileLayer');

TileLayer.mergeOptions(options);

export default TileLayer;

//https://wrf.ecse.rpi.edu//Research/Short_Notes/pnpoly.html
// function pnpoly(nvert, vertx, verty, testx, testy) {
//     let i, j, c = 0;
//     for (i = 0, j = nvert - 1; i < nvert; j = i++) {
//         if (((verty[i] > testy) !== (verty[j] > testy)) &&
//            (testx < (vertx[j] - vertx[i]) * (testy - verty[i]) / (verty[j] - verty[i]) + vertx[i])) {
//             c = !c;
//         }
//     }
//     return c;
// }

function distanceToRect(min: number[], max: number[], xyz: number[]): number {
    const dx = Math.max(min[0] - xyz[0], 0, xyz[0] - max[0]);
    const dy = Math.max(min[1] - xyz[1], 0, xyz[1] - max[1]);
    const dz = Math.max(min[2] - xyz[2], 0, xyz[2] - max[2]);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}


function sortingTiles(t0: { z: number; }, t1: { z: number; }): number {
    return t0.z - t1.z;
}

export type TileOffsetType = [number, number];

export type TileNodeType = {
    x: number;
    y: number;
    z: number;
    url: string;
    res: number;
    parent: string;
    offset: TileOffsetType;
    layer: string;
    idy: number;
    idx: number;
    id: string;
    extent2d: PointExtent;
    error: number;
    children: Array<string>;
    minAltitude?: number;
    maxAltitude?: number;
}

export type TileGridType = {
    count?: number;
    extent: PointExtent;
    offset: TileOffsetType;
    parents?: Array<TileNodeType>;
    tiles: Array<TileNodeType>;
    zoom: number;
}

export type TilesType = {
    tileGrids: Array<TileGridType>;
    count: number;
}

export type TileCacheType = {
    info: TileNodeType
}

export type TileRootType = {
    status: 0 | 1;
    error?: string;
    tiles?: Array<TileNodeType>;
    mapWidth?: number;
    mapHeight?: number;
}

export type TileLayerOptionsType = LayerOptionsType & {
    urlTemplate: string | ((...args) => string);
    subdomains?: string[];
    spatialReference?: SpatialReferenceType;
    tileSize?: number | [number, number];
    offset?: number[] | ((...args) => number[]);
    tileSystem?: [number, number, number, number];
    maxAvailableZoom?: number;
    repeatWorld?: boolean;
    background?: boolean;
    placeholder?: boolean | ((...args) => boolean);
    fragmentShader?: string;
    crossOrigin?: string;
    fadeAnimation?: boolean;
    fadeDuration?: number;
    /**
     * §24 背景瓦片最大层级差（0 = 不限制，继承 GlobalConfig）。
     * 注记（烤进栅格瓦片的文字）图层建议设为 1：放大时不再把 z12 的
     * 低层级注记瓦片拉伸 2^6 倍画成巨幅模糊字；新层级注记瓦片到达后
     * 再以 fadeDuration 淡入。缺失注记是短暂的透明空洞，不会产生白块。
     */
    maxBackgroundTileZoomGap?: number;
    debug?: boolean;
    renderer?: 'gl' | 'canvas';
    maxCacheSize?: number;
    dynamicCache?: boolean;
    cascadeTiles?: boolean;
    zoomOffset?: number;
    reloadErrorTileFunction?: (layer: TileLayer, renderer: TileLayerCanvasRenderer, tileInfo: Tile['info'], tileImage: Tile['image']) => void;
    // tileRetryCount?: number;
    errorUrl?: string;
    customTags?: Record<string, any>;
    decodeImageInWorker?: boolean;
    token?: string;
    fetchOptions?: Record<string, any>;
    awareOfTerrain?: boolean;
    bufferPixel?: number;
    depthMask?: boolean;
    loadingLimitOnInteracting?: number;
    loadingLimit?: number;
    clipByPitch?: boolean;
    pyramidMode?: number;
    tileLimitPerFrame?: number;
    tileStackStartDepth?: number;
    tileStackDepth?: number;
    mipmapTexture?: boolean;
    currentTilesFirst?: boolean;
    tileErrorScale?: number;
};

enum TileVisibility {
    OUT_OF_FRUSTUM,
    SCREEN_ERROR_TOO_SMALL,
    VISIBLE
}
