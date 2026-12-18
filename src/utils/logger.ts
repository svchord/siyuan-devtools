/** 轻量诊断日志：stdout 留给 JSON-RPC，日志只写文件或 stderr。 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type Logger = (message: string) => void;

export function createLogger(logFile: string | null): Logger {
  if (!logFile) return () => undefined;
  const target = resolve(logFile);
  try {
    mkdirSync(dirname(target), { recursive: true });
  } catch {
    // 目录创建失败时在写入阶段统一降级为 stderr。
  }
  return (message: string) => {
    const line = `${new Date().toISOString()} ${message}\n`;
    try {
      appendFileSync(target, line, 'utf8');
    } catch (cause) {
      process.stderr.write(`日志写入失败（${target}）：${cause instanceof Error ? cause.message : String(cause)}\n`);
    }
  };
}