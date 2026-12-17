#!/usr/bin/env node
/**
 * 辅助 CLI：安装/校验 skill。浏览器工具全部通过 MCP server（siyuan-devtools-mcp）
 * 暴露，不再提供旧的 read/do/audit/shot 命令行。
 */
import { install } from './commands/install.ts';
import { renderError } from './core/errors.ts';

const argv = process.argv.slice(2);
try {
  if (argv[0] === 'install') {
    install(argv.slice(1));
  } else {
    console.error('用法：siyuan-devtools install --skills [--global] [--check]');
    console.error('MCP server 入口：siyuan-devtools-mcp');
    process.exitCode = 2;
  }
} catch (cause) {
  console.error(renderError(cause));
  process.exitCode = 2;
}