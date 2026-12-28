/** raceWithSignal：promise 与 AbortSignal 竞速时的透传、中止与监听器生命周期。 */
import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { raceWithSignal } from '../src/utils/raceWithSignal.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function trackUnhandledRejections(): { reasons: unknown[]; stop: () => void } {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    reasons.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  return {
    reasons,
    stop: () => {
      process.off('unhandledRejection', onUnhandled);
    },
  };
}

describe('raceWithSignal', () => {
  it('不传 signal 时原样返回 promise 并透传 resolve 结果', async () => {
    const source = deferred<string>();
    const raced = raceWithSignal(source.promise);
    expect(raced).toBe(source.promise);
    source.resolve('ok');
    await expect(raced).resolves.toBe('ok');
  });

  it('不传 signal 时透传 reject 的原错误对象', async () => {
    const source = deferred<string>();
    const error = new Error('source rejected');
    const raced = raceWithSignal(source.promise);
    expect(raced).toBe(source.promise);
    source.reject(error);
    await expect(raced).rejects.toBe(error);
  });

  it('signal 未中止时透传 resolve 结果，并在 settle 后移除 abort 监听器', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const source = deferred<string>();
    const raced = raceWithSignal(source.promise, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

    source.resolve('value');
    await expect(raced).resolves.toBe('value');

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy.mock.calls[0]?.[0]).toBe('abort');

    // 后续 abort 不再影响已 settle 的结果
    controller.abort(new Error('late abort'));
    await expect(raced).resolves.toBe('value');
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('signal 未中止时透传 reject 的原错误对象，并在 settle 后移除 abort 监听器', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const source = deferred<string>();
    const error = new Error('source failed');
    const raced = raceWithSignal(source.promise, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

    source.reject(error);
    await expect(raced).rejects.toBe(error);

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    controller.abort(new Error('late abort'));
    await expect(raced).rejects.toBe(error);
  });

  it('传入已中止的 signal：reason 为 Error 时原样作为拒绝值', async () => {
    const controller = new AbortController();
    const reason = new Error('already aborted');
    controller.abort(reason);
    const source = deferred<string>();
    const raced = raceWithSignal(source.promise, controller.signal);

    await expect(raced).rejects.toBe(reason);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    // 底层 promise 之后的结果不会影响已经拒绝的返回 promise
    source.resolve('late');
    await expect(raced).rejects.toBe(reason);
  });

  it('传入已中止的 signal：reason 为非 Error 时拒绝为 name === "AbortError" 的 Error', async () => {
    const controller = new AbortController();
    controller.abort('cancelled by user');
    const source = deferred<string>();
    const raced = raceWithSignal(source.promise, controller.signal);

    const error: unknown = await raced.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('AbortError');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    source.resolve('late');
  });

  it('传入已中止的 signal：底层 promise 之后 reject 也不会产生 unhandledRejection', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const controller = new AbortController();
      const reason = new Error('already cancelled');
      controller.abort(reason);
      const source = deferred<string>();
      const raced = raceWithSignal(source.promise, controller.signal);

      await expect(raced).rejects.toBe(reason);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

      source.reject(new Error('late underlying failure'));
      await flushMicrotasks();
      await nextMacrotask();

      expect(unhandled.reasons).toEqual([]);
      await expect(raced).rejects.toBe(reason);
    } finally {
      unhandled.stop();
    }
  });

  it('传入已中止的 signal 且 reason 非 Error：底层随后 reject 同样被接管', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const controller = new AbortController();
      controller.abort('cancel before start');
      const source = deferred<string>();
      const raced = raceWithSignal(source.promise, controller.signal);

      const error: unknown = await raced.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('AbortError');
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

      source.reject(new Error('late underlying failure'));
      await flushMicrotasks();
      await nextMacrotask();

      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.stop();
    }
  });

  it('等待期间 abort：以 signal.reason 拒绝，底层随后 resolve 不会二次 settle 或产生未处理拒绝', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const controller = new AbortController();
      const source = deferred<string>();
      const reason = new Error('aborted while waiting');
      const raced = raceWithSignal(source.promise, controller.signal);

      let settleCount = 0;
      let observedValue: unknown;
      let observedError: unknown;
      const observer = raced.then(
        (value) => {
          settleCount += 1;
          observedValue = value;
        },
        (error: unknown) => {
          settleCount += 1;
          observedError = error;
        }
      );

      controller.abort(reason);
      await observer;
      await expect(raced).rejects.toBe(reason);
      expect(settleCount).toBe(1);
      expect(observedError).toBe(reason);
      expect(observedValue).toBeUndefined();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

      source.resolve('late value');
      await flushMicrotasks();
      await nextMacrotask();

      expect(settleCount).toBe(1);
      expect(observedError).toBe(reason);
      expect(observedValue).toBeUndefined();
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.stop();
    }
  });

  it('等待期间 abort：底层随后 reject 不会二次 settle 或产生未处理拒绝', async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const controller = new AbortController();
      const source = deferred<string>();
      const reason = new Error('aborted before failure');
      const raced = raceWithSignal(source.promise, controller.signal);

      let settleCount = 0;
      let observedValue: unknown;
      let observedError: unknown;
      const observer = raced.then(
        (value) => {
          settleCount += 1;
          observedValue = value;
        },
        (error: unknown) => {
          settleCount += 1;
          observedError = error;
        }
      );

      controller.abort(reason);
      await observer;
      await expect(raced).rejects.toBe(reason);
      expect(settleCount).toBe(1);
      expect(observedError).toBe(reason);

      source.reject(new Error('late failure'));
      await flushMicrotasks();
      await nextMacrotask();

      expect(settleCount).toBe(1);
      expect(observedError).toBe(reason);
      expect(observedValue).toBeUndefined();
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.stop();
    }
  });

  it('等待期间 abort 且 reason 为非 Error 时，拒绝为 name === "AbortError" 的 Error', async () => {
    const controller = new AbortController();
    const source = deferred<string>();
    const raced = raceWithSignal(source.promise, controller.signal);

    controller.abort('stop now');
    const error: unknown = await raced.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('AbortError');

    source.resolve('late');
  });

  it('abort 监听器以 { once: true } 注册，触发一次后自动移除，settle 后也会清理', async () => {
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const source = deferred<string>();
    const raced = raceWithSignal(source.promise, controller.signal);

    expect(addSpy).toHaveBeenCalledTimes(1);
    const [type, listener, options] = addSpy.mock.calls[0] ?? [];
    expect(type).toBe('abort');
    expect(typeof listener).toBe('function');
    expect(options).toEqual({ once: true });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

    controller.abort(new Error('abort once'));
    await expect(raced).rejects.toThrow('abort once');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    source.resolve('late');
    await flushMicrotasks();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy.mock.calls[0]?.[1]).toBe(listener);
  });
});
