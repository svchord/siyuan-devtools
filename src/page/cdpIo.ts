/**
 * CDP IO 流读取帮助函数：供 trace（Tracing ReturnAsStream）与原生 MP4 录屏共用。
 * 处理 base64Encoded、分块大小、总字节上界、单次读取超时，并提供 best-effort IO.close。
 */
import type { CDPSession } from 'playwright-core';
import { EnvironmentError } from '../utils/errors.ts';
import { withTimeout } from '../utils/async.ts';

export interface ReadCdpStreamOptions {
  /** 允许读入的最大字节数；超过即中止并抛 STREAM_LIMIT_EXCEEDED（不写半截文件冒充完整结果）。 */
  maxBytes: number;
  /** 单次 IO.read 请求的块大小（默认 1 MiB）。 */
  chunkSize?: number;
  /** 单次 IO.read 超时 ms（默认 15s）。 */
  readTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface CdpStreamData {
  buffer: Buffer;
  bytes: number;
  chunks: number;
}

export async function readCdpStreamBuffer(
  cdp: CDPSession,
  handle: string,
  options: ReadCdpStreamOptions
): Promise<CdpStreamData> {
  const chunkSize = options.chunkSize ?? 1_048_576;
  const readTimeoutMs = options.readTimeoutMs ?? 15_000;
  const buffers: Buffer[] = [];
  let bytes = 0;
  let chunks = 0;
  let emptyReads = 0;
  const MAX_EMPTY_NON_EOF_READS = 100;
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const part = await withTimeout(
        cdp.send('IO.read', { handle, size: chunkSize }, { timeout: readTimeoutMs }),
        readTimeoutMs + 1_000,
        () => new EnvironmentError(`CDP IO.read 超时（${readTimeoutMs}ms，handle=${handle}）`, 'IO_READ_TIMEOUT')
      );
      const buf =
        typeof part.data === 'string'
          ? part.base64Encoded
            ? Buffer.from(part.data, 'base64')
            : Buffer.from(part.data, 'utf8')
          : Buffer.alloc(0);
      bytes += buf.length;
      if (bytes > options.maxBytes) {
        throw new EnvironmentError(
          `CDP 流超过大小上限（>${options.maxBytes} 字节），已中止读取`,
          'STREAM_LIMIT_EXCEEDED'
        );
      }
      if (buf.length > 0) {
        buffers.push(buf);
        chunks += 1;
        emptyReads = 0;
      } else if (!part.eof) {
        emptyReads += 1;
        if (emptyReads >= MAX_EMPTY_NON_EOF_READS) {
          throw new EnvironmentError(
            `CDP IO.read 连续 ${emptyReads} 次返回空数据且非 EOF，已中止读取`,
            'IO_READ_STALLED'
          );
        }
      }
      if (part.eof) break;
    }
  } finally {
    await closeCdpStream(cdp, handle);
  }
  return { buffer: Buffer.concat(buffers, bytes), bytes, chunks };
}

export async function closeCdpStream(cdp: CDPSession, handle: string | null | undefined): Promise<void> {
  if (!handle) return;
  await withTimeout(
    cdp.send('IO.close', { handle }, { timeout: 3_000 }),
    4_000,
    () => new EnvironmentError('CDP IO.close 超时', 'IO_CLOSE_TIMEOUT')
  ).catch(() => undefined);
}
