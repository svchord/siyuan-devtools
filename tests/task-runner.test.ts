/** TaskRunner：全局与分页面任务队列。 */
import { describe, expect, it } from 'vitest';
import { TaskRunner } from '../src/utils/TaskRunner.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('TaskRunner', () => {
  it('同一页面的任务串行执行', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const first = runner.runPage(1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const second = runner.runPage(1, async () => {
      order.push('start2');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start1']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['start1', 'end1', 'start2']);
  });

  it('不同页面的任务可以并行', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const first = runner.runPage(1, async () => {
      order.push('start1');
      await gate.promise;
    });
    const second = runner.runPage(2, async () => {
      order.push('start2');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start1', 'start2']);
    gate.resolve();
    await Promise.all([first, second]);
  });

  it('全局任务等待已排队的页面任务，并阻塞之后的页面任务', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const page1 = runner.runPage(1, async () => {
      order.push('page1-start');
      await gate.promise;
      order.push('page1-end');
    });
    const global = runner.runGlobal(async () => {
      order.push('global');
    });
    const page2 = runner.runPage(2, async () => {
      order.push('page2');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['page1-start']);
    gate.resolve();
    await Promise.all([page1, global, page2]);
    expect(order).toEqual(['page1-start', 'page1-end', 'global', 'page2']);
  });

  it('页面任务失败不会卡死后续任务', async () => {
    const runner = new TaskRunner();
    await expect(runner.runPage(1, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(runner.runPage(1, async () => 42)).resolves.toBe(42);
  });

  it('排队中的任务被 abort 后立即取消且不会执行', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const first = runner.runPage(1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const controller = new AbortController();
    const second = runner.runPage(
      1,
      async () => {
        order.push('start2');
      },
      controller.signal
    );
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    gate.resolve();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['start1', 'end1']);
  });

  it('执行中的任务被 abort 后调用方立即返回，但仍占住队列直到完成', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const controller = new AbortController();
    const first = runner.runPage(
      1,
      async () => {
        order.push('start1');
        await gate.promise;
        order.push('end1');
      },
      controller.signal
    );
    const second = runner.runPage(1, async () => {
      order.push('start2');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start1']);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(order).toEqual(['start1']);
    gate.resolve();
    await second;
    expect(order).toEqual(['start1', 'end1', 'start2']);
  });

  it('pause 等待已排队任务并阻塞新任务，恢复后继续执行', async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    const gate = deferred();
    const first = runner.runPage(1, async () => {
      order.push('start1');
      await gate.promise;
      order.push('end1');
    });
    const paused = runner.pause();
    const second = runner.runPage(1, async () => {
      order.push('second');
    });
    const third = runner.runGlobal(async () => {
      order.push('third');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start1']);
    gate.resolve();
    const release = await paused;
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['start1', 'end1']);
    release();
    await Promise.all([first, second, third]);
    expect(order.slice(0, 2)).toEqual(['start1', 'end1']);
    expect(new Set(order.slice(2))).toEqual(new Set(['second', 'third']));
  });
});