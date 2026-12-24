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
  /** 每个工具独立的 inputSchema 指纹：只阻断 schema 不一致的那个工具。 */
  toolSchemaHashes: Record<string, string>;
  args: string[];
}
