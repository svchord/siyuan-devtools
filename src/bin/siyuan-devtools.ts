#!/usr/bin/env node
/**
 * siyuan-devtools CLI：安装/校验 skill。页面调试工具通过 MCP server
 * （siyuan-devtools-mcp）暴露。
 */
import { install } from '../skills/install.ts';
import { renderError } from '../utils/errors.ts';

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