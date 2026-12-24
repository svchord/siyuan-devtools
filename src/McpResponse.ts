/** MCP 工具返回值与错误归一化。 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { EnvironmentError, UserError, describeError } from './utils/errors.ts';
import { isRecord } from './utils/util.ts';

/** 紧凑 JSON 文本结果；对象同时写入 structuredContent 供程序化消费（文本类结果注意不要在两处重复整段正文）。 */
export function jsonResult(data: unknown): CallToolResult {
  const value = data === undefined ? null : data;
  const text = JSON.stringify(value) ?? 'null';
  if (isRecord(value)) {
    return { content: [{ type: 'text', text }], structuredContent: value };
  }
  return { content: [{ type: 'text', text }] };
}

/** 文本正文 + 结构化数据（如 take_snapshot：正文是快照文本，structuredContent 便于 CLI json 使用）。 */
export function textWithStructuredResult(
  text: string,
  structuredContent: Record<string, unknown>
): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent };
}

/** 把 Playwright / 内部异常映射成稳定错误码。 */
export function codeForError(cause: unknown): string {
  if (cause instanceof UserError || cause instanceof EnvironmentError) return cause.code;
  const message = describeError(cause);
  if (/strict mode violation/i.test(message)) return 'SELECTION_AMBIGUOUS';
  if (/timeout|timed out/i.test(message)) return 'TIMEOUT';
  if (/not attached|detached|element is not attached/i.test(message)) return 'STALE_UID';
  if (/net::ERR|navigation/i.test(message)) return 'NAVIGATION_ERROR';
  if (/target page, context or browser has been closed/i.test(message)) return 'BROWSER_CLOSED';
  return 'INTERNAL_ERROR';
}

/** MCP 工具错误：isError=true，正文为 `{code,message}` JSON。 */
export function toolError(cause: unknown): CallToolResult {
  const message = describeError(cause);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code: codeForError(cause), message }) }],
  };
}

/** MCP 原始结果（例如 image content）与普通 JSON 的判别。 */
export function isCallToolResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}