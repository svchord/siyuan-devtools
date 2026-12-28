/** daemon 工具函数、原子启动锁、强 token 与动态 CLI 参数生成。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import {
  buildToolCliSpec,
  extractToolArgs,
  shieldToolLiteralArgs,
} from '../src/cli/tool-cli.ts';
import { mcpOptions } from '../src/config/mcp-options.ts';
import { assertValidSessionId, getLockFilePath, getPidFilePath, getRuntimeHome, getSocketPath } from '../src/daemon/runtime.ts';
import { acquireDaemonLock, type AcquireDaemonLockOptions } from '../src/daemon/lock.ts';
import {
  getDaemonPid,
  getDaemonProcessRecord,
  isDaemonStopAuthorized,
  isSameDaemonProcess,
  removeDaemonPidFile,
  writeAll,
  writeDaemonPidFile,
} from '../src/daemon/pid.ts';
import { parseDurationMs, serializeArgs } from '../src/cli/args.ts';

describe('daemon utils', () => {
  it('sessionId 只接受十六进制字符与连字符', () => {
    expect(() => assertValidSessionId('')).not.toThrow();
    expect(() => assertValidSessionId('abcd-1234')).not.toThrow();
    expect(() => assertValidSessionId('bad/session')).toThrow(/Invalid sessionId/);
    expect(() => assertValidSessionId('session 1')).toThrow(/Invalid sessionId/);
  });

  it('socket 与 PID 文件路径随 sessionId 隔离', () => {
    const socketA = getSocketPath('aaaa-1111');
    const socketB = getSocketPath('bbbb-2222');
    expect(socketA).not.toBe(socketB);
    expect(socketA).toContain('aaaa-1111');
    expect(getPidFilePath('aaaa-1111')).toMatch(/daemon\.pid$/);
  });

  it('serializeArgs 输出显式启动参数', () => {
    const args = serializeArgs(mcpOptions, {
      target: 'browser',
      headless: false,
      port: 6806,
      viewport: '390x844',
      logFile: 'syd.log',
      electronPort: undefined,
    });
    expect(args).toEqual([
      '--target=browser',
      '--no-headless',
      '--port=6806',
      '--viewport=390x844',
      '--log-file=syd.log',
    ]);
  });

  it('parseDurationMs 支持 s/m/h 并拒绝非法值', () => {
    expect(parseDurationMs('rpc-timeout', '90s')).toBe(90_000);
    expect(parseDurationMs('rpc-timeout', '5m')).toBe(300_000);
    expect(parseDurationMs('rpc-timeout', '1h')).toBe(3_600_000);
    expect(() => parseDurationMs('rpc-timeout', '5')).toThrow(/Invalid rpc-timeout/);
    expect(() => parseDurationMs('rpc-timeout', '0s')).toThrow(/Invalid rpc-timeout/);
  });
});

describe('tool CLI schema derivation', () => {
  const click = ALL_TOOLS.find((tool) => tool.name === 'click')!;
  const drag = ALL_TOOLS.find((tool) => tool.name === 'drag')!;

  it('从 zod schema 推导 flag 类型与枚举', () => {
    const spec = buildToolCliSpec(click);
    const byName = new Map(spec.args.map((arg) => [arg.name, arg]));
    expect(byName.get('pageId')?.kind).toBe('number');
    expect(byName.get('dblClick')?.kind).toBe('boolean');
    expect(byName.get('button')?.kind).toBe('enum');
    expect(byName.get('button')?.option.choices).toEqual(['left', 'right', 'middle']);
    expect(byName.get('selector')?.kind).toBe('text');
  });

  it('对象参数接受 JSON 字符串并提取为对象', () => {
    const spec = buildToolCliSpec(drag);
    const from = spec.args.find((arg) => arg.name === 'from')!;
    const parse = from.option.coerce as (value: unknown) => unknown;
    expect(parse('{"uid":"e1"}')).toEqual({ uid: 'e1' });
    expect(() => parse('not-json')).toThrow(/JSON 对象/);
    const args = extractToolArgs(
      spec,
      { pageId: 1, from: { uid: 'e1' }, to: { selector: '.target' } },
      (value) => value
    );
    expect(args).toEqual({ pageId: 1, from: { uid: 'e1' }, to: { selector: '.target' } });
  });

  it('保护以连字符开头的文本值，不让 yargs 当成 flag', () => {
    const specs = new Map(ALL_TOOLS.map((tool) => [tool.name, buildToolCliSpec(tool)]));
    const shielded = shieldToolLiteralArgs(
      ['fill', '--pageId', '1', '--value', '- hello', '--output-format', 'json'],
      specs
    );
    const placeholder = shielded.argv[4];
    expect(placeholder).not.toBe('- hello');
    expect(shielded.restore(placeholder)).toBe('- hello');
    const fill = specs.get('fill')!;
    expect(
      extractToolArgs(fill, { pageId: 1, value: placeholder }, shielded.restore)
    ).toEqual({ pageId: 1, value: '- hello' });

    const knownFlag = shieldToolLiteralArgs(
      ['click', '--pageId', '1', '--selector', '--uid', 'e1'],
      specs
    );
    expect(knownFlag.argv).toEqual(['click', '--pageId', '1', '--selector', '--uid', 'e1']);
  });
});

describe('daemon 启动锁', () => {
  const sessions: string[] = [];
  function newSession(): string {
    const id = randomUUID();
    sessions.push(id);
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    return id;
  }

  function fakeProcesses(initial: Record<number, string> = {}) {
    const processes = new Map<number, string>(Object.entries(initial).map(([k, v]) => [Number(k), v]));
    return {
      processes,
      isProcessAlive: (pid: number) => processes.has(pid),
      getProcessIdentity: (pid: number) =>
        processes.has(pid) ? { startedAt: processes.get(pid)!, commandLine: 'node daemon.js' } : null,
    };
  }

  function writeOwnerDir(id: string, record: { pid: number; token: string; processStartedAt: string | null }): void {
    const dir = getLockFilePath(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      join(dir, 'owner.json'),
      JSON.stringify({ ...record, startedAt: new Date(0).toISOString() }),
      { mode: 0o600 }
    );
  }

  afterEach(() => {
    for (const id of sessions.splice(0)) {
      fs.rmSync(getRuntimeHome(id), { recursive: true, force: true });
    }
  });

  it('同一 session 只允许一个持锁者，release 后可重新获取', () => {
    const id = newSession();
    const procs = fakeProcesses({ 101: 'start-1', 202: 'start-2' });
    const first = acquireDaemonLock(id, { pid: 101, token: 't1', ...procs });
    expect(first).not.toBeNull();
    expect(first!.isHeld()).toBe(true);
    expect(acquireDaemonLock(id, { pid: 202, token: 't2', ...procs })).toBeNull();
    expect(join(getRuntimeHome(id), 'daemon.lock')).toBe(getLockFilePath(id));
    first!.release();
    expect(first!.isHeld()).toBe(false);
    first!.release();
    const again = acquireDaemonLock(id, { pid: 202, token: 't2b', ...procs });
    expect(again).not.toBeNull();
    expect(again!.isHeld()).toBe(true);
    again!.release();
  });

  it('持有者已退出的历史锁目录会被回收；旧版锁文件同样视为可清理历史', () => {
    const id = newSession();
    const procs = fakeProcesses({ 303: 'start-303' });
    writeOwnerDir(id, { pid: 999999, token: 'stale', processStartedAt: 'old-start' });
    const lock = acquireDaemonLock(id, { pid: 303, token: 'fresh', ...procs });
    expect(lock).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(join(getLockFilePath(id), 'owner.json'), 'utf8'))).toMatchObject({
      pid: 303,
      token: 'fresh',
    });
    lock!.release();

    fs.writeFileSync(getLockFilePath(id), '{"type":"claim","pid":888888,"token":"old-file","startedAt":"x"}\n');
    const fromLegacy = acquireDaemonLock(id, { pid: 303, token: 'from-legacy', ...procs });
    expect(fromLegacy).not.toBeNull();
    fromLegacy!.release();
  });

  it('PID 被无关进程复用时旧 owner 不会误判为存活（启动时间不一致）', () => {
    const id = newSession();
    writeOwnerDir(id, { pid: 4242, token: 'crashed-owner', processStartedAt: 'process-A-start' });
    // pid 4242 仍活着，但启动时间已变成另一个进程（B）的。
    const procs = fakeProcesses({ 4242: 'process-B-start', 303: 'new-daemon-start' });
    const lock = acquireDaemonLock(id, { pid: 303, token: 'new-daemon', ...procs });
    expect(lock).not.toBeNull();
    expect(lock!.isHeld()).toBe(true);
    lock!.release();
  });

  it('回收死锁与 release 都走原子隔离区：并发换锁不会误删新持有者（ABA 回归）', () => {
    const id = newSession();
    writeOwnerDir(id, { pid: 101, token: 'dead-owner', processStartedAt: 'S101' });
    const lockPath = getLockFilePath(id);
    const procs = fakeProcesses({ 202: 'S202', 303: 'S303' });
    let swapped = false;
    const isProcessAlive = (pid: number): boolean => {
      if (pid === 101 && !swapped) {
        swapped = true;
        // 模拟在检查与回收之间，另一个 daemon 已经把旧目录换成自己的新锁。
        fs.rmSync(lockPath, { recursive: true, force: true });
        writeOwnerDir(id, { pid: 202, token: 'new-live-owner', processStartedAt: 'S202' });
      }
      return procs.isProcessAlive(pid);
    };
    const contenderOpts: AcquireDaemonLockOptions = {
      pid: 303,
      token: 'contender',
      isProcessAlive,
      getProcessIdentity: procs.getProcessIdentity,
    };
    const renameSpy = vi.spyOn(fs, 'renameSync');
    try {
      const contender = acquireDaemonLock(id, contenderOpts);
      expect(contender).toBeNull();
      // 慢存活检查返回 false 后发现快照已变，直接重试核验：新锁目录从未被 rename 搬走。
      expect(renameSpy.mock.calls.some(([from]) => from === lockPath)).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(join(lockPath, 'owner.json'), 'utf8')).token
    ).toBe('new-live-owner');
  });

  it('持锁目录被外部替换后 release 不会删除替换者目录', () => {
    const id = newSession();
    const procs = fakeProcesses({ 101: 'S101', 202: 'S202' });
    const first = acquireDaemonLock(id, { pid: 101, token: 'first', ...procs })!;
    const lockPath = getLockFilePath(id);
    fs.rmSync(lockPath, { recursive: true, force: true });
    writeOwnerDir(id, { pid: 202, token: 'second', processStartedAt: 'S202' });
    first.release();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(join(lockPath, 'owner.json'), 'utf8')).token).toBe('second');
    expect(first.isHeld()).toBe(false);
    expect(
      acquireDaemonLock(id, { pid: 202, token: 'third', ...procs })
    ).toBeNull();
  });

  it('staging 写 owner 失败不留半初始化锁或 pending 目录，随后可重试成功', () => {
    const id = newSession();
    const procs = fakeProcesses({ 101: 'S1', 202: 'S2' });
    let calls = 0;
    const writeOwnerFile = (filePath: string, content: string): void => {
      calls += 1;
      if (calls === 1) {
        fs.writeFileSync(filePath, '{"partial":', { mode: 0o600 });
        throw new Error('simulated owner write failure');
      }
      fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    };
    expect(() => acquireDaemonLock(id, { pid: 101, token: 't-first', ...procs, writeOwnerFile })).toThrow('simulated owner write failure');
    expect(fs.existsSync(getLockFilePath(id))).toBe(false);
    expect(fs.readdirSync(getRuntimeHome(id))).toEqual([]);

    const retry = acquireDaemonLock(id, { pid: 101, token: 't-retry', ...procs, writeOwnerFile });
    expect(retry).not.toBeNull();
    expect(retry!.isHeld()).toBe(true);
    expect(retry!.token).toBe('t-retry');
    expect(fs.readdirSync(getRuntimeHome(id))).toEqual(['daemon.lock']);
    retry!.release();
  });

  it('staging 发布前竞争者已先领到锁时不覆盖对方，只清理自身 staging 并返回 null', () => {
    const id = newSession();
    const lockPath = getLockFilePath(id);
    const procs = fakeProcesses({ 101: 'S101', 202: 'S202' });
    let competed = false;
    const writeOwnerFile = (filePath: string, content: string): void => {
      fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (!competed) {
        competed = true;
        // 竞争者在我们 rename 发布前已经把带存活 owner 的目录放到 lockPath。
        fs.mkdirSync(lockPath, { mode: 0o700 });
        fs.writeFileSync(
          join(lockPath, 'owner.json'),
          JSON.stringify({ pid: 202, token: 'competitor', startedAt: new Date(0).toISOString(), processStartedAt: 'S202' }),
          { mode: 0o600 }
        );
      }
    };
    const got = acquireDaemonLock(id, { pid: 101, token: 'ours', ...procs, writeOwnerFile });
    expect(competed).toBe(true);
    expect(got).toBeNull();
    expect(JSON.parse(fs.readFileSync(join(lockPath, 'owner.json'), 'utf8')).token).toBe('competitor');
    expect(fs.readdirSync(getRuntimeHome(id))).toEqual(['daemon.lock']);
  });

  it('writeAll 对连续 zero-byte write 有界抛错；PID 临时文件已存在时不误删他人临时文件', () => {
    const writeSpy = vi.spyOn(fs, 'writeSync').mockReturnValue(0);
    try {
      expect(() => writeAll(123, 'hello pid')).toThrow(/0 字节/);
      expect(writeSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      writeSpy.mockRestore();
    }

    const id = newSession();
    const record = { pid: 4321, token: 'own-token', startedAt: new Date(0).toISOString() };
    const foreignTemp = `${getPidFilePath(id)}.${record.pid}.${record.token}.tmp`;
    fs.writeFileSync(foreignTemp, 'foreign temp content', { mode: 0o600 });
    expect(() => writeDaemonPidFile(id, record)).toThrow();
    expect(fs.existsSync(foreignTemp)).toBe(true);
    expect(fs.readFileSync(foreignTemp, 'utf8')).toBe('foreign temp content');
    expect(fs.existsSync(getPidFilePath(id))).toBe(false);

    // 已存在有效 PID 文件时，模拟 partial write（先返回部分字节）随后抛错：只删本次临时文件，原 PID 与他人 tmp 不变。
    writeDaemonPidFile(id, { pid: 4000, token: 'stable-token', startedAt: new Date(0).toISOString() });
    const partialSpy = vi.spyOn(fs, 'writeSync');
    partialSpy.mockReturnValueOnce(4).mockImplementationOnce(() => {
      throw new Error('simulated disk full mid-write');
    });
    try {
      expect(() =>
        writeDaemonPidFile(id, { pid: 4321, token: 'partial-token', startedAt: new Date(1).toISOString() })
      ).toThrow('simulated disk full mid-write');
    } finally {
      partialSpy.mockRestore();
    }
    expect(getDaemonPid(id)).toBe(4000);
    expect(getDaemonProcessRecord(id)).toMatchObject({ pid: 4000, token: 'stable-token' });
    const foreignName = basename(foreignTemp);
    expect(fs.readdirSync(getRuntimeHome(id)).sort()).toEqual([foreignName, 'daemon.pid'].sort());
  });

  it('PID 文件记录 owner token，旧 token 不能删除新 daemon 的记录', () => {
    const id = newSession();
    writeDaemonPidFile(id, {
      pid: 4321,
      token: 'owner-a',
      startedAt: new Date(0).toISOString(),
    });
    expect(getDaemonPid(id)).toBe(4321);
    const observed = getDaemonProcessRecord(id);
    expect(observed).toMatchObject({ pid: 4321, token: 'owner-a' });
    expect(isSameDaemonProcess({ pid: 4321, token: 'owner-b' }, observed!)).toBe(false);
    expect(removeDaemonPidFile(id, 'owner-b')).toBe(false);
    expect(fs.existsSync(getPidFilePath(id))).toBe(true);
    expect(removeDaemonPidFile(id, 'owner-a')).toBe(true);
    expect(fs.existsSync(getPidFilePath(id))).toBe(false);
  });

  it('兼容历史纯数字 PID 文件', () => {
    const id = newSession();
    fs.writeFileSync(getPidFilePath(id), '9876', { mode: 0o600 });
    expect(getDaemonProcessRecord(id)).toEqual({ pid: 9876, token: null });
  });

  it('stop 请求必须显式匹配当前 daemon 的 owner token（缺省 token 不再放行）', () => {
    expect(isDaemonStopAuthorized(undefined, 'owner-a')).toBe(false);
    expect(isDaemonStopAuthorized('owner-a', 'owner-a')).toBe(true);
    expect(isDaemonStopAuthorized('owner-b', 'owner-a')).toBe(false);
    expect(isDaemonStopAuthorized('owner-a', null)).toBe(false);
  });
});
