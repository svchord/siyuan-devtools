/** 桌面端与独立内核可执行文件候选与解析。 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { EnvironmentError } from '../utils/errors.ts';

/** 按优先级排列的桌面端可执行文件候选路径。 */
export function electronExecutableCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  explicitPath?: string | undefined
): string[] {
  const explicit = explicitPath?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_PATH?.trim();
  // 候选路径必须按目标平台解析：测试会在 Linux/Windows 上模拟 win32 环境。
  const targetPath = platform === 'win32' ? win32 : posix;
  const list: string[] = [];
  if (explicit) list.push(explicit);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim();
    const programFilesX86 = env['ProgramFiles(x86)']?.trim() || env['PROGRAMFILES(X86)']?.trim();
    if (localAppData) list.push(targetPath.join(localAppData, 'Programs', 'SiYuan', 'SiYuan.exe'));
    if (programFiles) list.push(targetPath.join(programFiles, 'SiYuan', 'SiYuan.exe'));
    if (programFilesX86) list.push(targetPath.join(programFilesX86, 'SiYuan', 'SiYuan.exe'));
  } else if (platform === 'darwin') {
    const home = env.HOME?.trim() || homedir();
    list.push('/Applications/SiYuan.app/Contents/MacOS/SiYuan');
    list.push(targetPath.join(home, 'Applications', 'SiYuan.app', 'Contents', 'MacOS', 'SiYuan'));
  } else {
    const home = env.HOME?.trim() || homedir();
    list.push('/opt/SiYuan/siyuan', '/opt/SiYuan/SiYuan', '/usr/bin/siyuan', '/usr/local/bin/siyuan');
    list.push(targetPath.join(home, 'Applications', 'SiYuan', 'siyuan'));
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of pathValue.split(targetPath.delimiter).filter(Boolean)) {
    list.push(targetPath.join(dir, platform === 'win32' ? 'SiYuan.exe' : 'siyuan'));
  }
  return [...new Set(list)];
}

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  executablePath?: string | undefined;
}

/** 查找可启动的桌面端可执行文件；显式路径无效时明确报错，不回退其它安装。 */
export function resolveElectronExecutable(options: ResolveExecutableOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const explicit = options.executablePath?.trim() || env.SIYUAN_DEVTOOLS_ELECTRON_PATH?.trim();
  if (explicit) {
    if (exists(explicit)) return explicit;
    throw new EnvironmentError(`桌面客户端可执行文件不存在：${explicit}（--electron-path / SIYUAN_DEVTOOLS_ELECTRON_PATH）`, 'ELECTRON_NOT_FOUND');
  }
  const candidates = electronExecutableCandidates(platform, env);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new EnvironmentError(
    `找不到 SiYuan 桌面客户端可执行文件；请安装桌面端，或设置 --electron-path / SIYUAN_DEVTOOLS_ELECTRON_PATH`,
    'ELECTRON_NOT_FOUND'
  );
}

export interface SiyuanKernelPaths {
  kernelPath: string;
  resourcesDir: string;
}

export interface ResolveSiyuanKernelPathsOptions {
  kernelPath?: string | undefined;
  electronPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  platform?: NodeJS.Platform | undefined;
  exists?: ((path: string) => boolean) | undefined;
}

/** 从桌面端可执行文件位置或显式 kernelPath 解析独立内核二进制与 resources 目录（含 appearance/langs）。 */
export function resolveSiyuanKernelPaths(options: ResolveSiyuanKernelPathsOptions = {}): SiyuanKernelPaths {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? win32 : posix;
  const exists = options.exists ?? existsSync;
  const explicitKernel = options.kernelPath?.trim();
  const kernelExeNames = platform === 'win32' ? ['SiYuan-Kernel.exe'] : ['SiYuan-Kernel', 'siyuan'];

  if (explicitKernel) {
    const kernelPath = pathApi.resolve(explicitKernel);
    if (!exists(kernelPath)) {
      throw new EnvironmentError(`思源内核可执行文件不存在：${kernelPath}`, 'KERNEL_NOT_FOUND');
    }
    const exeDir = pathApi.dirname(kernelPath);
    const resourcesDir = pathApi.basename(exeDir) === 'kernel' ? pathApi.dirname(exeDir) : exeDir;
    return { kernelPath, resourcesDir };
  }

  // 透传 platform/env/exists 依赖注入，避免跨平台测试落回宿主真实 fs 探测。
  const executablePath = resolveElectronExecutable({
    platform,
    exists,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.electronPath ? { executablePath: options.electronPath } : {}),
  });
  const exeDir = pathApi.dirname(executablePath);
  const resourcesCandidates = platform === 'darwin'
    ? [pathApi.join(pathApi.dirname(exeDir), 'Resources'), pathApi.join(exeDir, 'resources')]
    : [pathApi.join(exeDir, 'resources'), exeDir];
  for (const resourcesDir of resourcesCandidates) {
    for (const exeName of kernelExeNames) {
      const candidate = pathApi.join(resourcesDir, 'kernel', exeName);
      if (exists(candidate) && exists(pathApi.join(resourcesDir, 'appearance', 'langs'))) {
        return { kernelPath: candidate, resourcesDir };
      }
    }
  }
  throw new EnvironmentError(
    `无法从桌面客户端安装目录定位 SiYuan 内核（已检查 ${executablePath} 旁的 resources/kernel）：请通过 --kernel-path 参数显式指定 SiYuan-Kernel 可执行文件路径`,
    'KERNEL_NOT_FOUND'
  );
}
