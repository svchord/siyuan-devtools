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
        mode: 'dom',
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
      jsonText: await handleResponse(responses.textWithStructured, 'json'),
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
    computed: { display: 'block', visibility: 'visible', opacity: '1', color: 'rgb(1, 2, 3)' },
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

  it('伪元素盒模型只取 CDP 四边形，不做宿主回退估算', async () => {
    const mcpPage = setupPseudoPage({
      script: pseudoScript({ box: null, visible: false, pseudoGenerated: true }),
      pseudoElements: [{ pseudoType: 'after', nodeId: 3, backendNodeId: 9 }],
      quads: [[10, 20, 28, 20, 28, 38, 10, 38]],
    });
    const result = await mcpPage.getCssStyles({ selector: '.b3-switch', pseudo: 'after' });
    await fileSnapshot('pseudo-switch-quads-only', result);
  });

  it('readElementStyles 伪元素只给计算样式与 pseudoGenerated 标记', async () => {
    const values: Record<string, string> = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      content: '""',
    };
    const cs = { ...values, getPropertyValue: (prop: string) => values[prop] ?? '' } as unknown as CSSStyleDeclaration;
    vi.stubGlobal('getComputedStyle', () => cs);
    const hostRect = { x: 100, y: 50, width: 40, height: 24, top: 50, right: 140, bottom: 74, left: 100 };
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
  function setupWaitPage(options: { text?: string; closed?: boolean }) {
    const text = options.text ?? '';
    const frame = {
      getByText: (regex: RegExp) => {
        interface FakeLoc {
          filter(): FakeLoc;
          count(): Promise<number>;
        }
        const makeLoc = (): FakeLoc => ({
          filter: () => makeLoc(),
          count: async () => (regex.test(text) ? 1 : 0),
        });
        return makeLoc();
      },
    };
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
      isClosed: () => Boolean(options.closed),
      frames: () => [frame],
      evaluate: async () => true,
    };
    return newMcpPage(page);
  }

  it('命中与超时/页面关闭的错误形状', async () => {
    const success = await setupWaitPage({ text: '主题设置 面板' }).waitFor({
      text: ['主题设置'],
      visible: false,
      timeout: 1000,
    });

    const timeout = await setupWaitPage({ text: '帮助 设置' })
      .waitFor({ text: ['__definitely_missing_12345__'], visible: true, timeout: 400 })
      .then(
        () => null,
        (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
      );

    const pageClosed = await setupWaitPage({ closed: true })
      .waitFor({ text: ['设置'], visible: false, timeout: 1000 })
      .then(
        () => null,
        (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
      );

    await fileSnapshot('wait-for', { success, timeout, pageClosed });
  });
});

// 保证工具注册表与快照同步；各工具的 schema 指纹由 tool-schema-hash.test.ts 覆盖。
it('工具注册表非空且名称唯一', () => {
  expect(ALL_TOOLS.length).toBe(26);
  expect(new Set(ALL_TOOLS.map((tool) => tool.name)).size).toBe(ALL_TOOLS.length);
});