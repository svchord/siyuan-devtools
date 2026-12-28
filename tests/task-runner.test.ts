/** TaskRunner：队列树（页面队列挂在上下文队列下）、取消、dispose 与 pause。 */
import { describe, expect, it } from 'vitest';
import { TaskRunner, type TaskQueue } from '../src/utils/TaskRunner.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function runOn<T>(queue: TaskQueue, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const guard = await queue.scheduleTask(signal);
  try {
    return await fn();
  } finally {
    guard.release();
  }
}

function tree() {
  const runner = new TaskRunner();
  const contextQueue = runner.createQueue();
  const pageQueue = (): TaskQueue => runner.createQueue(contextQueue);
  return { runner, contextQueue, page1: pageQueue(), page2: pageQueue() };
}

describe('TaskRunner', () => {
  it('同一页面队列的任务串行执行', async () => {
    const { page1 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const second = runOn(page1, async () => {
      order.push('start2');
    });
    await tick();
    expect(order).toEqual(['start1']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['start1', 'end1', 'start2']);
  });

  it('不同页面的队列可以并行', async () => {
    const { page1, page2 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
    });
    const second = runOn(page2, async () => {
      order.push('start2');
    });
    await tick();
    expect(order).toEqual(['start1', 'start2']);
    gate.resolve();
    await Promise.all([first, second]);
  });

  it('上下文队列与页面队列互斥：等待已排队页面任务并阻塞之后的页面任务', async () => {
    const { contextQueue, page1, page2 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('page1-start');
      await gate.promise;
      order.push('page1-end');
    });
    const global = runOn(contextQueue, async () => {
      order.push('global');
    });
    const later = runOn(page2, async () => {
      order.push('page2');
    });
    await tick();
    expect(order).toEqual(['page1-start']);
    gate.resolve();
    await Promise.all([first, global, later]);
    expect(order).toEqual(['page1-start', 'page1-end', 'global', 'page2']);
  });

  it('任务失败不会卡死后续任务', async () => {
    const { page1 } = tree();
    await expect(runOn(page1, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(runOn(page1, async () => 42)).resolves.toBe(42);
  });

  it('排队中的任务被 abort 后立即取消且不会执行', async () => {
    const { page1 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const controller = new AbortController();
    const second = runOn(
      page1,
      async () => {
        order.push('start2');
      },
      controller.signal
    );
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    gate.resolve();
    await first;
    await tick();
    expect(order).toEqual(['start1', 'end1']);
  });

  it('拿到 guard 之后 abort 不影响已经开始的任务，队列仍被占住', async () => {
    const { page1 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const controller = new AbortController();
    const first = runOn(
      page1,
      async () => {
        order.push('start1');
        await gate.promise;
        order.push('end1');
      },
      controller.signal
    );
    await tick();
    controller.abort();
    let settled = false;
    void first.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await tick();
    expect(settled).toBe(false);
    const second = runOn(page1, async () => {
      order.push('start2');
    });
    await tick();
    expect(order).toEqual(['start1']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['start1', 'end1', 'start2']);
  });

  it('pause 等待已排队任务、阻塞新任务，释放后继续', async () => {
    const { runner, contextQueue, page1 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const paused = runner.pause();
    const second = runOn(page1, async () => {
      order.push('second');
    });
    const third = runOn(contextQueue, async () => {
      order.push('third');
    });
    await tick();
    expect(order).toEqual(['start1']);
    gate.resolve();
    const guard = await paused;
    await tick();
    expect(order).toEqual(['start1', 'end1']);
    guard.release();
    await Promise.all([first, second, third]);
    expect(order.slice(0, 2)).toEqual(['start1', 'end1']);
    expect(new Set(order.slice(2))).toEqual(new Set(['second', 'third']));
  });

  it('pause 只等待在飞任务，排在已等待的普通任务之前，guard 释放后恢复', async () => {
    const { runner, page1, page2 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    // 在 pause 之前已排在 page1 队列中等待的普通任务：
    const waiting = runOn(page1, async () => {
      order.push('waiting');
    });
    await tick();
    expect(order).toEqual(['start1']);

    const paused = runner.pause();
    const later = runOn(page2, async () => {
      order.push('later');
    });
    gate.resolve();
    const guard = await paused;
    order.push('pause');
    await tick();
    expect(order).toEqual(['start1', 'end1', 'pause']);

    guard.release();
    await Promise.all([first, waiting, later]);
    expect(order.slice(0, 3)).toEqual(['start1', 'end1', 'pause']);
    expect(order).toHaveLength(5);
    expect(new Set(order.slice(3))).toEqual(new Set(['waiting', 'later']));
  });

  it('dispose 拒绝等待中的任务和之后的新任务，但当前持有者继续占住队列直到结束', async () => {
    const { page1, page2 } = tree();
    const order: string[] = [];
    const gate = deferred();
    const first = runOn(page1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const waiting = runOn(page1, async () => {
      order.push('never');
    });
    const other = runOn(page2, async () => {
      order.push('page2');
    });
    await tick();
    page1.dispose(new Error('page 1 closed'));
    await expect(waiting).rejects.toThrow('page 1 closed');
    await expect(runOn(page1, async () => undefined)).rejects.toThrow('page 1 closed');
    await other;
    gate.resolve();
    await first;
    await tick();
    expect(order).toEqual(['start1', 'page2', 'end1']);
  });

  it('一个页面队列 dispose 不影响其它页面队列', async () => {
    const { page1, page2 } = tree();
    page1.dispose(new Error('closed'));
    await expect(runOn(page1, async () => 1)).rejects.toThrow('closed');
    await expect(runOn(page2, async () => 2)).resolves.toBe(2);
  });
});
