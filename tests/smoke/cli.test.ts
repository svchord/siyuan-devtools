/**
 * CLI 产物冒烟：skill 安装、daemon 生命周期、工具直接调用与错误路径。
 * 由 `pnpm run test:smoke` 在 build 之后运行。
 *
 * 可用 SIYUAN_DEVTOOLS_CLI_BIN 指定待测入口。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getRuntimeHome, getSocketPath } from '../../src/daemon/runtime.ts';
import { getDaemonProcessRecord, writeDaemonPidFile } from '../../src/daemon/pid.ts';
import { isProcessAlive } from '../../src/daemon/processIdentity.ts';

const root = resolve(import.meta.dirname, '..', '..');
const bin = process.env.SIYUAN_DEVTOOLS_CLI_BIN ?? join(root, 'dist', 'bin', 'siyuan-devtools-cli.js');

describe('CLI built artifact', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'syd-cli-smoke-'));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function run(args: string[], timeout = 20_000) {
    return spawnSync(process.execPath, [bin, ...args], {
      cwd: tempDir,
      encoding: 'utf8',
      timeout,
    });
  }

  function sendRawDaemonCommand(
    socketPath: string,
    command: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    return new Promise((resolveCommand, rejectCommand) => {
      const socket = net.createConnection({ path: socketPath });
      let buffer = '';
      const timer = setTimeout(() => {
        socket.destroy();
        rejectCommand(new Error('raw daemon command timed out'));
      }, 5_000);
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(command)}\n`);
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        clearTimeout(timer);
        try {
          resolveCommand(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
        } catch (error) {
          rejectCommand(error);
        }
        socket.end();
      });
      socket.on('error', (error) => {
        clearTimeout(timer);
        rejectCommand(error);
      });
    });
  }

  it('安装 skill 并通过 --check', () => {
    const installed = run(['install', '--skills']);
    expect(installed.status, installed.stderr).toBe(0);
    expect(existsSync(join(tempDir, '.agents', 'skills', 'siyuan-devtools', 'SKILL.md'))).toBe(true);

    const checked = run(['install', '--skills', '--check']);
    expect(checked.status, checked.stderr).toBe(0);
  });

  it('daemon：自动启动、status 查询、直接调用工具、stop 清理', () => {
    const sessionId = randomUUID();
    try {
      const before = run(['status', '--session-id', sessionId]);
      expect(before.status, before.stderr).toBe(0);
      expect(before.stdout).toContain('daemon is not running.');

      const listed = run(['list_pages', '--session-id', sessionId]);
      expect(listed.status, listed.stderr).toBe(0);
      expect(listed.stdout.trim()).toBe('{"pages":[]}');

      const status = run(['status', '--session-id', sessionId]);
      expect(status.status, status.stderr).toBe(0);
      expect(status.stdout).toContain('daemon is running.');
      expect(status.stdout).toMatch(/pid=\d+ socket=.* version=/);

      const stopped = run(['stop', '--session-id', sessionId]);
      expect(stopped.status, stopped.stderr).toBe(0);

      const after = run(['status', '--session-id', sessionId]);
      expect(after.status, after.stderr).toBe(0);
      expect(after.stdout).toContain('daemon is not running.');
    } finally {
      run(['stop', '--session-id', sessionId]);
    }
  }, 30_000);

  it('并发自动启动同一 session 只留一个可用 daemon', async () => {
    const sessionId = randomUUID();
    const runAsync = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun) => {
        const child = spawn(process.execPath, [bin, ...args], { cwd: tempDir });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        const timer = setTimeout(() => child.kill(), 25_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolveRun({ status: code, stdout, stderr });
        });
      });
    try {
      const [a, b] = await Promise.all([
        runAsync(['list_pages', '--session-id', sessionId]),
        runAsync(['list_pages', '--session-id', sessionId]),
      ]);
      expect(a.status, a.stderr).toBe(0);
      expect(b.status, b.stderr).toBe(0);
      expect(a.stdout.trim()).toBe('{"pages":[]}');
      expect(b.stdout.trim()).toBe('{"pages":[]}');
      const status = run(['status', '--session-id', sessionId]);
      expect(status.stdout).toContain('daemon is running.');
    } finally {
      run(['stop', '--session-id', sessionId]);
    }
  }, 45_000);

  it('start 支持启动参数并可重启同一会话', () => {
    const sessionId = randomUUID();
    try {
      const started = run(['start', '--session-id', sessionId, '--target', 'browser', '--headless'], 20_000);
      expect(started.status, started.stderr).toBe(0);
      const first = run(['status', '--session-id', sessionId]);
      expect(first.stdout).toContain('--target=browser');
      expect(first.stdout).toContain('--headless');

      const restarted = run(['start', '--session-id', sessionId, '--target', 'electron'], 20_000);
      expect(restarted.status, restarted.stderr).toBe(0);
      const second = run(['status', '--session-id', sessionId]);
      expect(second.stdout).toContain('--target=electron');
      expect(second.stdout).not.toContain('--headless');
    } finally {
      run(['stop', '--session-id', sessionId]);
    }
  }, 40_000);

  it('daemon stop 校验 owner token，清理时不删除替换后的 PID 文件', async () => {
    const sessionId = randomUUID();
    const runtimeHome = getRuntimeHome(sessionId);
    let originalPid: number | null = null;
    let originalToken: string | null = null;
    try {
      const started = run(['start', '--session-id', sessionId, '--target', 'browser']);
      expect(started.status, started.stderr).toBe(0);
      const original = getDaemonProcessRecord(sessionId);
      expect(original?.token).toBeTypeOf('string');
      if (!original || original.token === null) throw new Error('daemon owner token missing');
      originalPid = original.pid;
      originalToken = original.token;

      const rejected = await sendRawDaemonCommand(getSocketPath(sessionId), {
        method: 'stop',
        ownerToken: 'wrong-owner',
      });
      expect(rejected).toMatchObject({
        success: false,
        error: 'Daemon owner mismatch',
      });
      const missingToken = await sendRawDaemonCommand(getSocketPath(sessionId), {
        method: 'stop',
      });
      expect(missingToken).toMatchObject({
        success: false,
        error: 'Daemon owner mismatch',
      });
      expect(run(['status', '--session-id', sessionId]).stdout).toContain(
        'daemon is running.'
      );

      writeDaemonPidFile(sessionId, {
        pid: original.pid,
        token: 'replacement-owner',
        startedAt: new Date().toISOString(),
      });
      const accepted = await sendRawDaemonCommand(getSocketPath(sessionId), {
        method: 'stop',
        ownerToken: original.token,
      });
      expect(accepted).toMatchObject({ success: true });
      await vi.waitFor(() => expect(isProcessAlive(original.pid)).toBe(false), {
        timeout: 5_000,
        interval: 50,
      });
      expect(getDaemonProcessRecord(sessionId)).toMatchObject({
        pid: original.pid,
        token: 'replacement-owner',
      });
    } finally {
      if (originalPid !== null && originalToken !== null) {
        try {
          writeDaemonPidFile(sessionId, {
            pid: originalPid,
            token: originalToken,
            startedAt: new Date().toISOString(),
          });
        } catch {
          // ignore
        }
      }
      if (originalPid !== null && isProcessAlive(originalPid)) {
        try {
          process.kill(originalPid, 'SIGKILL');
        } catch {
          // ignore
        }
        try {
          await vi.waitFor(() => expect(isProcessAlive(originalPid!)).toBe(false), {
            timeout: 2_000,
            interval: 50,
          });
        } catch {
          // ignore
        }
      }
      run(['stop', '--session-id', sessionId]);
      try {
        rmSync(runtimeHome, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }, 30_000);

  it('工具参数错误返回非零并输出结构化错误 JSON', () => {
    const sessionId = randomUUID();
    try {
      const result = run(['take_snapshot', '--session-id', sessionId, '--page-id', '999']);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ code: 'PAGE_NOT_FOUND' });
    } finally {
      run(['stop', '--session-id', sessionId]);
    }
  }, 30_000);

  it('new_page 与 render_start_recording 的真实 --help 输出完整 flag 中文说明', () => {
    const np = run(['new_page', '--help']);
    expect(np.status).toBe(0);
    expect(np.stdout).toContain('--target');
    expect(np.stdout).toContain('electron=桌面客户端');
    expect(np.stdout).toContain('--timeout');
    expect(np.stdout).toContain('导航/启动与就绪等待超时 ms');
    expect(np.stdout).toContain('--viewport');

    const rr = run(['render_start_recording', '--help']);
    expect(rr.status).toBe(0);
    expect(rr.stdout).toContain('--targets');
    expect(rr.stdout).toContain('1–8 个目标对象');
    expect(rr.stdout).toContain('--maxDuration');
    expect(rr.stdout).toContain('最长录制毫秒数');
  });

  it('未知命令不再可用', () => {
    const result = run(['unknown-command']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Unknown argument|Error:/);
  });
});
