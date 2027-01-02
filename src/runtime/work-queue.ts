import { EventEmitter } from "node:events";
import type { Store } from "../storage/index.js";
import type { WorkItemKind, WorkItemRecord } from "../types.js";

const DEFAULT_LEASE_TTL_MS = 60_000;
const WORKER_STALE_MS = 90_000;

export function matchesWorkerSelector(
  workerLabels: Record<string, string>,
  selector?: Record<string, string>,
): boolean {
  if (!selector) return true;
  for (const [k, v] of Object.entries(selector)) {
    if (workerLabels[k] !== v) return false;
  }
  return true;
}

/**
 * Pull-based Work Queue with Lease semantics (Anthropic & Qoder Self-Hosted pattern).
 *
 * Remote `osa-worker` nodes (and optional external runtime adapters) poll this queue
 * for work items matching their labels, acquire time-bounded leases, and report
 * results back. Expired leases are automatically reaped so dead workers never
 * permanently wedge a Task.
 */
export class WorkQueue {
  private readonly bus = new EventEmitter();
  private readonly waiters = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  private closed = false;
  private readonly pollCancelers = new Set<() => void>();

  constructor(private readonly store: Store) {
    this.bus.setMaxListeners(200);
  }

  enqueue(input: {
    sandboxId: string;
    taskId: string;
    environmentId: string;
    kind: WorkItemKind;
    payload: Record<string, unknown>;
    workerId?: string | null;
  }): WorkItemRecord {
    const item = this.store.runtimeWorkers.enqueueWorkItem(input);
    this.bus.emit("enqueued", item);
    return item;
  }

  /** Enqueue a work item and await its completion from a polling worker. */
  dispatchAndWait<T = Record<string, unknown>>(
    input: {
      sandboxId: string;
      taskId: string;
      environmentId: string;
      kind: WorkItemKind;
      payload: Record<string, unknown>;
      workerId?: string | null;
    },
    timeoutMs = 180_000,
  ): Promise<T> {
    const item = this.enqueue(input);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(item.id);
        this.store.runtimeWorkers.cancelWorkItem(item.id);
        reject(new Error(`Runtime work item ${item.id} (${item.kind}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.waiters.set(item.id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
    });
  }

  /**
   * Long-poll for the next matching queued work item for `workerId`.
   * Returns null if nothing arrives before `waitMs`.
   */
  async poll(
    workerId: string,
    waitMs = 15_000,
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    signal?: AbortSignal,
  ): Promise<WorkItemRecord | null> {
    if (this.closed || signal?.aborted) return null;
    const immediate = this.tryClaimNext(workerId, leaseTtlMs);
    if (immediate) return immediate;
    if (waitMs <= 0) return null;

    return new Promise<WorkItemRecord | null>((resolve) => {
      let settled = false;
      const done = (item: WorkItemRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.bus.off("enqueued", onEnqueued);
        signal?.removeEventListener("abort", onAbort);
        this.pollCancelers.delete(onAbort);
        resolve(item);
      };
      const onAbort = () => done(null);
      const onEnqueued = () => {
        if (this.closed || signal?.aborted) {
          done(null);
          return;
        }
        const claimed = this.tryClaimNext(workerId, leaseTtlMs);
        if (claimed) done(claimed);
      };
      const timer = setTimeout(() => done(null), Math.min(waitMs, 30_000));
      timer.unref();
      this.pollCancelers.add(onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.bus.on("enqueued", onEnqueued);
    });
  }

  tryClaimNext(workerId: string, leaseTtlMs = DEFAULT_LEASE_TTL_MS): WorkItemRecord | null {
    const worker = this.store.runtimeWorkers.getWorker(workerId);
    if (!worker || worker.status !== "online") return null;
    const activeCount = this.store.runtimeWorkers.countLeasedForWorker(workerId);
    if (activeCount >= worker.capacity) return null;
    const queued = this.store.runtimeWorkers.listQueuedWorkItems(workerId);
    for (const item of queued) {
      // If pinned to a specific worker (e.g. exec on an already-provisioned sandbox), honor it.
      if (item.workerId && item.workerId !== workerId) continue;
      if (!item.workerId) {
        const env = this.store.environments.get(item.environmentId);
        if (env && !matchesWorkerSelector(worker.labels, env.spec.workerSelector)) {
          continue;
        }
      }
      const claimed = this.store.runtimeWorkers.claimWorkItem(
        item.id,
        workerId,
        leaseTtlMs,
      );
      if (claimed) return claimed;
    }
    return null;
  }

  complete(workId: string, result: unknown, workerId?: string): boolean {
    const ok = this.store.runtimeWorkers.completeWorkItem(workId, result, workerId);
    if (!ok) return false;
    const waiter = this.waiters.get(workId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(workId);
      waiter.resolve(result);
    }
    return true;
  }

  fail(workId: string, error: string, workerId?: string): boolean {
    const ok = this.store.runtimeWorkers.failWorkItem(workId, error, workerId);
    if (!ok) return false;
    const waiter = this.waiters.get(workId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(workId);
      waiter.reject(new Error(error));
    }
    return true;
  }

  renewLease(workId: string, workerId: string, leaseTtlMs = DEFAULT_LEASE_TTL_MS): boolean {
    return this.store.runtimeWorkers.renewWorkLease(workId, workerId, leaseTtlMs);
  }

  /** Detect dead workers and fail/reap expired leases. */
  reapExpiredLeases(): { staleWorkers: number; expiredItems: number } {
    const stale = this.store.runtimeWorkers.markStaleWorkersOffline(WORKER_STALE_MS);
    const expired = this.store.runtimeWorkers.findExpiredLeases();
    for (const item of expired) {
      this.fail(
        item.id,
        `Worker lease expired (worker=${item.workerId ?? "unknown"}, kind=${item.kind})`,
      );
    }
    return { staleWorkers: stale.length, expiredItems: expired.length };
  }

  close(): void {
    this.closed = true;
    for (const cancel of [...this.pollCancelers]) cancel();
    this.pollCancelers.clear();
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`WorkQueue closed while waiting for ${id}`));
    }
    this.waiters.clear();
  }
}
