/**
 * daemon 启动锁：staging 目录写好完整 owner.json 后原子 rename 发布；死锁回收与 release 走隔离区复核。
 * 回收与隔离复核用于缩小竞态窗口，避免误删或覆盖已替换的新持有者目录。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  IS_WINDOWS,
  assertSecureRuntimeDir,
  assertValidSessionId,
  getLockFilePath,
  isEnoent,
  readOwnedTextFile,
} from './runtime.ts';
import {
  isProcessAlive,
  readProcessIdentityDirect,
  type DaemonProcessIdentity,
} from './processIdentity.ts';

export interface DaemonLockHandle {
  readonly path: string;
  readonly token: string;
  /** 当前锁路径的 owner token 是否仍是本持有者。 */
  isHeld(): boolean;
  /** 核对 token 后经原子 rename 隔离区释放；不影响其它持有者的新目录。 */
  release(): void;
}

interface LockOwnerRecord {
  pid: number;
  token: string;
  startedAt: string;
  /** 进程启动时间标识：PID 被无关进程复用时据此识别旧记录已死。 */
  processStartedAt: string | null;
}

export interface AcquireDaemonLockOptions {
  pid?: number;
  token?: string;
  isProcessAlive?: (pid: number) => boolean;
  getProcessIdentity?: (pid: number) => DaemonProcessIdentity | null;
  /** 测试注入 owner.json 写盘失败；默认 wx/0600 写入。 */
  writeOwnerFile?: (filePath: string, content: string) => void;
}

interface LockSnapshot {
  exists: boolean;
  raw: string | null;
  owner: LockOwnerRecord | null;
}

function parseLockOwner(raw: string | null): LockOwnerRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LockOwnerRecord>;
    if (
      typeof value.pid !== 'number' ||
      !Number.isInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.token !== 'string' ||
      value.token === ''
    ) {
      return null;
    }
    return {
      pid: value.pid,
      token: value.token,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
      processStartedAt:
        typeof value.processStartedAt === 'string' && value.processStartedAt !== '' ? value.processStartedAt : null,
    };
  } catch {
    return null;
  }
}

function isLockOwnerAlive(
  owner: LockOwnerRecord | null,
  options: AcquireDaemonLockOptions
): boolean {
  if (!owner) return false;
  const alive = (options.isProcessAlive ?? isProcessAlive)(owner.pid);
  if (!alive) return false;
  if (!owner.processStartedAt) return true;
  // owner 比对始终非缓存直读进程启动时间。
  const identity = (options.getProcessIdentity ?? readProcessIdentityDirect)(owner.pid);
  if (identity?.startedAt) return identity.startedAt === owner.processStartedAt;
  return true;
}

function readLegacyLockText(filePath: string): string {
  if (IS_WINDOWS) return fs.readFileSync(filePath, 'utf8');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readLockSnapshot(lockPath: string): LockSnapshot {
  try {
    const stats = fs.lstatSync(lockPath);
    if (stats.isDirectory()) {
      const raw = readOwnedTextFile(path.join(lockPath, 'owner.json'), 'daemon 锁文件');
      return { exists: true, raw, owner: parseLockOwner(raw) };
    }
    if (stats.isFile()) {
      // 兼容旧版追加式锁文件（视为历史遗留，交由存活 PID 校验或回收）。
      const text = readLegacyLockText(lockPath);
      const lastJson = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('{') && !line.includes('"type":"release"'))
        .at(-1);
      return { exists: true, raw: text, owner: parseLockOwner(lastJson ?? null) };
    }
    return { exists: true, raw: null, owner: null };
  } catch (error) {
    if (isEnoent(error)) return { exists: false, raw: null, owner: null };
    throw error;
  }
}

