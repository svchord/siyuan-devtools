/**
 * 单个工具的调用处理器：
 * 负责参数校验、工具类型路由（上下文工具 / 页面工具）、按显式声明的并发策略调度、
 * 页面解析与注入、取消信号传递与结果/错误归一化。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpContext } from './McpContext.ts';
import { isCallToolResult, jsonResult, toolError } from './McpResponse.ts';
import type { AnyToolDefinition, RegisteredPageTool, ToolCallOptions } from './tools/ToolDefinition.ts';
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

    // MCP 协议路径上 SDK 已用同一份 strict schema 校验过，复用结果避免 transform 执行两次。
    const parsed = options.validated
      ? ({ success: true, data: rawArgs } as const)
      : this.#schema.safeParse(rawArgs);
    if (!parsed.success) {
      return toolError(new UserError(formatValidationError(this.tool.name, parsed.error), 'INVALID_ARGUMENT'));
    }
    const args = parsed.data as Record<string, unknown>;

    const tool = this.tool;
    const execute = async (): Promise<CallToolResult> => {
      signal?.throwIfAborted();
      const value =
        tool.kind === 'page'
          ? await this.#invokePageTool(tool, args, context, options)
          : await tool.handler(args, context, signal ? { signal } : {});
      signal?.throwIfAborted();
      if (isCallToolResult(value)) return value;
      return jsonResult(value);
    };

    const explicitPageId = typeof args.pageId === 'number' ? args.pageId : undefined;
    try {
      if (this.tool.concurrency === 'none') {
        const execution = execute();
        return signal ? await raceWithSignal(execution, signal) : await execution;
      }
      // 页面工具：
      // - 显式 pageId + concurrency=page：进入对应页面队列，不同页面可并行；
      // - 显式 pageId + concurrency=exclusive：进入上下文独占队列；
      // - 省略 pageId：进入上下文队列，获得执行权后再解析当前选中页，避免与 select_page 竞态。
      // 上下文工具一律进入上下文队列（concurrency=none 除外）。
      const queue =
        this.tool.kind === 'page' && this.tool.concurrency === 'page' && explicitPageId !== undefined
          ? context.pageTaskQueue(explicitPageId)
          : context.taskQueue;
      const guard = await queue.scheduleTask(signal);
      // 取消只让调用方不再等待；已经开始的工作继续占住队列，直到执行完才释放 guard。
      const execution = execute().finally(() => guard.release());
      return signal ? await raceWithSignal(execution, signal) : await execution;
    } catch (cause) {
      if (signal?.aborted) return toolError(new UserError('请求已取消', 'CANCELLED'));
      return toolError(cause);
    }
  }

  async #invokePageTool(
    tool: RegisteredPageTool,
    args: Record<string, unknown>,
    context: McpContext,
    options: ToolCallOptions
  ): Promise<unknown> {
    const explicit = typeof args.pageId === 'number' ? args.pageId : undefined;
    const pageId = explicit ?? context.getSelectedPageId();
    if (pageId === null) {
      throw new UserError('当前没有选中页面；先调用 new_page，或显式传 pageId', 'PAGE_NOT_FOUND');
    }
    const page = context.getPage(pageId);
    // 自动发现的新页面在后台初始化（设备模拟/就绪等待）；首次工具调用前先等它完成。
    await page.waitSetup?.();
    if (tool.blockedByDialog && page.hasOpenDialog()) {
      const pendingId = page.dialogCollector.firstPendingId();
      throw new UserError(
        `页面存在未处理的原生弹窗（id=${pendingId ?? '?'}），请先调用 handle_dialog 处理（或 list_dialogs 查看），再执行 ${tool.name}`,
        'DIALOG_OPEN'
      );
    }
    const params: Record<string, unknown> & { pageId: number } = { ...args, pageId };
    return await tool.handler({
      page,
      params,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }
}