/** async 工具：withTimeout 迟到拒绝接管与定时器清理、sleepWithSignal 监听清理、settleWithin 立即观察与超时。 */
import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleWithin, sleepWithSignal, withTimeout } from '../src/utils/async.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('async utils', () => {
  it('withTimeout 正常完成后无残留 timer，超时后底层迟到 reject 也被接管不产生 unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.useFakeTimers();
      const ok = withTimeout(Promise.resolve('done'), 10_000, () => new Error('timeout'));
      await expect(ok).resolves.toBe('done');
      expect(vi.getTimerCount()).toBe(0);

      let rejectLate!: (reason?: unknown) => void;
      const pending = new Promise<string>((_r, rej) => {
        rejectLate = rej;
      });
      const raced = withTimeout(pending, 50, () => new Error('hard timeout'));
      const assertion = expect(raced).rejects.toThrow('hard timeout');
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);

      rejectLate(new Error('late underlying failure'));
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('sleepWithSignal 正常结束移除 abort 监听且无残留 timer，提前 abort 清理 timer 并透传 reason', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const p = sleepWithSignal(100, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBeUndefined();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    const controller2 = new AbortController();
    const reason = new Error('stop sleep');
    const p2 = sleepWithSignal(1000, controller2.signal);
    expect(getEventListeners(controller2.signal, 'abort')).toHaveLength(1);
    controller2.abort(reason);
    await expect(p2).rejects.toBe(reason);
    expect(getEventListeners(controller2.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settleWithin 进入即同步 allSettled 观察拒绝；超时正常返回且迟到 reject 不外溢', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      // 同步已拒绝 Promise 交给 setImmediate 回合，未立即接管就会报 unhandledRejection。
      const rejected = new Promise<never>((_r, rej) => setImmediate(() => rej(new Error('boom'))));
      const immediate = settleWithin([rejected], 2_000);
      await expect(immediate).resolves.toBeUndefined();

      vi.useFakeTimers();
      let rejectLate!: (reason?: unknown) => void;
      const hanging = new Promise<never>((_r, rej) => {
        rejectLate = rej;
      });
      const bounded = settleWithin([hanging], 500);
      await vi.advanceTimersByTimeAsync(500);
      await expect(bounded).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      rejectLate(new Error('after timeout failure'));
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });
});
