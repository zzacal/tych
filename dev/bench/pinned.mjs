// Run a command restricted to the performance cores (see "performance-core pinning" in lib.mjs):
//   node dev/bench/pinned.mjs <command> [args...]
// On a non-hybrid CPU (or outside Windows) the command simply runs unpinned. Used by scripts/bench-rust.sh.
import { spawnSync } from 'node:child_process';
import { pinSelf } from './lib.mjs';

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd) { console.error('usage: node dev/bench/pinned.mjs <command> [args...]'); process.exit(2); }
const pinned = pinSelf();
console.error(pinned ? `[pinned to ${pinned.logical} performance-core CPUs, mask ${pinned.mask}]` : '[not pinned: no performance/efficiency core split found]');
const r = spawnSync(cmd, rest, { stdio: 'inherit', env: { ...process.env, TYCH_BENCH_PINNED: pinned ? pinned.mask : '' } });
process.exit(r.status ?? 1);
