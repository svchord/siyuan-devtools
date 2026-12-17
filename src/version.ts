/** 包根目录与版本号：兼容 src 开发态和 dist 构建产物。 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 包根目录（src/version.ts 与 dist/version.js 都位于包根下一级）。 */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function readVersion(): string {
  try {
    const data = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof data.version === 'string' ? data.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 与 package.json 一致的版本号。 */
export const VERSION = readVersion();