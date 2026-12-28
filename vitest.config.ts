import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{ts,mjs}'],
    exclude: ['tests/smoke/**', 'tests/e2e/**'],
    environment: 'node',
  },
});