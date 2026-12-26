import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { exitKernel, getDesktopWorkspaceDir, getWorkspaceDir, sameWorkspace } from '../src/kernel.ts';

describe('内核协议', () => {
  it('HTTP 与业务错误分别拒绝，不跟随重定向，不将空工作空间视为已核实', async () => {
    const origin = 'http://127.0.0.1:18012';
    const signal = AbortSignal.timeout(1000);
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ code: -1, msg: 'exit refused' }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { workspaceDir: ' ' } }));
    await expect(exitKernel(origin, signal, request)).rejects.toThrow('HTTP 503');
    await expect(exitKernel(origin, signal, request)).rejects.toThrow('exit refused');
    await expect(getWorkspaceDir(origin, signal, request)).rejects.toThrow('workspaceDir');
    expect(request).toHaveBeenCalledWith(origin + '/api/system/exit', expect.objectContaining({
      method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' }, signal, redirect: 'error',
    }));
  });

  it('桌面 HTTPS 从现有主窗口同源查询一次，拒绝重定向，不改变 TLS 配置', async () => {
    const evaluate = vi.fn(async (fn, args) => fn(args));
    const page = { evaluate } as unknown as Page;
    const request = vi.fn().mockResolvedValue(Response.json({ code: 0, data: { workspaceDir: '/app/ws' } }));
    vi.stubGlobal('fetch', request);
    try {
      const origin = 'https://127.0.0.1:16472';
      expect(await getDesktopWorkspaceDir(origin, 500, page)).toBe('/app/ws');
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(origin + '/api/system/getWorkspaceInfo', expect.objectContaining({
        method: 'POST', redirect: 'error', mode: 'same-origin', body: '{}',
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('按平台比较工作空间路径', () => {
    expect(sameWorkspace('D:/Siyuan/Ws', 'd:\\siyuan\\ws\\', 'win32')).toBe(true);
    expect(sameWorkspace('/tmp/Ws', '/tmp/ws', 'linux')).toBe(false);
  });
});
