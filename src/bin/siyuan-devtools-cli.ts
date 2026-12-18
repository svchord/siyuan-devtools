#!/usr/bin/env node
/**
 * siyuan-devtools-cli（别名 sdc）：管理 daemon、安装/校验 skill，
 * 以及直接调用页面调试工具。stdio MCP 入口由 siyuan-devtools 提供。
 */
import { runCli } from '../cli.ts';

process.exitCode = await runCli(process.argv.slice(2));