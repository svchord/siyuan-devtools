/**
 * CLI 产物冒烟：在临时目录安装内置 skill，校验 --check，并确认旧命令已不可用。
 * 由 `pnpm run test:smoke` 在 build 之后运行。
 *
 * 可用 SIYUAN_DEVTOOLS_CLI_BIN 指定待测入口。
 */
import { spawnSync } from 'node:child_process';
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

  function run(args: string[]) {
    return spawnSync(process.execPath, [bin, ...args], { cwd: tempDir, encoding: 'utf8' });
  }

  it('安装 skill 并通过 --check', () => {
    const installed = run(['install', '--skills']);
    expect(installed.status, installed.stderr).toBe(0);
    expect(existsSync(join(tempDir, '.agents', 'skills', 'siyuan-devtools', 'SKILL.md'))).toBe(true);

    const checked = run(['install', '--skills', '--check']);
    expect(checked.status, checked.stderr).toBe(0);
  });

  it('旧 CLI 命令不再可用', () => {
    const legacy = run(['status', '--json']);
    expect(legacy.status).toBe(2);
    expect(legacy.stderr).toMatch(/用法：siyuan-devtools-cli（别名 sdc）install --skills/);
  });
});