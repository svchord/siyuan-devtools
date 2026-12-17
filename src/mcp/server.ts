/** 创建 siyuan-devtools MCP Server。 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BrowserManager } from '../core/browser.ts';
import { registerTools } from './tools.ts';

function packageVersion(): string {
  try {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const data = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof data.version === 'string' ? data.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 创建一个注册完全部工具的 MCP Server（测试可注入自定义 BrowserManager）。 */
export function createSiyuanMcpServer(manager: BrowserManager = new BrowserManager()): McpServer {
  const server = new McpServer({ name: 'siyuan-devtools', version: packageVersion() });
  registerTools(server, manager);
  return server;
}

/** 以 stdio transport 启动 MCP server；退出时清理浏览器与桌面客户端。 */
export async function startStdioServer(): Promise<void> {
  const manager = new BrowserManager();
  const server = createSiyuanMcpServer(manager);
  const transport = new StdioServerTransport();
  let closing: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!closing) closing = manager.close().catch(() => undefined);
    return closing;
  };
  const shutdown = (): void => {
    void cleanup().finally(() => process.exit(0));
  };
  transport.onclose = shutdown;
  // SDK 的 stdio transport 不监听 stdin 关闭；父进程关闭管道时主动清理，避免遗留桌面客户端。
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await server.connect(transport);
}

/** 导出工具名列表，供文档/测试守卫使用；与 registerTools 保持同步。 */
export const TOOL_NAMES = [
  'list_pages',
  'new_page',
  'select_page',
  'close_page',
  'navigate_page',
  'wait_for',
  'take_snapshot',
  'click',
  'hover',
  'fill',
  'press_key',
  'drag',
  'get_css_styles',
  'evaluate_script',
  'take_screenshot',
  'emulate',
  'resize_page',
  'list_console_messages',
] as const;