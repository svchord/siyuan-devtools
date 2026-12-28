/** 工具注册表：聚合各领域工具，并注册到 MCP Server。 */
import type { McpServer as SdkMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../McpContext.ts';
import { ToolHandler } from '../ToolHandler.ts';
import { compactInputSchema } from './schemas/shared.ts';
import type { AnyToolDefinition } from './ToolDefinition.ts';
import { animationsTools } from './animations.ts';
import { clientTools } from './client.ts';
import { consoleTools } from './console.ts';
import { cssTools } from './css.ts';
import { dialogTools } from './dialogs.ts';
import { emulationTools } from './emulation.ts';
import { inputTools } from './input.ts';
import { networkTools } from './network.ts';
import { pageTools } from './pages.ts';
import { performanceTools } from './performance.ts';
import { renderingTools } from './rendering.ts';
import { sandboxTools } from './sandbox.ts';
import { screencastTools } from './screencast.ts';
import { screenshotTools } from './screenshot.ts';
import { scriptTools } from './script.ts';
import { snapshotTools } from './snapshot.ts';

export const ALL_TOOLS: AnyToolDefinition[] = [
  ...pageTools,
  ...clientTools,
  ...sandboxTools,
  ...snapshotTools,
  ...inputTools,
  ...cssTools,
  ...scriptTools,
  ...screenshotTools,
  ...emulationTools,
  ...consoleTools,
  ...networkTools,
  ...dialogTools,
  ...performanceTools,
  ...screencastTools,
  ...renderingTools,
  ...animationsTools,
];

export function createToolHandlers(tools: AnyToolDefinition[] = ALL_TOOLS): Map<string, ToolHandler> {
  return new Map(tools.map((tool) => [tool.name, new ToolHandler(tool)]));
}

export function registerTools(
  server: SdkMcpServer,
  getContext: () => McpContext
): Map<string, ToolHandler> {
  const handlers = createToolHandlers();
  for (const [name, handler] of handlers) {
    const { tool } = handler;
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        // 与 ToolHandler 一致的 strict 校验规则；仅对 SDK 展示使用去掉重复字段描述的紧凑元数据副本。
        inputSchema: z.object(compactInputSchema(tool.inputSchema)).strict(),
        annotations: tool.annotations,
      },
      async (args, extra) => {
        const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
        // SDK 已按同一 strict schema 校验并解析参数，这里复用结果，不再让 transform 执行第二次。
        return handler.handle(
          args as Record<string, unknown>,
          getContext(),
          signal ? { signal, validated: true } : { validated: true }
        );
      }
    );
  }
  return handlers;
}
