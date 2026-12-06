/**
 * Mapbox GL Style → maptalks VectorTileLayer style 自动转换器
 *
 * 目标：让原有基于 Mapbox 的系统快速迁移到 maptalks，完全兼容 Mapbox
 * 矢量切片样式的写法（参考 mapbox-gl-js / maplibre-gl-js style-spec）。
 *
 * 推荐用法（urlTemplate / layers / sdfURL 由外部拆解传入，便于外部注入
 * 鉴权信息）：
 *
 *   const style = await fetch(mapboxStyleUrl).then(r => r.json());
 *   new maptalks.VectorTileLayer('id', {
 *       // Mapbox style JSON 中的 sources[...].tiles，外部可自行拼接鉴权参数
 *       urlTemplate: style.sources['xxx'].tiles[0],
 *       // Mapbox style JSON 中的 glyphs（GlyphRequestor 原生支持
 *       // `{fontstack}/{range}` 协议，直接请求 pbf 字体）
 *       sdfURL: style.glyphs,
 *       // Mapbox style JSON 中的 layers 数组，直接传入（也支持对象包裹形式
 *       // style: { layers: style.layers }），内部自动转换
 *       style: style.layers,
 *   });
 *
 * 兼容点：
 * 1. layers[]       → maptalks style 数组（renderPlugin + symbol + filter）
 * 2. filter         → maptalks filter 原生兼容 Mapbox 表达式（feature-filter fork），
 *                     无需转换；`source-layer` 通过 `["==", "$layer", name]` 注入
 *                     （BaseLayerWorker 按 $layer 收集瓦片 schema/要素，
 *                     convert_to_painter_features 会写入 feature.layer/properties.$layer）
 * 3. text-field 的 `{prop}` 模板与 maptalks textName 模板同构，直接透传
 * 4. symbol/paint 中的 Mapbox expression（step/interpolate/match）由
 *    Painter（convertExpressionInSymbol）按要素属性求值，直接透传
 *
 * 同时兼容传入整个 Mapbox style JSON（convertMapboxStyle / setStyle(整 JSON)），
 * 此时 glyphs/sources.tiles 会自动接管 options.sdfURL / options.urlTemplate。
 *
 * 已知限制（转换时 console.warn 提示）：
 * - icon-image 引用 sprite（非 URL）的图标
 * - fill-pattern / line-pattern / line-gradient（依赖 sprite）
 * - line-offset（VT LinePack 未启用）
 * - text-letter-spacing / text-transform
 *
 * 注意：text-font 的 fontstack 名必须存在于 sdfURL 的 glyphs 服务上，
 * 否则文字渲染中断（可 404 后回退 TinySDF 本地字体：不配置 sdfURL 时
 * textFaceName 用本地系统字体名，如 "Microsoft YaHei,sans-serif"）。
 */

// VectorTileLayer 渲染端实际支持的 Mapbox 图层类型
const SUPPORTED_LAYER_TYPES = ['background', 'fill', 'line', 'circle', 'symbol'];
// Mapbox style-spec 全部图层类型（用于 layers 数组识别时放宽判断）
const ALL_LAYER_TYPES = SUPPORTED_LAYER_TYPES.concat(['raster', 'fill-extrusion', 'heatmap', 'hillshade']);

/**
 * 判断输入是否为 Mapbox GL Style JSON（version + layers，且不是 maptalks 自身格式）
 * @param style - 传入 setStyle 的 style 参数
 * @return 是否为 Mapbox style JSON
 */
export function isMapboxStyleJSON(style: any): boolean {
    if (!style || typeof style !== 'object' || Array.isArray(style)) {
        return false;
    }
    // maptalks 自身格式的标志字段
    if (style.renderPlugin || style.style) {
        return false;
    }
    if (!Array.isArray(style.layers) || !style.layers.length) {
        return false;
    }
    if (style.version !== undefined || style.glyphs !== undefined || style.sources !== undefined) {
        return true;
    }
    // 没有 version/glyphs/sources 时，通过首个 layer 的 type 兜底判断
    const first = style.layers[0];
    return !!first && SUPPORTED_LAYER_TYPES.indexOf(first.type) >= 0;
}

