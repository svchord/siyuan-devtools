/** ConsoleCollector 与 get_console_message：稳定 ID、导航清空、堆栈/参数详情。 */
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, ConsoleMessage as PlaywrightConsoleMessage, JSHandle } from 'playwright-core';
import { ConsoleCollector } from '../src/collectors/ConsoleCollector.ts';
import { fakeEventPage } from './helpers/playwright.ts';

import { makeMcpPage } from './helpers/mcpPage.ts';
const fakePage = fakeEventPage;

function makeConsoleMessage(options: {
  type?: string;
  text?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  args?: JSHandle[];
} = {}): PlaywrightConsoleMessage {
  return {
    type: () => options.type ?? 'log',
    text: () => options.text ?? 'hello',
    location: () => ({
      url: options.url ?? 'https://example.test/app.js',
      lineNumber: options.lineNumber ?? 4,
      columnNumber: options.columnNumber ?? 2,
    }),
    args: () => options.args ?? [],
  } as unknown as PlaywrightConsoleMessage;
}

describe('ConsoleCollector', () => {
  it('分配单调递增的稳定 ID，主 frame 导航清空但 ID 不重置', () => {
    const { page, emitter, frame } = fakePage();
    const collector = new ConsoleCollector(page);
    const listener = vi.fn();
    collector.onMessage(listener);

    emitter.emit('console', makeConsoleMessage({ type: 'warning', text: 'first' }));
    emitter.emit('console', makeConsoleMessage({ type: 'log', text: 'second' }));
    let data = collector.getData();
    expect(data.map((item) => item.id)).toEqual([1, 2]);
    expect(data[0]).toMatchObject({
      id: 1,
      type: 'warning',
      text: 'first',
      url: 'https://example.test/app.js',
      line: 4,
      column: 2,
      stack: null,
      args: [],
    });
    expect(typeof data[0]!.timestamp).toBe('number');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(collector.getById(2)?.text).toBe('second');

    emitter.emit('framenavigated', frame);
    expect(collector.getData()).toEqual([]);
    emitter.emit('console', makeConsoleMessage({ text: 'after-nav' }));
    data = collector.getData();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ id: 3, text: 'after-nav' });

    collector.dispose();
    emitter.emit('console', makeConsoleMessage({ text: 'after-dispose' }));
    expect(collector.getData()).toEqual([]);
  });

  it('pageerror 记录完整堆栈', () => {
    const { page, emitter } = fakePage();
    const collector = new ConsoleCollector(page);
    const error = new Error('page blew up');
    emitter.emit('pageerror', error);
    expect(collector.getData()[0]).toMatchObject({
      id: 1,
      type: 'error',
      text: 'page blew up',
      url: null,
      line: null,
      column: null,
      stack: error.stack,
      args: [],
    });
    collector.dispose();
  });

  it('异步提取 Error 参数堆栈与参数预览，不阻塞消息收集', async () => {
    const { page, emitter } = fakePage();
    const collector = new ConsoleCollector(page);
    const handle = {
      evaluate: vi.fn(async () => ({ stack: 'Error: arg\n    at app.js:1:2', preview: 'Error: arg' })),
      dispose: vi.fn(async () => undefined),
    } as unknown as JSHandle;
    emitter.emit('console', makeConsoleMessage({ type: 'error', text: 'arg', args: [handle] }));
    const item = collector.getData()[0]!;
    expect(item.stack).toBeNull();
    expect(item.args).toEqual([]);
    await vi.waitFor(() => expect(handle.evaluate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(handle.dispose).toHaveBeenCalledTimes(1));
    expect(handle.dispose).toHaveBeenCalledTimes(1);
    expect(item.stack).toBe('Error: arg\n    at app.js:1:2');
    expect(item.args).toEqual(['Error: arg']);
    collector.dispose();
  });

  it('getData 返回浅数组快照：修改返回数组不破坏内部历史，元素异步 enrich 仍可见', async () => {
    const { page, emitter } = fakeEventPage();
    const collector = new ConsoleCollector(page);
    const handle = {
      evaluate: vi.fn(async () => ({ stack: 'Error: arg', preview: 'err-preview' })),
      dispose: vi.fn(async () => undefined),
    } as unknown as JSHandle;
    emitter.emit('console', makeConsoleMessage({ type: 'error', text: 'x', args: [handle] }));
    const snapshot = collector.getData();
    snapshot.length = 0;
    snapshot.push({ id: 999 } as (typeof snapshot)[number]);
    expect(collector.getData()).toHaveLength(1);
    expect(collector.getData()[0]!.id).toBe(1);
    await vi.waitFor(() => expect(collector.getData()[0]!.args).toContain('err-preview'));
    collector.dispose();
  });

  it('McpPage 提供列表与详情，未知 id 返回 CONSOLE_MESSAGE_NOT_FOUND', async () => {
    const { page, emitter } = fakePage();
    const mcpPage = makeMcpPage(page, {
    id: 1,
    context: {} as BrowserContext,
    contextKey: null,
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 720 },
    device: null,
    deviceProfile: null,
    allowInsecure: false,
  });
    emitter.emit('console', makeConsoleMessage({ type: 'error', text: 'boom', lineNumber: 9, columnNumber: 5 }));
    const listed = await mcpPage.listConsoleMessages({ types: ['error'] });
    expect(listed.total).toBe(1);
    const listedMessage = (listed.messages as Array<Record<string, unknown>>)[0]!;
    const id = listedMessage.id as number;
    expect(listedMessage).toMatchObject({ id, type: 'error', text: 'boom', line: 9, column: 5 });
    expect(listedMessage.stack).toBeUndefined();
    expect(listedMessage.args).toBeUndefined();
    const detail = await mcpPage.getConsoleMessage({ id });
    expect(detail).toMatchObject({ ok: true, pageId: 1, message: { id, text: 'boom', line: 9, column: 5 } });
    await expect(mcpPage.getConsoleMessage({ id: 999 })).rejects.toMatchObject({
      code: 'CONSOLE_MESSAGE_NOT_FOUND',
    });
    await mcpPage.dispose();
  });
});