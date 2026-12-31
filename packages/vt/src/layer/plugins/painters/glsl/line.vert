#define SHADER_NAME LINE

#define AA_CLIP_LIMIT 2.0
#define AA_LINE_WIDTH 16.0

// the distance over which the line edge fades out.
// Retina devices need a smaller distance to avoid aliasing.
#define DEVICE_PIXEL_RATIO 1.0
#define ANTIALIASING 1.0 / DEVICE_PIXEL_RATIO / 2.0

// floor(127 / 2) == 63.0
// the maximum allowed miter limit is 2.0 at the moment. the extrude normal is
// stored in a byte (-128..127). we scale regular normals up to length 63, but
// there are also "special" normals that have a bigger length (of up to 126 in
// this case).
// #define scale 63.0
// EXTRUDE_SCALE = 1 / 127.0
//0.0078740157
#define EXTRUDE_SCALE 63.0
#define EXTRUDE_MOD 64.0
#define MAX_LINE_DISTANCE 65535.0
// 亚像素稀释（dilute）的挤出量放大倍数上限，防止近似零宽度顶点被推出屏幕形成平行长线束
#define DILUTE_MAX_SCALE 8.0

#ifdef PICKING_MODE
    #include <gl2_vert>
#endif

#ifdef HAS_ALTITUDE
    attribute vec2 aPosition;
    attribute float aAltitude;
#else
    attribute vec3 aPosition;
#endif

// aExtrude 的分量数由 packer 决定（LinePack.getFormat：iconAtlas || hasDasharray → 3）。
// HAS_EXTRUDE_3 由 LinePainter.createMesh 按 geometry 实际的 aExtrude 分量数设置，
// 只影响这里的声明，不启用 pattern/dasharray 的任何逻辑 —— 保证 shader 声明与
// buffer 布局一致，避免 stride 错位（表现为管线被画成多条等间距平行线）。
#if defined(HAS_PATTERN) || defined(HAS_DASHARRAY) || defined(HAS_EXTRUDE_3)
    attribute vec3 aExtrude;
#else
    attribute vec2 aExtrude;
#endif
#if defined(HAS_PATTERN) || defined(HAS_DASHARRAY) || defined(HAS_GRADIENT) || defined(HAS_TRAIL)
    attribute float aLinesofar;
    varying highp float vLinesofar;
#endif

uniform float cameraToCenterDistance;
#if defined(HAS_STROKE_WIDTH)
    attribute float aLineStrokeWidth;
#else
    uniform float lineStrokeWidth;
#endif

uniform mat4 positionMatrix;
uniform mat4 projViewModelMatrix;
uniform mat4 modelMatrix;
uniform float tileResolution;
uniform float resolution;
//EXTENT / tileSize
uniform float tileRatio;
uniform float isRenderingTerrain;
#if defined(HAS_LINE_DX) || defined(HAS_LINE_DY)
    attribute vec2 aLineDxDy;
#endif
#ifndef HAS_LINE_DX
    uniform float lineDx;
#endif
#ifndef HAS_LINE_DY
    uniform float lineDy;
#endif
// uniform float lineOffset;
uniform vec2 canvasSize;

uniform float layerScale;

varying vec2 vNormal;
varying vec2 vWidth;
varying float vGammaScale;
varying float vDiluteScale;
#ifndef ENABLE_TILE_STENCIL
    varying vec2 vPosition;
#endif

#ifdef USE_LINE_OFFSET
    attribute vec2 aExtrudeOffset;
#endif

#ifdef HAS_LINE_WIDTH
    attribute float aLineWidth;
#else
    uniform float lineWidth;
#endif

#ifndef PICKING_MODE
    #ifndef HAS_GRADIENT
        #ifdef HAS_COLOR
            attribute vec4 aColor;
            varying vec4 vColor;
        #endif

        #ifdef HAS_PATTERN
            #if defined(HAS_PATTERN_ANIM) || defined(HAS_PATTERN_GAP)
                attribute vec2 aLinePattern;
            #endif
            #ifdef HAS_PATTERN_ANIM
                varying float vLinePatternAnimSpeed;
            #endif

            #ifdef HAS_PATTERN_GAP
                varying float vLinePatternGap;
            #endif

            attribute vec4 aTexInfo;
            varying vec4 vTexInfo;
        #endif

        #ifdef HAS_DASHARRAY
            #ifdef HAS_DASHARRAY_ATTR
                attribute vec4 aDasharray;
                varying vec4 vDasharray;
            #endif

            #ifdef HAS_DASHARRAY_COLOR
                attribute vec4 aDashColor;
                varying vec4 vDashColor;
            #endif
        #endif
    #endif

    #ifdef HAS_STROKE_COLOR
        attribute vec4 aStrokeColor;
        varying vec4 vStrokeColor;
    #endif

    #ifdef HAS_OPACITY
        attribute float aOpacity;
        varying float vOpacity;
    #endif

    #ifdef HAS_GRADIENT
        attribute float aGradIndex;
        varying float vGradIndex;
    #endif

    #if defined(HAS_SHADOWING) && !defined(HAS_BLOOM)
        #include <vsm_shadow_vert>
    #endif

    #include <highlight_vert>