/**
 * 判断单个样式条目是否为 Mapbox layer（有 type + layout/paint/source-layer 特征，
 * 且不是 maptalks 自身格式——maptalks 条目带 renderPlugin/symbol 字段）
 */
function _isMapboxLayerJSON(layer: any): boolean {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
        return false;
    }
    if (layer.renderPlugin || layer.symbol) {
        return false;
    }
    if (ALL_LAYER_TYPES.indexOf(layer.type) < 0) {
        return false;
    }
    return layer.layout !== undefined || layer.paint !== undefined ||
        layer['source-layer'] !== undefined || layer.filter !== undefined ||
        layer.minzoom !== undefined || layer.maxzoom !== undefined;
}

/**
 * 判断 style 数组是否为 Mapbox style JSON 中的 layers 数组（外部拆解后的直接传入形式）
 * @param styles - 传入 setStyle 的 style 数组
 * @return 是否为 Mapbox layers 数组
 */
export function isMapboxLayerArray(styles: any): boolean {
    if (!Array.isArray(styles) || !styles.length) {
        return false;
    }
    let hits = 0;
    const checkCount = Math.min(styles.length, 10);
    for (let i = 0; i < checkCount; i++) {
        const s = styles[i];
        if (!s || typeof s !== 'object') {
            continue;
        }
        if (s.renderPlugin) {
            // maptalks 自身格式条目，整组排除
            return false;
        }
        if (_isMapboxLayerJSON(s)) {
            hits++;
        }
    }
    return hits > 0;
}

/**
 * 将 Mapbox style JSON 中的 layers 数组直接转换为 maptalks style 配置。
 * 推荐入口：urlTemplate / sdfURL 由外部拆解传入，本函数只处理 layers。
 * @param layers - Mapbox style JSON 的 layers 数组
 * @return { style, background } style 为 maptalks style 数组，
 *         background 为 background layer 转换出的图层背景配置（可能不存在）
 */
export function convertMapboxLayers(layers: any) {
    const result: any = {
        style: [],
    };
    if (!Array.isArray(layers)) {
        return result;
    }
    for (let i = 0; i < layers.length; i++) {
        const mapboxLayer = layers[i];
        if (!mapboxLayer || typeof mapboxLayer !== 'object') {
            continue;
        }
        const layout = mapboxLayer.layout || {};
        if (layout.visibility === 'none') {
            // visibility: none 的图层跳过，等价于不参与渲染
            continue;
        }
        if (SUPPORTED_LAYER_TYPES.indexOf(mapboxLayer.type) < 0) {
            _warn(mapboxLayer.id, `layer type "${mapboxLayer.type}" is not supported and will be ignored`);
            continue;
        }
        const sceneConfig = _convertSceneConfig(mapboxLayer);
        const filter = _convertFilter(mapboxLayer.filter, mapboxLayer['source-layer']);
        if (mapboxLayer.type === 'background') {
            // maptalks 的背景是 style 级配置（style.background），非 style 数组条目
            result.background = _convertBackground(mapboxLayer, result.background);
            continue;
        }
        const entries = _convertStyledLayer(mapboxLayer, sceneConfig, filter);
        for (let j = 0; j < entries.length; j++) {
            result.style.push(entries[j]);
        }
    }
    return result;
}

/**
 * 将整个 Mapbox GL Style JSON 转换为 maptalks VectorTileLayer 的 style 配置。
 * @param mapboxStyle - Mapbox style JSON（{ version, glyphs, sources, layers }）
 * @return { style, background, glyphs, urlTemplate } 转换结果，
 *         style 为 maptalks style 数组，background 为图层背景配置，
 *         glyphs/urlTemplate 供图层写入 options.sdfURL / options.urlTemplate
 */
