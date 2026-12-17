/** 统一包装工具 handler：异常转 isError 结果，普通返回值转紧凑 JSON。 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isCallToolResult, jsonResult, toolError } from './McpResponse.ts';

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