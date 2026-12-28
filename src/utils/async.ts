/** Promise 超时、可取消等待与有界收尾观察。 */

/** 给 Promise 加硬超时（超时时清理定时器并抛 createError() 生成的新错误；原 promise 仍被持续观察，迟到拒绝不外溢）。 */
export function withTimeout<T>(promise: Promise<T>, ms: number, createError: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(createError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** 可被 AbortSignal 中断的等待（正常完成移除监听并清定时器，中止时清定时器并以 signal.reason 拒绝）。 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 有界 best-effort 等待一组 Promise 收尾：进入函数时立即同步挂上 Promise.allSettled 观察所有分支拒绝，
 * 超时不报错返回，且迟到的 resolve/reject 均已被接管。用于关停路径，不替代有自身 abort/terminate 语义的底层回收。
 */
export async function settleWithin(promises: readonly Promise<unknown>[], timeoutMs: number): Promise<void> {
  if (promises.length === 0) return;
  const settled = Promise.allSettled(promises).then(() => undefined, () => undefined);
  try {
    await withTimeout(settled, timeoutMs, () => new Error('settleWithin timeout'));
  } catch {
    // 容忍超时：迟到 settle 仍由 settled 分支观察。
  }
}