export function convertMapboxStyle(mapboxStyle: any) {
    const converted = convertMapboxLayers(mapboxStyle.layers);
    return {
        style: converted.style,
        background: converted.background,
        glyphs: typeof mapboxStyle.glyphs === 'string' ? mapboxStyle.glyphs : undefined,
        urlTemplate: _pickVectorTileURL(mapboxStyle.sources),
    };
}

/**
 * 从 mapbox sources 中提取第一个含 tiles 的 vector source 的瓦片地址
 */
function _pickVectorTileURL(sources: any) {
    if (!sources || typeof sources !== 'object') {
        return undefined;
    }
    for (const name in sources) {
        const source = sources[name];
        if (source && source.type === 'vector' && Array.isArray(source.tiles) && source.tiles.length) {
            return source.tiles[0];
        }
    }
    return undefined;
}

/**
 * mapbox minzoom/maxzoom → maptalks renderPlugin.sceneConfig.minZoom/maxZoom
 */
function _convertSceneConfig(mapboxLayer: any) {
    const sceneConfig: any = {};
    if (mapboxLayer.minzoom !== undefined) {
        sceneConfig.minZoom = mapboxLayer.minzoom;
    }
    if (mapboxLayer.maxzoom !== undefined) {
        sceneConfig.maxZoom = mapboxLayer.maxzoom;
    }
    return sceneConfig;
}

/**
 * mapbox filter 与 maptalks filter（feature-filter）语法兼容，原样透传。
 * 若 mapbox layer 指定了 source-layer，则注入 ["==", "$layer", name] 条件，
 * 使样式条目只作用于对应 pbf 子图层（BaseLayerWorker / painter 均识别 $layer）。
 */
function _convertFilter(mapboxFilter: any, sourceLayer: any) {
    if (!sourceLayer) {
        return mapboxFilter;
    }
    const layerCondition = ['==', '$layer', sourceLayer];
    if (!Array.isArray(mapboxFilter) || !mapboxFilter.length) {
        return layerCondition;
    }
    if (mapboxFilter[0] === 'all') {
        return ['all', layerCondition].concat(mapboxFilter.slice(1));
    }
    return ['all', layerCondition, mapboxFilter];
}

