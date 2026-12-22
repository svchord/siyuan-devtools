/** DialogCollector 与 list_dialogs：接受/取消策略、prompt 默认值、动作外记录与稳定 ID。 */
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
  it('默认取消并记录完整字段，稳定 ID 不因策略恢复而重置', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    const listener = vi.fn();
    const unsubscribe = collector.subscribe(listener);

    const first = makeDialog({ message: '第一次' });
    emitter.emit('dialog', first.dialog);
    await collector.flush();

    let records = collector.getData();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 1,
      type: 'confirm',
      message: '第一次',
      defaultPrompt: null,
      action: 'dismissed',
      outcome: 'dismissed',
    });
    expect(typeof records[0]!.timestamp).toBe('number');
    expect(first.dismiss).toHaveBeenCalledTimes(1);
    expect(first.accept).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);

    const restore = collector.setPolicy({ accept: true, promptText: '你好' });
    const prompt = makeDialog({ type: 'prompt', message: '输入名称', defaultValue: '默认值' });
    emitter.emit('dialog', prompt.dialog);
    await collector.flush();
    records = collector.getData();
    expect(records[1]).toMatchObject({
      id: 2,
      type: 'prompt',
      message: '输入名称',
      defaultPrompt: '默认值',
      action: 'accepted',
      outcome: 'accepted',
    });
    expect(prompt.accept).toHaveBeenCalledWith('你好');
    expect(collector.getById(2)?.message).toBe('输入名称');

    restore();
    const third = makeDialog({ type: 'beforeunload', message: '离开？' });
    emitter.emit('dialog', third.dialog);
    await collector.flush();
    expect(collector.getData()[2]).toMatchObject({ id: 3, action: 'dismissed', outcome: 'dismissed' });
    expect(third.dismiss).toHaveBeenCalledTimes(1);

    unsubscribe();
    collector.dispose();
    emitter.emit('dialog', makeDialog().dialog);
    expect(collector.getData()).toHaveLength(3);
  });

  it('accept/dismiss 失败时 outcome=failed 并保留错误', async () => {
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
    collector.dispose();
  });

  it('prompt 未传 promptText 时接受空字符串', async () => {
    const { page, emitter } = fakePage();
    const collector = new DialogCollector(page);
    collector.setPolicy({ accept: true });
    const prompt = makeDialog({ type: 'prompt', defaultValue: '旧值' });
    emitter.emit('dialog', prompt.dialog);
    await collector.flush();
    expect(prompt.accept).toHaveBeenCalledWith('');
    collector.dispose();
  });

  it('McpPage 的 list_dialogs 分页读取动作之外的 delay 记录', async () => {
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
    const first = await mcpPage.listDialogs({ pageIdx: 0, pageSize: 2 });
    expect(first).toMatchObject({ total: 3, pageIdx: 0, pageSize: 2 });
    expect((first.dialogs as Array<Record<string, unknown>>).map((item) => item.message)).toEqual(['延迟 1', '延迟 2']);
    const second = await mcpPage.listDialogs({ pageIdx: 1, pageSize: 2 });
    expect((second.dialogs as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([3]);
    await expect(mcpPage.listDialogs({ pageIdx: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await mcpPage.dispose();
    expect(emitter.listenerCount('dialog')).toBe(0);
  });
});