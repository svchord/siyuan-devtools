#!/usr/bin/env node
/**
 * siyuan-devtools-cli（别名 sdc）：安装/校验 skill。页面调试工具通过 MCP server
 * （siyuan-devtools）暴露。
 */
import { runCli } from '../cli.ts';

runCli(process.argv.slice(2));