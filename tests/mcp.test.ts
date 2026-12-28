/**
 * MCP 协议层测试：用 SDK 的 InMemoryTransport 连接真实 server 与 client，
 * 校验工具列表、参数 schema、错误映射，以及不启动浏览器就能返回的只读工具。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpContext, createSiyuanMcpServer } from '../src/index.ts';
import { TOOL_NAMES } from '../src/tools/toolNames.ts';

let client: Client;
let server: ReturnType<typeof createSiyuanMcpServer>;
let context: McpContext;

beforeEach(async () => {
  context = new McpContext();
  server = createSiyuanMcpServer(context);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'siyuan-devtools-test', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  await context.close();
});

function textOf(result: unknown): string {
  const content = ((result as { content?: unknown } | null)?.content ?? []) as Array<{ type: string; text?: string }>;
  return content.map((item) => item.text ?? '').join('\n');
}

describe('MCP server', () => {
  it('注册的工具集合与 TOOL_NAMES 一致', async () => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...TOOL_NAMES].sort());
    for (const tool of listed.tools) {
      expect(tool.description, tool.name).toBeTruthy();
      const summary = (tool.description ?? '').split('\n', 1)[0] ?? '';
      expect(summary.length, `${tool.name} summary`).toBeLessThanOrEqual(160);
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
  });

  it('工具面上下文预算：tools/list 序列化后不超过 30k 字符（约 7.5k tokens）', async () => {
    const listed = await client.listTools();
    const serialized = JSON.stringify(listed.tools);
    expect(serialized.length).toBeLessThanOrEqual(30_000);
  });

  it('只读工具标记与高危工具标记正确', async () => {
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    expect(byName.get('get_css_styles')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('list_pages')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('select_page')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('list_dialogs')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('get_performance_metrics')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('evaluate_script')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('click')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('take_screenshot')?.annotations?.readOnlyHint).toBe(false); // 带 filePath 会写盘
  });

  it('list_pages 不启动浏览器，返回空列表', async () => {
    const result = await client.callTool({ name: 'list_pages', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({ pages: [] });
  });

  it('不存在的 pageId 返回结构化 PAGE_NOT_FOUND', async () => {
    const result = await client.callTool({ name: 'take_snapshot', arguments: { pageId: 999 } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ code: 'PAGE_NOT_FOUND' });
    expect(JSON.parse(textOf(result)).message).toContain('list_pages');
  });

  it('new_page schema 暴露 target/frontend=app/workspace', async () => {
    const listed = await client.listTools();
    const newPage = listed.tools.find((tool) => tool.name === 'new_page');
    const properties = newPage?.inputSchema.properties as Record<string, unknown> | undefined;
    expect(Object.keys(properties ?? {})).toEqual(
      expect.arrayContaining(['target', 'url', 'frontend', 'viewport', 'device', 'theme', 'density', 'isolatedContext', 'workspace', 'timeout'])
    );
  });

  it('electron 目标拒绝不兼容参数（不触发启动）', async () => {
    const mobile = await client.callTool({
      name: 'new_page',
      arguments: { target: 'electron', frontend: 'mobile' },
    });
    expect(mobile.isError).toBe(true);
    expect(JSON.parse(textOf(mobile)).code).toBe('INVALID_ARGUMENT');

    const withUrl = await client.callTool({
      name: 'new_page',
      arguments: { target: 'electron', url: 'https://example.test/' },
    });
    expect(withUrl.isError).toBe(true);
    expect(JSON.parse(textOf(withUrl)).code).toBe('INVALID_ARGUMENT');
  });

  it('非法视口在启动浏览器前返回 INVALID_VIEWPORT', async () => {
    const result = await client.callTool({ name: 'new_page', arguments: { viewport: '0x0' } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result)).code).toBe('INVALID_VIEWPORT');
  });

  it('未知设备返回 UNKNOWN_DEVICE', async () => {
    const result = await client.callTool({ name: 'new_page', arguments: { device: 'Not A Device' } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result)).code).toBe('UNKNOWN_DEVICE');
  });

  it('非法 URL 返回 INVALID_URL', async () => {
    const result = await client.callTool({ name: 'new_page', arguments: { url: 'ftp://example.test/' } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result)).code).toBe('INVALID_URL');
  });

  it('缺少必填参数时由 schema 拒绝', async () => {
    const missingKey = await client.callTool({ name: 'press_key', arguments: { pageId: 1 } });
    expect(missingKey.isError).toBe(true);
    expect(textOf(missingKey)).toContain('Input validation error');
    const missingValue = await client.callTool({ name: 'fill', arguments: { pageId: 1 } });
    expect(missingValue.isError).toBe(true);
    expect(textOf(missingValue)).toContain('Input validation error');
  });

  it('省略 pageId 时使用当前选中页；没有页面时返回 PAGE_NOT_FOUND', async () => {
    const noPage = await client.callTool({ name: 'click', arguments: { selector: '#x' } });
    expect(noPage.isError).toBe(true);
    expect(JSON.parse(textOf(noPage)).code).toBe('PAGE_NOT_FOUND');
    // select_page / close_page 仍要求显式 pageId
    const selectNoId = await client.callTool({ name: 'select_page', arguments: {} });
    expect(selectNoId.isError).toBe(true);
    expect(textOf(selectNoId)).toContain('Input validation error');
  });

  it('省略 pageId 时走上下文队列并在获得执行权后解析选中页，显式 pageId 走页面队列', async () => {
    const { ToolHandler } = await import('../src/ToolHandler.ts');
    const { ALL_TOOLS } = await import('../src/tools/tools.ts');
    const snapshotTool = ALL_TOOLS.find((tool) => tool.name === 'take_snapshot')!;
    const events: string[] = [];
    const queues: number[] = [];
    let selected = 7;
    let contextScheduled = 0;
    const stub = {
      taskQueue: {
        scheduleTask: async () => {
          contextScheduled += 1;
          events.push(`context-acquired:${selected}`);
          return { release() { events.push('context-released'); } };
        },
      },
      getSelectedPageId: () => {
        events.push(`selected-read:${selected}`);
        return selected;
      },
      pageTaskQueue: (pageId: number) => {
        queues.push(pageId);
        return {
          scheduleTask: async () => {
            events.push(`page-acquired:${pageId}`);
            return { release() { events.push(`page-released:${pageId}`); } };
          },
        };
      },
      getPage: (pageId: number) => ({
        id: pageId,
        hasOpenDialog: () => false,
        buildSnapshot: async (params: unknown) => {
          events.push(`snapshot:${pageId}:${(params as { pageId: number }).pageId}`);
          return { text: '', count: 0, truncated: false };
        },
      }),
    };
    const handler = new ToolHandler(snapshotTool);
    const queueContext = stub as unknown as McpContext;
    const result = await handler.handle({}, queueContext);
    expect(result.isError).not.toBe(true);
    // 省略 pageId 不猜页面队列：先拿到上下文队列执行权，再读取选中页并调用它。
    expect(contextScheduled).toBe(1);
    expect(queues).toEqual([]);
    expect(events).toEqual([
      'context-acquired:7',
      'selected-read:7',
      'snapshot:7:7',
      'context-released',
    ]);

    events.length = 0;
    selected = 8;
    const explicit = await handler.handle({ pageId: 9 }, queueContext);
    expect(explicit.isError).not.toBe(true);
    expect(queues).toEqual([9]);
    expect(events).toEqual(['page-acquired:9', 'snapshot:9:9', 'page-released:9']);
  });

  it('take_screenshot 对不存在页面返回错误而不是崩溃', async () => {
    const result = await client.callTool({ name: 'take_screenshot', arguments: { pageId: 42 } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result)).code).toBe('PAGE_NOT_FOUND');
  });

  it('McpServer.callTool 与协议路径共用校验、队列与错误格式', async () => {
    const missing = await server.callTool('press_key', { pageId: 1 });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('Input validation error');

    const missingPage = await server.callTool('take_snapshot', { pageId: 999 });
    expect(missingPage.isError).toBe(true);
    expect(JSON.parse(textOf(missingPage))).toMatchObject({ code: 'PAGE_NOT_FOUND' });

    const unknownTool = await server.callTool('not_a_tool');
    expect(unknownTool.isError).toBe(true);
    expect(JSON.parse(textOf(unknownTool))).toEqual({ code: 'UNKNOWN_TOOL', message: '工具不存在：not_a_tool' });
  });

  it('未知参数被 strict schema 拒绝（协议路径与 callTool 路径一致）', async () => {
    const viaClient = await client.callTool({ name: 'list_pages', arguments: { bogus: true } });
    expect(viaClient.isError).toBe(true);
    expect(textOf(viaClient)).toContain('Input validation error');

    const viaDirect = await server.callTool('list_pages', { bogus: true });
    expect(viaDirect.isError).toBe(true);
    expect(textOf(viaDirect)).toContain('Input validation error');
  });

  it('请求取消信号返回结构化 CANCELLED', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await server.callTool('list_pages', {}, { signal: controller.signal });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ code: 'CANCELLED' });
  });

  it('list_pages 调用后同 tick 同步 abort：返回 CANCELLED、无 unhandledRejection 且后续调用可执行', async () => {
    const unhandledReasons: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledReasons.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const pendingCalls: Array<Promise<unknown>> = [];
      for (let i = 0; i < 5; i++) {
        const controller = new AbortController();
        const pending = server.callTool('list_pages', {}, { signal: controller.signal });
        controller.abort(new Error(`immediate-cancel-${i}`));
        pendingCalls.push(pending);
      }
      const results = await Promise.all(pendingCalls);

      // 已进入在飞执行后取消，底层随后以非取消错误失败也不能泄漏 unhandledRejection。
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      let rejectFailure!: (reason?: unknown) => void;
      const failureGate = new Promise<never>((_resolve, reject) => {
        rejectFailure = reject;
      });
      const listSpy = vi.spyOn(context, 'listPages').mockImplementationOnce(async () => {
        notifyStarted();
        return await failureGate;
      });
      try {
        const inFlightController = new AbortController();
        const inFlight = server.callTool('list_pages', {}, { signal: inFlightController.signal });
        await started;
        inFlightController.abort(new Error('cancel while in flight'));
        const inFlightResult = await inFlight;

        // 取消后先发起后续调用；在飞任务尚未结束，必须继续占住队列（不再调用 listPages）。
        const followUpPending = server.callTool('list_pages', {});
        await new Promise((resolve) => setImmediate(resolve));
        expect(listSpy).toHaveBeenCalledTimes(1);

        rejectFailure(new Error('underlying failure after cancel'));
        const followUp = await followUpPending;
        // 让宏任务回合排空，确保潜在的未处理拒绝已派发再断言。
        await new Promise((resolve) => setImmediate(resolve));

        for (const result of [...results, inFlightResult]) {
          expect(result).toMatchObject({ isError: true });
          expect(JSON.parse(textOf(result))).toMatchObject({ code: 'CANCELLED' });
        }
        expect(unhandledReasons).toEqual([]);
        expect(followUp.isError).not.toBe(true);
        expect(JSON.parse(textOf(followUp))).toEqual({ pages: [] });
        expect(listSpy).toHaveBeenCalledTimes(2);
      } finally {
        rejectFailure(new Error('cleanup release'));
        listSpy.mockRestore();
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('drag 嵌套目标严格拒绝未知字段：SDK 与直接 ToolHandler 均报校验错误而非 PAGE_NOT_FOUND，合法参数进入页面路由', async () => {
    const badArgsList = [
      { from: { selector: '#a', extra: true }, to: { selector: '#b' } },
      { from: { selector: '#a' }, to: { selector: '#b', bogus: 1 } },
    ];
    for (const args of badArgsList) {
      const viaSdk = await client.callTool({ name: 'drag', arguments: args });
      expect(viaSdk.isError).toBe(true);
      expect(textOf(viaSdk)).toContain('Input validation error');
      expect(textOf(viaSdk)).not.toContain('PAGE_NOT_FOUND');

      const viaDirect = await server.callTool('drag', args);
      expect(viaDirect.isError).toBe(true);
      expect(JSON.parse(textOf(viaDirect))).toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(textOf(viaDirect)).not.toContain('PAGE_NOT_FOUND');
    }

    // 合法参数通过 strict 校验并进入页面路由（目标页不存在时报 PAGE_NOT_FOUND 而非 schema 校验错误）。
    const validArgs = { pageId: 999, from: { selector: '#a' }, to: { blockId: '20240101-abcdefg' } };
    const validSdk = await client.callTool({ name: 'drag', arguments: validArgs });
    expect(JSON.parse(textOf(validSdk))).toMatchObject({ code: 'PAGE_NOT_FOUND' });
    const validDirect = await server.callTool('drag', validArgs);
    expect(JSON.parse(textOf(validDirect))).toMatchObject({ code: 'PAGE_NOT_FOUND' });

    // 省略 pageId 的合法 drag：进入队列后解析选中页并到达 page.drag，params.pageId 补为 number。
    const { ToolHandler } = await import('../src/ToolHandler.ts');
    const { ALL_TOOLS } = await import('../src/tools/tools.ts');
    const dragTool = ALL_TOOLS.find((t) => t.name === 'drag')!;
    const dragSpy = vi.fn(async (_call: unknown) => ({ ok: true, dragged: true }));
    const stub = {
      taskQueue: { scheduleTask: async () => ({ release() {} }) },
      pageTaskQueue: () => ({ scheduleTask: async () => ({ release() {} }) }),
      getSelectedPageId: () => 7,
      getPage: () => ({ id: 7, hasOpenDialog: () => false, drag: dragSpy }),
    };
    const viaHandler = await new ToolHandler(dragTool).handle(
      { from: { selector: '#a' }, to: { uid: '1_2' } },
      stub as unknown as McpContext
    );
    expect(viaHandler.isError).not.toBe(true);
    expect(dragSpy).toHaveBeenCalledTimes(1);
    expect(dragSpy.mock.calls[0]?.[0]).toMatchObject({
      pageId: 7,
      from: { selector: '#a' },
      to: { uid: '1_2' },
    });
  });

  it('McpServer close 后拒绝直接调用与上下文访问', async () => {
    const localContext = new McpContext();
    const localServer = createSiyuanMcpServer(localContext);

    await localServer.close();
    const result = await localServer.callTool('list_pages');

    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ code: 'SERVER_CLOSED' });
    expect(() => localServer.context).toThrow('MCP server 已关闭');
  });
});
