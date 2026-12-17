import { defineConfig } from 'vitest/config';

// Vitest for the userscripts (src/core, src/sites, test). Legacy MV3 files are
// not part of the suite. CSS is processed so `?inline` imports resolve to the
// real stylesheet text, exactly as in the userscript bundle.
export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.test.ts'],
    css: { include: [/\.css(?:\?.*)?$/] },
    restoreMocks: true,
    testTimeout: 15_000,
  },
});
