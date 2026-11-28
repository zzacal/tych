// Micro-benchmarks for the pure (DOM-free) hot paths: store commits, undo/redo, the canvas reconcile keys and the
// snapping engine, at three project sizes. Run with `npm run bench:store` (dev/bench/store.mjs starts vitest with
// dev/bench/vitest.bench.config.mjs and turns the numbers into bench-results/<label>/store.json). Not part of `npm test`.
//
// Own timing loop instead of a benchmark framework, so the method is fixed and visible: each case is warmed up, then
// timed in ROUNDS rounds of ~ROUND_MS; a round's value is its mean ms per call. The reported value is the median
// round, with the fastest and slowest round as the noise band.
import { writeFileSync } from 'node:fs';
import { test } from 'vitest';
import { contentBounds, rotatedBounds } from '../../src/model';
import { snapMove } from '../../src/snapping';
import { __resetForTests, actions, getProject, redo, undo } from '../../src/store';

const SIZES = [50, 200, 1000];
const ROUNDS = 5, ROUND_MS = 250, WARMUP_MS = 100;

interface Metric { id: string; value: number; unit: string; min: number; max: number }
const metrics: Metric[] = [];

function run(fn: () => void, ms: number): number {
  let calls = 0;
  const t0 = performance.now();
  let t = t0;
  while (t - t0 < ms) { for (let i = 0; i < 8; i++) fn(); calls += 8; t = performance.now(); }
  return (t - t0) / calls;
}
function measure(id: string, setup: () => void, fn: () => void) {
  setup();
  run(fn, WARMUP_MS);
  const rounds = Array.from({ length: ROUNDS }, () => run(fn, ROUND_MS)).sort((a, b) => a - b);
  metrics.push({ id, value: rounds[ROUNDS >> 1], unit: 'ms', min: rounds[0], max: rounds[ROUNDS - 1] });
}

/** A project with `n` photos, arranged into one layout group (so group invariants are exercised too). */
function build(n: number): string {
  __resetForTests();
  const assets = Array.from({ length: n }, (_, i) => ({
    path: `C:/photos/2026/holiday/IMG_${String(i).padStart(4, '0')}.jpg`, name: `IMG_${String(i).padStart(4, '0')}.jpg`,
    width: i % 3 === 2 ? 4000 : 6000, height: i % 3 === 2 ? 6000 : 4000, takenAt: '2026-07-14T18:03:22',
  }));
  const ids = actions.addAssets(assets);
  actions.arrange(null);
  actions.select([]);
  return ids[Math.floor(n / 2)];
}

test('store benchmarks', () => {
  for (const n of SIZES) {
    let id = '', x = 0;
    const setup = () => { id = build(n); x = 0; };
    const m = (name: string, fn: () => void, s: () => void = setup) => measure(`store/n${n}/${name}`, s, fn);

    // One pointer step of a drag: a coalesced frame write (what canvas.moveTo does on every pointermove).
    m('commit-coalesced', () => { actions.setFrames([{ id, frame: { x: ++x } }], 'bench'); });
    // A discrete edit: pushes an undo entry (the stack is capped at 200, so this is steady state).
    m('commit-undoable', () => { actions.setFrames([{ id, frame: { x: ++x } }]); });
    // UI-only change: no clone, just two emits.
    m('select-deselect', () => { actions.select([id]); actions.select([]); });
    m('undo-redo', () => { undo(); redo(); }, () => { setup(); actions.setFrames([{ id, frame: { x: 1 } }]); });
    // What canvas.reconcile builds for every item on every render.
    m('reconcile-keys', () => { for (const it of getProject().items) JSON.stringify(it); });
    m('content-bounds', () => { contentBounds(getProject().items); });
    // One snapping step against every other item (canvas.snapTargets + snapMove).
    m('snap-move', () => {
      const items = getProject().items;
      const others = [];
      for (const it of items) if (it.id !== id) others.push(rotatedBounds(it.frame));
      const me = items.find(it => it.id === id)!;
      snapMove({ ...rotatedBounds(me.frame), x: me.frame.x + 3, y: me.frame.y + 3 }, { others, frame: null }, 6);
    });
    m('arrange-all', () => { actions.arrange(null); });
    // Size of one undo snapshot (the stack keeps up to 200 of these).
    setup();
    const kb = JSON.stringify(getProject()).length / 1024;
    metrics.push({ id: `store/n${n}/project-json`, value: kb, unit: 'KB', min: kb, max: kb });
  }
  const out = process.env.TYCH_BENCH_OUT;
  if (out) writeFileSync(out, JSON.stringify(metrics));
  else console.log(metrics.map(x => `${x.id}  ${x.value.toFixed(4)} ${x.unit}`).join('\n'));
}, 600_000);
