/** 页面诊断查询：console / network / dialog 的列表、详情与弹窗处理（直接读取既有 collector，只读历史不触发页面脚本）。 */
import type { DialogCollector } from '../collectors/DialogCollector.ts';
import type { NetworkCollector } from '../collectors/NetworkCollector.ts';
import type { ConsoleCollector } from '../collectors/ConsoleCollector.ts';
import type { OperationOptions } from '../types.ts';
import type {
  ConsoleArgs,
  GetConsoleMessageArgs,
  GetNetworkRequestArgs,
  HandleDialogArgs,
  ListDialogsArgs,
  NetworkRequestsArgs,
} from '../tools/schemas/diagnostics.ts';
import { UserError } from '../utils/errors.ts';

export interface PageDiagnosticsOptions {
  pageId: number;
  consoleCollector: ConsoleCollector;
  networkCollector: NetworkCollector;
  dialogCollector: DialogCollector;
}

function parsePagination(
  args: { pageIdx?: number | undefined; pageSize?: number | undefined }
): { pageIdx: number; pageSize: number } {
  const pageIdx = args.pageIdx ?? 0;
  const pageSize = args.pageSize ?? 20;
  if (!Number.isInteger(pageIdx) || pageIdx < 0) {
    throw new UserError(`pageIdx 必须是非负整数：${pageIdx}`, 'INVALID_ARGUMENT');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new UserError(`pageSize 必须是正整数：${pageSize}`, 'INVALID_ARGUMENT');
  }
  return { pageIdx, pageSize };
}

function assertPositiveId(id: number): void {
  if (!Number.isInteger(id) || id < 1) {
    throw new UserError(`id 必须是正整数：${id}`, 'INVALID_ARGUMENT');
  }
}

export class PageDiagnostics {
  readonly #pageId: number;
  readonly #consoleCollector: ConsoleCollector;
  readonly #networkCollector: NetworkCollector;
  readonly #dialogCollector: DialogCollector;

  constructor(options: PageDiagnosticsOptions) {
    this.#pageId = options.pageId;
    this.#consoleCollector = options.consoleCollector;
    this.#networkCollector = options.networkCollector;
    this.#dialogCollector = options.dialogCollector;
  }

  async handleDialog(args: HandleDialogArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    if (!args.action || (args.action !== 'accept' && args.action !== 'dismiss')) {
      throw new UserError(`handle_dialog 的 action 只能是 accept 或 dismiss：${String(args.action)}`, 'INVALID_ARGUMENT');
    }
    const record = await this.#dialogCollector.handle(args.id, args.action, args.promptText);
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.#pageId, dialog: record };
  }

  async listConsoleMessages(args: ConsoleArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const { pageIdx, pageSize } = parsePagination(args);
    const types = args.types;
    const messages = this.#consoleCollector.getData();
    const filtered = types?.length ? messages.filter((message) => types.includes(message.type)) : messages;
    const start = pageIdx * pageSize;
    // 列表只返回紧凑摘要；完整文本、参数摘要与堆栈通过 get_console_message 读取。
    const summary = filtered.slice(start, start + pageSize).map((message) => ({
      id: message.id,
      type: message.type,
      text: message.text.length > 500 ? `${message.text.slice(0, 500)}…` : message.text,
      url: message.url,
      line: message.line,
      column: message.column,
      timestamp: message.timestamp,
    }));
    return {
      messages: summary,
      total: filtered.length,
      pageIdx,
      pageSize,
    };
  }

  async getConsoleMessage(args: GetConsoleMessageArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    assertPositiveId(args.id);
    const message = this.#consoleCollector.getById(args.id);
    if (!message) {
      const ids = this.#consoleCollector.getData().map((item) => item.id);
      const hint =
        ids.length > 0
          ? `当前保留 ${ids.length} 条消息，最近 id: ${ids.slice(-10).join(', ')}`
          : '当前没有保留的消息（可能已被导航清空）';
      throw new UserError(`未找到 console 消息 id=${args.id}；${hint}`, 'CONSOLE_MESSAGE_NOT_FOUND');
    }
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.#pageId, message };
  }

  async listDialogs(args: ListDialogsArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const { pageIdx, pageSize } = parsePagination(args);
    const records = this.#dialogCollector.getData();
    const start = pageIdx * pageSize;
    const dialogs = records.slice(start, start + pageSize).map((record) => ({ ...record }));
    options.signal?.throwIfAborted();
    return { dialogs, total: records.length, pageIdx, pageSize };
  }

  async listNetworkRequests(args: NetworkRequestsArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    const { pageIdx, pageSize } = parsePagination(args);
    const result = this.#networkCollector.list({
      ...(args.resourceTypes ? { resourceTypes: args.resourceTypes } : {}),
      ...(args.methods ? { methods: args.methods } : {}),
      ...(args.onlyFailed !== undefined ? { onlyFailed: args.onlyFailed } : {}),
      ...(args.urlContains ? { urlContains: args.urlContains } : {}),
      pageIdx,
      pageSize,
    });
    options.signal?.throwIfAborted();
    return { ...result };
  }

  async getNetworkRequest(args: GetNetworkRequestArgs, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    options.signal?.throwIfAborted();
    assertPositiveId(args.id);
    const request = await this.#networkCollector.getDetail(args.id);
    if (!request) {
      throw new UserError(
        `未找到网络请求 id=${args.id}；先调用 list_network_requests 获取当前保留的 id`,
        'NETWORK_REQUEST_NOT_FOUND'
      );
    }
    options.signal?.throwIfAborted();
    return { ok: true, pageId: this.#pageId, request };
  }
}
