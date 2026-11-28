// Store / snapping micro-benchmarks → bench-results/<label>/store.json.
// Usage: node dev/bench/store.mjs [--label local]        (npm run bench:store -- --label baseline)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { ROOT, acquireLock, pinSelf, baseMeta, parseArgs, printMetrics, round, writeResult } from './lib.mjs';

const args = parseArgs(process.argv.slice(2));
const label = String(args.label ?? args._[0] ?? 'local');
const tmp = mkdtempSync(join(os.tmpdir(), 'tych-bench-'));
const out = join(tmp, 'store.json');
let releaseLock = () => {};
try {
  releaseLock = acquireLock();
  const pinned = pinSelf(args);   // vitest and its workers inherit it (see lib.mjs)
  const r = spawnSync(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'dev/bench/vitest.bench.config.mjs'], {
    cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, TYCH_BENCH_OUT: out },
  });
  if (r.status !== 0) throw new Error('vitest exited with an error');
  const metrics = JSON.parse(readFileSync(out, 'utf8')).map(m => ({ ...m, value: round(m.value), min: round(m.min), max: round(m.max) }));
  const file = writeResult('store', label, baseMeta('store', label, { pinned }), metrics);
  printMetrics(metrics);
  console.log(`\nwrote ${file}`);
} catch (e) {
  console.error(`BENCHMARK FAILED: ${e.message}`);
  process.exitCode = 1;
} finally {
  releaseLock();
  rmSync(tmp, { recursive: true, force: true });
}
