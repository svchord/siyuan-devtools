/**
 * 任务队列树（与 chrome-devtools-mcp 的 TaskRunner / TaskQueue 对齐）：
 *
 * - 一个队列上的任务串行执行；
 * - 队列与它的祖先 / 后代互为相关队列，也互斥；无关队列（不同页面）可以并行；
 * - `dispose(reason)` 立即拒绝正在等待的任务和之后的新任务，当前持有者仍占住队列直到结束；
 * - `pause()` 以最高优先级进入队列树，等待所有已排队任务结束后阻塞新任务，返回的 guard 释放后恢复。
 */

export type TaskPriority = 'normal' | 'high';

export interface TaskGuard {
  release(): void;
}

interface QueueEntry {
  queue: TaskQueue;
  priority: TaskPriority;
  running: boolean;
  resolve: () => void;
  reject: (reason: unknown) => void;
}

interface TaskRunnerHooks {
  scheduleTask(queue: TaskQueue, signal?: AbortSignal): Promise<TaskGuard>;
  cancel(queue: TaskQueue, reason: unknown): void;
}

export class TaskQueue {
  readonly parent: TaskQueue | undefined;
  readonly #hooks: TaskRunnerHooks;
  #disposed: unknown = undefined;
  #hasDisposed = false;

  constructor(hooks: TaskRunnerHooks, parent?: TaskQueue) {
    this.#hooks = hooks;
    this.parent = parent;
  }

  /**
   * 在队列上排一个任务。没有更早的、相关队列上的任务时 resolve 出一个 guard；
   * guard.release() 释放队列。等待中被 abort 会以 signal.reason 拒绝；拿到 guard 之后 abort 不再影响该任务。
   */
  async scheduleTask(signal?: AbortSignal): Promise<TaskGuard> {
    if (this.#hasDisposed) throw this.#disposed;
    return await this.#hooks.scheduleTask(this, signal);
  }

  /** 拒绝正在等待的调用方以及之后的 scheduleTask 调用；当前持有者继续占住队列。 */
  dispose(reason: unknown): void {
    this.#disposed = reason;
    this.#hasDisposed = true;
    this.#hooks.cancel(this, reason);
  }

  /** 是否与另一个队列相关（自身 / 祖先 / 后代）。 */
  isRelatedTo(other: TaskQueue): boolean {
    return this.#isAncestorOrSelf(other) || other.#isAncestorOrSelf(this);
  }

  #isAncestorOrSelf(other: TaskQueue): boolean {
    for (let queue: TaskQueue | undefined = other; queue; queue = queue.parent) {
      if (queue === this) return true;
    }
    return false;
  }
}

export class TaskRunner {
  readonly #entries: QueueEntry[] = [];
  readonly #root: TaskQueue;
  readonly #hooks: TaskRunnerHooks = {
    scheduleTask: (queue, signal) => this.#scheduleTask(queue, 'normal', signal),
    cancel: (queue, reason) => this.#cancel(queue, reason),
  };

  constructor() {
    this.#root = new TaskQueue(this.#hooks, undefined);
  }

  /** 创建一个队列。给了 parent 就与 parent 相关；不给则是 root 的子队列（只与 pause 相关）。 */
  createQueue(parent: TaskQueue = this.#root): TaskQueue {
    return new TaskQueue(this.#hooks, parent);
  }

  /** 停掉所有队列上的新任务：等待所有在飞任务结束，返回释放后恢复的 guard。 */
  async pause(signal?: AbortSignal): Promise<TaskGuard> {
    return await this.#scheduleTask(this.#root, 'high', signal);
  }

  async #scheduleTask(queue: TaskQueue, priority: TaskPriority, signal?: AbortSignal): Promise<TaskGuard> {
    signal?.throwIfAborted();
    const { entry, started } = this.#enter(queue, priority);
    const onAbort = (): void => {
      this.#cancelEntry(entry, signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await started;
      let released = false;
      return {
        release: () => {
          if (released) throw new Error('TaskGuard 已经释放过了');
          released = true;
          this.#leave(entry);
        },
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  #cancel(queue: TaskQueue, reason: unknown): void {
    for (const entry of [...this.#entries]) {
      if (entry.queue === queue) this.#cancelEntry(entry, reason);
    }
  }

  #cancelEntry(entry: QueueEntry, reason: unknown): void {
    if (entry.running || !this.#entries.includes(entry)) return;
    this.#leave(entry);
    entry.reject(reason);
  }

  #enter(queue: TaskQueue, priority: TaskPriority): { entry: QueueEntry; started: Promise<void> } {
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const started = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: QueueEntry = { queue, priority, running: false, resolve, reject };
    // high（pause）排到第一个等待中的普通任务前面。
    const index =
      priority === 'high' ? this.#entries.findIndex((candidate) => !candidate.running && candidate.priority === 'normal') : -1;
    this.#entries.splice(index === -1 ? this.#entries.length : index, 0, entry);
    this.#schedule();
    return { entry, started };
  }

  #leave(entry: QueueEntry): void {
    const index = this.#entries.indexOf(entry);
    if (index === -1) throw new Error('TaskGuard 已经释放过了');
    this.#entries.splice(index, 1);
    this.#schedule();
  }

  #schedule(): void {
    for (const [index, entry] of this.#entries.entries()) {
      if (entry.running) continue;
      const blocked = this.#entries.some(
        (other, otherIndex) => (otherIndex < index || other.running) && other.queue.isRelatedTo(entry.queue)
      );
      if (!blocked) {
        entry.running = true;
        entry.resolve();
      }
    }
  }
}
