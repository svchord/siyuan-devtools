import { defineConfig } from 'vitest/config';

/** 构建产物冒烟：先 pnpm build，再跑 tests/smoke。 */
export default defineConfig({
  test: {
    include: ['tests/smoke/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});