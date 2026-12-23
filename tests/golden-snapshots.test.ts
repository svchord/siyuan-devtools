/**
 * 契约快照（golden snapshots）：锁定 MCP 协议面、响应壳层、b3-switch 伪元素几何与 wait_for 输出。
 *
 * 这些快照不追求覆盖率，只冻结对外可见的形状；任何变化都应该是有意为之：
 * 修改工具 schema / 响应格式后运行 `pnpm run test:update-snapshots` 并逐行审查 diff。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { handleResponse } from '../src/daemon/client.ts';
import { McpContext, createSiyuanMcpServer } from '../src/index.ts';
import { McpPage } from '../src/McpPage.ts';
import { jsonResult, textWithStructuredResult, toolError } from '../src/McpResponse.ts';
import { readElementStyles } from '../src/page-scripts/index.ts';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import { UserError } from '../src/utils/errors.ts';
import type { StyleBox } from '../src/utils/geometry.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function fileSnapshot(name: string, value: unknown): Promise<void> {
  await expect(`${JSON.stringify(value, null, 2)}\n`).toMatchFileSnapshot(`./__snapshots__/${name}.json`);
}

function newMcpPage(page: Record<string, unknown>): McpPage {
  return new McpPage({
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
}

describe('MCP 协议面', () => {
  it('tools/list 的完整响应（工具名、标题、描述、schema、注解）', async () => {
    const context = new McpContext();
    const server = createSiyuanMcpServer(context);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'golden-snapshot', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      await fileSnapshot('mcp-tools-list', listed.tools);
    } finally {
      await client.close();
      await server.close();
      await context.close();
    }
  });

  it('tools/call 成功与失败响应（文本、structuredContent、校验错误）', async () => {
    const context = new McpContext();
    const server = createSiyuanMcpServer(context);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'golden-snapshot', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const listedPages = await client.callTool({ name: 'list_pages', arguments: {} });
      const missingPage = await client.callTool({
        name: 'click',
        arguments: { pageId: 999, selector: '.b3-switch' },
      });
      const missingArg = await client.callTool({ name: 'wait_for', arguments: { pageId: 1 } });
      const unknownArg = await client.callTool({
        name: 'wait_for',
        arguments: { pageId: 1, text: ['设置'], unknownFlag: true },
      });
      await fileSnapshot('mcp-call-results', {
        listedPages,
        missingPage,
        missingArg: missingArg.isError === true ? missingArg : { unexpected: missingArg },
        unknownArg: unknownArg.isError === true ? unknownArg : { unexpected: unknownArg },
      });
    } finally {
      await client.close();
      await server.close();
      await context.close();
    }
  });
});

describe('响应壳层与 CLI 输出', () => {
  it('jsonResult / textWithStructuredResult / toolError / handleResponse', async () => {
    const responses = {
      object: jsonResult({ pages: [] }),
      array: jsonResult([1, 2]),
      primitive: jsonResult(undefined),
      textWithStructured: textWithStructuredResult('snapshot text', {
        pageId: 1,
        snapshot: 'snapshot text',
        count: 0,
        truncated: false,
      }),
      errorPageNotFound: toolError(new UserError('页面不存在: 7', 'PAGE_NOT_FOUND')),
      errorWaitTimeout: toolError(new UserError('等待文本超时（400ms）：设置', 'WAIT_TIMEOUT')),
      errorStaleUid: toolError(new UserError('uid 已过期: 1_2', 'STALE_UID')),
    };
    const cli = {
      jsonObject: await handleResponse(responses.object, 'json'),
      jsonArray: await handleResponse(responses.array, 'json'),
      jsonError: await handleResponse(responses.errorPageNotFound, 'json'),
      mdObject: await handleResponse(responses.object, 'md'),
      mdError: await handleResponse(responses.errorPageNotFound, 'md'),
      mdText: await handleResponse(responses.textWithStructured, 'md'),
    };
    await fileSnapshot('response-envelope', { responses, cli });
  });
});

const HOST_BOX: StyleBox = { x: 0, y: 0, width: 40, height: 24, top: 0, right: 40, bottom: 24, left: 0 };

function pseudoScript(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function setupPseudoPage(options: {
  script?: Record<string, unknown>;
  pseudoElements?: Array<{ pseudoType: string; nodeId: number; backendNodeId: number }>;
  quads?: number[][];
}) {
  const script = options.script ?? pseudoScript();
  const send = vi.fn(async (method: string) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    if (method === 'DOM.describeNode') return { node: { pseudoElements: options.pseudoElements ?? [] } };
    if (method === 'DOM.getContentQuads') return { quads: options.quads ?? [] };
    throw new Error(`unexpected CDP method: ${method}`);
  });
  const locator = { count: async () => 1, evaluate: async () => script };
  const page = {
    locator: () => locator,
    on: () => page,
    off: () => page,
    mainFrame: () => ({}),
    context: () => ({ newCDPSession: vi.fn(async () => ({ send, detach: vi.fn(async () => undefined) })) }),
  };
  return newMcpPage(page);
}

describe('b3-switch 伪元素几何', () => {
  it('CDP 伪元素四边形覆盖宿主盒模型', async () => {
    const mcpPage = setupPseudoPage({
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[4, 5, 16, 5, 16, 13, 4, 13]],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    await fileSnapshot('pseudo-switch-cdp-quad', result);
  });

  it('伪元素未生成时 box:null / visible:false，不回退宿主盒模型', async () => {
    const mcpPage = setupPseudoPage({ pseudoElements: [] });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    await fileSnapshot('pseudo-switch-not-generated', result);
  });

  it('CDP 四边形回退成宿主盒模型时使用 computed 推导的伪元素几何', async () => {
    const estimate: StyleBox = { x: 27, y: 10, width: 18, height: 18, top: 10, right: 45, bottom: 28, left: 27 };
    const mcpPage = setupPseudoPage({
      script: pseudoScript({ box: estimate, hostBox: HOST_BOX, pseudoGenerated: true }),
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[0, 0, 40, 0, 40, 24, 0, 24]],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    await fileSnapshot('pseudo-switch-computed-fallback', result);
  });

  it('computed 推导：host 偏移 + content-box 边框 + translate', async () => {
    const makeStyle = (overrides: Record<string, string> = {}): CSSStyleDeclaration => {
      const values: Record<string, string> = {
        display: 'block',
        position: 'static',
        visibility: 'visible',
        opacity: '1',
        content: 'none',
        width: 'auto',
        height: 'auto',
        left: 'auto',
        right: 'auto',
        top: 'auto',
        bottom: 'auto',
        marginLeft: '0px',
        marginRight: '0px',
        marginTop: '0px',
        marginBottom: '0px',
        paddingLeft: '0px',
        paddingRight: '0px',
        paddingTop: '0px',
        paddingBottom: '0px',
        borderLeftWidth: '0px',
        borderRightWidth: '0px',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
        boxSizing: 'content-box',
        transform: 'none',
        transformOrigin: '50% 50%',
        translate: 'none',
        perspective: 'none',
        filter: 'none',
        contain: 'none',
        willChange: 'auto',
        ...overrides,
      };
      return {
        ...values,
        getPropertyValue: (prop: string) => values[prop] ?? '',
      } as unknown as CSSStyleDeclaration;
    };
    const hostStyle = makeStyle({ position: 'relative' });
    const pseudoStyle = makeStyle({
      content: '""',
      position: 'absolute',
      width: '18px',
      height: '18px',
      left: '26px',
      top: '10px',
      transform: 'matrix(1, 0, 0, 1, -9, -9)',
    });
    vi.stubGlobal('getComputedStyle', (_el: Element, pseudo?: string | null) => (pseudo ? pseudoStyle : hostStyle));
    const hostRect = { x: 1057.6, y: 234.6, width: 40, height: 24, top: 234.6, right: 1097.6, bottom: 258.6, left: 1057.6 };
    const element = {
      tagName: 'INPUT',
      style: { length: 0, getPropertyValue: () => '' },
      getAttribute: (name: string) => (name === 'class' ? 'b3-switch' : null),
      getBoundingClientRect: () => hostRect,
    } as unknown as Element;
    const measured = readElementStyles(element, {
      computedProperties: ['display', 'visibility', 'opacity'],
      customProperties: [],
      pseudo: 'after',
    });
    await fileSnapshot('pseudo-switch-read-element-styles', measured);
  });
});

describe('wait_for 输出', () => {
  function setupWaitPage(predicateValue: (fn: (arg: unknown) => unknown, arg: unknown) => unknown, waitError?: Error) {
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
        if (value) return { jsonValue: async () => value, dispose: async () => undefined };
        throw new Error('Timeout');
      },
    };
    return newMcpPage(page);
  }

  it('命中与超时/页面关闭的错误形状', async () => {
    vi.stubGlobal('document', { body: { innerText: '主题设置 面板' } });
    const success = await setupWaitPage((fn, arg) => fn(arg)).waitFor({
      text: ['主题设置'],
      visible: false,
      timeout: 1000,
    });

    vi.stubGlobal('document', { body: { innerText: '帮助 设置' } });
    const timeout = await setupWaitPage((fn, arg) => fn(arg))
      .waitFor({ text: ['__definitely_missing_12345__'], visible: true, timeout: 400 })
      .then(
        () => null,
        (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
      );

    const pageClosed = await setupWaitPage(() => null, new Error('Target page, context or browser has been closed'))
      .waitFor({ text: ['设置'], visible: false, timeout: 1000 })
      .then(
        () => null,
        (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
      );

    await fileSnapshot('wait-for', { success, timeout, pageClosed });
  });
});

// 保证工具注册表与快照同步；真正的 schema 指纹在 tool-schema-hash.test.ts 中钉死。
it('工具注册表非空且名称唯一', () => {
  expect(ALL_TOOLS.length).toBe(23);
  expect(new Set(ALL_TOOLS.map((tool) => tool.name)).size).toBe(ALL_TOOLS.length);
});