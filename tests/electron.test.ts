/** 桌面客户端发现与连接配置（纯逻辑，不启动 Electron）。 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildElectronLaunchArgs,
  devToolsActivePortPaths,
  electronExecutableCandidates,
  findFreePort,
  findLastSiyuanWorkspace,
  findRunningSiyuanProcess,
  readDevToolsActivePort,
  resolveElectronEndpoint,
  resolveElectronExecutable,
  verifyDevToolsActivePort,
} from '../src/config/electron.ts';

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('resolveElectronEndpoint', () => {
  it('未配置时走 DevToolsActivePort 自动发现，不预设固定端口', () => {
    expect(resolveElectronEndpoint({})).toEqual({ url: null, explicit: false });
  });

  it('配置端口时变成显式地址', () => {
    expect(resolveElectronEndpoint({ port: '9333' })).toEqual({
      url: 'http://127.0.0.1:9333',
      explicit: true,
    });
  });

  it('CDP URL 优先于端口，并去掉末尾斜杠', () => {
    expect(
      resolveElectronEndpoint({
        cdpUrl: 'http://localhost:9223/',
        port: '9333',
      })
    ).toEqual({ url: 'http://localhost:9223', explicit: true });
  });

  it('拒绝非法端口与不合法地址', () => {
    for (const port of ['0', '70000', 'abc']) {
      expect(errorCode(() => resolveElectronEndpoint({ port }))).toBe('ELECTRON_INVALID_ENDPOINT');
    }
    expect(errorCode(() => resolveElectronEndpoint({ cdpUrl: 'not a url' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => resolveElectronEndpoint({ cdpUrl: 'ftp://127.0.0.1:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => resolveElectronEndpoint({ cdpUrl: 'http://user:pass@127.0.0.1:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => resolveElectronEndpoint({ cdpUrl: 'http://192.168.1.5:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
    expect(errorCode(() => resolveElectronEndpoint({ cdpUrl: 'https://example.test:9222' }))).toBe('ELECTRON_INVALID_ENDPOINT');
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
      expect(findLastSiyuanWorkspace({ home, env: {}, tempRoot: join(home, 'temp-root') })).toBe(first);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('跳过临时目录下的测试工作空间，默认选择真实默认工作空间', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      const defaultWorkspace = join(home, 'default');
      const tempRoot = join(home, 'temp-root');
      const tempWorkspace = join(tempRoot, 'test-workspace');
      mkdirSync(defaultWorkspace);
      mkdirSync(tempWorkspace, { recursive: true });
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, 'workspace.json'),
        JSON.stringify([defaultWorkspace, tempWorkspace])
      );
      expect(findLastSiyuanWorkspace({ home, env: {}, tempRoot })).toBe(defaultWorkspace);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('没有 workspace.json 或文件损坏时返回 undefined', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      expect(findLastSiyuanWorkspace({ home, env: {}, tempRoot: join(home, 'temp-root') })).toBeUndefined();
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'workspace.json'), '{bad json');
      expect(findLastSiyuanWorkspace({ home, env: {}, tempRoot: join(home, 'temp-root') })).toBeUndefined();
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
      expect(
        buildElectronLaunchArgs({ env: {}, home, port: 9222, tempRoot: join(home, 'temp-root') })
      ).toEqual([`--workspace=${existing}`, '--port=9222']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('未指定 workspace 且 workspace.json 只有临时工作空间时省略 --workspace', () => {
    const home = mkdtempSync(join(tmpdir(), 'syd-home-'));
    try {
      const tempRoot = join(home, 'temp-root');
      const tempWorkspace = join(tempRoot, 'test-workspace');
      mkdirSync(tempWorkspace, { recursive: true });
      const configDir = join(home, '.config', 'siyuan');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'workspace.json'), JSON.stringify([tempWorkspace]));
      expect(buildElectronLaunchArgs({ env: {}, home, tempRoot })).toEqual([]);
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

describe('DevToolsActivePort 发现', () => {
  it('从 Windows APPDATA/SiYuan-Electron 读取随机调试端口与浏览器路径', () => {
    const base = mkdtempSync(join(tmpdir(), 'syd-devtools-port-'));
    try {
      const dir = join(base, 'SiYuan-Electron');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'DevToolsActivePort'), '51501\n/devtools/browser/abc\n');
      const info = readDevToolsActivePort({ platform: 'win32', env: { APPDATA: base }, home: base });
      expect(info).toEqual({
        port: 51501,
        browserPath: '/devtools/browser/abc',
        url: 'http://127.0.0.1:51501',
      });
      expect(
        readDevToolsActivePort({
          platform: 'win32',
          env: { APPDATA: join(base, 'missing') },
          home: base,
        })
      ).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('按 macOS 与 Linux 的 userData 约定生成候选路径', () => {
    expect(devToolsActivePortPaths({ platform: 'darwin', home: '/Users/a', env: {} })).toEqual([
      '/Users/a/Library/Application Support/SiYuan-Electron/DevToolsActivePort',
    ]);
    expect(devToolsActivePortPaths({ platform: 'linux', home: '/home/a', env: {} })).toEqual([
      '/home/a/.config/SiYuan-Electron/DevToolsActivePort',
    ]);
    expect(
      devToolsActivePortPaths({ platform: 'linux', home: '/home/a', env: { XDG_CONFIG_HOME: '/cfg' } })
    ).toEqual(['/cfg/SiYuan-Electron/DevToolsActivePort']);
  });

  it('文件内容不是合法端口或缺少浏览器路径时返回 null', () => {
    const base = mkdtempSync(join(tmpdir(), 'syd-devtools-badport-'));
    try {
      const dir = join(base, 'SiYuan-Electron');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'DevToolsActivePort');
      writeFileSync(file, 'not-a-port\n/devtools/browser/abc\n');
      expect(readDevToolsActivePort({ platform: 'win32', env: { APPDATA: base }, home: base })).toBeNull();
      writeFileSync(file, '51501\n');
      expect(readDevToolsActivePort({ platform: 'win32', env: { APPDATA: base }, home: base })).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('verifyDevToolsActivePort 通过 /json/version 校验端口与浏览器路径', async () => {
    const server = createServer((_request, response) => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/live` }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      expect(
        await verifyDevToolsActivePort({
          port,
          browserPath: '/devtools/browser/live',
          url: `http://127.0.0.1:${port}`,
        })
      ).toBe(true);
      expect(
        await verifyDevToolsActivePort({
          port,
          browserPath: '/devtools/browser/stale',
          url: `http://127.0.0.1:${port}`,
        })
      ).toBe(false);
      expect(
        await verifyDevToolsActivePort({
          port,
          browserPath: '',
          url: `http://127.0.0.1:${port}`,
        })
      ).toBe(false);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});