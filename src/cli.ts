/** siyuan-devtools-cli：安装/校验 skill 的 CLI 实现。 */
import { install } from './skills/install.ts';
import { renderError } from './utils/errors.ts';

export function runCli(argv: string[]): void {
  try {
    if (argv[0] === 'install') {
      install(argv.slice(1));
    } else {
      console.error('用法：siyuan-devtools-cli install --skills [--global] [--check]');
      console.error('MCP server 入口：siyuan-devtools-mcp（或 siyuan-devtools）');
      process.exitCode = 2;
    }
  } catch (cause) {
    console.error(renderError(cause));
    process.exitCode = 2;
  }
}