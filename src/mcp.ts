#!/usr/bin/env node
/**
 * siyuan-devtools MCP server（stdio）。
 *
 * stdout 保留给 JSON-RPC，不能向 stdout 打印日志；诊断信息只能走 stderr。
 */
import { startStdioServer } from './mcp/server.ts';

startStdioServer().catch((cause: unknown) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});