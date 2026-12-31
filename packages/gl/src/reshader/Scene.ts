import { vec3 } from 'gl-matrix';
import Mesh from './Mesh';

// 临时向量，用于在 _sortTransparentsByDistance 中复用，避免逐次分配内存。
// Temporary scratch vector reused inside _sortTransparentsByDistance to avoid per-call memory allocations.
const TEMP_CENTER: vec3 = [0, 0, 0];
let uid = 0;

// 预计算的透明mesh排序数据，避免在compare函数中频繁计算OBB中心和距离。
// Pre-computed distance cache for transparent mesh sorting, avoids per-comparison OBB center + distance recalculation inside Array.sort()'s compare callback.
let _distCache: Float64Array = new Float64Array(256);
let _distCacheSize = 256;

// 复用的排序索引 / 结果暂存数组，避免每帧为排序分配新数组（仅按需扩容）。
// Reused index / scratch arrays for the index-based sort, avoiding per-frame allocations (grown on demand only).
const _sortIndices: number[] = [];
const _sortScratch: Mesh[] = [];

// 复用的命令键缓存，供 _sortOpaquesByCommand 预计算每个 opaque mesh 的 render command key。
// Reused command-key buffer for _sortOpaquesByCommand, holding each opaque mesh's pre-computed render command key.
const _cmdKeys: string[] = [];

// 动态扩容距离缓存数组，保证 _sortTransparentsByDistance 写操作不越界。
// Dynamically expands the distance buffer so _sortTransparentsByDistance never writes out-of-bounds.
function ensureDistCacheSize(size: number) {
    if (size > _distCacheSize) {
        _distCache = new Float64Array(size);
        _distCacheSize = size;
    }
}

class Scene {
    //@internal
    _cameraPosition?: vec3
    //@internal
    _id: number
    sortedMeshes: { opaques: Mesh[], transparents: Mesh[] }
    sortFunction?: (a: Mesh, b: Mesh) => number
    // 构造函数经 clear() 必然赋值；外部统一通过 getMeshes() 读取。
    // Always assigned in the constructor via clear(); read externally through getMeshes().
    meshes: Mesh[]
    //@internal 用于 O(1) 判定 mesh 是否已存在，替代原 indexOf 线性扫描。
    //@internal O(1) membership set, replaces the previous O(n) indexOf linear scan in addMesh/removeMesh.
    _meshSet: Set<Mesh>
    //@internal 由构造函数末尾的 dirty() 赋值（TS 流分析不跨方法调用，故用 ! 明确赋值断言）。
    //@internal Assigned by dirty() at the end of the constructor (! — TS does not track assignment across method calls).
    _dirty!: boolean
    //@internal 缓存上一次透明的mesh排序使用的相机位置
    _lastSortCamPos?: vec3
    //@internal 标记 opaque 列表需要按 render command 重新聚类（合批）。
    //@internal Flag: the opaque list needs re-clustering by render command for draw batching.
    _cmdSortDirty!: boolean

    constructor(meshes?: Mesh | Mesh[]) {
        this._id = uid++;
        this.sortedMeshes = { opaques: [], transparents: [] };
        this._meshSet = new Set<Mesh>();
        this.meshes = [];
        this.setMeshes(meshes);
        this.dirty();
    }

    setMeshes(meshes?: Mesh | Mesh[]) {
        this.clear();
        if (!meshes || (Array.isArray(meshes) && !meshes.length) || meshes === this.meshes) {
            return this;
        }
        meshes = Array.isArray(meshes) ? meshes : [meshes];
        this.meshes = [];
        // 复用 _meshSet（clear() 中已清空），避免每次调用都 new Set()
        // Reuse _meshSet (already cleared in clear()) to avoid allocating a new Set every call.
        const set = this._meshSet;
        for (let i = 0; i < meshes.length; i++) {
            const mesh = meshes[i] as any;
            // 过滤掉未初始化完成（无 properties 对象）的 mesh，避免后续写 set / properties 访问异常。
            // Skip uninitialized meshes that don't yet carry a .properties bag, which we rely on for per-mesh cache slots.
            if (!mesh || !mesh.properties) {
                continue;
            }
            this.meshes.push(mesh);
            set.add(mesh);
        }
        this.dirty();
        return this;
    }

