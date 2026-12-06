// import { requestAnimFrame } from '../util';
import { setWorkerPool, setWorkersCreated } from "./CoreWorkers";
import { getWorkerSourcePath } from "./Worker";
import GlobalConfig from "../../GlobalConfig";
import { type Message } from "./Actor";

const DEFAULT_MAX_WORKER_COUNT = 2;

function getDefaultWorkerCount() {
    if (typeof window === "undefined") {
        return 0;
    }
    // 回退开关 GlobalConfig.workerCountAutoScale（默认 true）：
    // false 时回到历史固定 2 个 Worker 的策略（P1-1 之前的基线行为）。
    if (GlobalConfig.workerCountAutoScale === false) {
        return DEFAULT_MAX_WORKER_COUNT;
    }
    // 按 CPU 核数自动扩容：
    // 1. 缩放/平移产生的数十个瓦片在 (x+y)%workerCount 哈希分发下，解码吞吐随
    //    Worker 数近线性增长；固定 2 个是 VT 精确显示过渡时间的瓶颈之一。
    // 2. 只取核数的一半（floor(hc/2)），为主线程渲染 + GPU 上传保留足够算力，
    //    避免多 Worker 解码洪峰与渲染争抢 CPU；
    // 3. clamp 到 [DEFAULT(2), 6]：低于 2 无并行收益，高于 6 时 postMessage/batch
    //    调度开销与瞬时内存峰值（每份解码中间数据）增长超过吞吐收益；
    // 4. hardwareConcurrency 不可用（0/undefined）时保守回退固定 2 个。
    const hc = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 0;
    if (!hc) {
        return DEFAULT_MAX_WORKER_COUNT;
    }
    return Math.max(DEFAULT_MAX_WORKER_COUNT, Math.min(6, Math.floor(hc / 2)));
}

class MessageBatch {
    //@internal
    _limit: number;
    //@internal
    _messages: Message[];
    //@internal
    _bufferSet: Set<ArrayBuffer>;
    buffers: ArrayBuffer[];
    constructor(limit = 50) {
        this._limit = limit;
        this._messages = [];
        this._bufferSet = new Set();
        this.buffers = [];
    }

    addMessage(msg: Message, buffers: ArrayBuffer[]) {
        this._messages.push(msg);
        if (!Array.isArray(buffers)) {
            return;
        }
        for (let i = 0; i < buffers.length; i++) {
            const buffer = buffers[i];
            // 用 Set 去重避免线性查找：瓦片洪峰期（缩放/平移）一次批量消息
            // 可能携带数十个 buffer，原 indexOf 实现为 O(n^2)，造成主线程 CPU 尖峰
            if (!this._bufferSet.has(buffer)) {
                this._bufferSet.add(buffer);
                this.buffers.push(buffer);
            }
        }
    }

    isFull() {
        return this._messages.length >= this._limit;
    }

    getMessage() {
        return { messageType: "batch", messages: this._messages };
    }
}

/**
 * Worker Pool
 * contains code from [mapbox-gl-js](https://github.com/mapbox/mapbox-gl-js)
 * @private
 */
export default class WorkerPool {
    active: {
        [key: number]: boolean;
    };
    workerCount: number;
    //@internal
    _messages: MessageBatch[][];
    workers: Worker[];
    constructor() {
        this.active = {};
        this.workerCount =
            typeof window !== "undefined"
                ? GlobalConfig.workerCount > 0
                    ? GlobalConfig.workerCount
                    : getDefaultWorkerCount()
                : 0;
        this._messages = [];
    }

    acquire(id: number) {
        if (!this.workers) {
            this.workers = [];
            const url = getWorkerSourcePath();
            for (let i = 0; i < this.workerCount; i++) {
                const worker = new Worker(url);
                // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                // @ts-expect-error
                worker.id = i;
                this.workers.push(worker);
            }
            URL.revokeObjectURL(url);
            setWorkersCreated();
        }
        this.active[id] = true;

        return this.workers.slice();
    }

    release(id: number) {
        delete this.active[id];
        if (Object.keys(this.active).length === 0) {
            this.workers.forEach((w) => {
                w.terminate();
            });
            this.workers = null;
        }
    }

    addMessage(workerId: number, data: any, buffers: ArrayBuffer[]) {
        let batches = this._messages[workerId];
        if (!batches || !batches.length) {
            batches = this._messages[workerId] = [new MessageBatch()];
        }
        let batch = batches[batches.length - 1];
        if (batch.isFull()) {
            batch = new MessageBatch();
            this._messages[workerId].push(batch);
        }
        batch.addMessage(data, buffers);
    }

    commit() {
        if (!this.workers) {
            return;
        }
        if (this._messages.length) {
            for (let i = 0; i < this._messages.length; i++) {
                if (!this._messages[i] || !this._messages[i].length) {
                    continue;
                }
                const batch = this._messages[i].shift();
                this.workers[i].postMessage(batch.getMessage(), batch.buffers);
            }
        }
    }

    getWorkers() {
        return this.workers || [];
    }

    broadcastIdleMessage(messageRatio: number) {
        const workers = this.getWorkers();
        workers.forEach((worker) => {
            worker.postMessage({ messageType: "idle", messageRatio });
        });
        return this;
    }
}

let globalWorkerPool: WorkerPool;
export function getGlobalWorkerPool() {
    if (!globalWorkerPool) {
        globalWorkerPool = new WorkerPool();
        setWorkerPool(globalWorkerPool);
    }
    return globalWorkerPool;
}

// function frameLoop() {
//     getGlobalWorkerPool().commit();
//     requestAnimFrame(frameLoop);
// }
// if (requestAnimFrame) {
//     requestAnimFrame(frameLoop);
// }
