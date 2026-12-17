/** 桌面客户端发现与连接配置（纯逻辑，不启动 Electron）。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildElectronLaunchArgs,
  electronEndpointFromEnv,
  electronExecutableCandidates,
  findFreePort,
  findLastSiyuanWorkspace,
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

describe('findLastSiyuanWorkspace', () => {
  it('返回 workspace.json 中最后一个仍存在的目录，跳过已删除条目', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      const first = join(home, 'first');
      const missing = join(home, 'missing');
      mkdirSync(first);
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'workspace.json'), JSON.stringify([first, missing]));
      expect(findLastSiyuanWorkspace({ home, env: {} })).toBe(first);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('没有 workspace.json 或文件损坏时返回 undefined', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      expect(findLastSiyuanWorkspace({ home, env: {} })).toBeUndefined();
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'workspace.json'), '{bad json');
      expect(findLastSiyuanWorkspace({ home, env: {} })).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('buildElectronLaunchArgs', () => {
  it('未指定 workspace 且没有已记录工作空间时省略 --workspace', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      expect(buildElectronLaunchArgs({ env: {}, home, port: 12345 })).toEqual(['--port=12345']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('未指定 workspace 时复用 workspace.json 中最后存在的思源工作空间', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      const existing = join(home, 'siyuan');
      const missing = join(home, 'missing-temp-workspace');
      mkdirSync(existing);
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'workspace.json'), JSON.stringify([existing, missing]));
      expect(buildElectronLaunchArgs({ env: {}, home, port: 9222 })).toEqual([
        `--workspace=${existing}`,
        '--port=9222',
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('显式 workspace 优先于环境变量和已记录工作空间，并创建目标目录', () => {
    const base = mkdtempSync(join(tmpdir(), 'syd-electron-workspace-'));
    try {
      const explicit = join(base, 'explicit');
      const fromEnv = join(base, 'env');
      const home = join(base, 'home');
      const recorded = join(base, 'recorded');
      mkdirSync(recorded);
      mkdirSync(join(home, '.config', 'siyuan'), { recursive: true });
      writeFileSync(join(home, '.config', 'siyuan', 'workspace.json'), JSON.stringify([recorded]));
      const args = buildElectronLaunchArgs({
        workspace: explicit,
        env: { SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE: fromEnv },
        home,
        port: 9222,
      });
      expect(args).toEqual([`--workspace=${explicit}`, '--port=9222']);
      expect(existsSync(explicit)).toBe(true);
      expect(existsSync(fromEnv)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('未传 workspace 参数时使用 SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE', () => {
    const base = mkdtempSync(join(tmpdir(), 'syd-electron-workspace-'));
    try {
      const fromEnv = join(base, 'env');
      const args = buildElectronLaunchArgs({
        env: { SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE: fromEnv },
      });
      expect(args).toEqual([`--workspace=${fromEnv}`]);
      expect(existsSync(fromEnv)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('foundation helpers', () => {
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