    addMesh(mesh: Mesh | Mesh[]) {
        if (!mesh || (Array.isArray(mesh) && !mesh.length)) {
            return this;
        }
        const set = this._meshSet;
        // 【性能】单个 mesh 走免分配快路径。地形/瓦片图层每帧会对每个 tile 调用
        // 一次 addMesh(mesh)，原实现每次都创建 [mesh] 临时数组，形成持续的
        // GC 压力。单 mesh 分支直接操作，避免该分配。
        // Fast path for a single mesh — avoids the [mesh] temporary array that the
        // per-tile per-frame addMesh calls would otherwise allocate.
        if (!Array.isArray(mesh)) {
            if (mesh.properties && !set.has(mesh)) {
                set.add(mesh);
                this.meshes.push(mesh);
                this.dirty();
            }
            return this;
        }
        for (let i = 0, len = mesh.length; i < len; i++) {
            const m = mesh[i];
            // Set.has 去重 + properties 守卫，确保不会把同一 mesh / 未初始化 mesh 重复压入 meshes 数组。
            // Dedupe via Set.has plus the .properties guard, so the same mesh (or an incomplete one) never gets pushed twice.
            if (m && m.properties && !set.has(m)) {
                set.add(m);
                this.meshes.push(m);
                this.dirty();
            }
        }
        return this;
    }

    removeMesh(mesh?: Mesh | Mesh[]) {
        if (!mesh || (Array.isArray(mesh) && !mesh.length)) {
            return this;
        }
        const set = this._meshSet;
        // 【性能】单 mesh 免分配快路径（与 addMesh 对称）。
        // Symmetric allocation-free fast path for a single mesh (mirrors addMesh).
        if (!Array.isArray(mesh)) {
            // 【§23】不再要求 mesh.properties：已 dispose 的 mesh（properties 为 null）
            // 同样要从场景中移除，否则会残留到下一次 dirty 重建并被排序/绘制。
            // Don't require mesh.properties here: a disposed mesh (properties
            // nulled) must still be removable from the scene.
            if (set.has(mesh)) {
                set.delete(mesh);
                this._rebuildMeshesAfterRemove(set);
            }
            return this;
        }
        // 命中标记：只要删除了至少一个 mesh，才重新构建 meshes 数组 + 置 dirty。
        // Hit flag — rebuild .meshes and flip dirty only when at least one mesh was actually removed.
        let hit = false;
        for (let i = 0; i < mesh.length; i++) {
            const m = mesh[i];
            if (m && set.has(m)) {
                hit = true;
                set.delete(m);
            }
        }
        if (hit) {
            this._rebuildMeshesAfterRemove(set);
        }
        return this;
    }

    // 以 Set 为真值源重建 meshes 数组，并置 dirty。
    // Rebuild .meshes from the Set as source of truth, then flag dirty.
    //@internal
    _rebuildMeshesAfterRemove(set: Set<Mesh>) {
        const filterMeshes = [];
        const srcMeshes = this.meshes;
        for (let i = 0; i < srcMeshes.length; i++) {
            const mesh = srcMeshes[i];
            // 这里只按 Set 成员关系保留 mesh，不再额外检查 properties；已 dispose 的 mesh
            // 由 removeMesh 从 Set 删除，尚未移除的无效 mesh 则由 sortMeshes 的 isValid 检查兜底。
            // Membership in the Set is the only retention condition here; sortMeshes filters
            // any invalid mesh that has not been explicitly removed.
            if (mesh && set.has(mesh)) {
                filterMeshes.push(mesh);
            }
        }
        this.meshes = filterMeshes;
        this.dirty();
    }

    getMeshes() {
        return this.meshes;
    }


    clear() {
        this.meshes = [];
        this._meshSet.clear();
        this.sortedMeshes.opaques = [];
        this.sortedMeshes.transparents = [];
        // 清空相机位置缓存，下次 sortMeshes 必定重排。
        // Drop the cached camera position so the next sortMeshes call will re-sort from scratch.
        this._lastSortCamPos = undefined;
        this._cmdSortDirty = true;
        return this;
    }

