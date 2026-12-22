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
import { raceWithSignal } from './utils/raceWithSignal.ts';

function formatValidationError(toolName: string, error: z.ZodError): string {
  const details = error.issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`)
    .join(', ');
  return `Input validation error: Invalid arguments for tool ${toolName}: ${details}`;
}

export class ToolHandler {
  readonly tool: AnyToolDefinition;
  readonly #schema: z.ZodObject<z.ZodRawShape>;

  constructor(tool: AnyToolDefinition) {
    this.tool = tool;
    // strict：拼错/多余的参数直接报输入校验错误，而不是被 zod 静默 strip 掉。
    this.#schema = z.object(tool.inputSchema).strict();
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

    // 页面工具的 pageId 可省略：解析为当前选中页（ToolHandler 保证 handler 里 pageId 一定是 number）。
    if ('pageId' in this.tool.inputSchema && args.pageId === undefined) {
      const selected = context.getSelectedPageId();
      if (selected === null) {
        return toolError(new UserError('当前没有选中页面；先调用 new_page，或显式传 pageId', 'PAGE_NOT_FOUND'));
      }
      args.pageId = selected;
    }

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
      const queue =
        this.tool.concurrency === 'page' && pageId !== undefined ? context.pageTaskQueue(pageId) : context.taskQueue;
      const guard = await queue.scheduleTask(signal);
      // 取消只让调用方不再等待；已经开始的工作继续占住队列，直到执行完才释放 guard。
      const execution = execute().finally(() => guard.release());
      return signal ? await raceWithSignal(execution, signal) : await execution;
    } catch (cause) {
      if (signal?.aborted) return toolError(new UserError('请求已取消', 'CANCELLED'));
      return toolError(cause);
    }
  }
}
