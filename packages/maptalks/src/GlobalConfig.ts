import { getGlobalThis } from "./core/util/env";

/**
 * Detect low-performance platforms (domestic OSes like UOS/Kylin, legacy GPUs,
 * Mesa software rendering paths, ARM SoCs with weak integrated GPUs).
 * 检测低性能运行环境（国产操作系统如统信UOS/麒麟、老旧显卡、
 * Mesa软件渲染路径、集成显卡较弱的ARM架构SoC）。
 *
 * Heuristics:
 * 1. UserAgent sniffing for UOS/Kylin/Deepin domestic Linux distros
 * 2. Mesa GL renderer string with llvmpipe/softpipe (pure software rasterizer)
 * 3. Integrated GPU + low logical CPU cores
 * 4. DevicePixelRatio > 1.5 combined with integrated GPU
 *
 * Returns PlatformTier:
 *   'desktop-perf'  - Discrete GPU / recent Apple Silicon / latest Intel Iris Xe → full quality
 *   'desktop-mid'   - Integrated GPU (UHD 620+/AMD GCN 3+) on mainstream OS (Win/macOS)
 *   'desktop-low'   - Integrated GPU on domestic Linux / older iGPU / <4 CPU cores
 *   'mobile-low'    - ARM / low-power devices
 */
// -------------------------------------------------------------------------
// NOTE: PlatformTierName / PlatformPreset interfaces are declared below this
// function so that detectPlatformTier only references primitive / well-known
// types.  Their return-type annotation is written as the literal union here,
// then narrowed and re-used via the type alias below — keeping declaration
// order acyclic.
// 注意：PlatformTierName / PlatformPreset 接口在本函数之后声明，因此
// detectPlatformTier 只引用原始字面量类型；下方类型别名会复用同一字面
// 量联合，保持整个声明顺序无循环。
// -------------------------------------------------------------------------
function detectPlatformTier():
    | 'desktop-perf'
    | 'desktop-mid'
    | 'desktop-low'
    | 'mobile-low' {
    const g = getGlobalThis();
    const ua = (g.navigator && g.navigator.userAgent) || '';
    const uaLc = ua.toLowerCase();

    // --- Step 1: Domestic OS detection 国产操作系统检测 ---
    const isDomesticOS = /uos|kylin|deepin|linx|neoKylin|中标麒麟|银河麒麟|统信/i.test(uaLc);

    // --- Step 2: CPU core count (heuristic for class of machine) ---
    const cpuCores = (g.navigator && g.navigator.hardwareConcurrency) || 2;

    // --- Step 3: Mobile / ARM detection ---
    const isMobileOrARM = /android|mobile|arm|aarch64|harmony|鸿蒙/i.test(uaLc);

    // --- Step 4: Offscreen canvas probe for GL renderer string ---
    let isSoftwareGL = false;
    let isLowendGPU = false;
    try {
        const probe = document.createElement('canvas');
        const gl = probe.getContext('webgl') || (probe.getContext('experimental-webgl') as any);
        if (gl) {
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
            const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : '';
            const rv = (renderer + ' ' + vendor).toLowerCase();
            // Mesa llvmpipe/softpipe/softpipe is pure software rasterizer
            isSoftwareGL = /llvmpipe|softpipe|swiftshader|software rasterizer/i.test(rv);
            // Low-end / legacy iGPUs with weak shader performance
            isLowendGPU = /hd graphics [3-5]|uhd graphics (60[0-5]|610)|mali-4|mali-t[67]|adreno (3[0-9]|4[0-3])|virgl/i.test(rv);
        }
        probe.remove();
    } catch (e) { /* ignore probe failures */ }

    // --- Step 5: Tier decision matrix ---
    if (isMobileOrARM) return 'mobile-low';
    if (isSoftwareGL) return 'desktop-low';
    if (isDomesticOS) {
        // On domestic Linux distros, Mesa drivers for Intel iGPU are typically
        // 30-50% slower than their Windows counterparts, especially for WebGL.
        // Treat them conservatively unless the machine has >= 8 cores (workstation class).
        if (cpuCores >= 8 && !isLowendGPU) return 'desktop-mid';
        return 'desktop-low';
    }
    if (isLowendGPU || cpuCores <= 4) return 'desktop-low';
    if (cpuCores >= 8) return 'desktop-perf';
    return 'desktop-mid';
}

/**
 * Shape of a single tier-preset. Declared as a standalone interface (instead
 * of `Partial<typeof GlobalConfig>`) to avoid the TS2502 circular-type issue:
 * `PLATFORM_PRESETS` is evaluated before `GlobalConfig` is declared, but its
 * fields are then consumed to seed `GlobalConfig`. An explicit, bidirectionally-
 * independent shape breaks the circular annotation.
 * 单等级预设的结构。声明为独立接口（而非 `Partial<typeof GlobalConfig>`）
 * 以避免 TS2502 循环类型问题：`PLATFORM_PRESETS` 在 `GlobalConfig` 声明前
 * 被求值，其字段又被用来为 `GlobalConfig` 赋初值。双向独立的显式结构
 * 打断注解环。
 */
interface PlatformPreset {
    workerCount?: number;
    maxTilesPerFrame?: number;
    maxTileParsePerFrame?: number;
    maxTileParseTimePerFrame?: number;
    maxConcurrentTileLoads?: number;
    preloadMarginTiles?: number;
    texturePoolSize?: number;
    maxTileCacheMemoryMB?: number;
    panLoadLimitMultiplier?: number;
    zoomOutLoadLimitMultiplier?: number;
    zoomOutTilesPerFrameMultiplier?: number;
}

/**
 * Well-known tier names. Literal union used in place of `keyof typeof PLATFORM_PRESETS`
 * so that URL override parsing doesn't need to reference the still-incomplete
 * PLATFORM_PRESETS type.
 * 已知性能等级字面量联合，用来替代 `keyof typeof PLATFORM_PRESETS`，
 * 避免 URL 覆盖解析时引用尚未完整的 PLATFORM_PRESETS 类型。
 */
type PlatformTierName =
    | 'desktop-perf'
    | 'desktop-mid'
    | 'desktop-low'
    | 'mobile-low';

/**
 * Preset configurations tuned per platform tier.
 * 按平台性能等级预置的调优参数集合。
 *
 * Trade-off rationale for 'desktop-low' (UOS/Kylin target):
 *  - workerCount ↓ to 2 (max) because CPU core count is typically low, and
 *    IPC overhead of postMessage across worker threads on domestic CPUs is non-trivial.
 *  - maxTilesPerFrame / maxTileParsePerFrame ↓ from 32 → 12: smooths out main-thread
 *    spikes at the cost of 2-3 extra frames before all visible tiles are uploaded.
 *  - maxTileParseTimePerFrame ↓ from 16ms → 8ms: keeps a ~4ms headroom on a 16ms
 *    (60fps) budget for compositing / CSS recalc that the DE (DDE/KDE) injects.
 *  - maxConcurrentTileLoads ↓ from 28 → 12: Mesa GL texture upload path is single-
 *    threaded per GL context; too many concurrent decodes just pile up in the queue
 *    and create GC pressure when their ArrayBuffers are transferred.
 *  - preloadMarginTiles ↓ from 2 → 1: reduces off-screen work by ~50% at the cost
 *    of occasional single-tile white seams during fast pans.
 *  - texturePoolSize ↓ from 128 → 64: Mesa's texture re-use path has higher overhead
 *    than DirectX, so a smaller pool with evict-and-reallocate is actually faster.
 */
const PLATFORM_PRESETS: Record<PlatformTierName, PlatformPreset> = {
    'desktop-perf': {
        workerCount: 0,
        maxTilesPerFrame: 32,
        maxTileParsePerFrame: 32,
        maxTileParseTimePerFrame: 16,
        maxConcurrentTileLoads: 28,
        preloadMarginTiles: 2,
        texturePoolSize: 128,
        maxTileCacheMemoryMB: 512,
        panLoadLimitMultiplier: 2.0,
        // P2-1: pan 并发限流。desktop-perf 原为 3.0 → 28×3.0=84 并发，
        // 单瓦片 4-8MB 的大 VT 场景下并发过猛互相抢带宽，慢瓦片更慢；
        // 降到 2.0（56 并发）减少带宽互抢。zoom 期间本就不受此倍率影响
        // （_getLoadLimit 对 zooming 分支以 maxConcurrent 封顶）。
        zoomOutLoadLimitMultiplier: 3.0,
        zoomOutTilesPerFrameMultiplier: 3,
    },
    'desktop-mid': {
        // 0 = 引擎默认策略：按 hardwareConcurrency 自动扩容（见 WorkerPool.getDefaultWorkerCount）
        workerCount: 0,
        maxTilesPerFrame: 20,
        maxTileParsePerFrame: 20,
        maxTileParseTimePerFrame: 12,
        maxConcurrentTileLoads: 18,
        preloadMarginTiles: 1,
        texturePoolSize: 96,
        maxTileCacheMemoryMB: 384,
        panLoadLimitMultiplier: 2.0,
        zoomOutLoadLimitMultiplier: 2.0,
        zoomOutTilesPerFrameMultiplier: 2,
    },
    'desktop-low': {
        workerCount: 2,
        maxTilesPerFrame: 12,
        maxTileParsePerFrame: 12,
        maxTileParseTimePerFrame: 8,
        maxConcurrentTileLoads: 12,
        preloadMarginTiles: 1,
        texturePoolSize: 64,
        maxTileCacheMemoryMB: 256,
        panLoadLimitMultiplier: 1.5,
        zoomOutLoadLimitMultiplier: 1.5,
        zoomOutTilesPerFrameMultiplier: 1,
    },
    'mobile-low': {
        workerCount: 1,
        maxTilesPerFrame: 8,
        maxTileParsePerFrame: 8,
        maxTileParseTimePerFrame: 6,
        maxConcurrentTileLoads: 8,
        preloadMarginTiles: 0,
        texturePoolSize: 48,
        maxTileCacheMemoryMB: 192,
        panLoadLimitMultiplier: 1.2,
        zoomOutLoadLimitMultiplier: 1.2,
        zoomOutTilesPerFrameMultiplier: 1,
    },
};

