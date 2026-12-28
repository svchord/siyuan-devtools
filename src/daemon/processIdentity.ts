/** 进程存活与身份探测（Linux /proc、Windows CIM、其它平台 ps）及有界短期缓存。 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { IS_WINDOWS } from './runtime.ts';

export interface DaemonProcessIdentity {
  commandLine: string | null;
  startedAt: string | null;
}

const MAX_IDENTITY_CACHE = 128;
const identityCache = new Map<number, { at: number; value: DaemonProcessIdentity | null }>();

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const ep = error instanceof Error && 'code' in error && error.code === 'EPERM';
    if (!ep) identityCache.delete(pid);
    return ep;
  }
}

export function readProcessIdentityDirect(pid: number): DaemonProcessIdentity | null {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      // 去掉 pid(1) 与 comm(2) 后，字段 22（starttime）在索引 19。
      const processStart = afterComm[19] ?? null;
      let commandLine: string | null = null;
      try {
        commandLine = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      } catch {
        commandLine = null;
      }
      return { commandLine, startedAt: processStart };
    } catch {
      return null;
    }
  }
  if (IS_WINDOWS) {
    try {
      const raw = childProcess.execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}") | Select-Object CommandLine,CreationDate | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4_000 }
      ).trim();
      if (!raw) return { commandLine: '', startedAt: null };
      const parsed = JSON.parse(raw) as { CommandLine?: unknown; CreationDate?: unknown };
      return {
        commandLine: typeof parsed.CommandLine === 'string' ? parsed.CommandLine : '',
        startedAt: parsed.CreationDate !== undefined && parsed.CreationDate !== null ? String(parsed.CreationDate) : null,
      };
    } catch {
      return null;
    }
  }
  try {
    const startedAt = childProcess
      .execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf-8', timeout: 3_000 })
      .trim();
    const commandLine = childProcess
      .execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8', timeout: 3_000 })
      .trim();
    return { startedAt: startedAt || null, commandLine };
  } catch {
    return null;
  }
}

function readProcessIdentityCached(pid: number): DaemonProcessIdentity | null {
  const now = Date.now();
  const cached = identityCache.get(pid);
  if (cached && now - cached.at < 2_000) return cached.value;
  const value = readProcessIdentityDirect(pid);
  if (identityCache.size >= MAX_IDENTITY_CACHE) {
    const oldest = identityCache.keys().next().value as number | undefined;
    if (oldest !== undefined) identityCache.delete(oldest);
  }
  identityCache.set(pid, { at: now, value });
  return value;
}

export function isDaemonProcess(pid: number): boolean {
  const commandLine = readProcessIdentityCached(pid)?.commandLine?.trim();
  // 读取不到命令行时按 daemon 处理，避免容器/权限限制下误判导致误杀。
  if (!commandLine) return true;
  return /[\\/]daemon[\\/]daemon\.(?:js|ts|mjs|cjs)/.test(commandLine);
}
