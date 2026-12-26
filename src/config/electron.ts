/** 桌面客户端发现、连接配置与进程检查。 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { EnvironmentError } from '../utils/errors.ts';

export interface ElectronEndpoint {
  /** 显式 CDP 地址；null 表示默认流程：从 Electron 的 DevToolsActivePort 读取端口。 */
  url: string | null;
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

/** 解析桌面端 CDP 端点：显式 CDP URL 优先，其次端口；未配置时走 DevToolsActivePort 自动发现。 */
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
  return { url: null, explicit: false };
}

export interface DevToolsActivePortOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

export interface DevToolsActivePortInfo {
  port: number;
  browserPath: string;
  url: string;
}

/** Electron 默认 userData 目录下的 DevToolsActivePort 文件候选（SiYuan 桌面端的 app name 为 SiYuan-Electron）。 */
export function devToolsActivePortPaths(options: DevToolsActivePortOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  if (platform === 'win32') {
    // 这里的结果要直接交给本地 fs 读取，用运行时 path.join 解析：
    // Windows 上仍是 win32 分隔符，POSIX 上模拟 win32 时也能读到真实临时目录（不能拼出反斜杠路径）。
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
    return [join(appData, 'SiYuan-Electron', 'DevToolsActivePort')];
  }
  if (platform === 'darwin') {
    return [posix.join(home, 'Library', 'Application Support', 'SiYuan-Electron', 'DevToolsActivePort')];
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || posix.join(home, '.config');
  return [posix.join(configHome, 'SiYuan-Electron', 'DevToolsActivePort')];
}

/**
 * 读取 DevToolsActivePort：第一行是远程调试端口，第二行是浏览器 WebSocket 路径。
 * Electron 以 `--remote-debugging-port=0` 启动时会把系统分配的实际端口写入该文件。
 */
export function readDevToolsActivePort(
  options: DevToolsActivePortOptions = {}
): DevToolsActivePortInfo | null {
  for (const file of devToolsActivePortPaths(options)) {
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      const port = Number(lines[0]?.replace(/^\uFEFF/, '').trim() ?? '');
      const browserPath = lines[1]?.trim() ?? '';
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !browserPath) continue;
      return {
        port,
        browserPath,
        url: `http://127.0.0.1:${port}`,
      };
    } catch {
      // 文件缺失或不可读时继续尝试下一个候选
    }
  }
  return null;
}

/** 校验 DevToolsActivePort 对应的 CDP 端点仍存活且确实是同一个浏览器实例（避免读到上次运行留下的旧文件）。 */
export async function verifyDevToolsActivePort(
  info: DevToolsActivePortInfo,
  timeoutMs = 1_500
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${info.url}/json/version`, { signal: controller.signal });
    if (!response.ok) return false;
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof body.webSocketDebuggerUrl !== 'string' || !info.browserPath) return false;
    const parsed = new URL(body.webSocketDebuggerUrl);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
    if (!isLoopbackHost(parsed.hostname)) return false;
    if (Number(parsed.port) !== info.port) return false;
    return parsed.pathname === info.browserPath;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 按优先级排列的桌面端可执行文件候选路径。 */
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

/** 查找可启动的桌面端可执行文件；显式路径无效时明确报错。 */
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
  tempRoot?: string;
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * 读取 SiYuan 在 `~/.config/siyuan/workspace.json` 中记录的最后存在的默认工作空间。
 * 已删除/不可访问的条目以及系统临时目录下的测试工作空间会被跳过。
 */
export function findLastSiyuanWorkspace(options: DefaultWorkspaceOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const home = options.home?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  if (!home) return undefined;
  const workspaceFile = resolve(home, '.config', 'siyuan', 'workspace.json');
  const tempRoot = options.tempRoot?.trim() || tmpdir();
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
    const candidate = resolve(value);
    if (isWithinDirectory(candidate, tempRoot)) continue;
    try {
      if (statSync(candidate).isDirectory()) return candidate;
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
  tempRoot?: string;
}

/**
 * 构造 Electron 启动参数。未显式指定工作空间或环境变量时，
 * 复用思源上次记录且仍存在的工作空间，保留主题与个人插件配置。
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
      ...(options.tempRoot === undefined ? {} : { tempRoot: options.tempRoot }),
    });
    if (lastWorkspace) args.push(`--workspace=${lastWorkspace}`);
  }
  if (options.port) args.push(`--port=${options.port}`);
  return args;
}

export interface SiyuanKernelPaths {
  kernelPath: string;
  resourcesDir: string;
}

/** 从桌面端可执行文件位置或显式 kernelPath 解析独立内核二进制与 resources 目录（含 appearance/langs）。 */
export function resolveSiyuanKernelPaths(options: {
  kernelPath?: string | undefined;
  electronPath?: string | undefined;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
} = {}): SiyuanKernelPaths {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const explicitKernel = options.kernelPath?.trim();
  const kernelExeNames = platform === 'win32' ? ['SiYuan-Kernel.exe'] : ['SiYuan-Kernel', 'siyuan'];

  if (explicitKernel) {
    const kernelPath = resolve(explicitKernel);
    if (!exists(kernelPath)) {
      throw new EnvironmentError(`思源内核可执行文件不存在：${kernelPath}`, 'KERNEL_NOT_FOUND');
    }
    const exeDir = dirname(kernelPath);
    const resourcesDir = basename(exeDir) === 'kernel' ? dirname(exeDir) : exeDir;
    return { kernelPath, resourcesDir };
  }

  const executablePath = resolveElectronExecutable({
    ...(options.electronPath ? { executablePath: options.electronPath } : {}),
  });
  const exeDir = dirname(executablePath);
  const resourcesCandidates = platform === 'darwin'
    ? [join(dirname(exeDir), 'Resources'), join(exeDir, 'resources')]
    : [join(exeDir, 'resources'), exeDir];
  for (const resourcesDir of resourcesCandidates) {
    for (const exeName of kernelExeNames) {
      const candidate = join(resourcesDir, 'kernel', exeName);
      if (exists(candidate) && exists(join(resourcesDir, 'appearance', 'langs'))) {
        return { kernelPath: candidate, resourcesDir };
      }
    }
  }
  throw new EnvironmentError(
    `无法从桌面客户端安装目录定位 SiYuan 内核（已检查 ${executablePath} 旁的 resources/kernel）：请通过 --kernel-path 参数显式指定 SiYuan-Kernel 可执行文件路径`,
    'KERNEL_NOT_FOUND'
  );
}

/** 为思源内核分配一个未占用的本地端口。 */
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

/** 尽力检查是否有思源桌面端进程在运行。 */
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
