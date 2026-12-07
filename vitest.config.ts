import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom'] },
  test: {
    include: ['tests/**/*.spec.{ts,tsx}'],
    // Windows integration files also start native workers and Git processes.
    // Running 15 files together on the 16-core test host exhausted case deadlines.
    ...(process.platform === 'win32' && { maxWorkers: 2 }),
  },
})
