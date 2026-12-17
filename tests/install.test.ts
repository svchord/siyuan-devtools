/**
 * skill 安装：整个目录（入口 + references）复制 + 清单摘要 + --check。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  digestDir,
  install,
  MANIFEST_FILE,
  readManifest,
  skillSourceDir,
  skillTargetDir,
} from '../src/commands/install.ts';
import { UserError } from '../src/core/errors.ts';

const originalCwd = process.cwd();
const temps: string[] = [];

function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'syd-install-'));
  temps.push(dir);
  process.chdir(dir);
  return dir;
}

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('install --skills', () => {
  it('复制 SKILL.md、references 与安装清单', () => {
    const cwd = tempCwd();
    install(['--skills']);
    const target = skillTargetDir(false, cwd, cwd);
    expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(target, 'references', 'tools.md'))).toBe(true);
    expect(existsSync(join(target, 'references', 'workflows.md'))).toBe(true);
    expect(existsSync(join(target, MANIFEST_FILE))).toBe(true);

    const manifest = readManifest(target);
    expect(manifest).not.toBeNull();
    const source = digestDir(skillSourceDir());
    expect(manifest!.sha256).toBe(source.sha256);
    expect(manifest!.files).toEqual(source.files);
    expect(manifest!.files).toContain('SKILL.md');
    expect(manifest!.files.some((file) => file.startsWith('references/'))).toBe(true);
    const raw = JSON.parse(readFileSync(join(target, MANIFEST_FILE), 'utf8')) as { version?: string };
    expect(raw.version).toBeTruthy();
  });

  it('--check 通过，篡改后报 SKILL_STALE，重装后恢复', () => {
    const cwd = tempCwd();
    expect(() => install(['--skills', '--check'])).toThrow(UserError);
    install(['--skills']);
    expect(() => install(['--skills', '--check'])).not.toThrow();

    const target = skillTargetDir(false, cwd, cwd);
    writeFileSync(join(target, 'SKILL.md'), 'tampered\n', 'utf8');
    try {
      install(['--skills', '--check']);
      expect.unreachable('应当报过期');
    } catch (cause) {
      expect(cause).toBeInstanceOf(UserError);
      expect((cause as UserError).code).toBe('SKILL_STALE');
    }
    install(['--skills']);
    expect(() => install(['--skills', '--check'])).not.toThrow();
  });

  it('缺少 --skills 报用法错误，不写文件', () => {
    const cwd = tempCwd();
    expect(() => install([])).toThrow('install --skills');
    expect(existsSync(join(cwd, '.agents'))).toBe(false);
  });

  it('拒绝未知参数', () => {
    tempCwd();
    expect(() => install(['--skills', '--wat'])).toThrow('未知参数');
  });
});