/** daemon PID 文件读写、legacy 兼容与 stop 授权/存活判断。 */
import fs from 'node:fs';
import {
  IS_WINDOWS,
  assertSecureRuntimeDir,
  assertValidSessionId,
  getPidFilePath,
  getRuntimeHome,
  isEnoent,
  readOwnedTextFile,
} from './runtime.ts';
import { isDaemonProcess, isProcessAlive } from './processIdentity.ts';

export interface DaemonProcessRecord {
  pid: number;
  /** 新格式带锁 token；历史纯数字 PID 文件兼容为 null。 */
  token: string | null;
  startedAt?: string;
}

/** 完整写入文件描述符：异常 zero-byte write 连续出现时有限重试后抛错，避免死循环。 */
export function writeAll(fd: number, content: string): void {
  const buffer = Buffer.from(content, 'utf8');
  let offset = 0;
  let emptyWrites = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      emptyWrites += 1;
      if (emptyWrites >= 3) throw new Error('写入 PID 文件失败：write 连续返回 0 字节');
      continue;
    }
    emptyWrites = 0;
    offset += written;
  }
}

function parseDaemonProcessRecord(content: string): DaemonProcessRecord | null {
  const text = content.trim();
  if (/^\d+$/.test(text)) {
    const pid = Number.parseInt(text, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, token: null } : null;
  }
  try {
    const value = JSON.parse(text) as Partial<DaemonProcessRecord>;
    if (
      typeof value.pid !== 'number' ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      (value.token !== null && typeof value.token !== 'string')
    ) {
      return null;
    }
    return {
      pid: value.pid,
      token: typeof value.token === 'string' && value.token !== '' ? value.token : null,
      ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function getDaemonProcessRecord(sessionId: string): DaemonProcessRecord | null {
  assertValidSessionId(sessionId);
  const content = readOwnedTextFile(getPidFilePath(sessionId), 'daemon PID 文件');
  if (content === null) return null;
  return parseDaemonProcessRecord(content);
}

export function getDaemonPid(sessionId: string): number | null {
  return getDaemonProcessRecord(sessionId)?.pid ?? null;
}

export function isSameDaemonProcess(
  current: DaemonProcessRecord | null,
  observed: DaemonProcessRecord
): boolean {
  return current !== null && current.pid === observed.pid && current.token === observed.token;
}

/** stop 请求必须显式携带当前持锁 daemon 的 owner token。 */
export function isDaemonStopAuthorized(
  requestedOwnerToken: string | undefined,
  currentOwnerToken: string | null
): boolean {
  return currentOwnerToken !== null && requestedOwnerToken === currentOwnerToken;
}

export function writeDaemonPidFile(
  sessionId: string,
  record: DaemonProcessRecord & { token: string }
): void {
  assertValidSessionId(sessionId);
  const runtimeDir = getRuntimeHome(sessionId);
  const pidFile = getPidFilePath(sessionId);
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) assertSecureRuntimeDir(runtimeDir);
  const tempFile = `${pidFile}.${record.pid}.${record.token}.tmp`;
  const payload = JSON.stringify(record);
  let createdTemp = false;
  try {
    const flags = IS_WINDOWS
      ? 'wx'
      : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(tempFile, flags, 0o600);
    createdTemp = true;
    try {
      writeAll(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempFile, pidFile);
  } catch (error) {
    // 仅删除本次成功创建的临时文件；若因 wx/O_EXCL 撞见他人已存在的 temp 文件，绝不误删。
    if (createdTemp) {
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // ignore
      }
    }
    throw error;
  }
}

export function removeDaemonPidFile(sessionId: string, ownerToken: string): boolean {
  assertValidSessionId(sessionId);
  const current = getDaemonProcessRecord(sessionId);
  if (current?.token !== ownerToken) return false;
  try {
    fs.unlinkSync(getPidFilePath(sessionId));
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

export function isDaemonRunning(sessionId: string): boolean {
  assertValidSessionId(sessionId);
  const pid = getDaemonPid(sessionId);
  if (pid === null) return false;
  if (!isProcessAlive(pid)) return false;
  return isDaemonProcess(pid);
}
