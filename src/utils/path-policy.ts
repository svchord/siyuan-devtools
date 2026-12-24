/**
 * 文件路径策略：写盘工具（take_screenshot 的 filePath）与上传读取路径限制在允许的根目录下。
 *
 * 默认根：server cwd 与系统临时目录；可用 --filesystem-root 追加；
 * --allow-unrestricted-paths 显式放开（对应 chrome-devtools-mcp 的 validatePath）。
 * 校验前对最近的已存在祖先做 realpath，防止 symlink 把写入引到根目录之外。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './errors.ts';

export interface PathPolicyOptions {
  roots?: string[];
  allowUnrestrictedPaths?: boolean;
  cwd?: string;
  tmpdir?: string;
}

/** 对 target 的最近存在祖先做 realpath，再把尚不存在的尾部拼回去。 */
export function canonicalizePath(target: string): string {
  const tail: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function comparable(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

export class PathPolicy {
  readonly #roots: string[];
  readonly #unrestricted: boolean;
  readonly #cwd: string;

  constructor(options: PathPolicyOptions = {}) {
    this.#cwd = path.resolve(options.cwd ?? process.cwd());
    this.#unrestricted = options.allowUnrestrictedPaths === true;
    const raw = [this.#cwd, options.tmpdir ?? os.tmpdir(), ...(options.roots ?? [])];
    this.#roots = [...new Set(raw.map((root) => path.resolve(root)))];
  }

  get roots(): string[] {
    return [...this.#roots];
  }

  /** 解析并校验读写路径；不在允许范围内时抛 UserError('PATH_NOT_ALLOWED')。 */
  resolve(filePath: string, kind: 'write' | 'read' = 'write'): string {
    const resolved = path.resolve(this.#cwd, filePath);
    if (this.#unrestricted) return resolved;
    const canonical = comparable(canonicalizePath(resolved));
    for (const root of this.#roots) {
      const canonicalRoot = comparable(canonicalizePath(root));
      const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
      if (canonical === canonicalRoot || canonical.startsWith(prefix)) return resolved;
    }
    const label = kind === 'read' ? '上传读取' : '写入';
    throw new UserError(
      `路径不在允许的${label}范围内：${filePath}。允许的根目录：${this.#roots.join('、')}；` +
        '可传 --filesystem-root 追加目录，或显式开启 --allow-unrestricted-paths。',
      'PATH_NOT_ALLOWED'
    );
  }
}
