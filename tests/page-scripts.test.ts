/** 页面脚本回归测试：wait_for 的真值判断、可见文本匹配与零高弹窗包装层的快照遍历。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import { takeSnapshot, textPresent } from '../src/page-scripts/index.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

interface FakeNodeOptions {
  tag: string;
  text?: string;
  interesting?: boolean;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  rect?: { x?: number; y?: number; width?: number; height?: number };
  children?: FakeNode[];
}

interface FakeNode {
  tagName: string;
  children: FakeNode[];
  parentElement: FakeNode | null;
  style: Record<string, string>;
  innerText: string;
  textContent: string;
  __style: Record<string, string>;
  __rect: { x: number; y: number; width: number; height: number };
  __interesting: boolean;
  __attrs: Record<string, string>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  getBoundingClientRect(): {
    x: number;
    y: number;
    width: number;
    height: number;
    top: number;
    left: number;
    right: number;
    bottom: number;
  };
}

function fakeNode(options: FakeNodeOptions): FakeNode {
  const rect = {
    x: options.rect?.x ?? 0,
    y: options.rect?.y ?? 0,
    width: options.rect?.width ?? 100,
    height: options.rect?.height ?? 20,
  };
  const node: FakeNode = {
    tagName: options.tag.toUpperCase(),
    children: [],
    parentElement: null,
    style: {},
    innerText: options.text ?? '',
    textContent: options.text ?? '',
    __style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      contentVisibility: 'visible',
      ...options.style,
    },
    __rect: rect,
    __interesting: options.interesting ?? false,
    __attrs: options.attrs ?? {},
    getAttribute(name: string) {
      return node.__attrs[name] ?? null;
    },
    hasAttribute(name: string) {
      return name in node.__attrs;
    },
    matches(_selector: string) {
      return node.__interesting;
    },
    getBoundingClientRect() {
      const r = node.__rect;
      return {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        top: r.y,
        left: r.x,
        right: r.x + r.width,
        bottom: r.y + r.height,
      };
    },
  };
  for (const child of options.children ?? []) {
    child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

function stubSnapshotDom(body: FakeNode): void {
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {
    body,
    documentElement: body,
    querySelector: () => body,
  });
  vi.stubGlobal('getComputedStyle', (el: FakeNode) => el.__style);
}

/** 最小 McpPage：用假的 waitForFunction 复现 Playwright “谓词返回真值才结束等待”的语义。 */
function setupWaitPage(
  predicateValue: (fn: (arg: unknown) => unknown, arg: unknown) => unknown,
  waitError?: Error
) {
  const page: Record<string, unknown> = {
    on() {
      return page;
    },
    off() {
      return page;
    },
    mainFrame() {
      return {};
    },
    context() {
      return {};
    },
    evaluate: async () => true,
    waitForFunction: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      if (waitError) throw waitError;
      const value = predicateValue(fn, arg);
      if (value) {
        return { jsonValue: async () => value, dispose: async () => undefined };
      }
      throw new Error('Timeout');
    },
  };
  return new McpPage({
    id: 1,
    page: page as unknown as Page,
    context: {} as BrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1200, height: 800 },
    device: null,
    deviceProfile: null,
    theme: null,
    density: null,
    allowInsecure: false,
  });
}

