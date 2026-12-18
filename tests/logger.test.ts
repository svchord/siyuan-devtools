/** 诊断日志：只写文件，不污染 stdout。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/utils/logger.ts';

describe('createLogger', () => {
  it('无日志文件时静默', () => {
    const log = createLogger(null);
    expect(() => log('hello')).not.toThrow();
  });

  it('自动创建目录并追加写入时间戳日志', () => {
    const dir = mkdtempSync(join(tmpdir(), 'syd-log-'));
    try {
      const file = join(dir, 'nested', 'syd.log');
      const log = createLogger(file);
      log('first');
      log('second');
      const content = readFileSync(file, 'utf8');
      expect(content).toMatch(/^\S+ first\n\S+ second\n$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});