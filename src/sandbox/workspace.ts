/** 工作空间派生。默认只复制实文件，写入共享目录需调用方主动选择。 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EnvironmentError, UserError, describeError } from '../utils/errors.ts';
import { isRecord } from '../utils/util.ts';
import { safeSegment, type SandboxKind } from './package.ts';

export interface WorkspaceOptions {
  notebookIds?: string[] | undefined;
  linkAssets?: boolean | undefined;
  linkDirs?: string[] | undefined;
  minimal?: boolean | undefined;
}

interface WorkspaceInput extends WorkspaceOptions {
  sourceWorkspace: string;
  rootDir: string;
  kind: SandboxKind;
  packageName: string;
  platform?: NodeJS.Platform;
  signal?: AbortSignal | undefined;
  log?: (message: string) => void;
}

const NOTEBOOK_ID_PATTERN = /^\d{14}-[a-z0-9]{7}$/i;
const COPY_LIMIT = 512 * 1024 * 1024;
const RESERVED = new Set(['storage', 'themes', 'plugins', 'assets', 'emojis']);

/** 计算目录大小；超过 capBytes 立即提前中止遍历，避免扫描超大笔记本。 */
async function dirSizeBounded(dir: string, capBytes: number, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += (await fs.stat(full)).size;
        } catch {
          // 忽略统计期间消失的文件
        }
        if (total > capBytes) return total;
      }
    }
  }
  return total;
}

async function notebooks(data: string, entries: Set<string>, input: WorkspaceInput): Promise<string[]> {
  const requested = input.notebookIds;
  const ids = requested === undefined ? entries : new Set(requested.map((id) => id.trim()));
  let smallest = Infinity;
  let chosen: string | undefined;
  for (const id of ids) {
    input.signal?.throwIfAborted();
    if (!NOTEBOOK_ID_PATTERN.test(id) || !entries.has(id)) {
      if (requested) throw new UserError('无效的笔记本 ID 或目录：' + id, 'INVALID_ARGUMENT');
      continue;
    }
    const dir = path.join(data, id);
    try {
      const conf: unknown = JSON.parse(await fs.readFile(path.join(dir, '.siyuan', 'conf.json'), 'utf8'));
      if (!isRecord(conf) || conf.encrypted === true) throw new Error('笔记本加密或配置无效');
    } catch {
      if (requested) throw new UserError('笔记本加密或配置不可读：' + id, 'INVALID_ARGUMENT');
      continue;
    }
    if (requested) continue;
    const size = await dirSizeBounded(dir, smallest, input.signal);
    if (size < smallest) {
      smallest = size;
      chosen = id;
    }
  }
  return requested ? [...ids] : chosen ? [chosen] : [];
}

async function directories(dir: string): Promise<Set<string>> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
}