    dirty() {
        this._dirty = true;
        this._cmdSortDirty = true;
        return this;
    }

    sortMeshes(cameraPosition?: vec3) {
        const meshes = this.meshes;
        if (this.sortFunction) {
            meshes.sort(this.sortFunction);
        }

        let transparents = this.sortedMeshes.transparents;
        if (this._dirty) {
            const opaques: Mesh[] = this.sortedMeshes.opaques = [];
            transparents = this.sortedMeshes.transparents = [];
            for (let i = 0, l = meshes.length; i < l; i++) {
                const mesh = meshes[i];
                // 【§23】已 dispose 的 mesh（geometry 已释放、properties 已置 null）
                // 可能仍留在 meshes 中（deleteTile 等外部路径先 dispose 后才由
                // 场景下一帧剔除）。把它带进 opaques/transparents 会让
                // _sortOpaquesByCommand / draw 访问 undefined geometry，
                // 每帧抛 TypeError 打断整帧渲染（真机实测切底图后异常风暴）。
                // A disposed mesh may still sit in meshes until a later rebuild;
                // it must never reach the sorted lists.
                if (!mesh || (mesh.isValid && !mesh.isValid())) {
                    continue;
                }
                if (mesh.transparent) {
                    transparents.push(mesh);
                } else {
                    opaques.push(mesh);
                }
            }
            this._lastSortCamPos = undefined;
        }

        if (cameraPosition && transparents.length > 1) {
            // 检查相机位置是否与上次排序时相同（允许微小误差），避免静态帧下执行 O(n log n) 重排。
            // Skip re-sort if camera hasn't moved (within epsilon); avoids O(n log n) work on static frames.
            const lastPos = this._lastSortCamPos;
            const sameCam = lastPos &&
                Math.abs(lastPos[0] - cameraPosition[0]) < 1e-6 &&
                Math.abs(lastPos[1] - cameraPosition[1]) < 1e-6 &&
                Math.abs(lastPos[2] - cameraPosition[2]) < 1e-6;

            if (!sameCam) {
                // 预计算每个透明mesh到相机的距离，避免compare函数中重复计算OBB中心，
                // 完成排序后快照相机位置供下一帧判定。
                // Pre-compute distances then sort in one pass, and snapshot the camera position for next frame.
                this._sortTransparentsByDistance(transparents, cameraPosition);
                if (!this._lastSortCamPos) {
                    this._lastSortCamPos = vec3.create();
                }
                vec3.copy(this._lastSortCamPos, cameraPosition);
            }
        }

        this._dirty = false;
    }

    // 预计算距离并按距相机远近排序透明mesh（远→近）。
    // Pre-compute per-mesh distances and sort transparents back-to-front (far → near).
    // 使用索引数组 + 原生 Array.sort：复杂度 O(n log n)，避免对大 n（三维管网/建筑等
    // 大量透明mesh）做 O(n²) 插入排序导致拖动/旋转时单帧耗时暴涨。
    // Uses an index array plus native Array.sort — O(n log n) instead of O(n²) insertion sort,
    // which matters when many transparent meshes are present (3D pipes / buildings).
    _sortTransparentsByDistance(transparents: Mesh[], cameraPosition: vec3) {
        const len = transparents.length;
        // 确保距离缓存足够容纳当前所有透明 mesh。
        // Ensure the scratch distance buffer fits every transparent mesh we are about to sort.
        ensureDistCacheSize(len);

        // 预计算每个mesh的OBB中心到相机的距离（平方距离，避免开方）
        // Pass 1: transform each mesh's OBB center to world space and store squared distance to camera.
        for (let i = 0; i < len; i++) {
            const mesh = transparents[i];
            const center = mesh.geometry.boundingBox.getCenter();
            vec3.transformMat4(TEMP_CENTER, center, mesh.localTransform);
            _distCache[i] = vec3.sqrDist(TEMP_CENTER, cameraPosition);
        }

        // Pass 2: 对索引按距离降序排序（远处先渲染），避免在大数组上做 O(n²) 原地插入排序。
        // Index array sorted by descending distance via native sort (O(n log n)); index tiebreak keeps it deterministic.
        _sortIndices.length = len;
        for (let i = 0; i < len; i++) {
            _sortIndices[i] = i;
        }
        _sortIndices.sort((a, b) => {
            const diff = _distCache[b] - _distCache[a];
            return diff !== 0 ? diff : a - b;
        });

        // Pass 3: 按排序后的索引重排 transparents（借用暂存数组，原地写回）。
        // Reorder transparents according to the sorted indices via a reused scratch array.
        _sortScratch.length = len;
        for (let i = 0; i < len; i++) {
            _sortScratch[i] = transparents[_sortIndices[i]];
        }
        for (let i = 0; i < len; i++) {
            transparents[i] = _sortScratch[i];
        }
    }