describe('wait_for', () => {
  it('未命中文本时返回 null（falsy），waitForFunction 不会立即结束', () => {
    vi.stubGlobal('document', { body: { innerText: '帮助 设置' } });
    expect(textPresent({ texts: ['__definitely_missing_12345__'], visible: false })).toBeNull();
  });

  it('命中时返回原始文本', () => {
    vi.stubGlobal('document', { body: { innerText: '打开  设置 面板' } });
    expect(textPresent({ texts: ['设置 面板'], visible: false })).toBe('设置 面板');
  });

  it('visible=true 时只匹配可见文本节点', () => {
    const visibleParent = {
      __style: { display: 'block', visibility: 'visible', opacity: '1' },
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    const hiddenParent = {
      __style: { display: 'none', visibility: 'visible', opacity: '1' },
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    const nodes = [
      { parentElement: hiddenParent, textContent: '隐藏文字' },
      { parentElement: visibleParent, textContent: '可见文字' },
    ];
    let cursor = 0;
    vi.stubGlobal('getComputedStyle', (el: { __style: Record<string, string> }) => el.__style);
    vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
    vi.stubGlobal('document', {
      body: {},
      documentElement: {},
      createTreeWalker: () => ({
        nextNode: () => {
          const node = nodes[cursor] ?? null;
          cursor += 1;
          return node;
        },
      }),
    });
    const first = textPresent({ texts: ['隐藏文字'], visible: true });
    cursor = 0;
    const second = textPresent({ texts: ['可见文字'], visible: true });
    expect(first).toBeNull();
    expect(second).toBe('可见文字');
  });

  it('缺失文本会按 timeout 超时并抛出 WAIT_TIMEOUT，而不是返回 matched', async () => {
    vi.stubGlobal('document', { body: { innerText: '帮助 设置' } });
    const mcpPage = setupWaitPage((fn, arg) => fn(arg));
    await expect(mcpPage.waitFor({ text: ['__definitely_missing_12345__'], visible: true, timeout: 1200 })).rejects.toMatchObject({
      code: 'WAIT_TIMEOUT',
    });
  });

  it('文本出现后返回命中的原始文本', async () => {
    vi.stubGlobal('document', { body: { innerText: '主题设置 面板' } });
    const mcpPage = setupWaitPage((fn, arg) => fn(arg));
    await expect(mcpPage.waitFor({ text: ['主题设置'], visible: false, timeout: 1000 })).resolves.toEqual({
      ok: true,
      matched: '主题设置',
      text: ['主题设置'],
      visible: false,
    });
  });

  it('页面在等待期间关闭时映射为 PAGE_CLOSED，而不是 WAIT_TIMEOUT', async () => {
    const mcpPage = setupWaitPage(
      () => null,
      new Error('Target page, context or browser has been closed')
    );
    await expect(mcpPage.waitFor({ text: ['设置'], visible: false, timeout: 1000 })).rejects.toMatchObject({
      code: 'PAGE_CLOSED',
    });
  });

  it('等待被 AbortSignal 取消时保留取消错误，不伪装成超时', async () => {
    const controller = new AbortController();
    const abortError = new Error('aborted');
    const mcpPage = setupWaitPage(() => {
      controller.abort(abortError);
      throw abortError;
    });
    await expect(
      mcpPage.waitFor({ text: ['设置'], visible: false, timeout: 1000 }, { signal: controller.signal })
    ).rejects.toThrow('aborted');
  });
});

describe('take_snapshot 遍历', () => {
  it('零高包装层内的 fixed 弹窗子树仍会被遍历并分配 uid', () => {
    const dialogButton = fakeNode({ tag: 'button', text: '外观', interesting: true, rect: { width: 80, height: 24 } });
    const dialogPanel = fakeNode({ tag: 'div', attrs: { class: 'config__panel' }, children: [dialogButton], rect: { width: 300, height: 200 } });
    const dialogWrapper = fakeNode({ tag: 'div', attrs: { class: 'b3-dialog--open' }, children: [dialogPanel], rect: { width: 1208, height: 0 } });
    const mainButton = fakeNode({ tag: 'button', text: '帮助', interesting: true, rect: { width: 40, height: 20 } });
    const body = fakeNode({ tag: 'body', children: [mainButton, dialogWrapper], rect: { width: 1200, height: 800 } });
    stubSnapshotDom(body);

    const snapshot = takeSnapshot({});
    expect(snapshot.error).toBeNull();
    expect(snapshot.text).toContain('"帮助"');
    expect(snapshot.text).toContain('"外观"');
  });

  it('display:none 子树仍被剪枝，零尺寸叶子节点不分配 uid', () => {
    const hiddenButton = fakeNode({ tag: 'button', text: '隐藏弹窗', interesting: true, rect: { width: 80, height: 24 } });
    const hiddenPanel = fakeNode({
      tag: 'div',
      style: { display: 'none' },
      children: [hiddenButton],
      rect: { width: 300, height: 200 },
    });
    const zeroButton = fakeNode({ tag: 'button', text: '零高按钮', interesting: true, rect: { width: 0, height: 20 } });
    const body = fakeNode({ tag: 'body', children: [hiddenPanel, zeroButton], rect: { width: 1200, height: 800 } });
    stubSnapshotDom(body);

    const snapshot = takeSnapshot({});
    expect(snapshot.text).not.toContain('隐藏弹窗');
    expect(snapshot.text).not.toContain('零高按钮');
    expect(snapshot.count).toBe(0);
  });
});