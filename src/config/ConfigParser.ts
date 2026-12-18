/** 配置解析：命令行参数、JSON 配置文件与环境变量分层合并。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yargs, { type Argv, type Options } from 'yargs';
import { CLI_EXAMPLES, mcpOptions, withoutDefaults, type CliArguments } from './mcp-options.ts';
import { ServerConfig } from './ServerConfig.ts';

export interface ConfigParserOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  exitProcess?: boolean;
}

const BOOLEAN_KEYS = new Set<string>(['headless', 'allowInsecure']);
const NUMBER_KEYS = new Set<string>(['port', 'electronPort']);
const STRING_KEYS = new Set<string>([
  'target',
  'url',
  'viewport',
  'workspace',
  'electronPath',
  'electronCdpUrl',
  'browserChannel',
  'logFile',
  'config',
]);

function invalidConfig(message: string): Error {
  return new Error(`Invalid JSON config file: ${message}`);
}

function validateConfigFileObject(data: Record<string, unknown>): Partial<CliArguments> {
  const allowed = new Set(Object.keys(mcpOptions).filter((key) => key !== 'config'));
  for (const [key, value] of Object.entries(data)) {
    if (!allowed.has(key)) throw invalidConfig(`Unknown option "${key}"`);
    if (value === undefined) continue;
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== 'boolean') throw invalidConfig(`Option "${key}" must be a boolean`);
      continue;
    }
    if (NUMBER_KEYS.has(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalidConfig(`Option "${key}" must be a number`);
      }
      continue;
    }
    if (STRING_KEYS.has(key)) {
      if (typeof value !== 'string') throw invalidConfig(`Option "${key}" must be a string`);
      if (key === 'target' && value !== 'electron' && value !== 'browser') {
        throw invalidConfig('Option "target" must be "electron" or "browser"');
      }
      continue;
    }
    throw invalidConfig(`Unknown option "${key}"`);
  }
  return data as Partial<CliArguments>;
}

export class ConfigParser {
  private readonly argv: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly exitProcess: boolean;

  constructor(
    private readonly version: string,
    options: ConfigParserOptions = {}
  ) {
    this.argv = options.argv ?? process.argv.slice(2);
    this.env = options.env ?? process.env;
    this.exitProcess = options.exitProcess ?? true;
  }

  buildCliParser(options: Record<string, Options> = mcpOptions): Argv {
    return yargs(this.argv)
      .scriptName('siyuan-devtools-mcp')
      .parserConfiguration({ 'strip-aliased': true, 'strip-dashed': true })
      .options(options)
      .example(CLI_EXAMPLES)
      .showHelpOnFail(false, 'Specify --help for available options')
      .wrap(120)
      .help()
      .version(this.version)
      .exitProcess(this.exitProcess);
  }

  parseCliArgs(): Partial<CliArguments> {
    const parsed = this.buildCliParser(withoutDefaults(mcpOptions)).parseSync() as Record<string, unknown>;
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
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw invalidConfig('Config must be a JSON object');
    }
    return validateConfigFileObject(data as Record<string, unknown>);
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