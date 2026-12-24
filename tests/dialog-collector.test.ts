/** DialogCollector 与 list_dialogs / handle_dialog：动作内策略自动处理、动作外 pending 不静默取消。 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Dialog, Page } from 'playwright-core';
import { DialogCollector } from '../src/collectors/DialogCollector.ts';
import { McpPage } from '../src/McpPage.ts';

function fakePage() {
  const emitter = new EventEmitter();
  const frame = {};
  const page = Object.assign(emitter, {
    mainFrame: () => frame,
    locator: () => ({ count: async () => 0 }),
    context: () => ({ newCDPSession: vi.fn() }),
  });
  return { page: page as unknown as Page, emitter };
}

function makeDialog(options: {
  type?: string;
  message?: string;
  defaultValue?: string;
  accept?: () => Promise<void>;
  dismiss?: () => Promise<void>;
} = {}) {
  const accept = vi.fn(options.accept ?? (async () => undefined));
  const dismiss = vi.fn(options.dismiss ?? (async () => undefined));
  const dialog = {
    type: () => options.type ?? 'confirm',
    message: () => options.message ?? '继续吗？',
    defaultValue: () => options.defaultValue ?? '',
    accept,
    dismiss,
  } as unknown as Dialog;
  return { dialog, accept, dismiss };
}

describe('DialogCollector', () => {
  it('动作外默认保持 pending 不自动取消，handle 后更新记录并清理待处理状态', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    const first = makeDialog({ message: '第一次' });
    emitter.emit('dialog', first.dialog);
    await collector.flush();

    expect(first.dismiss).not.toHaveBeenCalled();
    expect(first.accept).not.toHaveBeenCalled();
    expect(collector.hasPending()).toBe(true);
    expect(collector.firstPendingId()).toBe(1);
    expect(collector.getData()[0]).toMatchObject({ id: 1, action: 'pending', outcome: 'pending' });

    const handled = await collector.handle(undefined, 'accept');
    expect(handled).toMatchObject({ id: 1, action: 'accepted', outcome: 'accepted' });
    expect(first.accept).toHaveBeenCalledTimes(1);
    expect(collector.hasPending()).toBe(false);
    expect(collector.getData()[0]).toMatchObject({ action: 'accepted', outcome: 'accepted' });
    await expect(collector.handle(1, 'dismiss')).rejects.toMatchObject({ code: 'DIALOG_NOT_FOUND' });
    collector.dispose();
  });

  it('动作内策略自动 accept/dismiss 并带 promptText，恢复后回到 manual', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    const restore = collector.setPolicy({ accept: true, promptText: '你好' });
    const prompt = makeDialog({ type: 'prompt', message: '输入名称', defaultValue: '默认值' });
    emitter.emit('dialog', prompt.dialog);
    await collector.flush();
    expect(collector.getData()[0]).toMatchObject({ id: 1, action: 'accepted', outcome: 'accepted' });
    expect(prompt.accept).toHaveBeenCalledWith('你好');
    expect(collector.hasPending()).toBe(false);

    restore();
    const late = makeDialog({ type: 'confirm', message: '延迟确认' });
    emitter.emit('dialog', late.dialog);
    await collector.flush();
    expect(late.dismiss).not.toHaveBeenCalled();
    expect(collector.hasPending()).toBe(true);
    expect(collector.getData()[1]).toMatchObject({ id: 2, action: 'pending', outcome: 'pending' });

    const restoredExplicit = collector.setPolicy({ accept: false });
    emitter.emit('dialog', makeDialog({ type: 'alert', message: '动作内告警' }).dialog);
    await collector.flush();
    expect(collector.getData()[2]).toMatchObject({ id: 3, action: 'dismissed', outcome: 'dismissed' });
    restoredExplicit();
    collector.dispose();
  });

  it('accept/dismiss 失败时 outcome=failed 并保留错误，手动 handle 失败抛 PAGE_ACTION_FAILED', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    collector.setPolicy({ accept: true });
    const failing = makeDialog({
      type: 'alert',
      accept: async () => {
        throw new Error('dialog already closed');
      },
    });
    emitter.emit('dialog', failing.dialog);
    await collector.flush();
    expect(collector.getData()[0]).toMatchObject({
      id: 1,
      action: 'accepted',
      outcome: 'failed',
      error: 'dialog already closed',
    });

    collector.setPolicy(null);
    const manualFail = makeDialog({
      type: 'confirm',
      dismiss: async () => {
        throw new Error('dismiss failed');
      },
    });
    emitter.emit('dialog', manualFail.dialog);
    await expect(collector.handle(undefined, 'dismiss')).rejects.toMatchObject({ code: 'PAGE_ACTION_FAILED' });
    expect(collector.getData()[1]).toMatchObject({ outcome: 'failed', error: 'dismiss failed' });
    collector.dispose();
  });

  it('prompt 未传 promptText 时接受空字符串；dismissAllPending 清理全部待处理弹窗', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    collector.setPolicy({ accept: true });
    const prompt = makeDialog({ type: 'prompt', defaultValue: '旧值' });
    emitter.emit('dialog', prompt.dialog);
    await collector.flush();
    expect(prompt.accept).toHaveBeenCalledWith('');

    collector.setPolicy(null);
    const d1 = makeDialog({ message: 'p1' });
    const d2 = makeDialog({ message: 'p2' });
    emitter.emit('dialog', d1.dialog);
    emitter.emit('dialog', d2.dialog);
    await collector.dismissAllPending();
    expect(d1.dismiss).toHaveBeenCalledTimes(1);
    expect(d2.dismiss).toHaveBeenCalledTimes(1);
    expect(collector.hasPending()).toBe(false);
    collector.dispose();
  });

  it('dispose 会 dismiss 残留 pending 弹窗并移除监听', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    const pending = makeDialog();
    emitter.emit('dialog', pending.dialog);
    collector.dispose();
    expect(pending.dismiss).toHaveBeenCalledTimes(1);
    emitter.emit('dialog', makeDialog().dialog);
    expect(collector.getData()).toHaveLength(1);
  });

  it('McpPage 的 list_dialogs / handleDialog 协同工作并支持分页', async () => {
    const { page, emitter } = fakePage();
    const mcpPage = new McpPage({
      id: 1,
      page,
      context: {} as BrowserContext,
      contextKey: '__default__',
      target: 'browser',
      electronMode: null,
      frontend: 'desktop',
      viewport: { width: 1280, height: 720 },
      device: null,
      deviceProfile: null,
      allowInsecure: false,
      theme: null,
      density: null,
    });
    for (let i = 1; i <= 3; i += 1) {
      emitter.emit('dialog', makeDialog({ type: 'alert', message: `延迟 ${i}` }).dialog);
    }
    await mcpPage.dialogCollector.flush();
    expect(mcpPage.hasOpenDialog()).toBe(true);
    const first = await mcpPage.listDialogs({ pageIdx: 0, pageSize: 2 });
    expect(first).toMatchObject({ total: 3, pageIdx: 0, pageSize: 2 });
    expect((first.dialogs as Array<Record<string, unknown>>).map((item) => item.message)).toEqual(['延迟 1', '延迟 2']);

    const handled = await mcpPage.handleDialog({ id: 2, action: 'dismiss' });
    expect(handled).toMatchObject({ ok: true, dialog: { id: 2, action: 'dismissed', outcome: 'dismissed' } });
    await expect(mcpPage.listDialogs({ pageIdx: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await mcpPage.dispose();
    expect(emitter.listenerCount('dialog')).toBe(0);
  });
});
