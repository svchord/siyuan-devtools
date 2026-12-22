/** 本地 daemon 协议类型：CLI 与后台 MCP 进程之间通过本地 socket 交换 JSON。 */
export type DaemonMessage =
  | { method: 'stop'; ownerToken?: string }
  | { method: 'status' }
  | { method: 'invoke_tool'; tool: string; args?: Record<string, unknown> };

export interface DaemonResponse {
  success: boolean;
  /** JSON 字符串：invoke_tool 时为 CallToolResult，status 时为 DaemonStatusResult。 */
  result?: string;
  message?: string;
  error?: string;
}

export interface DaemonStatusResult {
  pid: number;
  socketPath: string;
  startDate: string;
  version: string;
  /** 工具 zod schema 指纹：CLI 调用前比对，防止旧 daemon 静默丢弃新字段。 */
  toolSchemaHash: string;
  args: string[];
}
