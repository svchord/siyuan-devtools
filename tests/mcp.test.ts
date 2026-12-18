/**
 * MCP 协议层测试：用 SDK 的 InMemoryTransport 连接真实 server 与 client，
 * 校验工具列表、参数 schema、错误映射，以及不启动浏览器就能返回的只读工具。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpContext, createSiyuanMcpServer, TOOL_NAMES } from '../src/index.ts';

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

  it('只读工具标记与高危工具标记正确', async () => {
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    expect(byName.get('get_css_styles')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('list_pages')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('evaluate_script')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('click')?.annotations?.readOnlyHint).toBe(false);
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
    const missingPage = await client.callTool({ name: 'click', arguments: {} });
    expect(missingPage.isError).toBe(true);
    expect(textOf(missingPage)).toContain('Input validation error');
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
  });

  it('请求取消信号返回结构化 CANCELLED', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await server.callTool('list_pages', {}, { signal: controller.signal });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ code: 'CANCELLED' });
  });

  it('工具元数据声明队列并发策略', async () => {
    const { ALL_TOOLS } = await import('../src/tools/tools.ts');
    expect(ALL_TOOLS.find((tool) => tool.name === 'list_pages')?.concurrency).toBe('exclusive');
    expect(ALL_TOOLS.find((tool) => tool.name === 'select_page')?.concurrency).toBe('exclusive');
    expect(ALL_TOOLS.find((tool) => tool.name === 'click')?.concurrency).toBe('page');
  });
});