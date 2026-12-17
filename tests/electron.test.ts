/** 桌面客户端发现与连接配置（纯逻辑，不启动 Electron）。 */
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTempWorkspace,
  electronEndpointFromEnv,
  electronExecutableCandidates,
  findFreePort,
  findRunningSiyuanProcess,
  resolveElectronExecutable,
} from '../src/config/electron.ts';

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('electronEndpointFromEnv', () => {
  it('未配置时探测默认 127.0.0.1:9222，且非显式', () => {
    expect(electronEndpointFromEnv({})).toEqual({ url: 'http://127.0.0.1:9222', explicit: false });
  });

  it('配置端口时变成显式地址', () => {
    expect(electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_PORT: '9333' })).toEqual({
      url: 'http://127.0.0.1:9333',
      explicit: true,
    });
  });

  it('CDP URL 优先于端口，并去掉末尾斜杠', () => {
    expect(
      electronEndpointFromEnv({
        SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'http://localhost:9223/',
        SIYUAN_DEVTOOLS_ELECTRON_PORT: '9333',
      })
    ).toEqual({ url: 'http://localhost:9223', explicit: true });
  });

  it('拒绝非法端口与不合法地址', () => {
    for (const port of ['0', '70000', 'abc']) {
      expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_PORT: port }))).toBe('ELECTRON_INVALID_ENDPOINT');
    }
    expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'not a url' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'ftp://127.0.0.1:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'http://user:pass@127.0.0.1:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'http://192.168.1.5:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => electronEndpointFromEnv({ SIYUAN_DEVTOOLS_ELECTRON_CDP_URL: 'https://example.test:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
  });
});

describe('electronExecutableCandidates / resolveElectronExecutable', () => {
  it('Windows 候选包含显式路径、LOCALAPPDATA 安装目录与 PATH', () => {
    const candidates = electronExecutableCandidates('win32', {
      SIYUAN_DEVTOOLS_ELECTRON_PATH: 'D:\\Apps\\SiYuan.exe',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      PATH: 'C:\\Tools;D:\\Tools',
    });
    expect(candidates[0]).toBe('D:\\Apps\\SiYuan.exe');
    expect(candidates).toContain(win32.join('C:\\Users\\me\\AppData\\Local', 'Programs', 'SiYuan', 'SiYuan.exe'));
    expect(candidates).toContain(win32.join('C:\\Tools', 'SiYuan.exe'));
    expect(candidates).toContain(win32.join('D:\\Tools', 'SiYuan.exe'));
  });

  it('Linux 候选按 POSIX 分隔符解析 PATH', () => {
    const candidates = electronExecutableCandidates('linux', {
      HOME: '/home/me',
      PATH: '/usr/local/bin:/opt/tools',
    });
    expect(candidates).toContain(posix.join('/home/me', 'Applications', 'SiYuan', 'siyuan'));
    expect(candidates).toContain('/usr/local/bin/siyuan');
    expect(candidates).toContain('/opt/tools/siyuan');
  });

  it('显式路径存在时优先返回显式路径', () => {
    const found = resolveElectronExecutable({
      env: { SIYUAN_DEVTOOLS_ELECTRON_PATH: 'D:\\Apps\\SiYuan.exe', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
      platform: 'win32',
      exists: (path) => path === 'D:\\Apps\\SiYuan.exe',
    });
    expect(found).toBe('D:\\Apps\\SiYuan.exe');
  });

  it('显式路径不存在时报 ELECTRON_NOT_FOUND', () => {
    expect(
      errorCode(() =>
        resolveElectronExecutable({
          env: { SIYUAN_DEVTOOLS_ELECTRON_PATH: 'D:\\Missing\\SiYuan.exe' },
          platform: 'win32',
          exists: () => false,
        })
      )
    ).toBe('ELECTRON_NOT_FOUND');
  });

  it('没有任何候选时报 ELECTRON_NOT_FOUND', () => {
    expect(
      errorCode(() =>
        resolveElectronExecutable({
          env: { PATH: '' },
          platform: 'linux',
          exists: () => false,
        })
      )
    ).toBe('ELECTRON_NOT_FOUND');
  });
});

describe('foundation helpers', () => {
  it('createTempWorkspace 创建独立目录', () => {
    const dir = createTempWorkspace(tmpdir());
    try {
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('findFreePort 返回合法端口', async () => {
    const port = await findFreePort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });

  it('findRunningSiyuanProcess 返回布尔值', () => {
    expect(typeof findRunningSiyuanProcess()).toBe('boolean');
  });
});