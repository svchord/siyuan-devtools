/**
 * 分发 skill：把 `skills/siyuan-devtools/` 整个目录（入口 SKILL.md +
 * references/）装到 `.agents/skills/siyuan-devtools/`。
 *
 * 安装后写 `.installed.json`（版本 + 文件列表 + sha256 目录摘要），
 * `install --skills --check` 可校验安装是否过期或被篡改。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvironmentError, UserError } from '../core/errors.ts';

/** 包内 skill 名称（目录名）。 */
export const SKILL_NAME = 'siyuan-devtools';

/** 安装清单文件名。 */
export const MANIFEST_FILE = '.installed.json';

export interface SkillManifest {
  name: string;
  version: string;
  sha256: string;
  files: string[];
  installedAt: string;
}

function note(message: string): void {
  console.error(message);
}

/** 包根目录。产物布局：dist/commands/install.js → 上两级。 */
export function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** 内置 skill 源目录。 */
export function skillSourceDir(): string {
  return join(packageRoot(), 'skills', SKILL_NAME);
}

/** 读取包版本（package.json）。 */
export function packageVersion(): string {
  try {
    const data = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version?: unknown };
    return typeof data.version === 'string' ? data.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 安装目标目录。 */
export function skillTargetDir(global: boolean, cwd: string = process.cwd(), home: string = homedir()): string {
  return global
    ? join(home, '.agents', 'skills', SKILL_NAME)
    : join(cwd, '.agents', 'skills', SKILL_NAME);
}

/** 递归列出目录下所有文件（相对路径，POSIX 分隔符，排序）。 */
function listFiles(root: string, current: string = root, out: string[] = []): string[] {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) listFiles(root, full, out);
    else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
  }
  return out.sort();
}

/** 目录内容摘要：按相对路径排序后依次哈希 `路径\0内容\0`；可排除若干相对路径。 */
export function digestDir(dir: string, exclude: readonly string[] = []): { sha256: string; files: string[] } {
  const files = listFiles(dir).filter((file) => !exclude.includes(file));
  const hash = createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(dir, ...rel.split('/'))));
    hash.update('\0');
  }
  return { sha256: hash.digest('hex'), files };
}

/** 读安装清单；缺失或损坏返回 null。 */
export function readManifest(dir: string): SkillManifest | null {
  try {
    const data = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) as Partial<SkillManifest>;
    if (
      data.name !== SKILL_NAME ||
      typeof data.version !== 'string' ||
      typeof data.sha256 !== 'string' ||
      !Array.isArray(data.files) ||
      !data.files.every((item) => typeof item === 'string')
    ) {
      return null;
    }
    return {
      name: data.name,
      version: data.version,
      sha256: data.sha256,
      files: data.files,
      installedAt: typeof data.installedAt === 'string' ? data.installedAt : '',
    };
  } catch {
    return null;
  }
}

/** 解析 install 的简单 flag 参数。 */
function parseFlags(argv: string[]): Set<string> {
  const allowed = new Set(['--skills', '--global', '--check']);
  const flags = new Set<string>();
  for (const arg of argv) {
    if (!allowed.has(arg)) throw new UserError(`未知参数：${arg}（可用：--skills --global --check）`);
    flags.add(arg);
  }
  return flags;
}

export function install(argv: string[]): void {
  const flags = parseFlags(argv);
  if (!flags.has('--skills')) throw new UserError('目前只支持 install --skills');
  const source = skillSourceDir();
  if (!existsSync(join(source, 'SKILL.md'))) {
    throw new UserError(`读不到内置 skill：${source}`);
  }
  const digest = digestDir(source);
  const version = packageVersion();
  const targetDir = skillTargetDir(flags.has('--global'));

  if (flags.has('--check')) {
    if (!existsSync(join(targetDir, 'SKILL.md'))) {
      throw new UserError(`未安装 skill：${targetDir}；先运行 siyuan-devtools install --skills`, 'SKILL_NOT_INSTALLED');
    }
    const manifest = readManifest(targetDir);
    const current = digestDir(targetDir, [MANIFEST_FILE]);
    if (!manifest || manifest.sha256 !== digest.sha256 || manifest.version !== version || current.sha256 !== digest.sha256) {
      throw new UserError(
        `skill 已过期或缺少校验信息：${targetDir}（期望 v${version} ${digest.sha256.slice(0, 12)}，实际 ${manifest ? `v${manifest.version} ${manifest.sha256.slice(0, 12)}` : '无清单'}）；重新运行 siyuan-devtools install --skills`,
        'SKILL_STALE'
      );
    }
    note(`skill 已是最新：${targetDir}（v${version}，${digest.files.length} 个文件）`);
    return;
  }

  try {
    mkdirSync(targetDir, { recursive: true });
    const previous = readManifest(targetDir);
    if (previous) {
      for (const rel of previous.files) {
        if (!digest.files.includes(rel)) rmSync(join(targetDir, ...rel.split('/')), { force: true });
      }
    }
    for (const rel of digest.files) {
      const dest = join(targetDir, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(source, ...rel.split('/')), dest);
    }
    const manifest: SkillManifest = {
      name: SKILL_NAME,
      version,
      sha256: digest.sha256,
      files: digest.files,
      installedAt: new Date().toISOString(),
    };
    writeFileSync(join(targetDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } catch (cause) {
    throw new EnvironmentError(
      `写不了 skill 文件：${targetDir}（${cause instanceof Error ? cause.message : String(cause)}）`,
      'SKILL_INSTALL_FAILED'
    );
  }
  note(`已安装 skill：${targetDir}（v${version}，${digest.files.length} 个文件，sha256 ${digest.sha256.slice(0, 12)}）`);
  note(`MCP 入口：${join(packageRoot(), 'dist', 'mcp.js')}`);
}

/** 供测试确认目录存在且非空（不参与运行逻辑）。 */
export function isSkillDir(dir: string): boolean {
  return existsSync(dir) && statSync(dir).isDirectory() && existsSync(join(dir, 'SKILL.md'));
}