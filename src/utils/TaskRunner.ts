/**
 * 任务队列：参考 Chrome DevTools MCP 的 TaskRunner，将页面任务按 pageId 串行，
 * 同时让页面生命周期操作等待之前已排队的页面任务，并阻塞之后的新任务。
 * 支持 AbortSignal：等待中的任务立即取消，已开始的任务继续占住队列直到结束。
 */
function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export class TaskRunner {
  private globalTail: Promise<void> = Promise.resolve();
  private readonly pageTails = new Map<number, Promise<void>>();

  /** 浏览器/页面列表级别的操作：等待此前所有页面任务，完成后才允许后续页面任务开始。 */
  runGlobal<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const previousGlobal = this.globalTail;
    const pendingPages = [...this.pageTails.values()];
    let started = false;
    const runPromise = (async () => {
      await previousGlobal;
      await Promise.allSettled(pendingPages);
      if (signal?.aborted) return undefined as T;
      started = true;
      return await fn();
    })();
    const tail = runPromise.then(
      () => undefined,
      () => undefined
    );
    this.globalTail = tail;
    return raceWithSignal(runPromise, signal).then((value) => {
      if (!started) throw abortError(signal);
      return value;
    });
  }

  /** 同一页面的操作串行；不同页面可并行；等待调用时已排队的全局操作。 */
  runPage<T>(pageId: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const globalBarrier = this.globalTail;
    const previousPage = this.pageTails.get(pageId) ?? Promise.resolve();
    let started = false;
    const runPromise = (async () => {
      await globalBarrier;
      await previousPage;
      if (signal?.aborted) return undefined as T;
      started = true;
      return await fn();
    })();
    const tail = runPromise.then(
      () => undefined,
      () => undefined
    );
    this.pageTails.set(pageId, tail);
    void tail.then(() => {
      if (this.pageTails.get(pageId) === tail) this.pageTails.delete(pageId);
    });
    return raceWithSignal(runPromise, signal).then((value) => {
      if (!started) throw abortError(signal);
      return value;
    });
  }

  /**
   * 暂停新任务并等待此前排队的所有任务结束；返回恢复函数。
   * 恢复前新任务会停在队列入口，不会插队。
   */
  async pause(signal?: AbortSignal): Promise<() => void> {
    const previousGlobal = this.globalTail;
    const pendingPages = [...this.pageTails.values()];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.globalTail = gate;
    try {
      await raceWithSignal(Promise.all([previousGlobal, ...pendingPages]), signal);
    } catch (cause) {
      release();
      throw cause;
    }
    return release;
  }
}