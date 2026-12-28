/** 配置解析：命令行参数、JSON 配置文件与环境变量分层合并。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yargs, { type Argv } from 'yargs';
import { CLI_EXAMPLES, mcpOptions, type CliArguments } from './mcp-options.ts';
import { ServerConfig } from './ServerConfig.ts';
import { isRecord } from '../utils/util.ts';

export interface ConfigParserOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  exitProcess?: boolean;
}

function invalidConfig(message: string): Error {
  return new Error(`Invalid JSON config file: ${message}`);
}

function validateConfigFileObject(data: Record<string, unknown>): Partial<CliArguments> {
  for (const [key, value] of Object.entries(data)) {
    if (key === 'config' || !Object.hasOwn(mcpOptions, key)) throw invalidConfig(`Unknown option "${key}"`);
    if (value === undefined) continue;
    const option = mcpOptions[key]!;
    if (option.type === 'boolean' && typeof value !== 'boolean') {
      throw invalidConfig(`Option "${key}" must be a boolean`);
    }
    if (option.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw invalidConfig(`Option "${key}" must be a number`);
    }
    if (option.type !== 'boolean' && option.type !== 'number') {
      if (typeof value !== 'string') throw invalidConfig(`Option "${key}" must be a string`);
      if (option.choices && !(option.choices as readonly unknown[]).includes(value)) {
        throw invalidConfig(`Option "${key}" must be one of: ${option.choices.join(', ')}`);
      }
    }
  }
  return data as Partial<CliArguments>;
}

export class ConfigParser {
  private readonly argv: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly exitProcess: boolean;
  private readonly version: string;

  constructor(
    version: string,
    options: ConfigParserOptions = {}
  ) {
    this.version = version;
    this.argv = options.argv ?? process.argv.slice(2);
    this.env = options.env ?? process.env;
    this.exitProcess = options.exitProcess ?? true;
  }

  buildCliParser(): Argv {
    return yargs(this.argv)
      .scriptName('siyuan-devtools')
      .parserConfiguration({ 'strip-aliased': true, 'strip-dashed': true })
      .options(mcpOptions)
      .example(CLI_EXAMPLES)
      .showHelpOnFail(false, 'Specify --help for available options')
      .wrap(120)
      .help()
      .version(this.version)
      .exitProcess(this.exitProcess);
  }

  parseCliArgs(): Partial<CliArguments> {
    const parsed = this.buildCliParser().parseSync() as Record<string, unknown>;
    delete parsed._;
    delete parsed.$0;
    return parsed as Partial<CliArguments>;
  }

  parseConfigFile(configPath: string): Partial<CliArguments> {
    const fullPath = resolve(configPath);
    let content: string;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch (cause) {
      throw new Error(`无法读取配置文件 ${configPath}：${cause instanceof Error ? cause.message : String(cause)}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch (cause) {
      throw invalidConfig(cause instanceof Error ? cause.message : String(cause));
    }
    if (!isRecord(data)) {
      throw invalidConfig('Config must be a JSON object');
    }
    return validateConfigFileObject(data);
  }

  warnUnknownArgs(cliArgs: Partial<CliArguments>): void {
    const known = new Set(Object.keys(mcpOptions));
    const unknown = Object.keys(cliArgs).filter((key) => !known.has(key));
    if (unknown.length > 0) {
      console.error(`Unknown arguments: ${unknown.map((arg) => `--${arg}`).join(', ')}`);
    }
  }

  parseConfig(): ServerConfig {
    const cliArgs = this.parseCliArgs();
    const rawConfigPath = cliArgs.config ?? this.env.SIYUAN_DEVTOOLS_CONFIG;
    const configPath = typeof rawConfigPath === 'string' && rawConfigPath.trim() ? resolve(rawConfigPath.trim()) : null;
    const fileArgs = configPath ? this.parseConfigFile(configPath) : {};
    this.warnUnknownArgs(cliArgs);
    return ServerConfig.create({
      cliArgs,
      fileArgs,
      env: this.env,
      configPath,
    });
  }
}