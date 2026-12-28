/** 桌面客户端显式调试端点配置（纯校验与类型，不含进程/文件系统探测实现）。 */
import { EnvironmentError } from '../utils/errors.ts';
import { isLoopbackHost } from './url.ts';

export interface ElectronEndpoint {
  /** 显式 CDP 地址；null 表示默认流程：从 Electron 的 DevToolsActivePort 读取端口。 */
  url: string | null;
  explicit: boolean;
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
  // CDP 只认标准 loopback（localhost/127.0.0.1/::1），不放宽到 *.localhost。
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
