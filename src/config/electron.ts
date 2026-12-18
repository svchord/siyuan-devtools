/** Desktop client (Electron) discovery, connection config, and process checks. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, posix, resolve, win32 } from 'node:path';
import { EnvironmentError } from '../utils/errors.ts';

export interface ElectronEndpoint {
  url: string;
  explicit: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function validateElectronEndpoint(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EnvironmentError(`桌面客户端调试地址不合法：${raw}`, 'ELECTRON_INVALID_ENDPOINT');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EnvironmentError(`桌面客户端调试地址只支持 http/https：${raw}`, 'ELECTRON_INVALID_ENDPOINT');
  }
  if (parsed.username || parsed.password) {
    throw new EnvironmentError('桌面客户端调试地址不能包含用户名或密码', 'ELECTRON_INVALID_ENDPOINT');
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new EnvironmentError(`桌面客户端调试地址必须是 loopback：${raw}`, 'ELECTRON_INVALID_ENDPOINT');
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

export interface ElectronEndpointInput {
  cdpUrl?: string | undefined;
  port?: string | number | undefined;
}

/** Resolve a desktop CDP endpoint from explicit CDP URL / port / default probe. */
export function resolveElectronEndpoint(input: ElectronEndpointInput = {}): ElectronEndpoint {
  const explicitUrl = input.cdpUrl?.trim();
  if (explicitUrl) return { url: validateElectronEndpoint(explicitUrl), explicit: true };
  const portText = input.port === undefined ? '' : String(input.port).trim();
  if (portText) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new EnvironmentError(
        `桌面客户端调试端口（--electron-port / SIYUAN_DEVTOOLS_ELECTRON_PORT）必须是 1–65535 的整数：${portText}`,
        'ELECTRON_INVALID_ENDPOINT'
      );
    }
    return { url: `http://127.0.0.1:${port}`, explicit: true };
  }
  return { url: 'http://127.0.0.1:9222', explicit: false };
}

/** Resolve the Electron CDP endpoint: explicit env first, otherwise probe localhost:9222. */
export function electronEndpointFromEnv(env: NodeJS.ProcessEnv = process.env): ElectronEndpoint {
  return resolveElectronEndpoint({
    cdpUrl: env.SIYUAN_DEVTOOLS_ELECTRON_CDP_URL,
    port: env.SIYUAN_DEVTOOLS_ELECTRON_PORT,
  });
}

/** Candidate desktop executable paths in priority order. */
export function electronExecutableCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  explicitPath?: string | undefined
): string[] {
  const explicit = explicitPath?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_PATH?.trim();
  // 候选路径必须按目标平台解析：测试会在 Linux/Windows 上模拟 win32 环境。
  const targetPath = platform === 'win32' ? win32 : posix;
  const list: string[] = [];
  if (explicit) list.push(explicit);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim();
    const programFilesX86 = env['ProgramFiles(x86)']?.trim() || env['PROGRAMFILES(X86)']?.trim();
    if (localAppData) list.push(targetPath.join(localAppData, 'Programs', 'SiYuan', 'SiYuan.exe'));
    if (programFiles) list.push(targetPath.join(programFiles, 'SiYuan', 'SiYuan.exe'));
    if (programFilesX86) list.push(targetPath.join(programFilesX86, 'SiYuan', 'SiYuan.exe'));
  } else if (platform === 'darwin') {
    const home = env.HOME?.trim() || homedir();
    list.push('/Applications/SiYuan.app/Contents/MacOS/SiYuan');
    list.push(targetPath.join(home, 'Applications', 'SiYuan.app', 'Contents', 'MacOS', 'SiYuan'));
  } else {
    const home = env.HOME?.trim() || homedir();
    list.push('/opt/SiYuan/siyuan', '/opt/SiYuan/SiYuan', '/usr/bin/siyuan', '/usr/local/bin/siyuan');
    list.push(targetPath.join(home, 'Applications', 'SiYuan', 'siyuan'));
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of pathValue.split(targetPath.delimiter).filter(Boolean)) {
    list.push(targetPath.join(dir, platform === 'win32' ? 'SiYuan.exe' : 'siyuan'));
  }
  return [...new Set(list)];
}

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  executablePath?: string | undefined;
}

/** Find a launchable desktop executable; fail loudly if an explicit path is invalid. */
export function resolveElectronExecutable(options: ResolveExecutableOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const explicit = options.executablePath?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_PATH?.trim();
  const candidates = electronExecutableCandidates(platform, env, options.executablePath);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  if (explicit) {
    throw new EnvironmentError(`桌面客户端可执行文件不存在：${explicit}（--electron-path / SIYUAN_DEVTOOLS_ELECTRON_PATH）`, 'ELECTRON_NOT_FOUND');
  }
  throw new EnvironmentError(
    `找不到 SiYuan 桌面客户端可执行文件；请安装桌面端，或设置 --electron-path / SIYUAN_DEVTOOLS_ELECTRON_PATH`,
    'ELECTRON_NOT_FOUND'
  );
}

export interface DefaultWorkspaceOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Find the most recent existing workspace recorded by SiYuan in `~/.config/siyuan/workspace.json`.
 * Missing entries (such as deleted temporary workspaces) are skipped.
 */
export function findLastSiyuanWorkspace(options: DefaultWorkspaceOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const home = options.home?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  if (!home) return undefined;
  const workspaceFile = resolve(home, '.config', 'siyuan', 'workspace.json');
  let values: unknown;
  try {
    values = JSON.parse(readFileSync(workspaceFile, 'utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(values)) return undefined;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value: unknown = values[index];
    if (typeof value !== 'string' || !isAbsolute(value)) continue;
    try {
      if (statSync(value).isDirectory()) return resolve(value);
    } catch {
      // skip missing/inaccessible workspace entries
    }
  }
  return undefined;
}

export interface ElectronLaunchArgsOptions {
  workspace?: string | undefined;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  port?: number;
  home?: string;
}

/**
 * Build Electron launch arguments. Without an explicit workspace/env override,
 * reuse the last existing workspace recorded by SiYuan so themes and plugins stay intact.
 */
export function buildElectronLaunchArgs(options: ElectronLaunchArgsOptions = {}): string[] {
  const env = options.env ?? process.env;
  const configuredWorkspace = options.workspace?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE?.trim();
  const args: string[] = [];
  if (configuredWorkspace) {
    const workspaceDir = resolve(options.cwd ?? process.cwd(), configuredWorkspace);
    mkdirSync(workspaceDir, { recursive: true });
    args.push(`--workspace=${workspaceDir}`);
  } else {
    const lastWorkspace = findLastSiyuanWorkspace({
      env,
      ...(options.home === undefined ? {} : { home: options.home }),
    });
    if (lastWorkspace) args.push(`--workspace=${lastWorkspace}`);
  }
  if (options.port) args.push(`--port=${options.port}`);
  return args;
}

/** Pick an unused local port for the SiYuan kernel. */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (!port) reject(new Error('无法分配本地端口'));
        else resolve(port);
      });
    });
  });
}

/** Best-effort check whether a SiYuan desktop process is already running. */
export function findRunningSiyuanProcess(platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === 'win32') {
      const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq SiYuan.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return /"SiYuan\.exe"/i.test(output);
    }
    for (const name of ['siyuan', 'SiYuan']) {
      try {
        execFileSync('pgrep', ['-x', name], { stdio: 'ignore', timeout: 1500 });
        return true;
      } catch {
        // try next name
      }
    }
  } catch {
    // process detection is best-effort
  }
  return false;
}