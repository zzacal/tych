// Vitest config used ONLY by `npm run bench:store`: picks up dev/bench/*.bench.ts (which `npm test` ignores) and
// runs them in one process so timings are not disturbed by parallel workers.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['dev/bench/**/*.bench.ts'],
    fileParallelism: false,
  },
});