function isSameSnapshot(lockPath: string, beforeRaw: string | null): boolean {
  try {
    const stats = fs.lstatSync(lockPath);
    if (stats.isDirectory()) {
      return readOwnedTextFile(path.join(lockPath, 'owner.json'), 'daemon 锁文件') === beforeRaw;
    }
    if (stats.isFile()) return readLegacyLockText(lockPath) === beforeRaw;
    return false;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

function isRenameContentionError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTDIR';
}

function writeOwnerDefault(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

export function acquireDaemonLock(
  sessionId: string,
  options: AcquireDaemonLockOptions = {}
): DaemonLockHandle | null {
  assertValidSessionId(sessionId);
  const lockPath = getLockFilePath(sessionId);
  const runtimeDir = path.dirname(lockPath);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);

  const pid = options.pid ?? process.pid;
  const token = options.token ?? randomUUID();
  const startedAt = new Date().toISOString();
  const processStartedAt = (options.getProcessIdentity ?? readProcessIdentityDirect)(pid)?.startedAt ?? null;
  const record: LockOwnerRecord = { pid, token, startedAt, processStartedAt };
  const writeOwner = options.writeOwnerFile ?? writeOwnerDefault;

  const isQuarantineOwned = (dir: string, expectedToken: string | null): boolean => {
    try {
      const raw = fs.readFileSync(path.join(dir, 'owner.json'), 'utf8');
      const owner = parseLockOwner(raw);
      return expectedToken === null ? owner === null : owner?.token === expectedToken;
    } catch {
      return expectedToken === null;
    }
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = readLockSnapshot(lockPath);
    if (existing.exists) {
      if (isLockOwnerAlive(existing.owner, options)) return null;
      // 存活/启动时间查询可能较慢：改名隔离前复核快照未变，避免把已替换的新持有者目录临时搬走。
      if (!isSameSnapshot(lockPath, existing.raw)) continue;

      const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
      try {
        fs.renameSync(lockPath, quarantine);
      } catch (error) {
        if (isEnoent(error)) continue;
        if (isRenameContentionError(error) && attempt < 4) continue;
        throw error;
      }
      if (isSameSnapshot(quarantine, existing.raw) && !isLockOwnerAlive(readLockSnapshot(quarantine).owner, options)) {
        fs.rmSync(quarantine, { recursive: true, force: true });
        continue;
      }
      try {
        fs.renameSync(quarantine, lockPath);
      } catch {
        // 新 holder 已重新占位时保留隔离目录，不覆盖对方。
      }
      return null;
    }

    // lockPath 尚不存在：先在同级私有 staging 目录写好完整 owner.json，再原子 rename 发布，
    // 竞争者不会在共享 lockPath 上看到空目录而把半初始化锁当死锁回收。
    const stagingDir = fs.mkdtempSync(`${lockPath}.pending-`);
    let published = false;
    try {
      if (!IS_WINDOWS) fs.chmodSync(stagingDir, 0o700);
      writeOwner(path.join(stagingDir, 'owner.json'), JSON.stringify(record));
      try {
        fs.renameSync(stagingDir, lockPath);
        published = true;
      } catch (error) {
        // 并发发布冲突（Windows EPERM/EACCES/EEXIST/ENOTEMPTY 或目标为文件 ENOTDIR）仅当目标确实存在时按竞争处理。
        if (isRenameContentionError(error) && readLockSnapshot(lockPath).exists) continue;
        throw error;
      }
    } finally {
      // 仅清理本次未成功发布的 staging；发布成功后 staging 路径已随 rename 消失，也绝不误删新锁。
      if (!published) fs.rmSync(stagingDir, { recursive: true, force: true });
    }

    let released = false;
    return {
      path: lockPath,
      token,
      isHeld: () => {
        if (released) return false;
        const snapshot = readLockSnapshot(lockPath);
        return snapshot.owner?.token === token;
      },
      release: () => {
        if (released) return;
        released = true;
        // 先确认当前 token 仍匹配再 rename，避免把已替换的新 holder 目录搬走。
        if (readLockSnapshot(lockPath).owner?.token !== token) return;
        const quarantine = `${lockPath}.release-${process.pid}-${randomUUID()}`;
        try {
          fs.renameSync(lockPath, quarantine);
        } catch {
          return;
        }
        if (isQuarantineOwned(quarantine, token)) {
          fs.rmSync(quarantine, { recursive: true, force: true });
        } else {
          try {
            fs.renameSync(quarantine, lockPath);
          } catch {
            // 原位置已被新 holder 占用时保留隔离目录内容供人工排查，不覆盖新锁。
          }
        }
      },
    };
  }
  return null;
}