function _convertBackground(mapboxLayer: any, previous: any) {
    const paint = mapboxLayer.paint || {};
    const background = previous || { enable: true };
    if (paint['background-color'] !== undefined) {
        background.color = paint['background-color'];
    }
    if (paint['background-opacity'] !== undefined) {
        background.opacity = paint['background-opacity'];
    }
    if (paint['background-pattern'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "background-pattern" (sprite) is not supported');
    }
    return background;
}

/**
 * 按类型分发转换，symbol 可能返回多个条目（text 与 icon 分插件渲染）
 */
function _convertStyledLayer(mapboxLayer: any, sceneConfig: any, filter: any) {
    const layout = mapboxLayer.layout || {};
    const paint = mapboxLayer.paint || {};
    const entries = [];
    if (mapboxLayer.type === 'fill') {
        entries.push({
            filter,
            renderPlugin: {
                type: 'fill',
                dataConfig: { type: 'polygon' },
                sceneConfig,
            },
            symbol: _convertFillSymbol(mapboxLayer, paint),
        });
    } else if (mapboxLayer.type === 'line') {
        entries.push({
            filter,
            renderPlugin: {
                type: 'line',
                dataConfig: { type: 'line' },
                sceneConfig,
            },
            symbol: _convertLineSymbol(mapboxLayer, paint),
        });
    } else if (mapboxLayer.type === 'circle') {
        entries.push({
            filter,
            renderPlugin: {
                type: 'point',
                dataConfig: { type: 'point' },
                sceneConfig,
            },
            symbol: _convertCircleSymbol(mapboxLayer, paint),
        });
    } else if (mapboxLayer.type === 'symbol') {
        if (layout['text-field'] !== undefined) {
            entries.push({
                filter,
                renderPlugin: {
                    type: 'text',
                    dataConfig: { type: 'point' },
                    // 线上/点上标注默认开启碰撞检测与淡入，与 maptalks 手写标注配置一致
                    sceneConfig: _withCollision(sceneConfig, layout, 'text'),
                },
                symbol: _convertTextSymbol(mapboxLayer, layout, paint),
            });
        }
        if (layout['icon-image'] !== undefined) {
            const iconSymbol = _convertIconSymbol(mapboxLayer, layout, paint);
            // icon-image 引用 sprite 且无法解析时（symbol 为空），不生成空条目
            if (Object.keys(iconSymbol).length) {
                entries.push({
                    filter,
                    renderPlugin: {
                        type: 'point',
                        dataConfig: { type: 'point' },
                        sceneConfig: _withCollision(sceneConfig, layout, 'icon'),
                    },
                    symbol: iconSymbol,
                });
            }
        }
        if (!entries.length) {
            _warn(mapboxLayer.id, 'symbol layer has neither "text-field" nor "icon-image", ignored');
        }
    }
    return entries;
}

/**
 * mapbox text-allow-overlap / icon-allow-overlap → maptalks collision 开关
 */
function _withCollision(sceneConfig: any, layout: any, type: string) {
    const sceneConfigCopy = Object.assign({}, sceneConfig);
    const allowOverlap = layout[`${type}-allow-overlap`] === true;
    sceneConfigCopy.collision = !allowOverlap;
    sceneConfigCopy.fading = true;
    // 标注绘制在几何之上，depthFunc always 避免被地形/面要素遮挡削边
    sceneConfigCopy.depthFunc = 'always';
    return sceneConfigCopy;
}

function _convertFillSymbol(mapboxLayer: any, paint: any) {
    const symbol: any = {};
    if (paint['fill-color'] !== undefined) {
        symbol.polygonFill = paint['fill-color'];
    }
    if (paint['fill-opacity'] !== undefined) {
        symbol.polygonOpacity = paint['fill-opacity'];
    }
    if (paint['fill-outline-color'] !== undefined) {
        symbol.lineColor = paint['fill-outline-color'];
        symbol.lineWidth = 1;
    }
    if (paint['fill-pattern'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "fill-pattern" (sprite) is not supported');
    }
    if (paint['fill-translate'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "fill-translate" is not supported');
    }
    return symbol;
}

function _convertLineSymbol(mapboxLayer: any, paint: any) {
    const symbol: any = {};
    if (paint['line-color'] !== undefined) {
        symbol.lineColor = paint['line-color'];
    }
    if (paint['line-width'] !== undefined) {
        symbol.lineWidth = paint['line-width'];
    }
    if (paint['line-opacity'] !== undefined) {
        symbol.lineOpacity = paint['line-opacity'];
    }
    if (paint['line-dasharray'] !== undefined) {
        symbol.lineDasharray = paint['line-dasharray'];
    }
    if (paint['line-blur'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "line-blur" is not supported');
    }
    if (paint['line-offset'] !== undefined) {
        // VT 的 LinePack 未启用 lineOffset
        _warn(mapboxLayer.id, 'paint "line-offset" is not supported');
    }
    if (paint['line-pattern'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "line-pattern" (sprite) is not supported');
    }
    const layout = mapboxLayer.layout || {};
    if (layout['line-cap'] !== undefined) {
        symbol.lineCap = layout['line-cap'];
    }
    if (layout['line-join'] !== undefined) {
        symbol.lineJoin = layout['line-join'];
    }
    if (layout['line-translate'] !== undefined) {
        _warn(mapboxLayer.id, 'layout "line-translate" is not supported');
    }
    return symbol;
}

function _convertCircleSymbol(mapboxLayer: any, paint: any) {
    const symbol: any = {
        markerType: 'ellipse',
    };
    const radius = paint['circle-radius'];
    if (radius !== undefined) {
        // maptalks 椭圆点符号以直径（像素）定义，mapbox circle-radius 是半径；
        // 非数字（expression）时无法换算，原样透传由 painter 按属性求值
        if (typeof radius === 'number') {
            symbol.markerWidth = radius * 2;
            symbol.markerHeight = radius * 2;
        } else {
            symbol.markerWidth = radius;
            symbol.markerHeight = radius;
            _warn(mapboxLayer.id, 'paint "circle-radius" with expression cannot be converted from radius to diameter, used as-is');
        }
    }
    if (paint['circle-color'] !== undefined) {
        symbol.markerFill = paint['circle-color'];
    }
    if (paint['circle-opacity'] !== undefined) {
        symbol.markerOpacity = paint['circle-opacity'];
    }
    if (paint['circle-stroke-color'] !== undefined) {
        symbol.markerLineColor = paint['circle-stroke-color'];
    }
    if (paint['circle-stroke-width'] !== undefined) {
        symbol.markerLineWidth = paint['circle-stroke-width'];
    }
    if (paint['circle-translate'] !== undefined) {
        symbol.markerDx = paint['circle-translate'][0];
        symbol.markerDy = paint['circle-translate'][1];
    }
    if (paint['circle-blur'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "circle-blur" is not supported');
    }
    return symbol;
}

/**
 * mapbox text layout/paint → maptalks text symbol
 * text-field 的 {prop} 模板与 textName 模板同构；expression 由 painter 求值
 */
function _convertTextSymbol(mapboxLayer: any, layout: any, paint: any) {
    const symbol: any = {};
    symbol.textName = layout['text-field'];
    const font = layout['text-font'];
    if (Array.isArray(font) && font.length && typeof font[0] === 'string') {
        // fontstack 名，直接作为 glyphs 请求 URL 中的 {fontstack}
        symbol.textFaceName = font[0];
    } else if (font !== undefined) {
        symbol.textFaceName = font;
    }
    const textSize = layout['text-size'];
    if (textSize !== undefined) {
        symbol.textSize = textSize;
    }
    if (paint['text-color'] !== undefined) {
        symbol.textFill = paint['text-color'];
    }
    if (paint['text-opacity'] !== undefined) {
        symbol.textOpacity = paint['text-opacity'];
    }
    if (paint['text-halo-color'] !== undefined) {
        symbol.textHaloFill = paint['text-halo-color'];
    }
    if (paint['text-halo-width'] !== undefined) {
        symbol.textHaloRadius = paint['text-halo-width'];
    }
    // mapbox text-offset 单位是 em，maptalks textDx/textDy 单位是像素
    const textOffset = layout['text-offset'];
    if (Array.isArray(textOffset)) {
        const size = typeof textSize === 'number' ? textSize : undefined;
        if (size !== undefined) {
            symbol.textDx = textOffset[0] * size;
            symbol.textDy = textOffset[1] * size;
        } else {
            _warn(mapboxLayer.id, 'layout "text-offset" cannot be converted to pixels without a numeric "text-size", used as-is');
            symbol.textDx = textOffset[0];
            symbol.textDy = textOffset[1];
        }
    }
    // text-anchor 语义一致：anchor 在文字边缘，文字向另一侧延伸
    const textAnchor = layout['text-anchor'];
    if (typeof textAnchor === 'string') {
        if (textAnchor.indexOf('left') >= 0) {
            symbol.textHorizontalAlignment = 'left';
        } else if (textAnchor.indexOf('right') >= 0) {
            symbol.textHorizontalAlignment = 'right';
        } else {
            symbol.textHorizontalAlignment = 'middle';
        }
        if (textAnchor.indexOf('top') >= 0) {
            symbol.textVerticalAlignment = 'top';
        } else if (textAnchor.indexOf('bottom') >= 0) {
            symbol.textVerticalAlignment = 'bottom';
        } else {
            symbol.textVerticalAlignment = 'middle';
        }
    }
    // text-max-width 单位是 em，maptalks textWrapWidth 单位是像素
    const maxWidth = layout['text-max-width'];
    if (typeof maxWidth === 'number') {
        const size = typeof textSize === 'number' ? textSize : (typeof symbol.textSize === 'number' ? symbol.textSize : undefined);
        if (size !== undefined) {
            symbol.textWrapWidth = maxWidth * size;
        }
    } else if (maxWidth !== undefined) {
        _warn(mapboxLayer.id, 'layout "text-max-width" with expression is not supported');
    }
    if (layout['text-letter-spacing']) {
        _warn(mapboxLayer.id, 'layout "text-letter-spacing" is not supported');
    }
    if (layout['text-transform']) {
        _warn(mapboxLayer.id, 'layout "text-transform" is not supported');
    }
    if (layout['symbol-placement'] === 'line') {
        // 线上标注
        symbol.textPlacement = 'line';
    } else if (layout['symbol-placement'] !== undefined) {
        symbol.textPlacement = layout['symbol-placement'];
    }
    if (layout['symbol-spacing'] !== undefined) {
        symbol.textSpacing = layout['symbol-spacing'];
    }
    // mapbox text-rotate（顺时针角度）与 maptalks VT textRotation 同为顺时针，expression 原样透传
    if (layout['text-rotate'] !== undefined) {
        symbol.textRotation = layout['text-rotate'];
    }
    const textRotationAlignment = layout['text-rotation-alignment'];
    if (textRotationAlignment === 'map' || textRotationAlignment === 'viewport') {
        symbol.textRotationAlignment = textRotationAlignment;
    } else if (textRotationAlignment === 'auto' || textRotationAlignment === undefined) {
        // auto：线上标注随线旋转（map），其余跟随屏幕（viewport，与 maptalks 默认一致）
        if (layout['symbol-placement'] === 'line') {
            symbol.textRotationAlignment = 'map';
        }
    }
    if (layout['text-keep-upright'] === false) {
        _warn(mapboxLayer.id, 'layout "text-keep-upright": false is not supported');
    }
    return symbol;
}

/**
 * mapbox icon layout → maptalks marker symbol
 * icon-image 若引用 sprite 图集（非 URL），maptalks 无法解析，仅支持 URL 形式
 */
function _convertIconSymbol(mapboxLayer: any, layout: any, paint: any) {
    const iconImage = layout['icon-image'];
    const symbol: any = {};
    let parsed = false;
    if (typeof iconImage === 'string') {
        if (/^(https?:|data:|\.\/|\/|vector:\/\/)/.test(iconImage)) {
            symbol.markerFile = iconImage;
            parsed = true;
        } else {
            _warn(mapboxLayer.id, `layout "icon-image" references sprite "${iconImage}", sprite is not supported`);
        }
    } else {
        _warn(mapboxLayer.id, 'layout "icon-image" with expression is not supported');
    }
    // icon 无法解析时返回空对象，由调用方跳过该条目
    if (!parsed) {
        return symbol;
    }
    if (paint['icon-opacity'] !== undefined) {
        symbol.markerOpacity = paint['icon-opacity'];
    }
    if (paint['icon-color'] !== undefined) {
        _warn(mapboxLayer.id, 'paint "icon-color" (sdf icon tint) is not supported');
    }
    // mapbox icon-rotate（顺时针角度）与 maptalks VT markerRotation 同为顺时针，expression 原样透传
    if (layout['icon-rotate'] !== undefined) {
        symbol.markerRotation = layout['icon-rotate'];
    }
    const iconRotationAlignment = layout['icon-rotation-alignment'];
    if (iconRotationAlignment === 'map' || iconRotationAlignment === 'viewport') {
        symbol.markerRotationAlignment = iconRotationAlignment;
    } else if (iconRotationAlignment === 'auto' || iconRotationAlignment === undefined) {
        // auto：线上标注随线旋转（map），其余跟随屏幕（viewport，与 maptalks 默认一致）
        if (layout['symbol-placement'] === 'line') {
            symbol.markerRotationAlignment = 'map';
        }
    }
    if (layout['icon-size'] !== undefined && layout['icon-size'] !== 1) {
        _warn(mapboxLayer.id, 'layout "icon-size" is not supported');
    }
    return symbol;
}

function _warn(layerId: any, message: string) {
    // eslint-disable-next-line no-console
    if (typeof console !== 'undefined' && console.warn) {
        console.warn(`[MapboxStyleConverter] layer "${layerId}": ${message}`);
    }
}
