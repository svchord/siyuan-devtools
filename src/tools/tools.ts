/** 工具注册表：聚合各领域工具，并注册到 MCP Server。 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BrowserManager } from '../BrowserManager.ts';
import { runTool } from '../ToolHandler.ts';
import { consoleTools } from './console.ts';
import { cssTools } from './css.ts';
import { emulationTools } from './emulation.ts';
import { inputTools } from './input.ts';
import { pageTools } from './pages.ts';
import { screenshotTools } from './screenshot.ts';
import { scriptTools } from './script.ts';
import { snapshotTools } from './snapshot.ts';
import type { AnyToolDefinition } from './ToolDefinition.ts';

export const ALL_TOOLS: AnyToolDefinition[] = [
  ...pageTools,
  ...snapshotTools,
  ...inputTools,
  ...cssTools,
  ...scriptTools,
  ...screenshotTools,
  ...emulationTools,
  ...consoleTools,
];

export function registerTools(server: McpServer, manager: BrowserManager): void {
  for (const tool of ALL_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      async (args) => runTool(() => tool.handler(args, manager))
    );
  }
}