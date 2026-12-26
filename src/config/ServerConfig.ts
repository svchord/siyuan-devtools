/** 解析后的服务端配置：CLI > 配置文件 > 环境变量 > 默认值。 */
import { UserError } from '../utils/errors.ts';
import { isBrowserHeaded } from './browser.ts';
import { resolveElectronEndpoint, type ElectronEndpoint } from './electron.ts';
import type { CliArguments } from './mcp-options.ts';
import { parseDefaultTarget, type TargetKind } from './target.ts';
import { parsePort, validateUrl } from './url.ts';
import { parseViewport, type Viewport } from './viewport.ts';

export interface ServerConfigCreateOptions {
  cliArgs?: Partial<CliArguments>;
  fileArgs?: Partial<CliArguments>;
  env?: NodeJS.ProcessEnv;
  configPath?: string | null;
}

function trimToNull(value: string | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function parseTargetValue(raw: string): TargetKind {
  if (raw === 'electron' || raw === 'browser') return raw;
  throw new UserError(`目标只能是 electron 或 browser：${raw}`, 'INVALID_ARGUMENT');
}

export class ServerConfig {
  readonly target: TargetKind;
  readonly headless: boolean;
  readonly port: string;
  readonly url: string | null;
  readonly viewport: Viewport | null;
  readonly workspace: string | null;
  readonly sandboxOnly: boolean;
  readonly kernelPath: string | null;
  readonly electronEndpoint: ElectronEndpoint;
  readonly electronExecutablePath: string | null;
  readonly browserChannel: string;
  readonly allowInsecure: boolean;
  readonly allowUnrestrictedPaths: boolean;
  readonly filesystemRoot: string | null;
  readonly logFile: string | null;
  readonly configPath: string | null;

  private constructor(values: {
    target: TargetKind;
    headless: boolean;
    port: string;
    url: string | null;
    viewport: Viewport | null;
    workspace: string | null;
    sandboxOnly: boolean;
    kernelPath: string | null;
    electronEndpoint: ElectronEndpoint;
    electronExecutablePath: string | null;
    browserChannel: string;
    allowInsecure: boolean;
    allowUnrestrictedPaths: boolean;
    filesystemRoot: string | null;
    logFile: string | null;
    configPath: string | null;
  }) {
    this.target = values.target;
    this.headless = values.headless;
    this.port = values.port;
    this.url = values.url;
    this.viewport = values.viewport;
    this.workspace = values.workspace;
    this.sandboxOnly = values.sandboxOnly;
    this.kernelPath = values.kernelPath;
    this.electronEndpoint = values.electronEndpoint;
    this.electronExecutablePath = values.electronExecutablePath;
    this.browserChannel = values.browserChannel;
    this.allowInsecure = values.allowInsecure;
    this.allowUnrestrictedPaths = values.allowUnrestrictedPaths;
    this.filesystemRoot = values.filesystemRoot;
    this.logFile = values.logFile;
    this.configPath = values.configPath;
  }

  static create(input: ServerConfigCreateOptions = {}): ServerConfig {
    const cli = input.cliArgs ?? {};
    const file = input.fileArgs ?? {};
    const env = input.env ?? process.env;

    const pick = <K extends keyof CliArguments>(key: K): CliArguments[K] | undefined =>
      cli[key] !== undefined ? cli[key] : file[key];

    const rawTarget = pick('target');
    const target = rawTarget === undefined ? parseDefaultTarget(env) : parseTargetValue(rawTarget);

    const rawAllowInsecure = pick('allowInsecure');
    const allowInsecure = rawAllowInsecure ?? env.SIYUAN_DEVTOOLS_ALLOW_INSECURE === '1';
    const rawAllowUnrestrictedPaths = pick('allowUnrestrictedPaths');
    const allowUnrestrictedPaths =
      rawAllowUnrestrictedPaths ?? env.SIYUAN_DEVTOOLS_ALLOW_UNRESTRICTED_PATHS === '1';
    const filesystemRoot = trimToNull(pick('filesystemRoot') ?? env.SIYUAN_DEVTOOLS_FILESYSTEM_ROOT);

    const rawHeadless = pick('headless');
    const headless = rawHeadless ?? !isBrowserHeaded(env);

    const rawPort = pick('port');
    const envPort = env.SIYUAN_PORT?.trim();
    const portInput = rawPort !== undefined ? String(rawPort) : envPort;
    const port = parsePort(portInput);

    const rawUrl = trimToNull(pick('url'));
    const url = rawUrl === null ? null : validateUrl(rawUrl, { allowInsecure });

    const rawViewport = pick('viewport');
    const viewport = rawViewport === undefined ? null : parseViewport(rawViewport);

    const workspace = trimToNull(pick('workspace') ?? env.SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE);
    const electronExecutablePath = trimToNull(
      pick('electronPath') ?? env.SIYUAN_DEVTOOLS_ELECTRON_PATH
    );

    // 端点按最高优先级的那一层整体取值，避免 CLI --electron-port 被更低层 env CDP URL 覆盖。
    let endpointInput: { cdpUrl?: string | undefined; port?: string | number | undefined } = {};
    if (cli.electronCdpUrl !== undefined || cli.electronPort !== undefined) {
      endpointInput = { cdpUrl: cli.electronCdpUrl, port: cli.electronPort };
    } else if (file.electronCdpUrl !== undefined || file.electronPort !== undefined) {
      endpointInput = { cdpUrl: file.electronCdpUrl, port: file.electronPort };
    } else {
      endpointInput = {
        cdpUrl: env.SIYUAN_DEVTOOLS_ELECTRON_CDP_URL,
        port: env.SIYUAN_DEVTOOLS_ELECTRON_PORT,
      };
    }
    const electronEndpoint = resolveElectronEndpoint(endpointInput);

    const browserChannel =
      trimToNull(pick('browserChannel') ?? env.SIYUAN_DEVTOOLS_BROWSER_CHANNEL) ?? 'chrome';
    const logFile = trimToNull(pick('logFile') ?? env.SIYUAN_DEVTOOLS_LOG_FILE);
    const configPath = trimToNull(input.configPath ?? undefined);

    return new ServerConfig({
      target,
      headless,
      port,
      url,
      viewport,
      workspace,
      sandboxOnly: pick('sandboxOnly') ?? env.SIYUAN_DEVTOOLS_SANDBOX_ONLY === '1',
      kernelPath: trimToNull(pick('kernelPath') ?? env.SIYUAN_DEVTOOLS_KERNEL_PATH),
      electronEndpoint,
      electronExecutablePath,
      browserChannel,
      allowInsecure,
      allowUnrestrictedPaths,
      filesystemRoot,
      logFile,
      configPath,
    });
  }
}
