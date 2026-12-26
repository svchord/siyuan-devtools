/** 按 worktree 的 public 清单确定构建目标，显式参数必须与清单一致。 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { UserError, describeError } from '../utils/errors.ts';
import { isRecord } from '../utils/util.ts';

export type SandboxKind = 'theme' | 'plugin';

export function safeSegment(value: string, label: string): string {
  const name = value.trim();
  if (!name || name.endsWith('.') || /[/\\:\0*?"<>|]/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new UserError(label + ' 必须是有效的单段目录名', 'INVALID_ARGUMENT');
  }
  return name;
}

export function resolvePackage(args: {
  worktree?: string | undefined;
  kind?: SandboxKind | undefined;
  packageName?: string | undefined;
}): { kind: SandboxKind; packageName: string } {
  let { kind, packageName } = args;
  const worktree = args.worktree?.trim();
  if (worktree) {
    if (!statSync(worktree, { throwIfNoEntry: false })?.isDirectory()) {
      throw new UserError('worktree 目录不存在：' + worktree, 'INVALID_ARGUMENT');
    }
    const candidates = (['theme', 'plugin'] as const).filter((item) =>
      existsSync(path.resolve(worktree, 'public', item + '.json'))
    );
    if (!kind && candidates.length === 1) kind = candidates[0];
    if (kind && candidates.length) {
      const manifest = path.resolve(worktree, 'public', kind + '.json');
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
      } catch (cause) {
        throw new UserError('读取包清单失败 ' + manifest + '：' + describeError(cause), 'INVALID_ARGUMENT');
      }
      const name = isRecord(parsed) && typeof parsed.name === 'string' ? parsed.name.trim() : '';
      if (!name || (packageName !== undefined && packageName.trim() !== name)) {
        throw new UserError('清单 name 缺失或与 packageName 不一致：' + manifest, 'INVALID_ARGUMENT');
      }
      packageName = name;
    }
  }
  if (!kind || !packageName) {
    throw new UserError('无法确定开发包，请提供含 public 清单的 worktree 或指定 kind 和 packageName', 'INVALID_ARGUMENT');
  }
  return { kind, packageName: safeSegment(packageName, 'packageName') };
}