// detectPlatformTier's return signature is already the literal union (see the
// function definition above).  The alias below simply keeps the two usages in
// sync without requiring a cross-reference at type-check time.
// detectPlatformTier 的返回签名已直接声明为字面量联合（见上方函数定义）。
// 此处仅用别名保持两处用法同步，避免类型检查时出现相互引用。
const __platformTier: PlatformTierName = (typeof window !== 'undefined')
    ? detectPlatformTier()
    : 'desktop-mid';
const __preset: PlatformPreset = PLATFORM_PRESETS[__platformTier] || PLATFORM_PRESETS['desktop-mid'];

// Allow explicit URL override: ?preset=desktop-low 或 ?preset=desktop-perf
if (typeof window !== 'undefined') {
    try {
        const qp = new URLSearchParams(location.search);
        const rawTier = qp.get('preset');
        const overrideTier = (rawTier && Object.prototype.hasOwnProperty.call(PLATFORM_PRESETS, rawTier))
            ? rawTier as PlatformTierName
            : null;
        if (overrideTier) {
            Object.assign(__preset, PLATFORM_PRESETS[overrideTier]);
            (getGlobalThis() as any).__MAPTALKS_TIER__ = overrideTier;
        }
    } catch (e) { /* ignore */ }
}

/**
 * global config
 * idle/worker etc
 *
 * performance tuning options:
 * - Memory budget controls tile cache size to stay under ~200MB
 * - Frame budget limits per-frame tile processing to maintain 60fps
 * - Interaction cache improves pan/zoom smoothness
 *
 * 性能调优选项：
 * - 内存预算控制瓦片缓存大小，保持在约 200MB 以内
 * - 帧预算限制每帧瓦片处理量，以维持 60fps
 * - 交互缓存提升平移/缩放的流畅度
 *
 * Tier override (read-only, exposed for debug panels):
 *   GlobalConfig.__platformTier  → 'desktop-low' on UOS/Kylin by default
 */
