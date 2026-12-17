/** 库入口：供集成方直接创建 MCP Server 或复用浏览器管理器。 */
export { BrowserManager } from './core/browser.ts';
export { createSiyuanMcpServer, startStdioServer, TOOL_NAMES } from './mcp/server.ts';