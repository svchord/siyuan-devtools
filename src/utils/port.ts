/** 本地空闲端口探测。 */
import { createServer } from 'node:net';

/** 为思源内核分配一个未占用的本地端口。 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (!port) reject(new Error('无法分配本地端口'));
        else resolve(port);
      });
    });
  });
}
