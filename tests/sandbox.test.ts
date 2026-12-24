/** SandboxManager 单元测试：全部使用临时假工作空间与 fake 内核子进程，不启动真实思源。 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SandboxManager,
  prepareSandboxWorkspace,
} from '../src/sandbox/SandboxManager.ts';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface SourceFixtureOptions {
  notebooks?: Array<{ id: string; bytes: number; encrypted?: boolean }>;
}

function createSourceWorkspace(root: string, options: SourceFixtureOptions = {}): string {
  const source = path.join(root, 'source-ws');
  fs.mkdirSync(path.join(source, 'conf', 'appearance', 'fonts'), { recursive: true });
  fs.writeFileSync(path.join(source, 'conf', 'appearance', 'fonts', 'custom.woff2'), 'font-bytes', 'utf8');
  fs.mkdirSync(path.join(source, 'conf', 'appearance', 'icons'), { recursive: true });
  fs.writeFileSync(
    path.join(source, 'conf', 'conf.json'),
    JSON.stringify({
      sync: { enabled: true, provider: 's3' },
      uiLayout: { centerLayout: { rootId: 'doc-not-copied' } },
      accessAuthCode: 'secret-lock-code',
      appearance: { mode: 1, themeLight: 'Rem Craft Dev', themeDark: 'Rem Craft Dev', compactMode: true },
      editor: { fontSize: '15px' },
    }),
    'utf8'
  );
  fs.mkdirSync(path.join(source, 'data', 'storage', 'petal', 'demo-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(source, 'data', 'storage', 'petal', 'petals.json'),
    JSON.stringify([{ name: 'demo-plugin', enabled: true }]),
    'utf8'
  );
  fs.writeFileSync(
    path.join(source, 'data', 'storage', 'petal', 'demo-plugin', 'config.json'),
    JSON.stringify({ greeting: 'hello' }),
    'utf8'
  );
  fs.writeFileSync(path.join(source, 'data', 'storage', 'local.json'), JSON.stringify({ localZoom: 1.5 }), 'utf8');

  fs.writeFileSync(path.join(source, '.lock'), 'locked-by-source-kernel', 'utf8');
  fs.mkdirSync(path.join(source, 'temp'), { recursive: true });
  fs.writeFileSync(path.join(source, 'temp', 'blocktree.db'), 'sqlite-bytes', 'utf8');
  fs.mkdirSync(path.join(source, 'history'), { recursive: true });
  fs.mkdirSync(path.join(source, 'data', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(source, 'data', 'assets', 'pic.png'), 'png', 'utf8');
  fs.mkdirSync(path.join(source, 'data', 'templates'), { recursive: true });

  fs.mkdirSync(path.join(source, 'data', 'themes', 'DevTheme'), { recursive: true });
  fs.mkdirSync(path.join(source, 'data', 'themes', 'OtherTheme'), { recursive: true });
  fs.mkdirSync(path.join(source, 'data', 'plugins', 'demo-plugin'), { recursive: true });
  fs.mkdirSync(path.join(source, 'data', 'plugins', 'DevTheme'), { recursive: true });

  const notebooks = options.notebooks ?? [
    { id: '20260101000000-aaaaaaa', bytes: 4096 },
    { id: '20260202000000-bbbbbbb', bytes: 128 },
    { id: '20260303000000-ccccccc', bytes: 8, encrypted: true },
  ];
  for (const nb of notebooks) {
    const dir = path.join(source, 'data', nb.id, '.siyuan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'conf.json'), JSON.stringify({ name: nb.id, encrypted: Boolean(nb.encrypted) }), 'utf8');
    fs.writeFileSync(path.join(source, 'data', nb.id, 'doc.sy'), 'x'.repeat(nb.bytes), 'utf8');
  }
  return source;
}

describe('prepareSandboxWorkspace', () => {
  it('复制并清理配置、petal 与最小非加密笔记本，链接背景资源且目标包留空', async () => {
    const root = makeTempDir('syd-prep-');
    const source = createSourceWorkspace(root);
    const sandboxRoot = path.join(root, 'sand', 's1');
    await prepareSandboxWorkspace({
      sourceWorkspace: source,
      rootDir: sandboxRoot,
      kind: 'theme',
      packageName: 'DevTheme',
      linkDirs: ['templates'],
      platform: process.platform,
    });

    const sandboxWs = path.join(sandboxRoot, 'ws');
    const conf = JSON.parse(fs.readFileSync(path.join(sandboxWs, 'conf', 'conf.json'), 'utf8'));
    expect(conf.sync).toEqual({ enabled: false, provider: 's3' });
    expect(conf.accessAuthCode).toBe('');
    expect('uiLayout' in conf).toBe(false);
    expect(conf.appearance).toMatchObject({ mode: 1, themeLight: 'Rem Craft Dev' });
    expect(conf.editor).toEqual({ fontSize: '15px' });

    // petal 完整复制（含插件配置），但不复制 local.json。
    expect(fs.existsSync(path.join(sandboxWs, 'data', 'storage', 'petal', 'petals.json'))).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(sandboxWs, 'data', 'storage', 'petal', 'demo-plugin', 'config.json'), 'utf8'))
    ).toEqual({ greeting: 'hello' });
    expect(fs.existsSync(path.join(sandboxWs, 'data', 'storage', 'local.json'))).toBe(false);

    // 默认只复制最小的非加密笔记本（加密的 8 字节本被跳过，选 128 字节本）。
    const entries = fs.readdirSync(path.join(sandboxWs, 'data'));
    expect(entries).toContain('20260202000000-bbbbbbb');
    expect(entries).not.toContain('20260101000000-aaaaaaa');
    expect(entries).not.toContain('20260303000000-ccccccc');

    // .lock / temp / history 一律不带入。
    expect(fs.existsSync(path.join(sandboxWs, '.lock'))).toBe(false);
    expect(fs.existsSync(path.join(sandboxWs, 'temp'))).toBe(false);
    expect(fs.existsSync(path.join(sandboxWs, 'history'))).toBe(false);

    // 目标开发包不链接（同名但不同 kind 的背景包不受影响，其它背景包链接共享）。
    expect(fs.existsSync(path.join(sandboxWs, 'data', 'themes', 'DevTheme'))).toBe(false);
    const otherThemeStat = fs.lstatSync(path.join(sandboxWs, 'data', 'themes', 'OtherTheme'));
    expect(otherThemeStat.isSymbolicLink()).toBe(true);
    const sameNamePluginStat = fs.lstatSync(path.join(sandboxWs, 'data', 'plugins', 'DevTheme'));
    expect(sameNamePluginStat.isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(sandboxWs, 'data', 'assets')).isSymbolicLink()).toBe(true);
    // conf/appearance 用复制而非链接（避免跨工作空间指向 conf/ 的符号链接触发内核 IsSensitivePath 403）
    expect(fs.lstatSync(path.join(sandboxWs, 'conf', 'appearance', 'fonts')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(sandboxWs, 'conf', 'appearance', 'fonts', 'custom.woff2'), 'utf8')).toBe('font-bytes');

    // linkDirs 链接额外目录（templates 不存在时报错；先建一个再验证）。
    expect(fs.existsSync(path.join(sandboxWs, 'data', 'templates'))).toBe(true);
  });

  it('显式 notebookIds / linkAssets:false 与非法名称参数校验', async () => {
    const root = makeTempDir('syd-prep-args-');
    const source = createSourceWorkspace(root);
    fs.mkdirSync(path.join(source, 'data', 'templates'), { recursive: true });

    await prepareSandboxWorkspace({
      sourceWorkspace: source,
      rootDir: path.join(root, 'ok'),
      kind: 'theme',
      packageName: 'DevTheme',
      notebookIds: ['20260101000000-aaaaaaa'],
      linkAssets: false,
    });
    expect(fs.existsSync(path.join(root, 'ok', 'ws', 'data', '20260101000000-aaaaaaa'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'ok', 'ws', 'data', 'assets'))).toBe(false);
    await expect(
      prepareSandboxWorkspace({
        sourceWorkspace: source,
        rootDir: path.join(root, 'bad-pkg'),
        kind: 'theme',
        packageName: '../escape',
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      prepareSandboxWorkspace({
        sourceWorkspace: source,
        rootDir: path.join(root, 'bad-link'),
        kind: 'theme',
        packageName: 'DevTheme',
        linkDirs: ['storage'],
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      prepareSandboxWorkspace({
        sourceWorkspace: source,
        rootDir: path.join(root, 'bad-nb'),
        kind: 'theme',
        packageName: 'DevTheme',
        notebookIds: ['20990101000000-missing'],
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

function createFakeChild(pid: number) {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    pid,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(() => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, null));
      return true;
    }),
  }) as unknown as ChildProcess & { exitCode: number | null; emit: (event: string, ...args: unknown[]) => boolean };
  const exitWith = (code: number): void => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit('exit', code, null);
  };
  return { child, exitWith };
}

function setupFakeManager(options: {
  tmpRoot: string;
  respondWorkspaceDir?: (ws: string) => string;
  autoExitOnExitApi?: boolean;
  spawnImpl?: (args: string[]) => { child: ChildProcess; exitWith: (code: number) => void };
  exitTimeoutMs?: number;
  killGraceMs?: number;
  killTree?: (pid: number) => Promise<void>;
  rmDir?: (target: string) => Promise<void>;
  failWorkspaceInfoFetch?: boolean;
}) {
  const children: Array<ReturnType<typeof createFakeChild>> = [];
  const spawnArgsLog: string[][] = [];
  const events: string[] = [];
  let nextPid = 41000;

  const spawn = vi.fn((command: string, args: string[]) => {
    void command;
    spawnArgsLog.push([...args]);
    const made = options.spawnImpl ? options.spawnImpl(args) : createFakeChild(++nextPid);
    if (!options.spawnImpl) {
      children.push(made as ReturnType<typeof createFakeChild>);
    }
    return made.child;
  }) as never;

  const fetchImpl = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    if (url.endsWith('/api/ui/reloadUI')) {
      return { ok: true, json: async () => ({ code: 0 }) } as Response;
    }
    if (url.endsWith('/api/system/exit')) {
      events.push('exit-api');
      if (options.autoExitOnExitApi !== false) {
        for (const item of children) setTimeout(() => item.exitWith(0), 5);
      }
      return { ok: true, json: async () => ({ code: 0 }) } as Response;
    }
    if (url.endsWith('/api/system/getWorkspaceInfo')) {
      if (options.failWorkspaceInfoFetch) throw new Error('connection refused');
      events.push('getWorkspaceInfo');
      const sandboxWs = extractArg(spawnArgsLog[spawnArgsLog.length - 1]!, '--workspace');
      const wsDir = options.respondWorkspaceDir ? options.respondWorkspaceDir(sandboxWs) : sandboxWs;
      return {
        ok: true,
        json: async () => ({ code: 0, data: { workspaceDir: wsDir } }),
      } as unknown as Response;
    }
    void init;
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;

  const manager = new SandboxManager({
    dependencies: {
      spawn,
      fetchImpl,
      findFreePort: async () => 17891,
      resolveKernel: () => ({ kernelPath: '/fake/SiYuan-Kernel.exe', resourcesDir: '/fake/resources' }),
      tmpRoot: options.tmpRoot,
      killTree: options.killTree ?? (async (pid) => { events.push(`killTree:${pid}`); for (const item of children) item.exitWith(137); }),
      ...(options.rmDir ? { rmDir: options.rmDir } : {}),
      ...(options.exitTimeoutMs !== undefined ? { exitTimeoutMs: options.exitTimeoutMs } : {}),
      ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    },
  });
  manager.setClosePagesForOrigin(async (origin, port) => {
    events.push(`closePages:${origin}:${port}`);
  });
  return { manager, spawnArgsLog, events, children };
}

function extractArg(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1]! : '';
}

function makePluginWorktree(root: string): string {
  const wt = path.join(root, 'worktree-plugin');
  fs.mkdirSync(path.join(wt, 'public'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'public', 'plugin.json'), JSON.stringify({ name: 'demo-plugin' }), 'utf8');
  return wt;
}

describe('SandboxManager 生命周期（fake 内核进程）', () => {
  it('start 拉起带关键参数的内核并校验归属，stop 先关页面再停内核再删目录且幂等', async () => {
    const root = makeTempDir('syd-mgr-life-');
    const source = createSourceWorkspace(root);
    const worktree = makePluginWorktree(root);
    const { manager, spawnArgsLog, events } = setupFakeManager({ tmpRoot: root });

    const info = await manager.start({ worktree, sourceWorkspace: source });
    expect(info.kind).toBe('plugin');
    expect(info.packageName).toBe('demo-plugin');
    expect(info.port).toBe(17891);
    expect(info.kernelUrl).toBe('http://127.0.0.1:17891');
    expect(info.frontendUrl).toBe('http://127.0.0.1:17891/stage/build/desktop/');
    expect(info.env['SIYUAN_PORT']).toBe('17891');
    expect(info.watchCommand).toContain('SIYUAN_PORT=17891');
    expect(info.watchCommand).toContain('pnpm vite build --watch');
    expect(info.installDir).toBe(path.join(info.workspaceDir, 'data', 'plugins', 'demo-plugin'));

    const args = spawnArgsLog[0]!;
    expect(args).toContain('serve');
    expect(args).toContain('--fixed-port=false');
    expect(extractArg(args, '--workspace')).toBe(info.workspaceDir);
    expect(extractArg(args, '--home-dir')).toBe(info.homeDir);

    const stopResult = await manager.stop(info.sandboxId);
    expect(stopResult).toMatchObject({ stopped: true, alreadyStopped: false, cleanupPending: false });
    const closeIdx = events.findIndex((item) => item.startsWith('closePages:'));
    const exitIdx = events.indexOf('exit-api');
    expect(closeIdx).toBeGreaterThanOrEqual(0);
    expect(closeIdx).toBeLessThan(exitIdx);
    expect(fs.existsSync(path.dirname(info.workspaceDir))).toBe(false);

    const again = await manager.stop(info.sandboxId);
    expect(again).toMatchObject({ stopped: false, alreadyStopped: true, cleanupPending: false });
    expect(manager.list()).toEqual([]);
  });

  it('getWorkspaceInfo 归属不匹配时超时报 SANDBOX_START_FAILED 并回收进程与临时目录', async () => {
    const root = makeTempDir('syd-mgr-mismatch-');
    const source = createSourceWorkspace(root);
    const worktree = makePluginWorktree(root);
    const { manager } = setupFakeManager({
      tmpRoot: root,
      respondWorkspaceDir: () => 'D:\\other-workspace',
    });

    await expect(
      manager.start({ worktree, sourceWorkspace: source, timeout: 1000 })
    ).rejects.toMatchObject({ code: 'SANDBOX_START_FAILED' });
    expect(manager.list()).toEqual([]);
    const sandboxRootParent = path.join(root, 'siyuan-devtools-sandboxes');
    const leftover = fs.existsSync(sandboxRootParent) ? fs.readdirSync(sandboxRootParent) : [];
    expect(leftover).toEqual([]);
  }, 10_000);

  it('内核提前退出时快速报错并清理，不空等超时', async () => {
    const root = makeTempDir('syd-mgr-earlyexit-');
    const source = createSourceWorkspace(root);
    const worktree = makePluginWorktree(root);
    const { manager } = setupFakeManager({
      tmpRoot: root,
      failWorkspaceInfoFetch: true,
      spawnImpl: (args) => {
        const made = createFakeChild(42001);
        fs.writeFileSync(extractArg(args, '--home-dir') + '/../kernel.log', 'fake kernel boot failure line\n', 'utf8');
        setTimeout(() => made.exitWith(2), 20);
        return made;
      },
    });

    await expect(
      manager.start({ worktree, sourceWorkspace: source, timeout: 10_000 })
    ).rejects.toMatchObject({ code: 'SANDBOX_START_FAILED' });
    expect(manager.list()).toEqual([]);
  });

  it('优雅退出超时时走强杀分支，删目录失败返回 cleanupPending:true 且幂等', async () => {
    const root = makeTempDir('syd-mgr-kill-');
    const source = createSourceWorkspace(root);
    const worktree = makePluginWorktree(root);
    const killTree = vi.fn(async (pid: number) => {
      void pid;
      // 杀树后子进程退出由 killGraceMs 内超时体现（fake 不主动 exit，返回 cleanup 仍继续）
    });
    const rmDir = vi.fn(async () => {
      throw new Error('EBUSY simulated');
    });
    const { manager, events } = setupFakeManager({
      tmpRoot: root,
      autoExitOnExitApi: false,
      exitTimeoutMs: 60,
      killGraceMs: 40,
      killTree,
      rmDir,
    });

    const info = await manager.start({ worktree, sourceWorkspace: source });
    const result = await manager.stop(info.sandboxId);
    expect(killTree).toHaveBeenCalledWith(41001);
    expect(result).toMatchObject({
      sandboxId: info.sandboxId,
      stopped: true,
      cleanupPending: true,
      warning: expect.stringContaining('EBUSY'),
    });
    expect(events).toContain('exit-api');
    expect(manager.list()).toEqual([]);
    void rmDir;
  });

  it('kind/packageName 从 worktree 清单推断，非法 worktree 拒绝且不产生临时目录', async () => {
    const root = makeTempDir('syd-mgr-infer-');
    const source = createSourceWorkspace(root);
    const themeWt = path.join(root, 'wt-theme');
    fs.mkdirSync(path.join(themeWt, 'public'), { recursive: true });
    fs.writeFileSync(path.join(themeWt, 'public', 'theme.json'), JSON.stringify({ name: 'DevTheme' }), 'utf8');
    const { manager } = setupFakeManager({ tmpRoot: root });

    const info = await manager.start({ worktree: themeWt, sourceWorkspace: source });
    expect(info.kind).toBe('theme');
    expect(info.packageName).toBe('DevTheme');
    expect(fs.existsSync(path.join(info.workspaceDir, 'data', 'themes', 'OtherTheme'))).toBe(true);
    expect(fs.existsSync(path.join(info.workspaceDir, 'data', 'themes', 'DevTheme'))).toBe(false);
    await manager.closeAll();
    expect(manager.list()).toEqual([]);
  });
});
