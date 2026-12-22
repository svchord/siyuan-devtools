/**
 * MCP Server 生命周期包装：参考 Chrome DevTools MCP 的 McpServer，
 * 持有 SDK server、配置、懒加载 McpContext 和工具处理器注册表。
 */
import { McpServer as SdkMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ServerConfig } from './config/ServerConfig.ts';
import { McpContext } from './McpContext.ts';
import { toolError } from './McpResponse.ts';
import type { ToolHandler } from './ToolHandler.ts';
import { registerTools } from './tools/tools.ts';
import { UserError } from './utils/errors.ts';
import { createLogger, type Logger } from './utils/logger.ts';
import { VERSION } from './version.ts';

type ConnectTransport = Parameters<SdkMcpServer['connect']>[0];

export interface McpServerOptions {
  /** 测试或嵌入式场景可注入已经构造好的上下文。 */
  context?: McpContext;
  log?: Logger;
}

export class McpServer {
  readonly server: SdkMcpServer;
  readonly config: ServerConfig;
  readonly #log: Logger;
  readonly #handlers: Map<string, ToolHandler>;
  #context: McpContext | null;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  constructor(
    config: ServerConfig = ServerConfig.create({ env: process.env }),
    options: McpServerOptions = {}
  ) {
    this.config = config;
    this.#log = options.log ?? createLogger(config.logFile);
    this.#context = options.context ?? null;
    this.server = new SdkMcpServer({ name: 'siyuan-devtools', version: VERSION });
    this.#handlers = registerTools(this.server, () => this.getContext());
  }

  static from(config: ServerConfig, options: McpServerOptions = {}): McpServer {
    return new McpServer(config, options);
  }

  get context(): McpContext {
    return this.getContext();
  }

  private getContext(): McpContext {
    if (this.#closed) throw new UserError('MCP server 已关闭', 'SERVER_CLOSED');
    if (!this.#context) this.#context = new McpContext(this.config, this.#log);
    return this.#context;
  }

  async connect(transport: ConnectTransport): Promise<void> {
    await this.server.connect(transport);
  }

  /** 直接调用工具处理器（测试或库调用）；与 MCP 协议路径共用同一 ToolHandler。 */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<CallToolResult> {
    if (this.#closed) return toolError(new UserError('MCP server 已关闭', 'SERVER_CLOSED'));
    const handler = this.#handlers.get(name);
    if (!handler) {
      return { isError: true, content: [{ type: 'text', text: `工具不存在：${name}` }] };
    }
    return handler.handle(args, this.getContext(), options);
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      await this.server.close().catch(() => undefined);
      if (this.#context) await this.#context.close();
    })();
    return this.#closePromise;
  }
}
