/** 桌面端默认工作空间记录读取与启动参数构造。 */
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface DefaultWorkspaceOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  tempRoot?: string;
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * 读取 SiYuan 在 `~/.config/siyuan/workspace.json` 中记录的最后存在的默认工作空间。
 * 已删除/不可访问的条目以及系统临时目录下的测试工作空间会被跳过。
 */
export function findLastSiyuanWorkspace(options: DefaultWorkspaceOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const home = options.home?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  if (!home) return undefined;
  const workspaceFile = resolve(home, '.config', 'siyuan', 'workspace.json');
  const tempRoot = options.tempRoot?.trim() || tmpdir();
  let values: unknown;
  try {
    values = JSON.parse(readFileSync(workspaceFile, 'utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(values)) return undefined;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value: unknown = values[index];
    if (typeof value !== 'string' || !isAbsolute(value)) continue;
    const candidate = resolve(value);
    if (isWithinDirectory(candidate, tempRoot)) continue;
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      // skip missing/inaccessible workspace entries
    }
  }
  return undefined;
}

export interface ElectronLaunchArgsOptions {
  workspace?: string | undefined;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  port?: number;
  home?: string;
  tempRoot?: string;
}

/**
 * 构造 Electron 启动参数。未显式指定工作空间或环境变量时，
 * 复用思源上次记录且仍存在的工作空间，保留主题与个人插件配置。
 */
export function buildElectronLaunchArgs(options: ElectronLaunchArgsOptions = {}): string[] {
  const env = options.env ?? process.env;
  const configuredWorkspace = options.workspace?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_WORKSPACE?.trim();
  const args: string[] = [];
  if (configuredWorkspace) {
    const workspaceDir = resolve(options.cwd ?? process.cwd(), configuredWorkspace);
    mkdirSync(workspaceDir, { recursive: true });
    args.push(`--workspace=${workspaceDir}`);
  } else {
    const lastWorkspace = findLastSiyuanWorkspace({
      env,
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.tempRoot === undefined ? {} : { tempRoot: options.tempRoot }),
    });
    if (lastWorkspace) args.push(`--workspace=${lastWorkspace}`);
  }
  if (options.port) args.push(`--port=${options.port}`);
  return args;
}
