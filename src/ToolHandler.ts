/**
 * 单个工具的调用处理器：参考 Chrome DevTools MCP 的 ToolHandler，
 * 负责参数校验、按工具声明的队列并发策略调度、取消信号与结果/错误归一化。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpContext } from './McpContext.ts';
import { isCallToolResult, jsonResult, toolError } from './McpResponse.ts';
import type { AnyToolDefinition, ToolCallOptions } from './tools/ToolDefinition.ts';
import { UserError } from './utils/errors.ts';

function formatValidationError(toolName: string, error: z.ZodError): string {
  const details = error.issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`)
    .join(', ');
  return `Input validation error: Invalid arguments for tool ${toolName}: ${details}`;
}

/** 工具 handler 可以是 MCP 原始结果（例如截图）或普通 JSON 数据。 */
export async function runTool(fn: () => Promise<CallToolResult | unknown>): Promise<CallToolResult> {
  try {
    const value = await fn();
    if (isCallToolResult(value)) return value;
    return jsonResult(value);
  } catch (cause) {
    return toolError(cause);
  }
}

export class ToolHandler {
  readonly tool: AnyToolDefinition;
  readonly #schema: z.ZodObject<z.ZodRawShape>;

  constructor(tool: AnyToolDefinition) {
    this.tool = tool;
    this.#schema = z.object(tool.inputSchema);
  }

  async handle(
    rawArgs: Record<string, unknown> = {},
    context: McpContext,
    options: ToolCallOptions = {}
  ): Promise<CallToolResult> {
    const signal = options.signal;
    if (signal?.aborted) return toolError(new UserError('请求已取消', 'CANCELLED'));

    const parsed = this.#schema.safeParse(rawArgs);
    if (!parsed.success) {
      return {
        isError: true,
        content: [{ type: 'text', text: formatValidationError(this.tool.name, parsed.error) }],
      };
    }
    const args = parsed.data as Record<string, unknown>;

    const execute = async (): Promise<CallToolResult> => {
      signal?.throwIfAborted();
      const value = await this.tool.handler(args, context, signal ? { signal } : {});
      signal?.throwIfAborted();
      if (isCallToolResult(value)) return value;
      return jsonResult(value);
    };

    const pageId = typeof args.pageId === 'number' ? args.pageId : undefined;
    try {
      if (this.tool.concurrency === 'none') return await execute();
      if (this.tool.concurrency === 'page' && pageId !== undefined) {
        return await context.runPageTask(pageId, execute, signal);
      }
      return await context.runGlobalTask(execute, signal);
    } catch (cause) {
      if (signal?.aborted) return toolError(new UserError('请求已取消', 'CANCELLED'));
      return toolError(cause);
    }
  }
}