    // 按 mesh.getCommandKey(device) 对不透明 mesh 做稳定的聚类排序，使同 render command 的
    // mesh 相邻排列，从而让 MeshShader.draw 已有的「相邻同 command 合并」覆盖更长批次，
    // 减少 regl run() 调用次数与 program / attribute / uniform 状态切换（draw call 合批）。
    // 仅重排不透明 mesh：其渲染结果依赖深度测试，顺序不敏感；透明 mesh 仍需保持按距离排序。
    // Stable-cluster opaque meshes by their render command key so that identical commands become
    // contiguous, letting the existing adjacent-command merge in MeshShader.draw coalesce into
    // longer batches and thus cut regl run() calls and program/attribute/uniform state switches.
    // Only opaques are reordered (depth-tested, order-independent); transparents keep distance order.
    //@internal
    _sortOpaquesByCommand(opaques: Mesh[], device: any) {
        const len = opaques ? opaques.length : 0;
        if (len < 2) {
            return;
        }
        // Pass 1: 预计算命令键（getCommandKey 内部有缓存，命中时仅返回字符串）。
        // Pass 1: pre-compute command keys (getCommandKey is internally cached, so hits just return a string).
        _cmdKeys.length = len;
        for (let i = 0; i < len; i++) {
            const mesh: any = opaques[i];
            _cmdKeys[i] = mesh.getCommandKey ? mesh.getCommandKey(device) : '';
        }

        // Pass 2: 索引排序，同键保持原始相对顺序（稳定且确定）。
        // Pass 2: index-based sort, ties keep the original relative order (stable & deterministic).
        _sortIndices.length = len;
        for (let i = 0; i < len; i++) {
            _sortIndices[i] = i;
        }
        _sortIndices.sort((a, b) => {
            const ka = _cmdKeys[a];
            const kb = _cmdKeys[b];
            if (ka < kb) {
                return -1;
            }
            if (ka > kb) {
                return 1;
            }
            return a - b;
        });

        // Pass 3: 按索引重排 opaques（借用复用暂存数组，原地写回）。
        // Pass 3: reorder opaques in place via the reused scratch array.
        _sortScratch.length = len;
        for (let i = 0; i < len; i++) {
            _sortScratch[i] = opaques[_sortIndices[i]];
        }
        for (let i = 0; i < len; i++) {
            opaques[i] = _sortScratch[i];
        }
    }

    getSortedMeshes(device?: any): { opaques: Mesh[], transparents: Mesh[] } {
        if (this._dirty) {
            this.sortMeshes();
        }
        // 场景结构变化后仅重排一次；device 缺失（无合批上下文）或存在自定义 sortFunction 时跳过。
        // Re-cluster only once after the scene structure changes; skipped when there is no device
        // (no batching context) or a custom sortFunction is in effect.
        if (device && this._cmdSortDirty && !this.sortFunction) {
            this._sortOpaquesByCommand(this.sortedMeshes.opaques, device);
            this._cmdSortDirty = false;
        }
        // sortedMeshes 在构造函数中必然初始化，无需 || {} 兜底。
        // sortedMeshes is always initialized in the constructor; no || {} fallback needed.
        return this.sortedMeshes;
    }

}

export default Scene;
