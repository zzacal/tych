// Compare two benchmark result sets (every suite both have): node dev/bench/compare.mjs <base label> <new label>
//   --all            list every metric, not only the ones that changed
//   --filter drag    only metric ids containing this text
// Everything is lower-is-better. What counts as a change (anything less is reported as unchanged, "~"):
//   timings / sizes   the medians differ by at least 10 % AND the run bands (fastest .. slowest run) do not overlap.
//                     10 % because two sessions of IDENTICAL code differ by up to ~10 % on a few metrics (measured:
//                     baseline vs an immediate repeat), which is more than the spread inside one session.
//   percentages       (dropped frames) at least 5 points apart and bands not overlapping.
//   counts            (work counters; deterministic) from 2 %.
// --threshold 5 changes the 10 %.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { RESULTS, fmt, parseArgs, table } from './lib.mjs';

const args = parseArgs(process.argv.slice(2), ['all']);
const [baseLabel, newLabel] = args._;
if (!baseLabel || !newLabel) { console.error('usage: node dev/bench/compare.mjs <base label> <new label> [--all] [--filter text]'); process.exit(2); }

function load(label) {
  const dir = join(RESULTS, label);
  if (!existsSync(dir)) { console.error(`no results for "${label}" (${dir})`); process.exit(2); }
  const suites = new Map();
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (j?.meta && Array.isArray(j.metrics)) suites.set(f, j);
  }
  return suites;
}
const A = load(baseLabel), B = load(newLabel);
const filter = args.filter ? String(args.filter) : '';
const MIN = Number(args.threshold ?? 10) / 100;
let better = 0, worse = 0, same = 0;
const rows = [];

for (const [file, a] of A) {
  const b = B.get(file);
  if (!b) { console.log(`(${file}: only in ${baseLabel})`); continue; }
  if (JSON.stringify(a.meta.pinned?.mask) !== JSON.stringify(b.meta.pinned?.mask)) console.log(`WARNING ${file}: core pinning differs (${a.meta.pinned?.mask ?? 'none'} vs ${b.meta.pinned?.mask ?? 'none'}) - timings are not comparable`);
  for (const k of ['cpu', 'refreshHz', 'cpuThrottle', 'profile', 'frames', 'headless']) {
    if (JSON.stringify(a.meta[k]) !== JSON.stringify(b.meta[k])) console.log(`WARNING ${file}: ${k} differs (${a.meta[k]} vs ${b.meta[k]}) - numbers are not directly comparable`);
  }
  const [ca, cb] = [a.meta.calibrationMs, b.meta.calibrationMs].map(c => (Array.isArray(c) ? Math.min(...c) : null));
  if (ca && cb && Math.abs(cb - ca) / ca > 0.1) console.log(`WARNING ${file}: the machine was ${cb > ca ? 'slower' : 'faster'} for "${newLabel}" (calibration ${ca} ms vs ${cb} ms) - timing changes may not be real; the per-frame work counters are still valid`);
  for (const [l, m] of [[baseLabel, a.meta], [newLabel, b.meta]]) {
    const c = m.calibrationMs;
    if (Array.isArray(c) && Math.abs(c[1] - c[0]) / c[0] > 0.15) console.log(`WARNING ${file}: "${l}" drifted during its own run (calibration ${c[0]} -> ${c[1]} ms): something else was using the machine`);
    if (m.browserRestarts) console.log(`NOTE ${file}: "${l}" restarted the browser ${m.browserRestarts}x`);
  }
  if (JSON.stringify(a.meta.window) !== JSON.stringify(b.meta.window)) console.log(`WARNING ${file}: window size differs (${a.meta.window} vs ${b.meta.window})`);
  const bi = new Map(b.metrics.map(m => [m.id, m]));
  for (const x of a.metrics) {
    const y = bi.get(x.id);
    if (!y || (filter && !x.id.includes(filter))) continue;
    const banded = (m) => m.min !== undefined && m.max !== undefined && m.max > m.min;
    const d = x.value === 0 ? (y.value === 0 ? 0 : Infinity) : (y.value - x.value) / Math.abs(x.value);
    let verdict = '~';
    const [x0, x1, y0, y1] = [x.min ?? x.value, x.max ?? x.value, y.min ?? y.value, y.max ?? y.value];
    const apart = y0 > x1 ? 'WORSE' : y1 < x0 ? 'better' : (banded(x) || banded(y)) ? '~' : d > 0 ? 'WORSE' : 'better';
    if (x.unit === 'count') { if (Math.abs(d) >= 0.02) verdict = d > 0 ? 'WORSE' : 'better'; }
    else if (x.unit === '%') { if (Math.abs(y.value - x.value) >= 5) verdict = apart; }
    else if (Math.abs(d) >= MIN) verdict = apart;
    if (verdict === 'better') better++; else if (verdict === 'WORSE') worse++; else same++;
    if (verdict === '~' && !args.all) continue;
    const pct = d === Infinity ? 'new' : `${d > 0 ? '+' : ''}${(d * 100).toFixed(1)}%`;
    rows.push([x.id, fmt(x.value, x.unit), fmt(y.value, y.unit), pct, verdict]);
  }
}
for (const file of B.keys()) if (!A.has(file)) console.log(`(${file}: only in ${newLabel})`);

if (rows.length) console.log(table(rows, ['metric', baseLabel, newLabel, 'change', '']));
console.log(`\n${better} better, ${worse} worse, ${same} unchanged (within noise)${args.all ? '' : ' - use --all to list the unchanged ones'}`);
