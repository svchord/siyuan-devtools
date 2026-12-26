/** 只接受指定内核直接返回的成功响应。HTTP 200 也可能是思源业务错误。 */
import path from 'node:path';
import type { Page } from 'playwright-core';
import { raceWithSignal } from './utils/raceWithSignal.ts';
import { isRecord } from './utils/util.ts';

export function sameWorkspace(a: string, b: string, platform = process.platform): boolean {
  const normalize = (dir: string) => platform === 'win32' ? path.win32.resolve(dir).toLowerCase() : path.resolve(dir);
  return normalize(a) === normalize(b);
}

const JSON_POST = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: '{}',
  redirect: 'error',
} as const;

async function request(origin: string, action: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(origin + '/api/system/' + action, { ...JSON_POST, signal });
  if (!response.ok) throw new Error(action + ' HTTP ' + response.status);
  return await response.json();
}

function result(body: unknown, action: string) {
  if (!isRecord(body) || body.code !== 0) {
    throw new Error(action + ' 失败：' + (isRecord(body) ? String(body.msg ?? body.code) : '响应无效'));
  }
  return body.data;
}

function workspaceDir(body: unknown): string {
  const data = result(body, 'getWorkspaceInfo');
  if (!isRecord(data) || typeof data.workspaceDir !== 'string' || !data.workspaceDir.trim()) {
    throw new Error('内核未返回 workspaceDir');
  }
  return data.workspaceDir;
}

export async function getWorkspaceDir(origin: string, signal: AbortSignal, fetchImpl = fetch): Promise<string> {
  return workspaceDir(await request(origin, 'getWorkspaceInfo', signal, fetchImpl));
}

/** 桌面端使用主窗口的同源会话，兼容已解锁的客户端与本机 HTTPS。 */
export async function getDesktopWorkspaceDir(origin: string, timeoutMs: number, page: Page): Promise<string> {
  const url = origin + '/api/system/getWorkspaceInfo';
  const pending = page.evaluate(async ({ url, init, timeoutMs }) => {
    const response = await fetch(url, { ...init, mode: 'same-origin', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error('getWorkspaceInfo HTTP ' + response.status);
    return await response.json();
  }, { url, init: JSON_POST, timeoutMs });
  // 弹窗可能阻塞渲染进程，Node 侧也要限制等待时间。
  return workspaceDir(await raceWithSignal(pending, AbortSignal.timeout(timeoutMs)));
}

export async function exitKernel(origin: string, signal: AbortSignal, fetchImpl = fetch): Promise<void> {
  result(await request(origin, 'exit', signal, fetchImpl), 'exit');
}
