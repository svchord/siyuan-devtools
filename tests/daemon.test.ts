/** daemon 工具函数与动态 CLI 参数生成。 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { ALL_TOOLS } from '../src/tools/tools.ts';
import {
  buildToolCliSpec,
  extractToolArgs,
  shieldToolLiteralArgs,
} from '../src/config/tool-cli.ts';
import { mcpOptions } from '../src/config/mcp-options.ts';
import { toolSchemaHash } from '../src/tools/toolSchemaHash.ts';
import { z } from 'zod';
import {
  acquireDaemonLock,
  assertValidSessionId,
  getDaemonPid,
  getDaemonProcessRecord,
  getLockFilePath,
  getPidFilePath,
  getRuntimeHome,
  getSocketPath,
  isDaemonStopAuthorized,
  isSameDaemonProcess,
  parseDurationMs,
  removeDaemonPidFile,
  serializeArgs,
  writeDaemonPidFile,
} from '../src/daemon/utils.ts';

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
    return id;
  }
  afterEach(() => {
    for (const id of sessions.splice(0)) {
      try {
        fs.rmSync(getRuntimeHome(id), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('同一 session 只允许一个持锁者，release 后可重新获取', () => {
    const id = newSession();
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    const first = acquireDaemonLock(id);
    expect(first).not.toBeNull();
    expect(first!.isHeld()).toBe(true);
    expect(acquireDaemonLock(id)).toBeNull();
    expect(join(getRuntimeHome(id), 'daemon.lock')).toBe(getLockFilePath(id));
    first!.release();
    expect(first!.isHeld()).toBe(false);
    const again = acquireDaemonLock(id);
    expect(again).not.toBeNull();
    expect(again!.isHeld()).toBe(true);
    again!.release();
  });

  it('持有者已退出的历史锁记录会被忽略并重新获取', () => {
    const id = newSession();
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      getLockFilePath(id),
      JSON.stringify({ pid: 999999, token: 'stale', startedAt: new Date(0).toISOString() })
    );
    const lock = acquireDaemonLock(id);
    expect(lock).not.toBeNull();
    const records = fs
      .readFileSync(getLockFilePath(id), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; pid: number; token: string });
    expect(records.at(-1)).toMatchObject({ type: 'claim', pid: process.pid, token: lock!.token });
    lock!.release();
  });

  it('陈旧记录与新鲜 claim 并存时不会误删新持有者（ABA 回归）', () => {
    const id = newSession();
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    const stale = { type: 'claim', pid: 101, token: 'stale', startedAt: new Date(0).toISOString() };
    const fresh = { type: 'claim', pid: 202, token: 'fresh', startedAt: new Date(1).toISOString() };
    fs.writeFileSync(getLockFilePath(id), `${JSON.stringify(stale)}\n${JSON.stringify(fresh)}\n`, {
      mode: 0o600,
    });
    const alive = new Set([202]);
    const isAlive = (pid: number): boolean => alive.has(pid);

    const contender = acquireDaemonLock(id, { pid: 303, token: 'contender', isProcessAlive: isAlive });
    expect(contender).toBeNull();
    expect(fs.readFileSync(getLockFilePath(id), 'utf8')).toContain(JSON.stringify(fresh));

    alive.delete(202);
    alive.add(404);
    const next = acquireDaemonLock(id, { pid: 404, token: 'next', isProcessAlive: isAlive });
    expect(next).not.toBeNull();
    expect(next!.isHeld()).toBe(true);
    next!.release();
  });

  it('release 只撤销自己的 token，不影响其它持有者', () => {
    const id = newSession();
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    const alive = new Set([101, 202]);
    const isAlive = (pid: number): boolean => alive.has(pid);
    const first = acquireDaemonLock(id, { pid: 101, token: 'first', isProcessAlive: isAlive })!;
    first.release();
    const other = acquireDaemonLock(id, { pid: 202, token: 'other', isProcessAlive: isAlive })!;
    first.release();
    expect(other.isHeld()).toBe(true);
    expect(acquireDaemonLock(id, { pid: 303, token: 'late', isProcessAlive: isAlive })).toBeNull();
    other.release();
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
    expect(
      isSameDaemonProcess({ pid: 4321, token: 'owner-b' }, observed!)
    ).toBe(false);
    expect(removeDaemonPidFile(id, 'owner-b')).toBe(false);
    expect(fs.existsSync(getPidFilePath(id))).toBe(true);
    expect(removeDaemonPidFile(id, 'owner-a')).toBe(true);
    expect(fs.existsSync(getPidFilePath(id))).toBe(false);
  });

  it('兼容历史纯数字 PID 文件', () => {
    const id = newSession();
    fs.mkdirSync(getRuntimeHome(id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(getPidFilePath(id), '9876', { mode: 0o600 });
    expect(getDaemonProcessRecord(id)).toEqual({ pid: 9876, token: null });
  });

  it('stop 请求必须匹配当前 daemon 的 owner token', () => {
    expect(isDaemonStopAuthorized(undefined, 'owner-a')).toBe(true);
    expect(isDaemonStopAuthorized('owner-a', 'owner-a')).toBe(true);
    expect(isDaemonStopAuthorized('owner-b', 'owner-a')).toBe(false);
    expect(isDaemonStopAuthorized('owner-a', null)).toBe(false);
  });
});


describe('toolSchemaHash', () => {
  it('稳定、16 位十六进制，且随 schema 变化', () => {
    const first = toolSchemaHash(ALL_TOOLS);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(toolSchemaHash(ALL_TOOLS)).toBe(first);
    const tweaked = ALL_TOOLS.map((tool) =>
      tool.name === 'click' ? { ...tool, inputSchema: { ...tool.inputSchema, extra: z.boolean() } } : tool
    );
    expect(toolSchemaHash(tweaked)).not.toBe(first);
  });
});
