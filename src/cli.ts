/**
 * siyuan-devtools-cli（别名 sdc）：
 * - install：安装/校验 skill
 * - start / status / stop：管理后台 MCP daemon
 * - <tool>：直接调用任一 MCP 工具（自动启动默认 daemon）
 */
import process from 'node:process';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import yargs from 'yargs';
import { ALL_TOOLS } from './tools/tools.ts';
import { toolSchemaHash } from './tools/toolSchemaHash.ts';
import { ConfigParser } from './config/ConfigParser.ts';
import { mcpOptions } from './config/mcp-options.ts';
import {
  buildToolCliSpec,
  extractToolArgs,
  shieldToolLiteralArgs,
  type ToolCliSpec,
} from './config/tool-cli.ts';
import {
  handleResponse,
  restartDaemon,
  sendCommand,
  startDaemon,
  stopDaemon,
  stripTerminalEscapes,
  verifyDaemonSchema,
  verifyDaemonVersion,
} from './daemon/client.ts';
import type { DaemonStatusResult } from './daemon/types.ts';
import {
  SESSION_ID_ENV_VAR,
  assertValidSessionId,
  getDefaultSessionId,
  isDaemonRunning,
  parseDurationMs,
  serializeArgs,
} from './daemon/utils.ts';
import { install } from './skills/install.ts';
import { renderError } from './utils/errors.ts';
import { VERSION } from './version.ts';

const TOOL_SCHEMA_HASH = toolSchemaHash(ALL_TOOLS);

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv;
}

