import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['worker/__tests__/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