export async function prepareSandboxWorkspace(input: WorkspaceInput): Promise<void> {
  const { kind, signal, rootDir, sourceWorkspace: source } = input;
  signal?.throwIfAborted();
  const platform = input.platform ?? process.platform;
  const packageName = safeSegment(input.packageName, 'packageName');
  const ws = path.join(rootDir, 'ws');
  const data = path.join(source, 'data');
  const dest = path.join(ws, 'data');
  const packageDir = kind === 'theme' ? 'themes' : 'plugins';
  const install = path.join(dest, packageDir, packageName);
  if (input.minimal && (input.notebookIds?.length || input.linkDirs?.length || input.linkAssets)) {
    throw new UserError('minimal 不支持指定笔记本或共享目录', 'INVALID_ARGUMENT');
  }
  const entries = input.minimal ? new Set<string>() : await directories(data);
  const links = new Set<string>();
  for (const raw of input.linkDirs ?? []) {
    const name = safeSegment(raw, 'linkDirs');
    if (RESERVED.has(name.toLowerCase()) || NOTEBOOK_ID_PATTERN.test(name) || !entries.has(name)) {
      throw new UserError('linkDirs 仅允许额外的普通资源子目录：' + name, 'INVALID_ARGUMENT');
    }
    links.add(name);
  }
  if (input.linkAssets) {
    if (!entries.has('assets')) throw new UserError('共享附件需要源工作空间中的 data/assets 实目录', 'INVALID_ARGUMENT');
    links.add('assets');
  }

  await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(ws, { mode: 0o700 });
  await fs.mkdir(path.join(rootDir, 'home'), { mode: 0o700 });
  await fs.mkdir(path.join(ws, 'conf', 'appearance'), { recursive: true });
  for (const dir of ['themes', 'plugins', 'storage']) {
    await fs.mkdir(path.join(dest, dir), { recursive: true });
  }
  await fs.mkdir(install);
  const expected = path.join(await fs.realpath(ws), 'data', packageDir, packageName);
  if (await fs.realpath(install) !== expected || !(await fs.lstat(install)).isDirectory()) {
    throw new EnvironmentError('开发目录必须是沙盒内的独立实目录', 'SANDBOX_START_FAILED');
  }
  if (!links.has('assets')) await fs.mkdir(path.join(dest, 'assets'));

  let conf: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(path.join(source, 'conf', 'conf.json'), 'utf8'));
    if (!isRecord(parsed)) throw new Error('not an object');
    conf = input.minimal ? { appearance: parsed.appearance, lang: parsed.lang } : parsed;
  } catch (cause) {
    throw new EnvironmentError('源工作空间配置不可读：' + source + '（' + describeError(cause) + '）', 'SOURCE_WORKSPACE_INVALID');
  }
  conf.sync = { enabled: false };
  conf.accessAuthCode = '';
  for (const key of ['uiLayout', 'api', 'repo', 'user']) delete conf[key];
  await fs.writeFile(path.join(ws, 'conf', 'conf.json'), JSON.stringify(conf, null, '\t') + '\n', { mode: 0o600 });

  // cp 默认保留嵌套符号链接，必须显式跳过，以免复制出的文件仍写回源目录。
  let copied = 0;
  const copy = async (from: string, to: string): Promise<void> => {
    await fs.cp(from, to, {
      recursive: true,
      filter: async (file) => {
        signal?.throwIfAborted();
        const stat = await fs.lstat(file);
        if (stat.isDirectory()) return true;
        if (stat.isFile()) {
          copied += stat.size;
          if (copied > COPY_LIMIT) {
            throw new EnvironmentError('派生文件超过 512 MiB，请使用 minimal、减少笔记本或指定更小的源工作空间', 'SANDBOX_START_FAILED');
          }
          return true;
        }
        input.log?.('跳过链接或特殊文件：' + file);
        return false;
      },
    });
  };
  const appearance = path.join(source, 'conf', 'appearance');
  // 外部 conf 链接会导致内核拒绝提供语言包。
  for (const name of await directories(appearance)) {
    await copy(path.join(appearance, name), path.join(ws, 'conf', 'appearance', name));
  }
  if (input.minimal) return;
  if (entries.has('storage') && (await directories(path.join(data, 'storage'))).has('petal')) {
    await copy(path.join(data, 'storage', 'petal'), path.join(dest, 'storage', 'petal'));
  }
  for (const name of await notebooks(data, entries, input)) {
    await copy(path.join(data, name), path.join(dest, name));
  }
  if (entries.has('emojis')) await copy(path.join(data, 'emojis'), path.join(dest, 'emojis'));
  for (const dir of ['themes', 'plugins']) {
    if (!entries.has(dir)) continue;
    for (const name of await directories(path.join(data, dir))) {
      const target = path.join(dest, dir, name);
      // 私有目录已先创建。让文件系统识别大小写、短名等指向同一目录的别名。
      if (dir === packageDir && (name === packageName ||
          (platform === 'win32' && name.toLowerCase() === packageName.toLowerCase()) ||
          existsSync(target))) continue;
      await copy(path.join(data, dir, name), target);
    }
  }
  for (const name of links) {
    signal?.throwIfAborted();
    try {
      await fs.symlink(path.resolve(data, name), path.join(dest, name), platform === 'win32' ? 'junction' : 'dir');
    } catch (cause) {
      throw new EnvironmentError('无法共享资源目录 ' + name + '：' + describeError(cause), 'SANDBOX_START_FAILED');
    }
  }
}
