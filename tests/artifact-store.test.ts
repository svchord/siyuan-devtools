/** 受管临时文件存储与截图自动落盘阈值。 */
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, DEFAULT_INLINE_IMAGE_BYTES, defaultArtifactStore } from '../src/ArtifactStore.ts';
import { screenshotTools } from '../src/tools/screenshot.ts';
import type { McpPage } from '../src/McpPage.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('ArtifactStore', () => {
  it('保存二进制结果到受管目录并返回绝对路径与字节数', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'syd-artifacts-'));
    dirs.push(dir);
    const store = new ArtifactStore({ directory: dir });
    const buffer = Buffer.from([1, 2, 3, 4, 5]);
    const saved = await store.saveBuffer(buffer, { extension: 'png', prefix: 'shot' });
    expect(path.isAbsolute(saved.filePath)).toBe(true);
    expect(path.dirname(saved.filePath)).toBe(dir);
    expect(saved.bytes).toBe(5);
    expect(saved.filePath.endsWith('.png')).toBe(true);
    expect(await readFile(saved.filePath)).toEqual(buffer);
  });

  it('cleanupExpired 清理超过最大存活时间的文件，保留新文件', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'syd-artifacts-'));
    dirs.push(dir);
    const oldFile = path.join(dir, 'old.png');
    const freshFile = path.join(dir, 'fresh.png');
    await writeFile(oldFile, 'old');
    await writeFile(freshFile, 'fresh');
    const past = new Date(Date.now() - 60_000);
    await utimes(oldFile, past, past);
    const store = new ArtifactStore({ directory: dir, maxAgeMs: 1000 });
    await store.cleanupExpired();
    await expect(stat(oldFile)).rejects.toThrow();
    await expect(stat(freshFile)).resolves.toBeTruthy();
  });

  it('长驻进程超过清理间隔后的后续保存会再次清理过期文件，不只清理第一次', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'syd-artifacts-'));
    dirs.push(dir);
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const makeOldFile = async (name: string): Promise<string> => {
      const filePath = path.join(dir, name);
      await writeFile(filePath, 'stale');
      const past = new Date(now - 60_000);
      await utimes(filePath, past, past);
      return filePath;
    };
    try {
      const store = new ArtifactStore({ directory: dir, maxAgeMs: 10_000 });
      const firstOld = await makeOldFile('first-old.png');
      await store.saveBuffer(Buffer.from('a'), { extension: 'png' });
      await vi.waitFor(async () => {
        await expect(stat(firstOld)).rejects.toThrow();
      });

      now += 11_000; // 超过节流间隔（min(maxAgeMs, 5min) = 10s）
      const secondOld = await makeOldFile('second-old.png');
      await store.saveBuffer(Buffer.from('b'), { extension: 'png' });
      await vi.waitFor(async () => {
        await expect(stat(secondOld)).rejects.toThrow();
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe('take_screenshot 重资产策略', () => {
  it('小图返回内联 image content 与 structuredContent', async () => {
    const tool = screenshotTools[0]!;
    if (tool.kind !== 'page') throw new Error('take_screenshot 必须是 page 工具');
    const buffer = Buffer.from([9, 8, 7]);
    const result = (await tool.handler({
      page: {
        takeScreenshot: async () => ({ buffer, mimeType: 'image/png', filePath: null, bytes: buffer.length }),
      } as unknown as McpPage,
      params: { pageId: 1 },
    })) as {
      content: Array<{ type: string; data?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    expect(result.content[0]).toMatchObject({ type: 'image', data: buffer.toString('base64') });
    expect(result.structuredContent).toEqual({ ok: true, pageId: 1, mimeType: 'image/png', bytes: 3 });
  });

  it('超过内联阈值的截图自动保存为临时文件，不返回 base64', async () => {
    const tool = screenshotTools[0]!;
    if (tool.kind !== 'page') throw new Error('take_screenshot 必须是 page 工具');
    const buffer = Buffer.alloc(DEFAULT_INLINE_IMAGE_BYTES + 1, 1);
    const result = (await tool.handler({
      page: {
        takeScreenshot: async () => ({ buffer, mimeType: 'image/png', filePath: null, bytes: buffer.length }),
      } as unknown as McpPage,
      params: { pageId: 7 },
    })) as {
      content: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    try {
      expect(result.content).toHaveLength(1);
      expect(result.content[0]?.type).toBe('text');
      expect(result.structuredContent).toMatchObject({
        ok: true,
        pageId: 7,
        mimeType: 'image/png',
        bytes: buffer.length,
        autoSaved: true,
      });
      const filePath = result.structuredContent?.filePath as string;
      expect(path.isAbsolute(filePath)).toBe(true);
      expect(path.dirname(filePath)).toBe(defaultArtifactStore.directory);
      expect((await stat(filePath)).size).toBe(buffer.length);
    } finally {
      const filePath = result.structuredContent?.filePath as string | undefined;
      if (filePath) await rm(filePath, { force: true });
    }
  });
});