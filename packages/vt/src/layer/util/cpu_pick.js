/**
 * CPU 几何拾取（不依赖 GPU 光栅化，细线也能精准命中）。
 *
 * 为什么需要它：FBO 颜色拾取（FBORayPicking）只能命中「拾取 FBO 里真实光栅化出 ID 的像素」，
 * 而拾取 pass 复用渲染顶点着色器、关闭混合——细线（如 0.8px）在 DPR 取整 / 亚像素对齐 /
 * 倾斜透视下常常一个像素中心都盖不到，表现为「点在线上却选不中」。
 *
 * 做法：先用瓦片索引按查询包围盒（含容差外扩）粗筛候选要素，再对每个候选做解析几何判定：
 *   点到线段距离 ≤ halfWidth 即命中，halfWidth = pixelsToTileUnits / 2 * lineWidth。
 *   判定完全不依赖光栅化，0.1px 的线和 10px 的线一样精准。
 *
 * 本模块把点击点反投到「瓦片局部坐标（MVT extent）」，直接在瓦片空间里算距离，
 * 容差与线宽按 pixelsToTileUnits 换算成瓦片单位。
 */

/** 顶点 x：兼容 {x, y} 与 [x, y] 两种形态 */
function cx(c) {
    return typeof c.x === 'number' ? c.x : c[0];
}

/** 顶点 y：兼容 {x, y} 与 [x, y] 两种形态 */
function cy(c) {
    return typeof c.y === 'number' ? c.y : c[1];
}

/**
 * 点到线段的最短距离平方（瓦片单位²）。
 * a/b 为线段两端，p 为点击点。
 */
export function pointToSegmentDistSq(ax, ay, bx, by, px, py) {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = 0;
    if (l2 > 1e-20) {
        t = ((px - ax) * dx + (py - ay) * dy) / l2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
    }
    const x = ax + dx * t, y = ay + dy * t;
    const ex = px - x, ey = py - y;
    return ex * ex + ey * ey;
}

/**
 * 点到折线的最短距离（瓦片单位）。coords 为 [[x,y], ...] 或 [{x,y}, ...]。
 */
export function pointToLineDist(coords, px, py) {
    let min = Infinity;
    for (let i = 0; i < coords.length - 1; i++) {
        const a = coords[i], b = coords[i + 1];
        const d = pointToSegmentDistSq(cx(a), cy(a), cx(b), cy(b), px, py);
        if (d < min) min = d;
    }
    return Math.sqrt(min);
}

/** 射线法：点是否在多边形（环）内。coords 为环顶点。 */
export function pointInRing(coords, px, py) {
    let inside = false;
    for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
        const xi = cx(coords[i]), yi = cy(coords[i]);
        const xj = cx(coords[j]), yj = cy(coords[j]);
        // 环可能闭合（首尾相同），射线法对此天然兼容
        if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}

function isCoord(c) {
    return c && (typeof c.x === 'number' || typeof c[0] === 'number') && !Array.isArray(c[0]);
}

/**
 * 点到折线集合的最短距离（瓦片单位）。
 * lines 为 [[x,y]...]（单线）或 [[[x,y]...]...]（多线 / 面的环）。
 */
export function minDistToLines(lines, px, py) {
    // 超出 extent 的顶点（瓦片 buffer 区）也参与判定：查询按容差外扩包围盒，
    // 且 geometry 加载后同样带 buffer；这里不裁剪，保持与渲染一致（buffer 内要素也会画出）。
    let min = Infinity;
    if (lines.length && isCoord(lines[0])) {
        return pointToLineDist(lines, px, py);
    }
    for (let i = 0; i < lines.length; i++) {
        const d = pointToLineDist(lines[i], px, py);
        if (d < min) min = d;
    }
    return min;
}

/**
 * 点要素到点击点的距离（屏幕/瓦片单位）。
 * 几何可能是 {x,y}、[{x,y}, ...]、[[{x,y}]]（reconstructGeometry 对单点返回的形态）等任意嵌套，
 * 统一展平后取最近点。
 */
export function minDistToPoints(geometry, px, py) {
    let min = Infinity;
    const visit = (c) => {
        if (!c) return;
        if (Array.isArray(c)) {
            // 坐标 tuple [x, y] 还是点集合/嵌套数组：看首元素类型
            if (c.length && !Array.isArray(c[0]) && typeof c[0] === 'number') {
                const d = Math.hypot(px - c[0], py - c[1]);
                if (d < min) min = d;
                return;
            }
            for (let i = 0; i < c.length; i++) visit(c[i]);
            return;
        }
        if (typeof c.x === 'number') {
            const d = Math.hypot(px - c.x, py - c.y);
            if (d < min) min = d;
        }
    };
    visit(geometry);
    return min;
}

/**
 * 几何的轴对齐包围盒，用于粗筛。返回 {minX,minY,maxX,maxY} 或 null。
 * geomType：1 点 / 2 线 / 3 面。对任意嵌套形态的点集合都健壮。
 */
export function geometryBBox(geomType, geometry) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const add = (x, y) => {
        if (x < minX) minX = x; if (y < minY) minY = y;
        if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    };
    const visit = (c) => {
        if (!c) return;
        if (Array.isArray(c)) {
            if (c.length && !Array.isArray(c[0]) && typeof c[0] === 'number') { add(c[0], c[1]); return; }
            for (let i = 0; i < c.length; i++) visit(c[i]);
            return;
        }
        if (typeof c.x === 'number') add(c.x, c.y);
    };
    visit(geometry);
    if (minX === Infinity) return null;
    return { minX, minY, maxX, maxY };
}

/**
 * 几何命中判定（瓦片单位）。padding 为容差半径（已含线宽半径），dist ≤ padding 即命中。
 * 返回 { hit: boolean, dist: number }，dist 为点击点到几何的最短距离（面内部为 0）。
 */
export function hitTestGeometry(geomType, geometry, px, py, padding) {
    const bbox = geometryBBox(geomType, geometry);
    if (bbox && (px < bbox.minX - padding || px > bbox.maxX + padding ||
        py < bbox.minY - padding || py > bbox.maxY + padding)) {
        return { hit: false, dist: Infinity };
    }
    let dist;
    if (geomType === 1) {
        dist = minDistToPoints(geometry, px, py);
    } else if (geomType === 3) {
        // 面：按奇偶规则，点落在任一环内（外环内、内环外）即距离 0；否则按到环边的距离
        let inside = false;
        for (let i = 0; i < geometry.length; i++) {
            if (pointInRing(geometry[i], px, py)) inside = !inside;
        }
        dist = inside ? 0 : minDistToLines(geometry, px, py);
    } else {
        dist = minDistToLines(geometry, px, py);
    }
    return { hit: dist <= padding, dist };
}
