/**
 * CLI 产物冒烟：skill 安装、daemon 生命周期、工具直接调用与错误路径。
 * 由 `pnpm run test:smoke` 在 build 之后运行。
 *
 * 可用 SIYUAN_DEVTOOLS_CLI_BIN 指定待测入口。
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

  it('未知命令不再可用', () => {
    const result = run(['unknown-command']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Unknown argument|Error:/);
  });
});