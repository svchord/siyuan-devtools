/**
 * 任务队列：参考 Chrome DevTools MCP 的 TaskRunner，将页面任务按 pageId 串行，
 * 同时让页面生命周期操作等待之前已排队的页面任务，并阻塞之后的新任务。
 */
export class TaskRunner {
  private globalTail: Promise<void> = Promise.resolve();
  private pageTails = new Map<number, Promise<void>>();

  /** 浏览器/页面列表级别的操作：等待此前所有页面任务，完成后才允许后续页面任务开始。 */
  runGlobal<T>(fn: () => Promise<T>): Promise<T> {
    const previousGlobal = this.globalTail;
    const pendingPages = [...this.pageTails.values()];
    const result = previousGlobal.then(async () => {
      await Promise.allSettled(pendingPages);
      return fn();
    });
    this.globalTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** 同一页面的操作串行；不同页面可并行；等待调用时已排队的全局操作。 */
  runPage<T>(pageId: number, fn: () => Promise<T>): Promise<T> {
    const globalBarrier = this.globalTail;
    const previousPage = this.pageTails.get(pageId) ?? Promise.resolve();
    const result = (async () => {
      await globalBarrier;
      await previousPage;
      return fn();
    })();
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.pageTails.set(pageId, tail);
    void tail.then(() => {
      if (this.pageTails.get(pageId) === tail) this.pageTails.delete(pageId);
    });
    return result;
  }
}