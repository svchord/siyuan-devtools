/** get_css_styles 的伪元素语义：computed/box/visible 归伪元素，inline 归宿主，未渲染时绝不回退宿主盒模型。 */
import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { McpPage } from '../src/McpPage.ts';
import type { StyleBox } from '../src/utils/geometry.ts';

const HOST_BOX: StyleBox = { x: 0, y: 0, width: 40, height: 24, top: 0, right: 40, bottom: 24, left: 0 };

function scriptResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag: 'input',
    id: 'switch',
    className: 'b3-switch',
    computed: { display: 'block', visibility: 'visible', color: 'rgb(1, 2, 3)' },
    inline: { color: 'red' },
    customProperties: {},
    missingCustomProperties: [],
    box: HOST_BOX,
    visible: true,
    pseudo: 'after',
    ...overrides,
  };
}

function setup(options: {
  script?: Record<string, unknown>;
  pseudoElements?: Array<{ pseudoType: string; nodeId: number; backendNodeId: number }>;
  quads?: number[][];
} = {}) {
  const script = options.script ?? scriptResult();
  const send = vi.fn(async (method: string) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.describeNode') return { node: { pseudoElements: options.pseudoElements ?? [] } };
    if (method === 'DOM.getContentQuads') return { quads: options.quads ?? [] };
    throw new Error(`unexpected CDP method: ${method}`);
  });
  const detach = vi.fn(async () => undefined);
  const cdp = { send, detach };
  const newCDPSession = vi.fn(async () => cdp);
  const locator = { count: async () => 1, evaluate: async () => script };
  const page = {
    locator: () => locator,
    on: () => page,
    off: () => page,
    mainFrame: () => ({}),
    context: () => ({ newCDPSession }),
  };
  const mcpPage = new McpPage({
    id: 1,
    page: page as unknown as Page,
    context: {} as BrowserContext,
    contextKey: '__default__',
    target: 'browser',
    electronMode: null,
    frontend: 'desktop',
    viewport: { width: 1280, height: 720 },
    device: null,
    deviceProfile: null,
    theme: null,
    density: null,
    allowInsecure: false,
  });
  return { mcpPage, send, newCDPSession, detach };
}

describe('McpPage.getCssStyles pseudo', () => {
  it('传 pseudo 时用 CDP 伪元素四边形覆盖宿主 box，且可见性按伪元素计算', async () => {
    const { mcpPage, send } = setup({
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[4, 5, 16, 5, 16, 13, 4, 13]],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    expect(result).toMatchObject({
      inline: { color: 'red' },
      box: { x: 4, y: 5, width: 12, height: 8, top: 5, right: 16, bottom: 13, left: 4 },
      visible: true,
      pseudo: 'after',
    });
    expect(send).toHaveBeenCalledWith('DOM.querySelector', { nodeId: 1, selector: '.b3-switch' });
    expect(send).toHaveBeenCalledWith('DOM.getContentQuads', { backendNodeId: 9 });
  });

  it('伪元素未生成时返回 box:null / visible:false，不回退到宿主盒模型', async () => {
    const { mcpPage } = setup({ script: scriptResult({ box: HOST_BOX, visible: true }), pseudoElements: [] });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    expect(result.box).toBeNull();
    expect(result.visible).toBe(false);
    expect(result.inline).toEqual({ color: 'red' });
  });

  it('伪元素节点没有布局四边形时返回 box:null / visible:false', async () => {
    const { mcpPage } = setup({
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    expect(result.box).toBeNull();
    expect(result.visible).toBe(false);
  });

  it('伪元素 display:none 时即使有四边形也不可见', async () => {
    const { mcpPage } = setup({
      script: scriptResult({ computed: { display: 'none', visibility: 'visible' } }),
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[4, 5, 16, 5, 16, 13, 4, 13]],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    expect(result.box).not.toBeNull();
    expect(result.visible).toBe(false);
  });

  it('不传 pseudo 时保持宿主盒模型且不创建 CDP 会话', async () => {
    const { mcpPage, newCDPSession } = setup({ script: scriptResult({ pseudo: null }) });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch' });
    expect(result.box).toEqual(HOST_BOX);
    expect(result.visible).toBe(true);
    expect(newCDPSession).not.toHaveBeenCalled();
  });

  it('dispose 会断开按需创建的 CDP 会话', async () => {
    const { mcpPage, detach } = setup({
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[0, 0, 1, 0, 1, 1, 0, 1]],
    });
    await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    await mcpPage.dispose();
    expect(detach).toHaveBeenCalledTimes(1);
  });
});