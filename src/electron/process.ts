/** 桌面端运行进程探测（best-effort）。 */
import { execFileSync } from 'node:child_process';

/** 尽力检查是否有思源桌面端进程在运行。 */
export function findRunningSiyuanProcess(platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === 'win32') {
      const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq SiYuan.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return /"SiYuan\.exe"/i.test(output);
    }
    for (const name of ['siyuan', 'SiYuan']) {
      try {
        execFileSync('pgrep', ['-x', name], { stdio: 'ignore', timeout: 1500 });
        return true;
      } catch {
        // try next name
      }
    }
  } catch {
    // process detection is best-effort
  }
  return false;
}