#else
    #include <fbo_picking_vert>
#endif

// uniform mat4 projMatrix;
// uniform mat4 viewModelMatrix;
// uniform vec2 halton;
// uniform vec2 outSize;

varying vec3 vVertex;

#include <vt_position_vert>
#include <globe_vert>

void main() {
    vec3 position = unpackVTPosition();

    // 牺牲了一些extrude的精度 (1/63)，把round和up存在extrude中
    float round = mod(abs(aExtrude.x), 2.0);
    float up = mod(abs(aExtrude.y), 2.0);
    //transfer up from (0 to 1) to (-1 to 1)
    vNormal = vec2(round, up * 2.0 - 1.0);


    vec4 pos4 = vec4(position, 1.0);
    vec4 vertex = projViewModelMatrix * positionMatrix * pos4;
    // vVertex 供片元侧透视 alpha 与 fog 使用（非地形模式）
    if (isRenderingTerrain == 1.0) {
        vVertex = (positionMatrix * pos4).xyz;
    } else {
        vVertex = (modelMatrix * positionMatrix * pos4).xyz;
    }

    // 使用顶点高程投影后的vertex.w与投影到地面(z=0)后的groundVertex.w的比值来补偿透视投影导致的线宽变化
    // vertex.w是裁剪空间W值，等于视图空间深度，在WebGL和WebGPU中计算方式一致
    // 当顶点有高程时，vertex.w小于groundVertex.w，depthRatio<1，挤出偏移量被缩小，线宽与地面线保持一致
    // 不能用cameraToCenterDistance替代groundVertex.w，否则无高程的顶点在倾斜视角下也会被错误缩放
    // 【渲染提速】groundVertex = PVM * vec4(position.xy, 0, 1)，与 vertex 只差 z 分量。
    // 由矩阵线性：groundVertex.w = vertex.w - position.z * (PVM)[2].w（第三列的 w 分量），
    // 每顶点省掉一次完整 mat4×vec4（原实现为算 depthRatio 多乘一次）。
    // positionMatrix 是纯 z 轴平移（altitudeOffset），不改变第三列，故可直接取 projViewModelMatrix 的第三列。
    // 【保护】分母接近 0（高程极大的顶点在高 pitch 下 vertex.w ≈ position.z * PVM[2].w）会让
    // depthRatio 爆炸，挤出量被推到极远，表现为管线沿 extrude 方向拉出平行长线束（梳齿）。
    // depthRatio 的物理范围是 (0, 1]（有高程顶点比地面顶点更靠近相机），钳位到该范围。
    float groundW = vertex.w - position.z * projViewModelMatrix[2].w;
    float depthRatio = groundW > 1e-6 ? clamp(vertex.w / groundW, 0.0, 1.0) : 1.0;
    // 无高程瓦片（aAltitude 全 0）depthRatio 恒为 1，上述计算自然成立，无需额外分支。

    #ifdef HAS_STROKE_WIDTH
        float strokeWidth = aLineStrokeWidth / 2.0 * layerScale;
    #else
        float strokeWidth = lineStrokeWidth;
    #endif

    #ifdef HAS_LINE_WIDTH
        //除以2.0是为了解决 #190
        float myLineWidth = aLineWidth / 2.0 * layerScale;
    #else
        float myLineWidth = lineWidth * layerScale;
    #endif
    #if defined(PICKING_MODE) && defined(PICKING_MIN_LINE_WIDTH)
        // 拾取 pass 专用线宽下限（提供稳定的查询容差）：
        // FBO 颜色拾取只能命中「真实光栅化出 ID 的像素」，细线（如 0.8px）在关闭混合的
        // 拾取 FBO 里是硬边光栅化，容差窗口内常常一个像素中心都盖不到，表现为
        // 「点在线上却选不中」。拾取 FBO 用户不可见，加粗不影响渲染效果。
        // 拾取线宽 = max(样式线宽, PICKING_MIN_LINE_WIDTH - 2 * ANTIALIASING)，
        // 使几何外扩后的总宽不小于 PICKING_MIN_LINE_WIDTH px。
        myLineWidth = max(myLineWidth, PICKING_MIN_LINE_WIDTH - 2.0 * ANTIALIASING);
    #endif
    float halfwidth = myLineWidth / 2.0 + strokeWidth;
    // offset = -1.0 * offset;

    float gapwidth = sign(strokeWidth) * myLineWidth / 2.0;
    float inset = gapwidth + sign(gapwidth) * ANTIALIASING;
    float outset = halfwidth + sign(halfwidth) * ANTIALIASING;

    // Scale the extrusion vector down to a normal and then up by the line width
    // of this vertex.
    #ifdef USE_LINE_OFFSET
        vec2 offset = lineOffset * (vNormal.y * (aExtrude.xy - aExtrudeOffset) + aExtrudeOffset);
        vec2 dist = (outset * aExtrude.xy + offset) / EXTRUDE_SCALE;
    #else
        vec2 extrude = aExtrude.xy / EXTRUDE_SCALE;
        vec2 dist = outset * extrude;
    #endif

    // 按深度比例缩放挤出偏移量，补偿透视投影
    dist *= depthRatio;

    float resScale = tileResolution / resolution;
    // if (isRenderingTerrain == 1.0) {
    //     resScale = 1.0;
    // } else {
    //     resScale = tileResolution / resolution;
    // }

    vec4 localVertex = vec4(position + vec3(dist, 0.0) * tileRatio / resScale, 1.0);
    gl_Position = projViewModelMatrix * positionMatrix * localVertex;
    // globe：以线锚点（未挤出位置）为基准做球面形变，
    // 挤出偏移量（裁剪空间差值）在形变后的锚点上保持不变，避免线框在球面撕裂。
    // 放在 dilute 分支之后执行：dilute 会用锚点 vertex 重建 gl_Position，
    // 若先形变会被覆盖。
    vec4 globeAnchorFlat = vertex;

    // line.vertex.glsl 的亚像素稀释（sub-pixel dilute）：
    // 透视倾斜后，远处线段的挤出量投影到屏幕上的宽度会跌破亚像素，光栅化成断续的虚线。
    // 此处测量挤出量的实际屏幕像素宽度，小于最小可见宽度时放大挤出量（只缩放xy增量，
    // 不动z/w，避免高pitch下四边形撕裂），并通过 vDiluteScale 在片元侧等比降低透明度，
    // 让远线平滑淡出而不是断裂。
    float diluteScale = 1.0;
    if (isRenderingTerrain == 0.0 && gl_Position.w > 0.0 && vertex.w > 0.0) {
        vec2 ndcDelta = gl_Position.xy / gl_Position.w - vertex.xy / vertex.w;
        vec2 extrudePx = abs(ndcDelta * canvasSize * 0.5);
        float maxExtrudePx = max(extrudePx.x, extrudePx.y);
        float minPixel = 1.05;
        if (myLineWidth >= 1.0 && maxExtrudePx > 0.0001 && maxExtrudePx < minPixel) {
            // 已远离视口的线不再放大挤出量（避免拉伸出屏幕外的巨大三角形），由透明度淡出
            float isOut = max(abs(gl_Position.x), abs(gl_Position.y)) / gl_Position.w;
            // 【保护】放大倍数上限 DILUTE_MAX_SCALE：maxExtrudePx 趋近 0 时（远处/近似零宽度）
            // 原式会把挤出量放大上千倍，把顶点沿 extrude 方向推出屏幕，形成沿同一方向的
            // 平行长线束（梳齿）。只放大到「最小可见宽度」的合理范围，更细的交给透明度淡出。
            diluteScale = clamp(mix(maxExtrudePx / minPixel, 1.0, smoothstep(2.5, 4.5, isOut)), 1.0 / DILUTE_MAX_SCALE, 1.0);
            vec4 projectedExtrude = gl_Position - vertex;
            projectedExtrude.xy /= diluteScale;
            gl_Position = vertex + projectedExtrude;
            dist /= diluteScale;
            localVertex = vec4(position + vec3(dist, 0.0) * tileRatio / resScale, 1.0);
        }
    }

    // #284 解决倾斜大时的锯齿问题
    // 改为实时增加outset来解决，避免因为只调整xy而产生错误的深度值
    // if (isRenderingTerrain == 0.0) {
    //     float limit = min(AA_CLIP_LIMIT / canvasSize.x, AA_CLIP_LIMIT / canvasSize.y);
    //     float pixelDelta = distance(gl_Position.xy / gl_Position.w, vertex.xy / vertex.w) - limit;
    //     // * lineWidth 为了解决lineWidth为0时的绘制错误， #295
    //     //TODO linePack中 needExtraVertex为true时，一些不应该做抗锯齿计算的点，会出现抗锯齿
    //     if (pixelDelta * myLineWidth < 0.0) {
    //         // 绘制端点和原位置的间距太小，会产生锯齿，通过增加 dist 减少锯齿
    //         float pixelScale = -pixelDelta / limit;
    //         float aaWidth = pixelScale * pixelScale * pixelScale * pixelScale * AA_LINE_WIDTH;
    //         dist += aaWidth * extrude;
    //         outset += aaWidth / 6.0;
    //         // 用新的dist计算新的端点位置
    //         localVertex = vec4(position + vec3(dist, 0.0) * tileRatio / resScale, 1.0);
    //         gl_Position = projViewModelMatrix * positionMatrix * localVertex;
    //     }
    // }

    #ifdef HAS_LINE_DX
        float myLineDx = aLineDxDy[0];
    #else
        float myLineDx = lineDx;
    #endif
    #ifdef HAS_LINE_DY
        float myLineDy = aLineDxDy[1];
    #else
        float myLineDy = lineDy;
    #endif

    //这里可能有z-fighting问题
    float projDistance = gl_Position.w;
    gl_Position.xy += vec2(myLineDx, myLineDy) * 2.0 / canvasSize * projDistance;

    // globe：线锚点球面形变（在 dilute / dx-dy 偏移之后执行，保证形变不被覆盖）
    gl_Position = globe_morphWithOffset(gl_Position, globeAnchorFlat, position.xy, positionMatrix);

    #ifndef PICKING_MODE
        vWidth = vec2(outset * depthRatio, inset * depthRatio);
        if (isRenderingTerrain == 1.0) {
            vGammaScale = 1.0;
        } else {
            vGammaScale = projDistance / cameraToCenterDistance;
        }
        vDiluteScale = diluteScale;
        #ifndef ENABLE_TILE_STENCIL
            vPosition = position.xy;
            #ifdef USE_LINE_OFFSET
                vPosition += tileRatio * offset / EXTRUDE_SCALE;
            #endif
        #endif

            #if defined(HAS_PATTERN) || defined(HAS_DASHARRAY) || defined(HAS_GRADIENT)
                #ifdef HAS_GRADIENT
                    vLinesofar = aLinesofar / MAX_LINE_DISTANCE;
                    vGradIndex = aGradIndex;
                #else
                    // /resScale * tileRatio 是为了把像素宽度转换为瓦片内的值域(即tile extent 8192或4096)
                    float linesofar = aLinesofar - halfwidth * aExtrude.z / EXTRUDE_SCALE / resScale * tileRatio;
                    vLinesofar = linesofar / tileRatio * resScale;
                    // vLinesofar = (aLinesofar) / tileRatio * resScale;
                #endif
            #endif

        #ifndef HAS_GRADIENT
            #ifdef HAS_COLOR
                vColor = aColor;
            #endif

            #ifdef HAS_DASHARRAY
                #ifdef HAS_DASHARRAY_ATTR
                    vDasharray = aDasharray;
                #endif

                #ifdef HAS_DASHARRAY_COLOR
                    vDashColor = aDashColor / 255.0;
                #endif
            #endif

            #ifdef HAS_PATTERN
                vTexInfo = vec4(aTexInfo.xy, aTexInfo.zw + 1.0);
                #ifdef HAS_PATTERN_ANIM
                    vLinePatternAnimSpeed = aLinePattern[0] / 127.0;
                #endif

                #ifdef HAS_PATTERN_GAP
                    vLinePatternGap = aLinePattern[1] / 10.0;
                #endif
            #endif
        #endif

        #ifdef HAS_STROKE_COLOR
            vStrokeColor = aStrokeColor;
        #endif

        #ifdef HAS_OPACITY
            vOpacity = aOpacity / 255.0;
        #endif

        #if defined(HAS_SHADOWING) && !defined(HAS_BLOOM)
            shadow_computeShadowPars(localVertex);
        #endif

        highlight_setVarying();
    #else
        fbo_picking_setData(projDistance, true);
    #endif
}
