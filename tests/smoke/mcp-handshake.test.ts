/**
 * 产物握手冒烟：通过真实 stdio 启动构建后的 MCP server，验证工具列表与只读调用。
 * 不启动浏览器/桌面端；由 `pnpm run test:smoke` 在 build 之后运行。
 *
 * 可用 SIYUAN_DEVTOOLS_MCP_BIN 指定待测入口（例如 npm pack 安装后的 dist/bin 文件）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..');
const bin = process.env.SIYUAN_DEVTOOLS_MCP_BIN ?? join(root, 'dist', 'bin', 'siyuan-devtools-mcp.js');

type ToolCallResult = Awaited<ReturnType<Client['callTool']>>;

function textOf(result: ToolCallResult): string {
  if (!('content' in result)) return '';
  const content = (result as CallToolResult).content ?? [];
  return content
    .flatMap((item) => (item.type === 'text' ? [item.text] : []))
    .join('\n');
}

describe('MCP built artifact', () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin],
    cwd: root,
  });
  const client = new Client({ name: 'siyuan-devtools-handshake-smoke', version: '1.0.0' });

  beforeAll(async () => {
    await client.connect(transport);
  });

  afterAll(async () => {
    await client.close().catch(() => undefined);
  });

  it('通过 stdio 暴露全部工具（与契约快照完整清单严格一致）', async () => {
    const listed = await client.listTools();
    const contractTools = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '..', '__snapshots__', 'mcp-tools-list.json'), 'utf8')
    ) as Array<{ name: string }>;
    const actualNames = listed.tools.map((tool) => tool.name);
    const contractNames = contractTools.map((tool) => tool.name);
    expect(new Set(actualNames).size).toBe(actualNames.length);
    expect([...actualNames].sort()).toEqual([...contractNames].sort());
  });

  it('list_pages 返回空列表且不会启动浏览器或桌面端', async () => {
    const result = await client.callTool({ name: 'list_pages', arguments: {} });
    expect(result.isError ?? false).toBe(false);
    expect(JSON.parse(textOf(result))).toEqual({ pages: [] });
  });
});
