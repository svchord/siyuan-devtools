/** MCP 工具返回值与错误归一化。 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { EnvironmentError, UserError, describeError } from '../core/errors.ts';
import { isRecord, stripAnsi } from '../core/util.ts';

/** 紧凑 JSON 文本结果（不给模型额外排版，省 token）。 */
export function jsonResult(data: unknown): CallToolResult {
  const value = data === undefined ? null : data;
  return { content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }] };
}

/** 纯文本结果。 */
export function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** 把 Playwright / 内部异常映射成稳定错误码。 */
export function codeForError(cause: unknown): string {
  if (cause instanceof UserError || cause instanceof EnvironmentError) return cause.code;
  const message = stripAnsi(describeError(cause));
  if (/strict mode violation/i.test(message)) return 'SELECTION_AMBIGUOUS';
  if (/timeout|timed out/i.test(message)) return 'TIMEOUT';
  if (/not attached|detached|element is not attached/i.test(message)) return 'STALE_UID';
  if (/net::ERR|navigation/i.test(message)) return 'NAVIGATION_ERROR';
  if (/target page, context or browser has been closed/i.test(message)) return 'BROWSER_CLOSED';
  return 'INTERNAL_ERROR';
}

/** MCP 工具错误：isError=true，正文为 `{code,message}` JSON。 */
export function toolError(cause: unknown): CallToolResult {
  const message = stripAnsi(describeError(cause));
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code: codeForError(cause), message }) }],
  };
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

/** 统一包装工具 handler：异常转 isError 结果，普通返回值转紧凑 JSON。 */
export async function runTool(fn: () => Promise<CallToolResult | unknown>): Promise<CallToolResult> {
  try {
    const value = await fn();
    if (isCallToolResult(value)) return value;
    return jsonResult(value);
  } catch (cause) {
    return toolError(cause);
  }
}