#!/usr/bin/env node
/**
 * siyuan-devtools MCP server（stdio）。
 *
 * stdout 保留给 JSON-RPC，不能向 stdout 打印日志；诊断信息只能走 stderr。
 * `siyuan-devtools` bin 也指向本入口，因此 `npx -y siyuan-devtools` 可直接启动 MCP；
 * 兼容旧用法 `siyuan-devtools install --skills`（等同于 siyuan-devtools-cli install --skills）。
 */
import { runCli } from '../cli.ts';
import { ConfigParser } from '../config/ConfigParser.ts';
import { startStdioServer } from '../index.ts';
import { renderError } from '../utils/errors.ts';
import { VERSION } from '../version.ts';

const args = process.argv.slice(2);
if (args[0] === 'install') {
  runCli(args);
} else {
  try {
    const config = new ConfigParser(VERSION).parseConfig();
    await startStdioServer(config);
  } catch (cause) {
    console.error(cause instanceof Error ? renderError(cause) : String(cause));
    process.exitCode = 1;
  }
}