/** 输出路径策略：默认只允许 cwd / 临时目录 / 显式 root，且防 symlink 逃逸。 */
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathPolicy } from '../src/utils/path-policy.ts';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('PathPolicy', () => {
  const dirs: string[] = [];
  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'syd-path-'));
    dirs.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('允许 cwd、tmpdir 与额外 root 内的路径（含尚不存在的子目录）', () => {
    const cwd = makeDir();
    const tmp = makeDir();
    const extra = makeDir();
    const outside = makeDir();
    const policy = new PathPolicy({ cwd, tmpdir: tmp, roots: [extra] });

    expect(policy.resolve('shots/a.png')).toBe(join(cwd, 'shots', 'a.png'));
    expect(policy.resolve(join(tmp, 'x.png'))).toBe(join(tmp, 'x.png'));
    expect(policy.resolve(join(extra, 'nested', 'y.png'))).toBe(join(extra, 'nested', 'y.png'));
    expect(codeOf(() => policy.resolve(join(outside, 'z.png')))).toBe('PATH_NOT_ALLOWED');
  });

  it('前缀相似的兄弟目录不会被误判为在根目录内', () => {
    const parent = makeDir();
    const cwd = join(parent, 'root');
    const sibling = join(parent, 'root2');
    const policy = new PathPolicy({ cwd, tmpdir: makeDir() });
    expect(codeOf(() => policy.resolve(join(sibling, 'x.png')))).toBe('PATH_NOT_ALLOWED');
  });

  it('allowUnrestrictedPaths 显式放开任意路径', () => {
    const outside = makeDir();
    const policy = new PathPolicy({ cwd: makeDir(), tmpdir: makeDir(), allowUnrestrictedPaths: true });
    expect(policy.resolve(join(outside, 'z.png'))).toBe(join(outside, 'z.png'));
  });

  it('symlink 指向根目录之外会被拒绝', () => {
    const cwd = makeDir();
    const outside = makeDir();
    const link = join(cwd, 'escape');
    try {
      symlinkSync(outside, link, 'junction');
    } catch {
      return; // 平台不支持创建链接时跳过
    }
    const policy = new PathPolicy({ cwd, tmpdir: makeDir() });
    expect(codeOf(() => policy.resolve(join(link, 'z.png')))).toBe('PATH_NOT_ALLOWED');
  });
});