class CliExitError extends Error {
  constructor() {
    super('CLI exited with a non-zero status');
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function sessionIdOf(argv: Record<string, unknown>): string {
  const value = argv.sessionId;
  const sessionId = typeof value === 'string' ? value : '';
  assertValidSessionId(sessionId);
  return sessionId;
}

function outputFormatOf(argv: Record<string, unknown>): 'md' | 'json' {
  const value = argv.outputFormat ?? argv['output-format'];
  return value === 'json' ? 'json' : 'md';
}

export async function runCli(
  rawArgs: readonly string[],
  options: RunCliOptions = {}
): Promise<number> {
  const env = options.env ?? process.env;
  const defaultSessionId = getDefaultSessionId(env);
  const toolSpecs = new Map<string, ToolCliSpec>(
    ALL_TOOLS.map((tool) => [tool.name, buildToolCliSpec(tool)])
  );
  const shielded = shieldToolLiteralArgs(rawArgs, toolSpecs);

  let exitCode = 0;
  let handledFailError: unknown;

  const y = yargs(shielded.argv)
    .scriptName('siyuan-devtools-cli')
    .usage('siyuan-devtools-cli（别名 sdc）<command> [...args] --flags')
    .option('sessionId', {
      type: 'string',
      describe:
        '使用独立 daemon 会话（浏览器、页面都隔离）；只用十六进制字符和连字符，例如 UUID。不传则共享默认 daemon',
      default: defaultSessionId,
      defaultDescription: `$${SESSION_ID_ENV_VAR}`,
      coerce: (value: unknown) => {
        const sessionId = String(value);
        assertValidSessionId(sessionId);
        return sessionId;
      },
    })
    .demandCommand(1, '请指定命令；使用 --help 查看可用命令')
    .version(VERSION)
    .help()
    .wrap(120)
    .exitProcess(false)
    .showHelpOnFail(false, '使用 --help 查看可用命令')
    .strict()
    .fail((msg, err) => {
      handledFailError = err;
      if (msg) console.error('Error:', msg);
      else if (err) console.error(errorMessage(err));
      exitCode = 1;
      throw new CliExitError();
    });

  y.command(
    'install',
    '安装或校验内置 skill',
    (cmd) =>
      cmd
        .option('skills', { type: 'boolean', describe: '安装 skill（必须）' })
        .option('global', { type: 'boolean', describe: '安装到 ~/.agents/skills' })
        .option('check', { type: 'boolean', describe: '只校验已安装 skill 是否最新' })
        .strict(),
    async (argv) => {
      const flags: string[] = [];
      if (argv.skills === true) flags.push('--skills');
      if (argv.global === true) flags.push('--global');
      if (argv.check === true) flags.push('--check');
      try {
        install(flags);
      } catch (cause) {
        console.error(renderError(cause));
        exitCode = 2;
      }
    }
  );

  y.command(
    'start',
    '启动或重启后台 MCP daemon',
    (cmd) => cmd.options(mcpOptions).strict(),
    async (argv) => {
      try {
        const sessionId = sessionIdOf(argv as Record<string, unknown>);
        const args = serializeArgs(mcpOptions, argv as Record<string, unknown>);
        // 在启动 daemon 前校验配置文件与值，错误直接反馈给当前 CLI。
        new ConfigParser(VERSION, { argv: args, env, exitProcess: false }).parseConfig();
        await restartDaemon(args, sessionId);
        console.log(`siyuan-devtools daemon 已启动（session=${sessionId || 'default'}）`);
      } catch (cause) {
        console.error('Error:', errorMessage(cause));
        exitCode = 1;
      }
    }
  );

  y.command(
    'status',
    '查看后台 MCP daemon 是否运行',
    (cmd) => cmd.strict(),
    async (argv) => {
      try {
        const sessionId = sessionIdOf(argv as Record<string, unknown>);
        if (!isDaemonRunning(sessionId)) {
          console.log('siyuan-devtools daemon is not running.');
          return;
        }
        console.log('siyuan-devtools daemon is running.');
        const response = await sendCommand({ method: 'status' }, sessionId);
        if (!response.success || !response.result) {
          console.error('Error:', String(response.error ?? 'unknown error'));
          exitCode = 1;
          return;
        }
        const data = JSON.parse(response.result) as DaemonStatusResult;
        console.log(
          `pid=${data.pid} socket=${data.socketPath} start-date=${data.startDate} version=${data.version} schema=${data.toolSchemaHash}`
        );
        console.log(`args=${JSON.stringify(data.args)}`);
        if (data.version !== VERSION) {
          console.warn(
            `Warning: Daemon server version (${data.version}) does not match CLI version (${VERSION}). Run 'sdc start' to update and restart the daemon.`
          );
        }
      } catch (cause) {
        console.error('Error:', errorMessage(cause));
        exitCode = 1;
      }
    }
  );

  y.command(
    'stop',
    '停止后台 MCP daemon',
    (cmd) => cmd.strict(),
    async (argv) => {
      try {
        const sessionId = sessionIdOf(argv as Record<string, unknown>);
        if (!isDaemonRunning(sessionId)) return;
        await stopDaemon(sessionId);
        console.log('siyuan-devtools daemon stopped.');
      } catch (cause) {
        console.error('Error:', errorMessage(cause));
        exitCode = 1;
      }
    }
  );

  for (const tool of ALL_TOOLS) {
    const spec = toolSpecs.get(tool.name);
    if (!spec) continue;
    const summary = tool.description.split('\n')[0]?.trim() || tool.title;
    y.command(
      tool.name,
      summary,
      (cmd) =>
        cmd
          .options(spec.options)
          .option('output-format', {
            choices: ['md', 'json'] as const,
            default: 'md',
            describe: '工具结果输出格式：md 为文本/JSON 内容，json 为 JSON 字符串',
          })
          .option('rpc-timeout', {
            type: 'string',
            default: '180s',
            describe: '等待工具调用完成的超时（正整数后跟 s、m 或 h，例如 90s、5m、1h）',
          })
          .strict(),
      async (argv) => {
        try {
          const sessionId = sessionIdOf(argv as Record<string, unknown>);
          const rpcTimeout = parseDurationMs(
            'rpc-timeout',
            (argv as Record<string, unknown>).rpcTimeout
          );
          if (!isDaemonRunning(sessionId)) {
            await startDaemon([], sessionId);
          }
          const schemaMismatch = await verifyDaemonSchema(sessionId, TOOL_SCHEMA_HASH);
          if (schemaMismatch) {
            console.error('Error:', schemaMismatch);
            exitCode = 1;
            return;
          }
          const commandArgs = extractToolArgs(spec, argv as Record<string, unknown>, shielded.restore);
          const response = await sendCommand(
            { method: 'invoke_tool', tool: tool.name, args: commandArgs },
            sessionId,
            rpcTimeout
          );
          let toolFailed = false;
          if (response.success && response.result) {
            const toolResult = JSON.parse(response.result) as CallToolResult;
            toolFailed = toolResult.isError === true;
            const outputFormat = outputFormatOf(argv as Record<string, unknown>);
            console.log(stripTerminalEscapes(await handleResponse(toolResult, outputFormat)));
          } else {
            console.error('Error:', stripTerminalEscapes(String(response.error ?? 'unknown error')));
          }
          const warning = await verifyDaemonVersion(sessionId, VERSION);
          if (warning) console.warn(warning);
          if (!response.success || toolFailed) exitCode = 1;
        } catch (cause) {
          console.error('Error:', errorMessage(cause));
          exitCode = 1;
        }
      }
    );
  }

  try {
    await y.parseAsync();
  } catch (cause) {
    if (cause instanceof CliExitError) return exitCode;
    if (handledFailError !== undefined && cause === handledFailError) return 1;
    console.error('Error:', errorMessage(cause));
    return 1;
  }
  return exitCode;
}