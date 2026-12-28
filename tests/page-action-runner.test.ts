/** PageActionRunner：动作期间的事件反馈、稳定等待策略与取消语义。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Frame, Page } from 'playwright-core';
import { PageActionRunner, type KnownPageCandidate } from '../src/page/actions/PageActionRunner.ts';
import type { ConsoleMessage, DialogPolicy, DialogRecord } from '../src/types.ts';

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
    const childPage = { isClosed: () => false, opener: async () => page } as unknown as Page;
    const calls: string[] = [];
    const knownPages: KnownPageCandidate[] = [
      { pageId: 1, url: 'https://example.test/current', page },
    ];
    let listener: ((message: ConsoleMessage) => void) | null = null;
    let dialogListener: ((record: DialogRecord) => void) | null = null;
    let unsubscribed = false;
    let dialogUnsubscribed = false;
    let activePolicy: DialogPolicy | null = null;
    let dialogRestored = false;
    const dialogRecord: DialogRecord = {
      id: 1,
      type: 'alert',
      message: '确定离开？',
      defaultPrompt: null,
      timestamp: 1_700_000_000_002,
      action: 'accepted',
      outcome: 'accepted',
    };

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
      setDialogPolicy: (policy) => {
        activePolicy = policy;
        return () => {
          activePolicy = null;
          dialogRestored = true;
        };
      },
      subscribeDialog: (next) => {
        dialogListener = next;
        return () => {
          dialogUnsubscribed = true;
        };
      },
      flushDialogs: async () => undefined,
      waitForDomStable: async () => {
        calls.push('dom');
      },
      waitForVisualStable: async () => {
        calls.push('visual');
      },
    });

    const result = await runner.run(
      async () => {
        expect(activePolicy).toEqual({ accept: true, promptText: '确认' });
        knownPages.push({ pageId: 2, url: 'https://example.test/opened', page: childPage });
        dialogListener?.(dialogRecord);
        emitter.emit('framenavigated', frame);
        listener?.(consoleError);
        listener?.(consoleWarning);
        emitter.emit('popup', popup);
        return 42;
      },
      { waitFor: 'visual', dialog: { accept: true, promptText: '确认' } }
    );

    expect(result.value).toBe(42);
    expect(calls).toEqual(['dom', 'visual']);
    expect(activePolicy).toBeNull();
    expect(dialogRestored).toBe(true);
    expect(dialogUnsubscribed).toBe(true);
    expect(result.feedback.navigation).toEqual({ url: 'https://example.test/next' });
    expect(result.feedback.dialogs).toEqual([dialogRecord]);
    expect(result.feedback.consoleErrors).toEqual([consoleError]);
    expect(result.feedback.openedPages).toEqual([
      { pageId: 2, url: 'https://example.test/opened' },
      { pageId: 3, url: 'https://example.test/popup' },
    ]);
    expect(unsubscribed).toBe(true);
    expect(emitter.listenerCount('framenavigated')).toBe(0);
    expect(emitter.listenerCount('popup')).toBe(0);
  });

  it('未显式传 dialog 策略时默认 accept=false，并在动作失败后恢复', async () => {
    const { page } = fakeActionPage();
    const policies: Array<DialogPolicy | null> = [];
    let restored = false;
    const runner = new PageActionRunner(page, {
      setDialogPolicy: (policy) => {
        policies.push(policy);
        return () => {
          restored = true;
        };
      },
    });
    await expect(runner.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(policies).toEqual([{ accept: false }]);
    expect(restored).toBe(true);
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

  it('两个 runner 共享页面列表并行时，全局新增页不串到其它动作；本页 popup 只报告一次', async () => {
    const a = fakeActionPage();
    const b = fakeActionPage();
    const popupB = { isClosed: () => false, opener: async () => b.page } as unknown as Page;
    const knownPages: KnownPageCandidate[] = [
      { pageId: 1, url: 'https://example.test/a', page: a.page },
      { pageId: 2, url: 'https://example.test/b', page: b.page },
    ];
    const listKnownPages = () => [...knownPages];

    let readyCount = 0;
    let notifyBoth!: () => void;
    const bothInAction = new Promise<void>((resolve) => {
      notifyBoth = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const runnerA = new PageActionRunner(a.page, {
      adoptPopup: async (candidate) =>
        candidate === popupB ? { pageId: 3, url: 'https://example.test/from-b' } : null,
      listKnownPages,
      waitForDomStable: async () => undefined,
    });
    const runnerB = new PageActionRunner(b.page, {
      adoptPopup: async (candidate) =>
        candidate === popupB ? { pageId: 3, url: 'https://example.test/from-b' } : null,
      listKnownPages,
      waitForDomStable: async () => undefined,
    });

    const runBody = (label: 'A' | 'B') => async (): Promise<string> => {
      readyCount += 1;
      if (readyCount === 2) notifyBoth();
      await bothInAction;
      if (label === 'B') {
        knownPages.push({ pageId: 3, url: 'https://example.test/from-b', page: popupB });
        b.emitter.emit('popup', popupB);
      }
      await gate;
      return label;
    };

    const pendingA = runnerA.run(runBody('A'));
    const pendingB = runnerB.run(runBody('B'));
    await bothInAction;
    releaseGate();
    const [resA, resB] = await Promise.all([pendingA, pendingB]);

    expect(resA.value).toBe('A');
    expect(resA.feedback.openedPages).toBeUndefined();
    expect(resB.feedback.openedPages).toEqual([{ pageId: 3, url: 'https://example.test/from-b' }]);
    expect(JSON.parse(JSON.stringify(resB.feedback))).toEqual({
      openedPages: [{ pageId: 3, url: 'https://example.test/from-b' }],
    });
    expect(a.emitter.listenerCount('popup')).toBe(0);
    expect(b.emitter.listenerCount('popup')).toBe(0);
  });

  it('漏掉 popup 事件的候选仅在 opener===本页且未关闭时补充；旧页不查 opener，popup 确证优先保留', async () => {
    const { page: owner, emitter } = fakeActionPage();
    const otherPage = { isClosed: () => false } as unknown as Page;
    const oldOpener = vi.fn(async () => owner);
    const closedOpener = vi.fn(async () => owner);
    const knownPages: KnownPageCandidate[] = [
      { pageId: 1, url: 'https://example.test/old', page: { isClosed: () => false, opener: oldOpener } as unknown as Page },
    ];
    const popupOnly = { isClosed: () => false, opener: async () => null } as unknown as Page;

    const runner = new PageActionRunner(owner, {
      listKnownPages: () => [...knownPages],
      // 故意在 popup hook 返回值里附带内部 Page 句柄，验证投影后反馈不泄漏。
      adoptPopup: async (candidate) =>
        candidate === popupOnly
          ? ({ pageId: 8, url: 'https://example.test/popup-only', page: candidate } as { pageId: number; url: string })
          : null,
      waitForDomStable: async () => undefined,
    });

    const result = await runner.run(async () => {
      knownPages.push(
        { pageId: 2, url: 'https://example.test/child', page: { isClosed: () => false, opener: async () => owner } as unknown as Page },
        { pageId: 3, url: 'https://example.test/null-opener', page: { isClosed: () => false, opener: async () => null } as unknown as Page },
        { pageId: 4, url: 'https://example.test/other-opener', page: { isClosed: () => false, opener: async () => otherPage } as unknown as Page },
        { pageId: 5, url: 'https://example.test/throw-opener', page: { isClosed: () => false, opener: async () => { throw new Error('page closed'); } } as unknown as Page },
        { pageId: 6, url: 'https://example.test/closed', page: { isClosed: () => true, opener: closedOpener } as unknown as Page },
        { pageId: 7, url: 'https://example.test/no-opener-method', page: { isClosed: () => false } as unknown as Page },
        { pageId: 8, url: 'https://example.test/popup-only', page: popupOnly }
      );
      emitter.emit('popup', popupOnly);
      return 'ok';
    });

    expect(result.feedback.openedPages).toEqual([
      { pageId: 2, url: 'https://example.test/child' },
      { pageId: 8, url: 'https://example.test/popup-only' },
    ]);
    expect(JSON.parse(JSON.stringify(result.feedback))).toEqual({
      openedPages: [
        { pageId: 2, url: 'https://example.test/child' },
        { pageId: 8, url: 'https://example.test/popup-only' },
      ],
    });
    expect(oldOpener).not.toHaveBeenCalled();
    expect(closedOpener).not.toHaveBeenCalled();
  });

  it('opener 归属检查期间 signal abort 不被 catch 吞掉，仍传播取消并清理监听器', async () => {
    const { page, emitter } = fakeActionPage();
    const controller = new AbortController();
    const child = {
      isClosed: () => false,
      opener: async () => {
        controller.abort(new Error('cancel during opener'));
        return page;
      },
    } as unknown as Page;
    let opened = false;
    const runner = new PageActionRunner(page, {
      listKnownPages: () => (opened ? [{ pageId: 2, url: 'https://example.test/child', page: child }] : []),
      waitForDomStable: async () => undefined,
    });
    await expect(
      runner.run(
        async () => {
          opened = true;
          return 'done';
        },
        { signal: controller.signal }
      )
    ).rejects.toThrow('cancel during opener');
    expect(emitter.listenerCount('popup')).toBe(0);
    expect(emitter.listenerCount('framenavigated')).toBe(0);
  });
});