const GlobalConfig = {
    //test env
    isTest: false,

    /**
     * Maximum automatic retries for errored tiles (exponential backoff,
     * 0 disables the auto retry. Automatically disabled in
     * test environments (isTest) to keep test cases deterministic.
     *
     * 瓦片加载失败（onTileError）后的自动重试最大次数，按 1s/2s/4s 指数退避
     * （ errored/expired 重载机制），避免瞬时网络错误
     * 让瓦片永久停留在失败状态而出现空白洞。0 表示禁用；测试环境自动禁用。
     */
    maxErrorTileRetries: 2,

    // Diagnostics: detected platform tier
    __platformTier,

    //idle logging
    idleLog: false,
    //idle 申请不到idle时,强制执行时间阈值
    idleForceTimeThreshold: 48,
    //worker 数量, 0 表示使用引擎默认策略
    workerCount: (getGlobalThis().MAPTALKS_WORKER_COUNT as number) || (__preset.workerCount as number),
    // 引擎默认 worker 数是否按 navigator.hardwareConcurrency 自动扩容（clamp 2-6，
    // 取核数一半）。设为 false 回退到历史固定 2 个的策略。显式 MAPTALKS_WORKER_COUNT
    // 或 preset workerCount > 0 时本开关无效（显式值优先）。
    workerCountAutoScale: true,
    //每个Worker Message中封装的task message数量
    messagePostRatioPerWorker: 0.3,
    //当前运行环境的最大FPS,用户可以手动配置，否则将自动检测并赋值,为地图锁帧渲染准备
    // 国产桌面环境 DDE/KDE 合成器普遍锁 60Hz，弱GPU进一步降到 30fps 可避免帧排队撕裂
    maxFPS: __platformTier === 'desktop-low' ? 45 : 0,
    //投影最大层级，即地图最大能放大到多大层级
    crsMaxNativeZoom: 22,

    // --- memory & performance tuning ---
    // --- 风格的内存与性能调优 ---

    /**
     * Maximum tile cache memory in MB. Default 256MB ensures adequate storage for
     * both raster and vector tiles during zoom transitions at all zoom levels.
     * Vector tiles at high zoom (15+) have 4-8MB per tile due to dense geometry,
     * and the viewport may need 40-60+ tiles simultaneously. A 256MB budget with
     * the 85% eviction threshold (~217MB usable) gives ~27-54 high-zoom VT tiles
     * before eviction kicks in, matching typical high-zoom working sets.
     * Raised to 512MB: high-zoom(15+) VT tiles are 4-8MB each and viewport +
     * preload working set needs 100-200 tiles (400-800MB), the old 256MB budget
     * caused LRU shrink() to evict visible tiles, making them "flash and vanish".
     * Set to 0 to disable memory-based eviction (use item count only).
     * Uses 50-100MB for tile cache on mobile, 100-200MB on desktop.
     *
     * 瓦片缓存的最大内存（MB）。默认 256MB 可保证所有缩放级别下
     * 栅格与矢量瓦片在缩放过渡期间都有充足的存储。
     * 高缩放级别（15+）的矢量瓦片因几何数据密集，单瓦片可达 4-8MB，
     * 视口可能同时需要 40-60+ 个瓦片。256MB 预算配合 85% 的
     * 驱逐阈值（约 217MB 可用），在触发驱逐前可容纳约 27-54 个高zoom VT 瓦片，
     * 与典型的高zoom工作集相匹配。
     * 已提升至 512MB：高zoom(15+) VT 瓦片单个 4-8MB，视口 + 预加载
     * 工作集需要 100-200 个瓦片（400-800MB），旧的 256MB 预算导致
     * LRU shrink() 驱逐可见瓦片，使其"闪烁后消失"。
     * 设为 0 可禁用基于内存的驱逐（仅按条目数计算）。
     * 移动端瓦片缓存为 50-100MB，桌面端为 100-200MB。
     */
    maxTileCacheMemoryMB: (__preset.maxTileCacheMemoryMB as number) || 512,

    /**
     * Maximum tiles to consume (upload to GPU/canvas) per frame.
     * Limits per-frame work to keep FPS stable during rapid tile loads.
     * Processes tiles in batches of 8-16 per frame.
     * Increased to 32 to reduce blank tiles during zoom-out and panning transitions,
     * especially for vector tile layers that need additional GPU upload time.
     *
     * 每帧消费（上传到 GPU/canvas）的最大瓦片数。
     * 限制每帧的工作量，在瓦片快速加载期间保持 FPS 稳定。
     * 每帧以 8-16 个为一批处理瓦片。
     * 已增至 32，以减少缩小和平移过渡期间的空白瓦片，
     * 尤其是矢量瓦片图层还需要额外的 GPU 上传时间。
     */
    maxTilesPerFrame: (__preset.maxTilesPerFrame as number) || 32,

    /**
     * Maximum tiles to parse (feature/style processing on the main thread) per frame.
     * With multiple workers, decoded tile results can arrive on the main thread in
     * bursts; parsing (_parseTileData/_compileStyle/feature conversion) is main-thread
     * CPU work, so a per-frame parse budget smooths the load and prevents FPS drops
     * during zoom/pan transitions.
     * Aligned with maxTilesPerFrame: if the parse budget were smaller than the on-screen
     * budget, parsing would become the tighter bottleneck and point-feature tiles
     * (which return late after icon/glyph loading) would be delayed further behind
     * plain line/polygon tiles in the parse queue.
     *
     * 每帧解析（主线程上的要素/样式处理）的最大瓦片数。
     * 多 Worker 时，解码后的瓦片结果可能突发的到达主线程；
     * 解析（_parseTileData/_compileStyle/要素转换）是主线程 CPU 工作，
     * 按帧设置解析预算可以平滑负载，防止缩放/平移过渡期间 FPS 下降。
     * 与 maxTilesPerFrame 对齐：若解析预算小于上屏预算，解析会成为
     * 更紧的瓶颈，点要素瓦片（因图标/字形加载而晚返回）在解析队列中
     * 会进一步落后于普通线/面瓦片。
     */
    maxTileParsePerFrame: (__preset.maxTileParsePerFrame as number) || 32,

    /**
     * Maximum main-thread time (ms) spent parsing tile data per frame.
     * The parse queue is drained within this time budget each frame, in addition
     * to the per-frame tile count budget (maxTileParsePerFrame). Large tiles /
     * repeatWorld multi-tile payloads can each take hundreds of ms to copy &
     * upload on the main thread (copyTileData + onTileLoad geometry building);
     * a per-frame time budget caps the single-frame CPU spike (avoiding long
     * tasks and requestAnimationFrame violations) by slicing the work across
     * frames. Can be overridden per-layer with option `tileParseTimePerFrame`.
     *
     * 每帧解析瓦片数据所占的最大主线程时间（ms）。
     * 在每帧瓦片数量预算（maxTileParsePerFrame）之外，解析队列还会在
     * 该时间预算内排空。大瓦片 / repeatWorld 多瓦片载荷单个可能在
     * 主线程上耗费数百 ms 来拷贝与上传（copyTileData + onTileLoad 几何构建）；
     * 按帧设置时间预算可以将工作切分到多帧，封顶单帧 CPU 尖峰
     * （避免长任务和 requestAnimationFrame 超时）。
     * 可通过图层选项 `tileParseTimePerFrame` 按层覆盖。
     */
    maxTileParseTimePerFrame: (__preset.maxTileParseTimePerFrame as number) || 16,

    /**
     * Whether to build painter-feature wrappers lazily for vector tile layers
     * (parse-downshift phase 1).
     * When enabled (default), the main-thread slot parse stage only registers
     * O(slots) references per tile; the per-feature `{feature, symbol}` wrapper
     * construction (proxyFea copy + Proxy creation + string interning) is
     * deferred to the first real access (pick / colorSymbol / fn-type paths).
     * Plain fill/line/extrusion painting never triggers construction, so
     * main-thread parse drops from O(features) to O(slots).
     * Set to false to fall back to eager convertToPainterFeatures.
     *
     * 矢量瓦片图层是否惰性构建 painter feature 包装对象（解析下沉·阶段一）。
     * 开启（默认）时，主线程 slot 解析阶段仅按 slot 登记引用（O(slot)），
     * 逐要素的 {feature, symbol} 包装构建（proxyFea 复制 + Proxy 创建 +
     * 字符串驻留）推迟到首次真正访问时（pick / colorSymbol / fn-type）按需
     * 执行并缓存。普通 fill/line/extrusion 绘制不触发构建，
     * 主线程解析从 O(要素) 降为 O(slot)。设为 false 回退旧的立即构建行为。
     */
    lazyPainterFeatures: true,

    /**
     * Whether to invalidate a terrain tile's renderedZoom when its terrain-skin
     * tiles are rebuilt (P0-3a). When enabled (default), a newly arrived crisp
     * skin tile triggers an FBO recomposition in the same frame, replacing the
     * stretched parent-underlay placeholder; renderedZoom is restored right
     * after the recomposition, so no repeated redraw loop occurs.
     * Set to false to restore the old behaviour (placeholder stays until the
     * next zoom), for A/B comparison.
     *
     * 地形蒙皮瓦片重建时是否失效 renderedZoom（P0-3a）。开启（默认）后，
     * 新到手的清晰蒙皮瓦片会在同帧触发 FBO 重合成，替换父级回退的拉伸占位；
     * 重合成结束后 renderedZoom 立即恢复，不会形成重复重绘循环。
     * 设为 false 回退旧行为（占位内容一直保留到下一次缩放），用于 A/B 对比。
     */
    terrainSkinRefreshOnTileArrival: true,

    /**
     * Whether to suppress the terrain-skin abort/reload churn (P0-4).
     * When enabled (default), retireTiles preserves skinY-marked on-demand
     * skin requests (their lifecycle is owned by TerrainLayerRenderer) and
     * _prepareChildTerrainSkin memoizes findParentTile. Set to false to
     * restore the old behaviour (per-frame abort + long parent chain) for
     * A/B comparison.
     *
     * 是否抑制地形蒙皮的 abort/reload 抖动（P0-4）。开启（默认）时，
     * retireTiles 保留 skinY 标记的按需蒙皮请求（其生命周期由
     * TerrainLayerRenderer 自管），且 _prepareChildTerrainSkin 对
     * findParentTile 做记忆化。设为 false 回退旧行为（逐帧 abort +
     * 长父级链查找），用于 A/B 对比。
     */
    terrainSkinChurnFix: true,

    /**
     * P2-2: run createMartiniData for terrain parent-fallback tiles
     * (_createTerrainFromParent) in the terrain worker instead of the main
     * thread. maxAvailableZoom-capped terrain tiles are re-triangulated from
     * their parent; with the sync path each one of them blocks the frame.
     * When false (or worker unavailable/fails), falls back to the original
     * main-thread synchronous martini.
     *
     * P2-2：地形父级回退瓦片（_createTerrainFromParent）的 createMartiniData
     * 下沉到 terrain worker，不再阻塞主线程。maxAvailableZoom 截断的地形瓦片
     * 都要从父级重切三角网，同步路径下每一块都会卡帧。
     * 设为 false（或 worker 不可用/失败）回退主线程同步执行。
     */
    terrainParentMartiniInWorker: true,

    /**
     * Whether to use memory-budget-based cache eviction.
     * When enabled, tiles are evicted when total estimated memory exceeds
     * maxTileCacheMemoryMB, not just when tile count exceeds maxCacheSize.
     *
     * 是否使用基于内存预算的缓存驱逐。
     * 开启后，当总预估内存超过 maxTileCacheMemoryMB 时驱逐瓦片，
     * 而不仅仅在瓦片数量超过 maxCacheSize 时。
     */
    memoryBudgetEviction: true,

    /**
     * Pin the zoom-out parent pyramid in the tile cache: cached tiles with
     * zoom below the current tile zoom are protected from LRU eviction (up
     * to 20% of cache slots, min 8 / max 32), so a zoom-in burst no longer
     * evicts the parents needed for the next zoom-out. Set to false to
     * restore plain LRU behavior.
     *
     * 在瓦片缓存中保留缩小时需要的父级金字塔：zoom 低于当前 tileZoom 的
     * 缓存瓦片受 LRU 驱逐保护（上限为缓存槽位的 20%，min 8 / max 32），
     * zoom-in 洪峰不再把下一次缩小所需的父级瓦片挤出缓存。
     * 设为 false 可恢复纯 LRU 行为。
     */
    zoomOutParentPin: true,

    /**
     * 【大幅缩放防跳变】栅格图层 pin 祖先的最大层级差（仅在 zoomOutParentPin 开启时生效）。
     *
     * 背景：LRUCache 的 pin 是"先到先得"，而原判定 z < tileZoom 对所有低层级一视同仁。
     * z2/z3 这类首屏加载的整图概览瓦片最早进缓存、恒满足条件，把全部 pin 名额占满
     * （实测 pinnedByZ = {2:10, 3:15}，25/25），真正会被用作背景的 z9~z12 一片都 pin 不上。
     * 连续快速滚轮跨 3 级放大时，新层级的请求洪峰随即驱逐 z6~z12 共 118 片，
     * _findParentTile 找不到近邻祖先，只能落到 z5/z7 的超粗层级——放大 2^7 倍后是
     * 整片糊块，整屏亮度瞬间跳变（实测逐帧 111 → 253.7）。
     *
     * maptalks 的背景恒为"最近已加载祖先"（查找命中即停止上溯），
     * pin 名额同理应优先留给近邻层级。开启后栅格图层只 pin 层级差在 [1, 本值] 内的祖先；
     * 超出范围的概览瓦片让出名额（LRUCache._isProtected 会重新校验并自动解除 pin）。
     * 名额竞争按"层级差越小越优先"（LRUCache.setPinCheck 的 priority 回调）：
     * 名额已满时，近邻祖先会替换掉已 pin 中最远的条目，而不是先到先得。
     * 仅影响栅格 TileLayer；矢量瓦片图层保持 z < tileZoom 的原判定与先到先得
     * （其 pin 是为了避免缩小时父级重新走网络 + 重新解析，语义不同）。
     * 设为 0 或负数回退为不限制层级差。
     */
    zoomOutParentPinMaxGap: 3,

    /**
     * Calibrate the vector tile memory accounting after geometry build.
     *
     * The parse-time `_memSize` snapshot charges 512/768 bytes per feature
     * wrapper, but after geometry creation the parsed features are released
     * (features emptied, slots replaced with placeholders), and the actual
     * steady-state retention is far smaller (measured 3-9x lower on real
     * data). This causes the per-layer tileCache LRU (default 128MB) to hit
     * its memory budget with ~3x fewer tiles than it could actually hold,
     * leading to premature eviction and repeated network/decode round-trips.
     *
     * When true (default), after a tile's geometry is built the renderer
     * recomputes `_memSize` with a steady-state estimator (wire bytes +
     * per-tile mesh attribute buffers) and refreshes the tileCache
     * accounting. Set to false to keep the conservative parse-time estimate.
     *
     * 几何构建完成后校准矢量瓦片的内存记账。解析期 `_memSize` 快照按每要素
     * 包装 512/768 字节保守估算，但 geometry 化后原始要素会被释放（features
     * 清空、slot 替换为占位符），稳态真实驻留远小于快照（实测 3-9 倍）。
     * 这导致每层 128MB 的 LRU 内存预算被虚高记账提前耗尽，瓦片过早驱逐、
     * 反复请求/解码。为 true（默认）时，瓦片几何构建完成后以稳态公式
     * （wire 字节 + 瓦片自有 mesh 属性缓冲）重算 `_memSize` 并刷新 tileCache
     * 入账；设为 false 保留保守的解析期估算。
     */
    vtMemorySizeCalibration: true,

    /**
     * 【B1（第十二轮）】Columnar compactStore encoding for VectorTileLayer
     * features:true mode.
     *
     * When true (default), the worker encodes the per-tile compactStore as
     * columnar typed arrays (dictionary-coded value columns) and transfers
     * their ArrayBuffers through the data.buffers channel, eliminating the
     * structured-clone cost of per-feature row arrays in Actor.receive.
     * Set to false to fall back to the legacy row-array compactStore.
     * Worker cannot read runtime GlobalConfig, so VectorTileLayer snapshots
     * this value into layer options at construction time and passes it to
     * the worker via addLayer params.
     *
     * VectorTileLayer features:true 模式下 compactStore 的列式编码开关。
     * 为 true（默认）时 worker 将每瓦片 compactStore 编码为列式 typed array
     * （字典码列），经 data.buffers 通道 transfer 回主线程，消除 Actor.receive
     * 中逐行数组的结构化克隆开销。设为 false 回退旧行式 store。worker 无法读取
     * 主线程运行时 GlobalConfig，VectorTileLayer 在构造时把该值快照进图层选项，
     * 随 addLayer 参数下发。
     */
    columnarCompactStore: true,

    /**
     * 【§20.4（第十二轮后半段）】Binary geometry transfer for
     * VectorTileLayer features:false mode.
     *
     * When true (default), the worker encodes the MVT geometry of the
     * returned feature copies as columnar typed arrays and transfers
     * their ArrayBuffers, while deleting the enumerable geometry /
     * _geometry properties that would otherwise be structured-cloned
     * (tens of thousands of point objects per tile). The main thread
     * installs a lazy getter on each feature that reconstructs the MVT
     * point-array only when identify/pick reads feature.geometry, so the
     * identify API contract is unchanged and the render path stays O(1).
     * Set to false to keep the legacy geometry objects in the payload.
     * Like columnarCompactStore, this value is snapshotted into layer
     * options by VectorTileLayer and passed to the worker via addLayer.
     *
     * VectorTileLayer features:false 模式下几何二进制回传开关。为 true（默认）
     * 时 worker 把回传 feature 副本上的 MVT 几何编码为 typed array 并 transfer，
     * 删除原本会被结构化克隆的 geometry/_geometry 点对象数组；主线程给每个
     * feature 挂惰性 getter，仅在 identify/pick 读取几何时按需重建，渲染主流程
     * 零开销、identify API 契约不变。设为 false 保留旧几何对象回传。
     */
    binaryGeometryTransfer: true,

    /**
     * Retire tiles immediately after they leave viewport during panning.
     * When false, tiles are kept for a grace period to prevent white-screen during pan.
     * Keeps tiles visible during pan to avoid flashing.
     *
     * 平移时瓦片离开视口后是否立即退役。
     * 为 false 时，瓦片会保留一段宽限期，防止平移期间出现白屏。
     * 在平移期间保持瓦片可见以避免闪烁。
     */
    immediateRetireOnPan: false,

    /**
     * Maximum concurrent tile image loads. Controls network and decode queue depth.
     * Lower values reduce jank during pan; higher values reduce blank tiles.
     * Default: 16. Increased to 28 to reduce blank tiles during zoom-out/pan,
     * especially for vector tile layers that require additional parsing time.
     *
     * 瓦片图像的最大并发加载数。控制网络和解码队列的深度。
     * 值越低平移时越少卡顿；值越高空白瓦片越少。
     * 默认为 16。已增至 28 以减少缩小/平移期间的空白瓦片，
     * 尤其是矢量瓦片图层还需要额外的解析时间。
     */
    maxConcurrentTileLoads: (__preset.maxConcurrentTileLoads as number) || 28,

    /**
     * Enable progressive tile rendering: partially-loaded tiles show immediately
     * rather than waiting for full load + decode. Eliminates white-screen flashes.
     *
     * 启用渐进式瓦片渲染：部分加载的瓦片立即显示，
     * 而非等待完整加载 + 解码。消除白屏闪烁。
     */
    progressiveTileRender: true,

    /**
     * Preload nearby tiles for smoother panning. Controls how many extra tiles
     * beyond the viewport are queued for loading.
     * Preloads 1+ tile margin to eliminate white gaps during pan.
     * Increased to 2 for smoother pan experience with fewer blank tiles.
     *
     * 预加载邻近瓦片以获得更平滑的平移体验。控制视口之外
     * 有多少额外瓦片排队加载。
     * 预加载 1 层以上瓦片边距以消除平移时的白缝。
     * 已增至 2，平移体验更平滑、空白瓦片更少。
     */
    preloadMarginTiles: (__preset.preloadMarginTiles as number) || 2,

    /**
     * Pan load limit multiplier: during pan operations, the concurrent tile
     * load limit is multiplied by this factor. Increases its load
     * budget during interaction to minimize visible white gaps.
     * P2-1: lowered from 3.0 to 2.0 — with 4-8MB VT tiles, 84 concurrent
     * requests (28×3.0) compete for bandwidth and slow every tile down.
     * 2.0 keeps prefetch aggressiveness while halving contention
     * (zoom transitions are capped by maxConcurrentTileLoads separately).
     *
     * 平移加载上限倍率：平移操作期间，并发瓦片加载上限乘以该系数。
     * 在交互期间提高加载预算，以尽量减少可见的白缝。
     * P2-1：从 3.0 降到 2.0——单瓦片 4-8MB 的大 VT 场景下，
     * 84 个并发请求互相抢带宽反而拖慢每一块瓦片；
     * 2.0 保留预取激进性的同时减半竞争
     * （缩放过渡的并发由 maxConcurrentTileLoads 单独封顶）。
     */
    panLoadLimitMultiplier: (__preset.panLoadLimitMultiplier as number) || 2.0,

    /**
     * Abort stale in-flight tile requests during pan when the concurrent load
     * budget is exhausted and pending candidates are still waiting.
     * Stale requests far outside the viewport (buffered by 2 tile widths)
     * are aborted immediately, so they no longer occupy the ~6-connection
     * per-host HTTP pool and current-viewport tiles are not queued
     * behind them. Only applies to raster tile layers during pan (never
     * during zoom, where in-flight retention prevents flash regressions).
     * Default: true.
     *
     * 平移期间当并发加载预算耗尽且仍有更高优先级的缺失候选等待时，
     * 中止已远离视口（含 2 瓦片宽度缓冲）的非当前在途请求。
     * 远离视口的陈旧请求立即中止：
     * 旧视口请求不再占用每主机 ~6 条 HTTP 连接，
     * 当前视口瓦片不会被压在连接池队尾（表现为出图慢、缺块）。
     * 仅对栅格瓦片层在平移阶段生效（缩放阶段维持请求保留策略，防闪动回归）。
     * 默认：true。
     */
    abortStaleInFlightOnPan: true,

    /**
     * Keep the previously composited terrain skin while a newly shown skin layer
     * (e.g. after switching the basemap with terrain enabled) is still loading.
     * A terrain tile that already has composited content keeps displaying it until
     * the new layer's skin tiles have all arrived (or failed and fallen back to
     * parent tiles), then recomposites in one step. Previously the FBO was cleared
     * on the layer-set change frame, which exposed the white map background for
     * seconds. Default: true. Set false to restore the immediate-clear behavior.
     *
     * 开启地形后切换底图：新显示的 skin 图层（底图）蒙皮仍在加载时，
     * 保留地形瓦片已有的旧合成内容继续显示；新图层蒙皮全部到齐（或加载
     * 失败回退父级）后再整体重合成替换。旧实现在图层集合变化帧即清空 FBO，
     * 该区域会露出白色地图背景数秒。默认：true，置 false 回退旧行为。
     */
    terrainSkinStaleHold: true,

    /**
     * Frame-atomic swap window (ms) after the skin layer set changes with terrain
     * enabled. Within this window the whole frame keeps the previously composited
     * skin until every terrain tile that carries old content has its new-layer
     * skin tiles ready, then swaps in a single frame (no mixed old/new patches).
     * Tiles still unsettled after the window are replaced individually as they
     * become ready. Default: 3000. 0 disables the frame-level wait.
     *
     * 开启地形且 skin 图层集合变化后的整帧原子替换时限（毫秒）。时限内整帧
     * 保留旧合成内容，直到所有带旧内容的地形瓦片的新图层蒙皮到齐，再在同一帧
     * 整体切换（不出现新旧底图逐块混杂）；超时仍未就绪的瓦片在其就绪后逐块
     * 替换。默认 3000，0 表示不做整帧等待。
     */
    terrainSkinAtomicSwapMs: 3000,

    /**
     * Terrain skin tile request scheduling. Missing skin tiles are collected per
     * frame and issued sorted by distance to the viewport center (image and label
     * requests for the same area are issued next to each other), bounded by a
     * per-layer in-flight budget so priorities can be re-evaluated after pan/zoom.
     * Default: true. Set false to issue requests immediately while traversing.
     *
     * 地形蒙皮瓦片请求调度：每帧收集缺失蒙皮瓦片，按距视口中心由近到远排序后
     * 发出（同一区域的影像与注记请求相邻，注记不再排在全部影像请求之后），
     * 并受单图层在途预算约束，平移/缩放后可按新视口重新排序。
     * 默认：true，置 false 回退为遍历中即时发出。
     */
    terrainSkinRequestPriority: true,

    /**
     * Per-layer in-flight budget for terrain skin tile requests
     * (max(32, loadingLimit) minus requests already in flight). Default: true.
     * Set false to issue every collected request in priority order without a cap.
     *
     * 地形蒙皮请求的单图层在途预算（max(32, loadingLimit) − 已在途数）。
     * 默认：true，置 false 则只排序不限量。
     */
    terrainSkinRequestBudget: true,

    /**
     * Zoom-out load limit multiplier: during zoom-out operations, the concurrent
     * tile load limit is multiplied by this factor. Zoom-out transitions require
     * loading lower-zoom parent tiles that are often evicted from the LRU cache
     * during zoom-in, making them significantly slower to fetch. A higher multiplier
     * helps compensate by loading more tiles concurrently.
     * Default: 3.0 (with maxConcurrent=28 → 84 concurrent during zoom-out)
     *
     * 缩小加载上限倍率：缩小操作期间，并发瓦片加载上限乘以该系数。
     * 缩小过渡需要加载较低 zoom 的父级瓦片，而这些瓦片在放大期间
     * 往往已被从 LRU 缓存中驱逐，获取明显更慢。更高的倍率
     * 通过并发加载更多瓦片来弥补。
     * 默认值：3.0（maxConcurrent=28 时，缩小期间并发 84）
     */
    zoomOutLoadLimitMultiplier: (__preset.zoomOutLoadLimitMultiplier as number) || 3.0,

    /**
     * Maximum number of textures in the GPU texture pool (shared across all GL layers).
     * Each RGBA 256×256 texture consumes ≈256KB VRAM. Lower values reduce GPU memory
     * pressure at the cost of more frequent texture allocations during tile cycling.
     * Concurrent tile upload limit.
     *
     * GPU 纹理池的最大纹理数（所有 GL 图层共享）。
     * 每张 RGBA 256×256 纹理消耗约 256KB 显存。值越低 GPU 显存
     * 压力越小，但瓦片轮换期间纹理分配越频繁。
     * 并发瓦片上传上限。
     */
    texturePoolSize: (__preset.texturePoolSize as number) || 128,

    /**
     * Zoom-out per-frame consumption multiplier: during zoom-out operations, the
     * number of tiles consumed (uploaded to GPU/canvas) per frame is multiplied
     * by this factor. Zoom-out exposes many new edge tiles that must be consumed
     * rapidly to eliminate white gaps around the expanded viewport borders.
     * Default: 3 (with maxTilesPerFrame=32 → 288 tiles per frame during zoom-out).
     *
     * 缩小时每帧消费倍率：缩小操作期间，每帧消费（上传到 GPU/canvas）
     * 的瓦片数乘以该系数。缩放缩小会暴露大量新的边缘瓦片，
     * 必须快速消费以消除扩展后视口边缘的白缝。
     * 默认值：3（maxTilesPerFrame=32 时，缩小期间每帧 288 个瓦片）。
     */
    zoomOutTilesPerFrameMultiplier: (__preset.zoomOutTilesPerFrameMultiplier as number) || 3,

    /**
     * §22 白块修复：当本帧视锥内存在 terrainMesh 已就绪但 skin FBO 尚无合成
     * 内容（skinHasContent !== true）的地形瓦片时，TerrainPainter 会跳过这些
     * 瓦片；若底图同时被 terrainOpacity>=1 的交叉淡变逻辑完全跳过，该区域只会
     * 露出地图背景（通常为纯白）并随瓦片轮换固化。开启后，地形渲染器每帧计算
     * _skinIncompleteInFrame 帧级标志，GroupGLLayer 据此以完整不透明度绘制底图
     * 填充空洞。帧级判定，保持"整帧全画或整帧不画"不变量。
     * 设为 false 回退旧行为（A/B 用）。
     */
    terrainWhiteBlockFix: true,

    /**
     * §22 CPU 优化：缩放节流帧（terrainSkinRedrawIntervalOnZooming 命中）整帧
     * 跳过 _renderTerrainMeshSkin 的 FBO 重合成——蒙皮纹理与 skinImages 保持
     * 上一帧内容，GPU 拉伸采样继续工作；§23 起节流帧无条件整帧跳过（含出现
     * 新瓦片的帧），新瓦片由 terrainWhiteBlockFix 兜底画底图并在下一个全量帧
     * 统一合成，保持"整帧全画或整帧不画"不变量（单瓦片级重绘会真机复现
     * 涂抹/深色多边形撕裂）。缩放结束后立即恢复。
     * 设为 false 回退逐帧重合成行为（A/B 用）。
     */
    terrainSkinFBOThrottle: true,

    /**
     * §22 skinCache 软上限：_skinImageCache 的最大条目数（0 = 关闭，默认）。
     * 真机量化已证明该缓存在 §21 refs 修复后收敛且无泄漏（stale=0），
     * 上限仅作为极端场景的保险丝；命中驱逐时按插入序清理无引用条目。
     */
    terrainSkinCacheMaxEntries: 0,

    /**
     * §23 自适应节流：缩放期间蒙皮重绘节流间隔不再固定（100ms 或
     * terrainSkinRedrawIntervalOnZooming），而是按 GPU 背压动态延长跳过窗口：
     * 取 max(配置间隔, 上一帧帧间间隔×1.2, 上轮全量蒙皮重绘 CPU 耗时×1.5)，
     * 上限 500ms。背景：低帧率下（帧耗时 > 固定间隔）固定节流每帧都"到期"，
     * 退化成逐帧全量 FBO 重合成（真机量化：z17 放大过渡 3.7fps、
     * _renderTerrainMeshSkin 145 次/s）；且蒙皮合成瓶颈在 GPU 绘制队列而非
     * CPU（全轮 CPU 实测仅 5-12ms），帧间间隔是其直接信号。均衡点自动落在
     * ~50% 占空比，高帧率设备不受影响；缩放结束时仍由 renderedZoom 机制
     * 渐进收敛（缩放期间保持已绘制瓦片内容，不逐帧重绘）。
     * 设为 false 回退固定间隔行为（A/B 用）。
     */
    terrainSkinAdaptiveThrottle: true,

    /**
     * 【性能·缩放容差】缩放进行中，地形瓦片蒙皮 FBO 的 renderedZoom 与当前
     * zoom 相差不超过该值时不重合成蒙皮。
     * 背景：VT 蒙皮层 needToRefreshTerrainTileOnZooming() 恒为 true，旧判定是
     * `renderedZoom !== zoom` 严格不等，缩放中 zoom 每帧都变，于是每个未被节流
     * 跳过的帧都会把视口内全部地形瓦片的蒙皮 FBO 整体重合成（真机：缩放 12 个
     * 渲染帧 52 次合成，单帧 840~860ms，JS 仅 3~11ms，停顿全在 GPU 像素填充）。
     * 蒙皮纹理由地形网格按 UV 采样，0.25 级（约 19% 尺度）以内的差异 GPU 双线性
     * 采样与重画的结果肉眼不可辨。容差仅在 isZooming 期间生效，缩放结束后仍按
     * 原逻辑补一次清晰图。设为 0 恢复严格不等（A/B 用）。
     */
    terrainSkinZoomEpsilon: 0.25,

    /**
     * §25 蒙皮图层集合变化同步：显隐/切换管网 VT 层或底图时，
     * 合成结果已烘焙在地形瓦片的 skin FBO 纹理里；父级/祖先回退瓦片不进入
     * 常规合成循环，旧 FBO 里仍带着已关闭图层（如管网线）的像素，
     * 再次缩放时经父级回退或 _getParentTerrainSkinMesh 垫底复用 → 残影。
     * 开启后：集合变化帧把所有失配缓存瓦片标记 stale，强制"整帧全画"
     * 重合成并 clear 旧像素；stale 瓦片进入绘制集时同样整帧自愈；
     * 垫底路径拒绝使用失配/stale 祖先 FBO。保持帧级不变量，
     * 只在集合变化后的窗口内多若干次全量合成。
     * 设为 false 回退旧行为（A/B 用）。
     */
    terrainSkinLayerChangeSync: true,

    /**
     * §22 B3：worker 回传 MVT 瓦片数据时将 features[].properties 列式编码
     * （键名表 + 按键聚类的值列），以 transferable 二进制传输，主线程在
     * 惰性 getter 中按需重建普通对象。消除结构化克隆对 properties 对象图的
     * 深拷贝成本（真机量化：245,953 属性键/10 瓦片是回传克隆大头）。
     * 设为 false 回退普通对象回传（A/B 用）。
     */
    columnarFeatureProps: true,

    /**
     * §22 crossfade 纹理守护：父级瓦片淡入期间其纹理进入纹理池后，
     * ① 池溢出淘汰时跳过仍被子级 mesh crossfade 引用（_fadeRefCount>0）的
     * 纹理，防止销毁悬空引用（"reading 'data'" / "setting 'min'"）；
     * ② Texture2D.setConfig 递增 _gen 代号，子级 mesh 检测到纹理被池回收
     * 复用（内容被替换）后立即解除引用。
     * 设为 false 回退无守护行为（A/B 用）。
     */
    crossFadeTextureGuard: true,

    /**
     * §26 开启三维地形后管点(icon)样式不可见修复：
     * ① terrain skin FBO 内 IconPainter 的 stencil 常开、depth 会写深度，
     *    而 LinePainter 在蒙皮阶段关闭 stencil 且不写深度，正是「线可见、点消失」
     *    的分叉；蒙皮阶段对齐 line 的 GL 状态。
     * ② marker.frag 有 alphaTest/discard，蒙皮阶段若 layerOpacity 被背景瓦片
     *    淡入因子压低，icon 会被整片丢弃，故蒙皮阶段强制完整不透明度。
     * 设为 false 完全回退到旧行为（A/B 用）。
     */
    terrainSkinIconFix: true,

    /**
     * §26 兜底：让 markerPitchAlignment:'map' 的 icon 在地形开启时不再只画进
     * terrain skin FBO（该纹理经地形网格合成后管点可能整体不可见），改为与文字
     * 一致的 terrainVector 屏幕直绘路径，保证管点样式可见。
     * 该路径下 marker.vert 经 unpackVTPosition() 消费 aTerrainAltitude，icon 会按
     * 地形高程抬升（§46：此前误跳过高程补算导致倾斜/旋转时点线错位）。
     * 设为 false 回到「只进蒙皮」的旧路径（配合 terrainSkinIconFix 做 A/B）。
     */
    terrainIconDirect: true,

    /**
     * §24 新瓦片在缩放期间按 fadeDuration 逐瓦片淡入：
     * 缩放进行中不再强制关闭逐瓦片淡入（原 _drawTiles 在 isZoomingOrSettling
     * 期间把 layer.options.fadeAnimation 置 false，新瓦片直接全不透明上屏，
     * 放大时表现为"啪"地跳变）。开启后新瓦片以 fadeDuration(默认 300ms)
     * 与其最近已加载父级纹理做片元级 mix(parent, child, progress) 交叉淡入，
     * 淡入进度由时间单调递增；背景层 settle 期仍保持旧抑制。
     * 无父级纹理可用时本帧按不透明处理，避免旧"前景 alpha 爬坡 + 背景
     * alpha 衰减"的双重混合闪烁。设为 false 完全回退旧行为（A/B 用）。
     */
    tileFadeOnZoom: true,

    /**
     * §24 瓦片消费帧时间预算（毫秒）：_consumeTileQueue 每帧除
     * maxTilesPerFrame 条数上限外，再按实际耗时截断，剩余瓦片留到下一帧并
     * setToRedraw 续跑。
     * 放大瞬间 2 张栅格图层可在数帧内到达 190+ 瓦片，逐帧全量消费会把
     * createImageBitmap / texImage2D / mesh 创建压进同一帧造成 FPS 掉到个位数。
     * 0 = 关闭（只按条数预算）。
     */
    maxTileConsumeTimePerFrame: 4,

    /**
     * §24 背景瓦片（父级级联 / stale 快照 / childTiles / crossfade 父级）
     * 相对当前 tileZoom 允许的最大层级差，0 = 不限制（旧行为）。
     * 仅保留"最近已加载父级"用于交叉淡入，更深祖先不单独绘制；
     * maptalks 原先把 cascadeTiles 生成的整条祖先链
     * （真机 z5..z17，gap 最大 7）全部作为独立 mesh 画出来，放大 12→18.6
     * 时 z12 注记瓦片被拉伸 2^6 倍变成巨幅模糊字。
     * 图层可用 options.maxBackgroundTileZoomGap 单独覆盖（注记层建议 1）。
     */
    maxBackgroundTileZoomGap: 0,

    /**
     * §25 淡入会话单调化（淡入进度只增不减，父子瓦片共存到 fade 结束）：
     * 缩放/平移过渡边界（isZoomingOrSettling
     * 由 true→false）与 suppressFadeAnimation 抑制期结束时，旧实现会让正在
     * 淡入的瓦片 alpha 从 1 掉回 `rawFadeProgress`（真机 A/B 抓到
     * op 1→0 / 1→0.001 的黑闪），并逐帧重解析 crossFade 父级导致
     * `HAS_CROSSFADE` define 在 mix=0.944 甚至 mix=0 时中途被撤销
     * （父影像↔本级瓦片突变）。开启后：① 抑制期把瓦片永久收敛为淡入完成，
     * 不再回落；② 淡入会话起始类型跨帧锁定，补偿分支不依赖过渡态而失效；
     * ③ 会话内固定父级纹理，mix 单调推进到 1 才解除 define，父级被淘汰/
     * 双 pass 时降级为不透明上屏而非半透明。设为 false 完全回退 §24 行为。
     */
    tileFadeMonotonic: true,

    /**
     * 栅格瓦片「跨图层在途请求共享」（同一瓦片地址在引擎内只保留一份请求）。
     * 底图层与注记层配置同一 urlTemplate 时，同一 URL
     * 在同一帧内只发一次请求，各图层各自解码出位图；单个图层取消加载不影响
     * 其它图层仍在使用的请求。只对标准 Image 取图路径（WebGL 渲染器）生效，
     * 覆写 loadTileImage 自行取图的渲染器不参与。设为 false 回退为各图层独立请求。
     */
    tileRequestSharing: true,

    /**
     * 栅格瓦片「父级回退请求」的最大层级深度（限制向祖先回溯的层级数）。
     *
     * 背景：图层的 getTiles() 会沿祖先链生成 parents（如 z11 视口带出 z10…z0 整条链）。
     * 旧实现对未缓存的祖先**不论层级差一律发起请求**。实测 water-infra-3d-gis 在
     * z11 静止时，z4/z5/z6 的祖先瓦片被反复请求（服务端对这些层级不返回数据），
     * 失败 → 重新入队 → 再失败的死循环：5 个瓦片每秒 loadTile 约 150 次，
     * tilesLoading 永不清空 → testIfNeedRedraw 恒真 → 画面完全静止仍持续重绘，
     * 并为这些"加载中"的瓦片每帧额外绘制 32 片父级背景。
     *
     * 现在把两类用途分开：
     *  - **已缓存**的祖先：任何层级都可直接作为背景绘制（零成本，防缩放露白）；
     *  - **未缓存**的祖先：仅当层级差 <= 本值时才发请求（默认 2，即 z11 视口最多
     *    请求 z9/z10），更深的祖先不再请求——它们覆盖范围巨大、加载慢，
     *    对当前视口的边际价值极低。
     * 设为 0 表示不限制（回退旧行为）。
     */
    tileParentRequestMaxZoomGap: 2,

    /**
     * 【瓦片过渡】栅格 TileLayer 缩放/加载过程的背景回退收敛。
     * 背景：用户反馈缩放和加载中有白块跳变，过渡不够自然。
     * 逐帧量化（z13→14 放大、缩小、跳转新区域）定位到的结构性差异与本轮取舍：
     *
     * 1. tileNearestAncestorFallback（默认 true，保留）——parents 收敛为"最近祖先"。
     *    layer.getTiles() 的金字塔把四叉树细分路径上**每一层中间节点**都收进
     *    parents（实测 z14 视口 12 片背景散布 z7~z12 六个层级叠画；本级 15 片已
     *    全覆盖时仍在画）。这里收敛为每个缺失的理想瓦片只取一个最近已加载祖先，
     *    "最精细者胜、粗者只填空洞"。见 TileLayerRendererable._selectNearestAncestors。
     *    纯 CPU 判断（实测 0.06~0.08ms/次），且**减少**每帧绘制数，对性能是正收益。
     *
     * 2. tileNearestParentAlways（默认 false）——最近父级（z-1）恒包含进 parents。
     *    上游 isParentTile 的层级区间是 [tileZoom-7, tileZoom-1)，开区间不含 z-1，
     *    最近父级永不被请求：本级缺失时只能用 z-2 及更粗的祖先垫底；注记层配
     *    maxBackgroundTileZoomGap=1 时更是没有任何背景（实测 par:0）。
     *    开启后背景更清晰、注记层有回退，但 z-1 节点会进入每帧的请求候选，
     *    旋转/倾斜（视锥大）时数量可观，与本级争抢请求预算。**真机反馈开启后
     *    FPS 明显下降，故默认关闭**；需要更平滑背景的图层可按需置 true。
     *
     * 3. 【已移除】曾试验 tileNearestParentFirst（近父级请求优先于本级 + 每帧 1/3
     *    配额）：被配额跳过的候选不入队，下一帧又被列为缺失，瓦片持续在途时形成
     *    "每帧重新调度"的循环；且父级抢占浏览器连接、推迟本级出图。已彻底回退。
     *
     * 两项均可独立设为 false / true 切换（A/B 用）。
     */
    tileNearestAncestorFallback: true,
    tileNearestParentAlways: false,

    /**
     * 【§48 最近父级垫底】z-1 恒包含进 parents（见 TileLayer.isParentTile），
     * 但请求侧做两项收敛（TileLayerRendererable._getTilesInCurrentFrame）：
     *  1. 未缓存的 z-1 节点只有在「其某个 z 级子节点在本帧视口网格内且此刻未缓存」
     *     时才进入请求候选——本级已全覆盖的 z-1 不请求；
     *  2. z-1 父级请求走独立小预算 tileParentUnderlayBudget（默认 4），不占本级
     *     loadingLimit；本级候选永远优先。
     * 已缓存的 z-1 无条件立即作为背景垫底（零请求成本）。
     *
     * 解决：注记层 maxBackgroundTileZoomGap=1 时 _findParentTile 只查 z-1，而
     * isParentTile 开区间不含 z-1 → 本级缺失处零背景（慢网实测 hole=grid=59、
     * 过渡期 1.4s 注记层 par 恒 0），表现为「初始化后注记部分地方没渲染、
     * 手动缩放一下才出来」。与 tileNearestParentAlways 的区别：后者把所有层级的
     * z-1 全量送进请求候选（慢网请求数 +80%），本项只请求本级缺失处。
     * 设为 false 完全回退旧行为。
     */
    tileParentUnderlay: true,
    tileParentUnderlayBudget: 4,

    /**
     * 【§48 缩放期清理被越过的旧在途请求】栅格层缩放期间（retireTiles 的
     * preserveLoadingOnRasterZooming）原本无条件保留所有在途请求。飞行动画
     * z5→z11 时，z5/z8 的请求在慢网下滞留数秒、把并发槽位（12）占满，
     * 当前层级 q=0、注记层整段空白（实测 3s）。开启后，层级差 ≥2 的旧在途
     * 请求允许被 abort（它们到达后也不会被绘制）；当前层与最近父级仍完整保留。
     * 设为 false 回退旧行为。
     */
    tileAbortStaleZoomLoading: true,

    /**
     * 栅格瓦片 stencil 层级化（缩放/平移加载闪烁修复）。
     *
     * 旧实现每个瓦片 mesh 的 stencil ref = |目标层级 − 瓦片层级|：
     * z−1 的父级与 z+1 的子级 ref 相同。缩小时"旧高层级瓦片（快照）"与
     * "低层级父级"ref 相等，后画者会整片盖住先画者而不是只填空洞；
     * 目标层级在 x.5 跳变的瞬间，两者的绘制先后关系翻转 → 覆盖关系在帧间翻转，
     * 表现为整屏闪烁。
     *
     * 开启后 ref = maxZoom − z + 1（层级的减函数），配合 cmp '<=' + zpass replace：
     * 高层级（精细）瓦片总能通过测试并写入更小的 ref，其后更粗的瓦片被拒绝，
     * 即"精细者胜、粗者只填空洞"，与绘制先后顺序无关。
     * 设为 false 回退旧的绝对值方案。
     */
    rasterStencilMonotonic: true,

    /**
     * 栅格瓦片统一淡入模型（缩放/平移加载闪烁修复）。
     *
     * 平滑来自一条硬约束：屏幕上每个像素永远只有**一层不透明**的瓦片
     * mesh，层级过渡是同一个片元内 `mix(子纹理, 父纹理, t)`，权重和恒为 1。
     * 本引擎此前有三套 mesh 级透明度并存并叠加：
     *   - 当前瓦片 × progressiveCurrentOpacity
     *   - 背景 × backgroundTileOpacity（栅格 settle 0.72→0 / 矢量两阶段 1→0.15→0）
     *   - settle 期间抑制逐瓦片淡入（新瓦片硬切上屏）
     * 「背景 α 衰减」与「子级 α 淡入」同时发生时，合成亮度 = 子α + 父α×(1−子α)，
     * 两者进度不同步就会产生亮度脉动；背景源切换时更是整屏跳变。
     *
     * 开启后（仅栅格 TileLayer，矢量图层不变）：
     *   1. 背景 mesh 不透明度恒为 1，不再做 settle / 两阶段衰减；
     *   2. 当前瓦片不再叠加 progressiveCurrentOpacity；
     *   3. 缩放过程中不再抑制逐瓦片淡入——新瓦片经片元内 crossfade
     *      （TileLayerGLRenderer 的 _fadeSession / HAS_CROSSFADE）从父纹理平滑显现；
     *      无父纹理时按不透明方式直接上屏（下方本就没有可混合的内容）。
     * 首屏 boot 期仍抑制淡入（首批瓦片就绪前 fadeDuration 视为 0）。
     * 设为 false 完全回退旧的三套透明度叠加行为。
     */
    rasterUnifiedFade: true,

    /**
     * 栅格瓦片缩小方向的反向 crossfade（仅栅格 TileLayer）：
     * 旧高层级子瓦片淡出期间继续参与合成，直到新父级就绪。
     *
     * 放大方向的淡入此前已由片元内 mix(父, 子, t) 实现；缩小方向缺失：缩小时旧的
     * **高层级子瓦片**（背景 pass）被原样画到"新层级瓦片全部就绪、背景整体撤除"为止，
     * 撤除那一帧整屏从旧层级硬切到新层级（实测连续跨 3 级缩回：单段 8 次亮度跳变、
     * 最大 23.2）。
     *
     * 开启后：旧子瓦片片元内 mix(旧子纹理, 新父纹理, t)，t 由 0 推进到 1
     * （时长 = 图层 fadeDuration）；推进期间子 mesh 不透明，到 1 后退出渲染。
     * 会话锚点为"关系在父级数据到达时建立"：首次解析到已就绪的新父级
     * 纹理时开始计时；新父级未就绪时子瓦片不透明原样绘制（与旧行为一致）。
     * 过渡期间子瓦片被保活在 childTiles 中（基类 _reverseFadingChildren），
     * 直到会话结束。
     * 设为 false 回退旧行为。
     */
    rasterReverseFade: true,

    /**
     * §27 URL-MVT 空瓦片自愈（water-infra-3d-gis 建筑白模中间规则空洞修复）。
     * 服务对某些层级返回 200 + 0 字节 / 0 要素（实测 z13 恒空、z14 全有数据），
     * worker 以无参回调回传，主线程原实现 `consumeTile({_empty:true})` 把瓦片
     * 永久写进 tileCache；基类 `isTileComplete()` 恒为 true，于是该瓦片既不会
     * 重新请求，也不会让已缓存的更精细子瓦片补位——缩放/平移后中间大片区域
     * 只剩底图与管线、建筑白模消失，`layer.clear()` 重载后立刻恢复。
     * 开启后：① 空回传先缓存为带 `_emptyNoData` 标记的占位（阻止每帧重复请求），
     * 按 url 做 2 次指数退避重新请求，瞬时取消/竞态自愈；② 若重试后仍无数据
     * （服务端该层级确实没有瓦片，实测 z13 恒 200+0 字节、z14 全部有数据），
     * 主动构造并加载 z+1 的 4 个子瓦片；③ `_drawTiles` 把占位瓦片替换成这些
     * 已缓存的子瓦片作为当前瓦片绘制，避免基类 settle 时清空 childTiles 又把
     * 补位抹掉。占位仍按完整瓦片计，渲染器可以正常 completeRender。
     * 设为 false 完全回退旧的 `consumeTile({_empty:true})` 行为。
     */
    vtEmptyTileHeal: true,

    /**
     * §27 空瓦片「子瓦片主动补位」子开关。仅在 vtEmptyTileHeal 开启时生效。
     * 关闭后只保留占位 + 指数退避重试 + 查找已缓存子瓦片，不再发起 z+1 子瓦片请求。
     */
    vtEmptyTileChildFallback: true,

    /**
     * §27 子瓦片补位的最大下钻层级数（相对空瓦片 z）。默认 2：
     * z+1 为空时再向下找 z+2，避免服务连续多个层级无数据时无限递归放大。
     */
    vtEmptyTileChildFallbackMaxDepth: 2,

    /**
     * 【VT-P1】URL-MVT 瓦片加载的「最少负载溢出」worker 路由。
     * 默认 true：loadTile 不再固定 (x+y)%N，而是当首选 worker 已有在途
     * 加载且存在空闲 worker 时溢出到空闲 worker，消除重瓦片（2-3MB MVT）
     * 在同一 worker 内串行排队造成的父级简化图形长暂留（真机 z14 单片
     * parse+pack ≈1-3s，4 片路由撞车时末片晚到 1-3s）。
     * 溢出不改变缓存归属语义：TILE_CACHE 各 worker 独立，溢出 worker
     * 首次解析的 url 其字节缓存只落在该 worker；features:'id' 模式的
     * _propertyStores 查询仍走 (x+y)%N 哈希，可能 miss（返回空属性）——
     * 依赖 features:'id' 属性回源的图层应置 false 回退固定哈希路由。
     */
    vtLoadOverflowRouting: true,

    /**
     * §29 瓦片缓存「驱逐最小年龄」保护（water-infra-3d-gis z17/pitch55
     * 平移 FPS 12→33 修复的主修复之一）。
     * 真机量化：z17 pitch55 稳态下当前视口 ~88 瓦片 + 每帧级联父级/子级
     * 重复触达，TileLayerRendererable 每帧对 tileCache 执行 ~115 次 add
     * （getAndRemove→add 触达模式），而缓存 max=128、pinned z10 父级 25 个
     * → 有效自由槽位 103 < 115：同一帧内晚插入的 add 触发 shrink，把该帧
     * 早期刚重新插入的父级/当前瓦片从 LRU 头驱逐（真机实测每帧 129→128
     * 驱逐 12+ 次、190 次/秒 loadTile 网络重载 + createImageBitmap 解码洪峰，
     * 静置期亦不停——同一批 ~20 个瓦片每秒重载 25 次）。
     * 开启后：add() 的**条数**触发驱逐带最小年龄保护——条目插入后
     * tileCacheEvictMinAgeMs 毫秒内不允许被条数驱逐（内存预算驱逐不受
     * 保护，防 OOM 语义不变）。年龄用插桩时间戳（Map 侧表）记录，
     * _evictOldest 从 LRU 头跳过"太年轻"的条目，把驱逐目标转向较老条目；
     * 全部条目都太年轻时回退旧行为（避免容量不足时死锁）。
     * 年龄表随 add/remove/evict 严格同步增删，无泄漏。
     * 设为 false 完全回退旧驱逐行为（A/B 用）。
     */
    tileCacheEvictMinAge: true,

    /**
     * §29 条数驱逐的最小年龄阈值（毫秒），仅 tileCacheEvictMinAge 开启时生效。
     * 默认 1200ms：略大于一帧 × 稳态 fps 下限（12fps 帧距 ~83ms × 安全系数），
     * 覆盖「刚加载/刚触达的瓦片在 1-2 帧内被同帧后续 add 挤出」的窗口。
     * 内存预算（maxMemory）驱逐不受该年龄保护。
     */
    tileCacheEvictMinAgeMs: 1200,

    /**
     * §29 动态缓存扩容把 pinned 槽位计入需求（water-infra-3d-gis 修复的
     * 第二半）：§16 zoomOutParentPin 会把 z < tileZoom 的低 zoom 父级金字塔
     * pin 住（上限 20% 槽位，真机 25 个 z10 瓦片在 z17 稳态下长期占位），
     * 而 §24 的动态扩容公式 expectedMax = count + headroom 未包含 pinned，
     * 高 zoom 视口下 expectedMax(≈120) < max(128) 永不扩容，与 minAge
     * 修复互补地消除同帧驱逐。
     * 开启后 expectedMax = count + headroom + pinnedCount（仍受 maxCap 封顶）；
     * 且 5s idle 收缩回 baseMax 前检查 pinned：若 pinned 条数本身已达
     * baseMax 的 80%，收缩目标改为 pinned + headroom，避免收缩后立即
     * 重新膨胀（抖动）。设为 false 回退 §24 原公式。
     */
    dynamicCacheAccountPins: true,

    /**
     * §30 首屏 IBL 预滤波的 SH 球谐计算是否走 worker。
     * headless SwiftShader 下同步 SH+readPixels 占 ~3.9s，worker 化有收益；
     * 但**真机硬件 GPU 上同步 SH 仅 ~百 ms**，而 LightWorker 与 vt worker 共享
     * 同一 worker 池——异步 SH 会排进正忙于编译 vt adapter/解析瓦片的队列，
     * 推迟灯光/天空盒就绪（真机用户反馈首屏反而更慢）。默认 false 保持同步；
     * 仅软件渲染环境建议显式开 true。ambient.resource.asynchronous !== false
     * 且本开关 true 时才走 worker。
     */
    iblAsyncSH: false,

    /**
     * §30 首屏金字塔 LOD 偏置倍数（>1 生效）。**默认 false（关闭）**：
     * headless 下 bias=8 让首屏跳过 z9 粗内容直取本级，firstBlue 快 1-2s；
     * 但真机反馈更慢——金字塔「粗内容先出、到货裂化」渐进
     * 显示，跳过它意味着首屏干等本级瓦片（本平台 VT 服务各 zoom 都是全城
     * 烘焙，z10 中心单片同为 ~6.5MB，关键路径不变），且本级 40+ 瓦片洪峰
     * 挤占 2-worker 解析队列，关键瓦片反而更晚。软渲染环境可显式开 8。
     * ===false 回退标准 LOD；图层 options.pyramidBootBias===false 单层回退。
     */
    firstFramePyramidBias: false,

    /**
     * §30 首屏 boot 期时长（毫秒）：从渲染器首次绘制起算，窗口内生效
     * firstFramePyramidBias（该开关默认 false 时本项无效果）。保留作为
     * 软渲染环境显式启用 bias 时的窗口配置。
     */
    firstFramePyramidBootMs: 8000,

    /**
     * §30 VT 渲染器 worker ready 前的「只入队不绘制」瓦片预取。
     * 默认 true：worker addLayer 往返期间网络 fetch 与 worker boot 并行，
     * ready 后数据已在解析缓存（真机/headless 双向验证无负效应，纯赢）。
     * ===false 回退旧行为（ready 前不发任何瓦片请求）。
     */
    vtPrefetchBeforeWorkerReady: true,

    /**
     * §52 VT 同签名样式规则共享 plugin（默认 true）。
     * renderPlugin 的 type + dataConfig + sceneConfig 完全相同的样式规则共用一个
     * painter 实例：原本每条规则各建一个 painter、每帧各做一次整场景 draw
     * （N 规则 × M 瓦片 = N×M 次 regl command），合并后同签名规则只 draw 一次
     * （regl 内部按 mesh 批处理）。管网图层 38 条规则 / 18 条活跃，交互帧 draw 提交可降一半以上。
     * 各成员 symbol 按规则顺序组成紧凑数组，创建 mesh 时恢复各自的 symbolIndex；
     * lineColor/lineWidth 等逐要素样式仍由 mesh 自己的属性和 uniform 决定。
     * ===false 回退每条规则独立 painter 的旧行为。
     */
    vtMergeSameSignaturePlugins: true,

    /**
     * §31 Worker 预创建开关（默认 true）。平台入口调用 maptalks.preloadWorkers
     * ('@maptalks/vt') 时提前完成 worker 池创建、blob 编译与 adapter 注入，
     * 与主线程首屏 boot 重叠（幂等，重复调用无害）；===false 时 preloadWorkers
     * 直接返回（由调用方判断）。
     *
     * 【§31.1 同 URL 去重（vtDedupSameUrlFetch）已回退】：曾实现 worker 内
     * 跨图层 in-flight fetch 合并（三层管网共用 urlTemplate 时同 URL 只发一次
     * Ajax），headless 真机验证发现部分瓦片请求在 worker 内挂死（首发起者
     * 唤醒后仍不回调，疑似与 BaseLayerWorker.loadings/_sendTileData 链路的
     * 时序耦合），表现为首屏管网显示不全（tilesLoading 恒 12 片不减）。已
     * 完整回退到各图层独立 fetch 的旧行为；字节去重由既有共享 TILE_CACHE
     *（非并发窗口）承担。后续如重做需先在单测中复现挂死时序。
     */
    vtPreloadWorkers: true,

    /**
     * §31 IBL 预滤波延后（毫秒，默认 3500）。天空盒/HDR 图片就绪后延后该时长
     * 再执行 createIBLMaps（prefilter readPixels + SH 球谐积分，同步阻塞主线程
     * 3-4s）。延后窗口内首批 VT 瓦片的请求/传输优先，IBL 与之并行；PBR 环境
     * 反射在 IBL 就绪前用默认光照兜底（各 painter 空值安全）。===0/false 立即
     * 执行旧行为。
     */
    iblDeferMs: 3500,
};
export default GlobalConfig;
