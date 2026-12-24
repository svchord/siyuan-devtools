/**
 * 大型结果的受管临时文件存储：截图、网络响应体等重结果超过内联阈值时落盘为临时 artifact，
 * 只把路径、类型和大小交给调用方，避免把数百 KB 的 base64 塞进上下文。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 内联图片阈值（原始字节）；超过后自动保存为临时文件。 */
export const DEFAULT_INLINE_IMAGE_BYTES = 2_000_000;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ArtifactStoreOptions {
  directory?: string;
  maxAgeMs?: number;
}

export class ArtifactStore {
  readonly directory: string;
  readonly #maxAgeMs: number;
  #lastCleanupAt = 0;

  constructor(options: ArtifactStoreOptions = {}) {
    this.directory = options.directory ?? path.join(os.tmpdir(), 'siyuan-devtools-artifacts');
    this.#maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  }

  /** 保存任意二进制结果，返回绝对路径与字节数。 */
  async saveBuffer(
    buffer: Buffer,
    options: { extension: string; prefix?: string }
  ): Promise<{ filePath: string; bytes: number }> {
    this.#startCleanup();
    await mkdir(this.directory, { recursive: true });
    const extension = options.extension.startsWith('.') ? options.extension : `.${options.extension}`;
    const prefix = (options.prefix ?? 'artifact').replace(/[^a-zA-Z0-9_-]/g, '-');
    const fileName = `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`;
    const filePath = path.join(this.directory, fileName);
    await writeFile(filePath, buffer);
    return { filePath, bytes: buffer.length };
  }

  /** 清理超过 maxAgeMs 的旧临时文件（尽力而为）。 */
  async cleanupExpired(): Promise<void> {
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const filePath = path.join(this.directory, entry.name);
        try {
          const info = await stat(filePath);
          if (now - info.mtimeMs > this.#maxAgeMs) await unlink(filePath);
        } catch {
          // 文件可能已被其他进程清理。
        }
      }
    } catch {
      // 目录不存在或不可读时忽略。
    }
  }

  #startCleanup(): void {
    const now = Date.now();
    // 每进程首次保存必跑一次；之后按间隔节流触发，长驻 daemon 超过 maxAgeMs 的旧文件也会被后续保存清掉。
    const interval = Math.min(this.#maxAgeMs, 5 * 60 * 1000);
    if (this.#lastCleanupAt !== 0 && now - this.#lastCleanupAt < interval) return;
    this.#lastCleanupAt = now;
    void this.cleanupExpired();
  }
}

/** 进程内默认 artifact 存储（截图等工具共用）。 */
export const defaultArtifactStore = new ArtifactStore();