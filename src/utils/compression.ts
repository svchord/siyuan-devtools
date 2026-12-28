/** 异步 gzip 压缩（zlib 线程池执行，避免重录制压缩长时间阻塞 Node 主线程）。 */
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipPromisified = promisify(gzip);

export function gzipBuffer(input: Buffer | string): Promise<Buffer> {
  return gzipPromisified(input) as Promise<Buffer>;
}
