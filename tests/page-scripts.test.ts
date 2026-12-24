/** 页面脚本与 wait_for 行为：快照业务属性输出、shadow DOM 遍历与 wait_for 匹配/错误分类。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import { takeSnapshot } from '../src/page-scripts/index.ts';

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
  shadowChildren?: FakeNode[];
}

interface FakeNode {
  tagName: string;
  children: FakeNode[];
  shadowRoot: { children: FakeNode[] } | null;
  getRootNode(): unknown;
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
    shadowRoot: options.shadowChildren ? { children: options.shadowChildren } : null,
    getRootNode() {
      return null;
    },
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
  for (const child of [...(options.children ?? []), ...(options.shadowChildren ?? [])]) {
    child.parentElement = node;
  }
  node.children.push(...(options.children ?? []));
  return node;
}

function bodyWithChildren(children: FakeNode[]): FakeNode {
  return fakeNode({ tag: 'body', children });
}

function stubSnapshotDom(body: FakeNode): void {
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {
    body,
    documentElement: body,
    querySelector: () => body,
    querySelectorAll: () => [],
    getElementById: () => null,
  });
  vi.stubGlobal('getComputedStyle', (el: FakeNode) => el.__style);
}

function newFakeMcpPage(pageOverrides: Record<string, unknown>): McpPage {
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
    ...pageOverrides,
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

describe('wait_for 匹配与错误分类', () => {
  function makeWaitPage(options: {
    hiddenText?: string;
    visibleText?: string;
    closed?: () => boolean;
    failCountWith?: Error;
    onCount?: () => void;
  }) {
    const hiddenText = options.hiddenText ?? '';
    const visibleText = options.visibleText ?? '';
    const frame = {
      getByText: (regex: RegExp) => {
        expect(regex.flags).not.toContain('i'); // 大小写敏感匹配
        interface FakeLoc {
          filter(): FakeLoc;
          count(): Promise<number>;
        }
        const makeLocator = (visibleOnly: boolean): FakeLoc => ({
          filter: () => makeLocator(true),
          count: async () => {
            options.onCount?.();
            if (options.failCountWith) throw options.failCountWith;
            if (visibleOnly) return regex.test(visibleText) ? 1 : 0;
            return regex.test(`${visibleText} ${hiddenText}`) ? 1 : 0;
          },
        });
        return makeLocator(false);
      },
    };
    return newFakeMcpPage({
      isClosed: options.closed ?? (() => false),
      frames: () => [frame],
    });
  }

  it('visible=false 能匹配隐藏文本，visible=true 只匹配可见文本', async () => {
    const page = makeWaitPage({ hiddenText: 'SecretHiddenText', visibleText: '打开  设置 面板' });
    await expect(page.waitFor({ text: ['SecretHiddenText'], visible: false, timeout: 500 })).resolves.toEqual({
      ok: true,
      matched: 'SecretHiddenText',
      text: ['SecretHiddenText'],
      visible: false,
    });
    await expect(
      page.waitFor({ text: ['SecretHiddenText'], visible: true, timeout: 150 })
    ).rejects.toMatchObject({ code: 'WAIT_TIMEOUT' });
  });

  it('使用正则转义后的 \s+ 处理查询空白归一化', async () => {
    const page = makeWaitPage({ visibleText: '打开   设置 面板' });
    await expect(
      page.waitFor({ text: ['  打开 设置  '], visible: true, timeout: 500 })
    ).resolves.toMatchObject({ matched: '  打开 设置  ', visible: true });
  });

  it('非超时/非导航异常报 PAGE_ACTION_FAILED，不伪装成 WAIT_TIMEOUT', async () => {
    const page = makeWaitPage({ failCountWith: new Error('unexpected locator failure') });
    await expect(
      page.waitFor({ text: ['设置'], visible: false, timeout: 1000 })
    ).rejects.toMatchObject({ code: 'PAGE_ACTION_FAILED' });
  });

  it('导航导致的瞬态 frame 异常会被容忍并继续轮询直至超时', async () => {
    const page = makeWaitPage({ failCountWith: new Error('Execution context was destroyed, most likely because of a navigation') });
    await expect(
      page.waitFor({ text: ['设置'], visible: false, timeout: 150 })
    ).rejects.toMatchObject({ code: 'WAIT_TIMEOUT' });
  });

  it('页面在等待期间关闭时映射为 PAGE_CLOSED，而不是 WAIT_TIMEOUT', async () => {
    let closed = false;
    const page = makeWaitPage({
      closed: () => closed,
      onCount: () => {
        closed = true;
      },
    });
    await expect(page.waitFor({ text: ['设置'], visible: false, timeout: 1000 })).rejects.toMatchObject({
      code: 'PAGE_CLOSED',
    });
  });

  it('等待被 AbortSignal 取消时保留取消原因，不伪装成超时', async () => {
    const controller = new AbortController();
    const abortError = new Error('aborted');
    const page = makeWaitPage({
      onCount: () => controller.abort(abortError),
    });
    await expect(
      page.waitFor({ text: ['设置'], visible: false, timeout: 1000 }, { signal: controller.signal })
    ).rejects.toThrow('aborted');
  });
});

describe('take_snapshot 遍历与业务属性', () => {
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

  it('输出 blockId/dataType/dataSubtype 属性，shadow DOM 子树元素也分配 uid 且 selector 为 null', () => {
    const shadowButton = fakeNode({
      tag: 'button',
      text: '影子按钮',
      attrs: { 'data-node-id': 'shadow-node-1', 'data-type': 'NodeParagraph' },
    });
    const heading = fakeNode({
      tag: 'div',
      text: '标题',
      attrs: { 'data-node-id': '20261224-abc', 'data-type': 'NodeHeading', 'data-subtype': 'h2' },
    });
    const host = fakeNode({ tag: 'div', attrs: {}, shadowChildren: [shadowButton] });
    class FakeShadowRoot {}
    const shadowRootObj = Object.assign(new FakeShadowRoot(), host.shadowRoot);
    host.shadowRoot = shadowRootObj;
    shadowButton.getRootNode = () => shadowRootObj;
    stubSnapshotDom(bodyWithChildren([heading, host]));
    vi.stubGlobal('ShadowRoot', FakeShadowRoot);

    // fakeNode.matches 默认看 __interesting；真实浏览器用选择器匹配，这里模拟匹配规则。
    for (const node of [heading, shadowButton]) {
      node.__interesting = true;
      node.matches = () => true;
    }
    const snapshot = takeSnapshot({});
    expect(snapshot.text).toContain('blockId="20261224-abc" dataType="NodeHeading" dataSubtype="h2"');
    expect(snapshot.text).toContain('blockId="shadow-node-1"');
    expect(snapshot.count).toBe(2);
    expect(snapshot.selectors[1]).toBeNull();
  });
});
