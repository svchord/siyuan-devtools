#!/usr/bin/env node
/**
 * siyuan-devtools MCP server（stdio）。
 *
 * stdout 保留给 JSON-RPC，不能向 stdout 打印日志；诊断信息只能走 stderr。
 */
import { ConfigParser } from '../config/ConfigParser.ts';
import { startStdioServer } from '../index.ts';
import { renderError } from '../utils/errors.ts';
import { VERSION } from '../version.ts';

try {
  const config = new ConfigParser(VERSION).parseConfig();
  await startStdioServer(config);
} catch (cause) {
  console.error(cause instanceof Error ? renderError(cause) : String(cause));
  process.exitCode = 1;
}