/** 前端 URL：显式 url 优先，否则按端口（默认 6806）拼标准入口。 */
import { UserError } from '../utils/errors.ts';

export type Frontend = 'app' | 'desktop' | 'mobile';

/** 端口必须是 1–65535 的整数。 */
export function parsePort(raw: string | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return '6806';
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(`端口（SIYUAN_PORT / --port）必须是 1–65535 的整数：${text}`, 'INVALID_PORT');
  }
  return String(port);
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

export interface UrlOptions {
  allowInsecure?: boolean | undefined;
}

export interface FrontendUrlOptions extends UrlOptions {
  port?: string | number | undefined;
}

/**
 * 校验并归一化 URL：只允许 http/https；禁止内嵌凭据；HTTP 默认只允许 loopback。
 * 是否放行非 loopback HTTP 由上层配置（--allow-insecure / SIYUAN_DEVTOOLS_ALLOW_INSECURE=1）决定。
 */
export function validateUrl(raw: string, options: UrlOptions = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UserError(`URL 不合法：${raw}`, 'INVALID_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UserError(`只支持 http/https URL：${raw}`, 'INVALID_URL');
  }
  if (parsed.username || parsed.password) {
    throw new UserError('URL 不能包含用户名或密码', 'INVALID_URL');
  }
  const allowInsecure = options.allowInsecure === true;
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname) && !allowInsecure) {
    throw new UserError(
      `非 loopback 地址必须用 https：${raw}（确需明文 HTTP 时设 --allow-insecure 或 SIYUAN_DEVTOOLS_ALLOW_INSECURE=1）`,
      'INVALID_URL'
    );
  }
  return parsed.toString();
}

/** 标准入口 URL；显式 URL 优先，否则按指定 port（缺省 6806）拼。 */
export function frontendUrl(
  frontend: Frontend,
  explicitUrl: string | null = null,
  options: FrontendUrlOptions = {}
): string {
  if (explicitUrl) return validateUrl(explicitUrl, options);
  const rawPort = options.port === undefined ? undefined : String(options.port);
  return `http://127.0.0.1:${parsePort(rawPort)}/stage/build/${frontend}/`;
}

/** 校验前端名；拼错立刻报错。 */
export function parseFrontend(value: string | undefined, fallback: Frontend = 'desktop'): Frontend {
  if (value === undefined) return fallback;
  if (value !== 'app' && value !== 'desktop' && value !== 'mobile') {
    throw new UserError(`未知前端：${value}（可用：app / desktop / mobile）`, 'INVALID_FRONTEND');
  }
  return value;
}

/** 从思源前端 URL 识别前端类型；不是标准入口时返回 null。 */
export function detectFrontendFromUrl(raw: string): Frontend | null {
  try {
    const match = /\/stage\/build\/(app|desktop|mobile)\/(?:index\.html)?$/.exec(new URL(raw).pathname);
    return match ? (match[1] as Frontend) : null;
  } catch {
    return null;
  }
}

/** 判断 URL 是否为 SiYuan 标准前端入口（含桌面客户端的 app 前端）。 */
export function isSiyuanFrontendUrl(raw: string): boolean {
  return detectFrontendFromUrl(raw) !== null;
}

/** 判断 URL 是否为桌面客户端主窗口（/stage/build/app/）。 */
export function isSiyuanAppUrl(raw: string): boolean {
  try {
    const pathname = new URL(raw).pathname;
    return /\/stage\/build\/app\/(?:index\.html)?$/.test(pathname);
  } catch {
    return false;
  }
}

/** 由桌面客户端 app 入口推导同端口上的浏览器前端入口（思源内核同时提供 HTTP）。 */
export function frontendUrlFromAppUrl(frontend: Frontend, appUrl: string): string | null {
  if (!isSiyuanAppUrl(appUrl)) return null;
  try {
    const parsed = new URL(appUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `http://${parsed.host}/stage/build/${frontend}/`;
  } catch {
    return null;
  }
}

