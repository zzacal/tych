// Back-to-back A/B of two built bundles, so both sides see the same machine state (a baseline taken an hour ago may
// have been measured on a quieter or busier machine):
//   node dev/bench/ab.mjs <name> <dist A (before)> <dist B (after)> [any bench:ui options, e.g. --fixtures photos200 --only drag]
// Writes bench-results/<name>-a and <name>-b, then prints the comparison. Snapshot a bundle with: cp -r dist <folder>.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from './lib.mjs';

const [name, a, b, ...rest] = process.argv.slice(2);
if (!name || !a || !b) { console.error('usage: node dev/bench/ab.mjs <name> <dist A> <dist B> [bench:ui options]'); process.exit(2); }
const node = (script, ...args) => spawnSync(process.execPath, [join(ROOT, 'dev/bench', script), ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
for (const [side, dist] of [['a', a], ['b', b]]) {
  const r = node('run.mjs', '--label', `${name}-${side}`, '--dist', dist, ...rest);
  if (r.status !== 0) { console.error(r.stdout.split('\n').slice(-6).join('\n')); process.exit(1); }
}
process.stdout.write(node('compare.mjs', `${name}-a`, `${name}-b`).stdout);
