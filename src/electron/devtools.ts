/** Electron 默认 userData 目录下 DevToolsActivePort 的发现与 CDP 端点存活校验。 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { isLoopbackHost } from '../config/url.ts';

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
