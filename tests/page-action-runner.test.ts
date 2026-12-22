/** PageActionRunner：动作期间的事件反馈、稳定等待策略与取消语义。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Dialog, Frame, Page } from 'playwright-core';
import { PageActionRunner } from '../src/page/PageActionRunner.ts';
import type { ConsoleMessage } from '../src/types.ts';

function fakeActionPage() {
  const emitter = new EventEmitter();
  const frame = { url: () => 'https://example.test/next' } as unknown as Frame;
  const page = Object.assign(emitter, {
    mainFrame: () => frame,
  });
  return { page: page as unknown as Page, emitter, frame };
}

const consoleError: ConsoleMessage = {
  id: 1,
  type: 'error',
  text: 'Failed to load plugin resource',
  url: 'https://example.test/app.js',
  line: 12,
  column: 4,
  timestamp: 1_700_000_000_000,
  stack: null,
  args: [],
};

const consoleWarning: ConsoleMessage = {
  id: 2,
  type: 'warning',
  text: 'warn',
  url: null,
  line: null,
  column: null,
  timestamp: 1_700_000_000_001,
  stack: null,
  args: [],
};

describe('PageActionRunner', () => {
  it('收集弹窗、主导航、新页面和控制台错误，并按 visual 策略等待', async () => {
    const { page, emitter, frame } = fakeActionPage();
    const popup = {} as Page;
    const calls: string[] = [];
    const knownPages = [{ pageId: 1, url: 'https://example.test/current' }];
    let listener: ((message: ConsoleMessage) => void) | null = null;
    let unsubscribed = false;
    const dialog = {
      type: () => 'alert',
      message: () => '确定离开？',
      dismiss: vi.fn(async () => undefined),
    } as unknown as Dialog;

    const runner = new PageActionRunner(page, {
      adoptPopup: async (candidate) => {
        expect(candidate).toBe(popup);
        return { pageId: 3, url: 'https://example.test/popup' };
      },
      listKnownPages: () => [...knownPages],
      subscribeConsole: (next) => {
        listener = next;
        return () => {
          unsubscribed = true;
        };
      },
      waitForDomStable: async () => {
        calls.push('dom');
      },
      waitForVisualStable: async () => {
        calls.push('visual');
      },
    });

    const result = await runner.run(
      async () => {
        knownPages.push({ pageId: 2, url: 'https://example.test/opened' });
        emitter.emit('dialog', dialog);
        emitter.emit('framenavigated', frame);
        listener?.(consoleError);
        listener?.(consoleWarning);
        emitter.emit('popup', popup);
        return 42;
      },
      { waitFor: 'visual' }
    );

    expect(result.value).toBe(42);
    expect(calls).toEqual(['dom', 'visual']);
    expect(dialog.dismiss).toHaveBeenCalledTimes(1);
    expect(result.feedback.navigation).toEqual({ url: 'https://example.test/next' });
    expect(result.feedback.dialogs).toEqual([{ type: 'alert', message: '确定离开？' }]);
    expect(result.feedback.consoleErrors).toEqual([consoleError]);
    expect(result.feedback.openedPages).toEqual([
      { pageId: 2, url: 'https://example.test/opened' },
      { pageId: 3, url: 'https://example.test/popup' },
    ]);
    expect(unsubscribed).toBe(true);
    expect(emitter.listenerCount('dialog')).toBe(0);
    expect(emitter.listenerCount('framenavigated')).toBe(0);
    expect(emitter.listenerCount('popup')).toBe(0);
  });

  it('没有事件时不产生 feedback 字段；waitFor=none 不等待 DOM', async () => {
    const { page } = fakeActionPage();
    const waitForDomStable = vi.fn(async () => undefined);
    const runner = new PageActionRunner(page, { waitForDomStable });
    const result = await runner.run(async () => 'ok', { waitFor: 'none' });
    expect(result).toEqual({ value: 'ok', feedback: {} });
    expect(waitForDomStable).not.toHaveBeenCalled();
  });

  it('稳定等待失败视为尽力而为，不把已成功的动作判为失败', async () => {
    const { page } = fakeActionPage();
    const runner = new PageActionRunner(page, {
      waitForDomStable: async () => {
        throw new Error('Execution context was destroyed');
      },
    });
    await expect(runner.run(async () => 'done')).resolves.toEqual({ value: 'done', feedback: {} });
  });

  it('动作后信号取消会抛错且不吞掉取消', async () => {
    const { page } = fakeActionPage();
    const controller = new AbortController();
    const waitForDomStable = vi.fn(async () => undefined);
    const runner = new PageActionRunner(page, { waitForDomStable });
    await expect(
      runner.run(
        async () => {
          controller.abort(new Error('cancelled'));
          return 'ignored';
        },
        { signal: controller.signal }
      )
    ).rejects.toThrow('cancelled');
    expect(waitForDomStable).not.toHaveBeenCalled();
  });
});