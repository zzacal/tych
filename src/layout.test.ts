import { describe, expect, it } from 'vitest';
import { computeLayout, optimalPartitions, partitionRows, OPTIMAL_PARTITION_MAX } from './layout';
import { DOC_WIDTH, defaultCrop, defaultProject } from './model';
import type { Asset, Project, Template } from './model';

const W = DOC_WIDTH;
const EPS = 1e-6;

function makeProject(dims: [number, number][], patch: (p: Project) => void = () => {}): Project {
  const p = defaultProject();
  p.assets = dims.map(([w, h], k): Asset => ({ id: `a${k + 1}`, path: `/p/${k}.jpg`, name: `${k}.jpg`, width: w, height: h }));
  p.items = p.assets.map((a, k) => ({ id: `i${k + 1}`, assetId: a.id, crop: defaultCrop() }));
  patch(p);
  return p;
}

const mixed: [number, number][] = [[4000, 3000], [3000, 4000], [1920, 1080], [1000, 1000], [6000, 4000], [2000, 3000], [5000, 2000]];

function rowsOf<T extends { y: number; x: number; w: number; h: number }>(cells: T[]): T[][] {
  const rows = new Map<number, T[]>();
  for (const c of cells) {
    const key = Math.round(c.y * 1e4) / 1e4;
    rows.set(key, [...(rows.get(key) ?? []), c]);
  }
  return [...rows.values()].map((r) => r.sort((a, b) => a.x - b.x));
}

describe('computeLayout auto', () => {
  it('rows span the full inner width exactly and preserve aspect (free)', () => {
    for (const n of [1, 2, 3, 5, 7]) {
      const p = makeProject(mixed.slice(0, n));
      const L = computeLayout(p);
      expect(L.width).toBe(W);
      expect(L.cells).toHaveLength(n);
      expect(L.overflow).toBe(0);
      const { margin, gap } = p.arrange;
      for (const row of rowsOf(L.cells)) {
        const sum = row.reduce((s, c) => s + c.w, 0) + gap * (row.length - 1);
        expect(Math.abs(sum - (W - 2 * margin))).toBeLessThan(EPS);
        expect(Math.abs(row[0].x - margin)).toBeLessThan(EPS);
      }
      for (const c of L.cells) {
        const a = p.assets[c.itemIndex];
        expect(Math.abs(c.w / c.h - a.width / a.height)).toBeLessThan(EPS);
      }
      // height = sum of rows + gaps + margins
      const rows = rowsOf(L.cells);
      const expected = rows.reduce((s, r) => s + r[0].h, 0) + gap * (rows.length - 1) + 2 * margin;
      expect(Math.abs(L.height - expected)).toBeLessThan(EPS);
      // every item placed once, in order
      expect(L.cells.map((c) => c.itemIndex)).toEqual([...Array(n).keys()]);
    }
  });

  it('free shape aims at ~4:3 overall', () => {
    const p = makeProject(Array(12).fill([4000, 3000]));
    const L = computeLayout(p);
    expect(L.width / L.height).toBeGreaterThan(1.0);
    expect(L.width / L.height).toBeLessThan(1.8);
  });

  it('fixed shape + fill hits H = W/shape exactly and spans width', () => {
    for (const shape of [1, 4 / 5, 16 / 9, 3 / 2]) {
      const p = makeProject(mixed, (q) => { q.frame = { shape, fit: 'fill' }; });
      const L = computeLayout(p);
      expect(L.height).toBeCloseTo(W / shape, 9);
      const { margin, gap } = p.arrange;
      const rows = rowsOf(L.cells);
      const total = rows.reduce((s, r) => s + r[0].h, 0) + gap * (rows.length - 1) + 2 * margin;
      expect(Math.abs(total - W / shape)).toBeLessThan(EPS);
      for (const row of rows) {
        const sum = row.reduce((s, c) => s + c.w, 0) + gap * (row.length - 1);
        expect(Math.abs(sum - (W - 2 * margin))).toBeLessThan(EPS);
      }
      const last = L.cells[L.cells.length - 1];
      expect(Math.abs(last.y + last.h - (W / shape - margin))).toBeLessThan(EPS);
    }
  });

  it('fixed shape + pad keeps aspect, fits inside and is centred', () => {
    for (const shape of [1, 16 / 9, 3, 1 / 2]) {
      const p = makeProject(mixed, (q) => { q.frame = { shape, fit: 'pad' }; });
      const L = computeLayout(p);
      const H = W / shape;
      expect(L.height).toBeCloseTo(H, 9);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const c of L.cells) {
        const a = p.assets[c.itemIndex];
        expect(Math.abs(c.w / c.h - a.width / a.height)).toBeLessThan(EPS);
        expect(c.x).toBeGreaterThanOrEqual(-EPS);
        expect(c.y).toBeGreaterThanOrEqual(-EPS);
        expect(c.x + c.w).toBeLessThanOrEqual(W + EPS);
        expect(c.y + c.h).toBeLessThanOrEqual(H + EPS);
        minX = Math.min(minX, c.x); minY = Math.min(minY, c.y);
        maxX = Math.max(maxX, c.x + c.w); maxY = Math.max(maxY, c.y + c.h);
      }
      expect(Math.abs(minX - (W - maxX))).toBeLessThan(1e-6);
      expect(Math.abs(minY - (H - maxY))).toBeLessThan(1e-6);
    }
  });

  it('empty project heights', () => {
    expect(computeLayout(defaultProject())).toEqual({ width: W, height: (W * 3) / 4, cells: [], overflow: 0 });
    const p = defaultProject();
    p.frame.shape = 2;
    expect(computeLayout(p).height).toBe(W / 2);
  });

  it('missing asset or zero size falls back to 4:3', () => {
    const p = makeProject([[0, 0], [100, 0]]);
    p.items.push({ id: 'i99', assetId: 'nope', crop: defaultCrop() });
    const L = computeLayout(p);
    expect(L.cells).toHaveLength(3);
    for (const c of L.cells) expect(Math.abs(c.w / c.h - 4 / 3)).toBeLessThan(EPS);
    for (const c of L.cells) { expect(Number.isFinite(c.x)).toBe(true); expect(Number.isFinite(c.h)).toBe(true); }
  });

  it('is deterministic and does not mutate input', () => {
    const p = makeProject(mixed, (q) => { q.frame.shape = 1; });
    const snap = JSON.stringify(p);
    expect(computeLayout(p)).toEqual(computeLayout(structuredClone(p)));
    expect(JSON.stringify(p)).toBe(snap);
  });
});

describe('computeLayout grid', () => {
  const counts: [Template, number, number, number][] = [
    ['2x2', 4, 2, 2], ['1x2', 2, 1, 2], ['1x3', 3, 1, 3], ['2x3', 6, 2, 3], ['3x3', 9, 3, 3],
  ];

  it('cell counts, empty cells and overflow', () => {
    for (const [t, cellsN, r, c] of counts) {
      for (const n of [0, 1, cellsN, cellsN + 3]) {
        const p = makeProject(Array(n).fill([4000, 3000]), (q) => { q.arrange.mode = 'grid'; q.arrange.template = t; });
        const L = computeLayout(p);
        expect(L.cells).toHaveLength(cellsN);
        expect(L.overflow).toBe(Math.max(0, n - cellsN));
        L.cells.forEach((cell, j) => expect(cell.itemIndex).toBe(j < n ? j : -1));
        // free shape: H = W*rows/(cols*avgAspect)
        expect(L.height).toBeCloseTo((W * r) / (c * (4 / 3)), 9);
        // grid fills inner area
        const { margin: m, gap: g } = p.arrange;
        const rowW = L.cells.slice(0, c).reduce((s, x) => s + x.w, 0) + g * (c - 1);
        expect(Math.abs(rowW - (W - 2 * m))).toBeLessThan(EPS);
        const last = L.cells[L.cells.length - 1];
        expect(Math.abs(last.x + last.w - (W - m))).toBeLessThan(EPS);
        expect(Math.abs(last.y + last.h - (L.height - m))).toBeLessThan(EPS);
      }
    }
  });

  it('free grid height uses average aspect', () => {
    const p = makeProject([[2000, 1000], [1000, 1000]], (q) => { q.arrange.mode = 'grid'; q.arrange.template = '2x3'; });
    expect(computeLayout(p).height).toBeCloseTo((W * 2) / (3 * 1.5), 9);
  });

  it('fixed shape grid height = W/shape', () => {
    const p = makeProject(mixed, (q) => { q.arrange.mode = 'grid'; q.arrange.template = '3x3'; q.frame.shape = 4 / 5; });
    expect(computeLayout(p).height).toBeCloseTo(W / (4 / 5), 9);
  });

  it("'big' geometry", () => {
    const p = makeProject(mixed.slice(0, 4), (q) => { q.arrange.mode = 'grid'; q.arrange.template = 'big'; q.frame.shape = 1; });
    const L = computeLayout(p);
    const { margin: m, gap: g } = p.arrange;
    const iw = W - 2 * m, ih = W - 2 * m;
    expect(L.cells).toHaveLength(3);
    expect(L.overflow).toBe(1);
    const [a, b, c] = L.cells;
    expect(a.x).toBeCloseTo(m, 9); expect(a.y).toBeCloseTo(m, 9);
    expect(a.w).toBeCloseTo(((iw - g) * 2) / 3, 9); expect(a.h).toBeCloseTo(ih, 9);
    expect(b.x).toBeCloseTo(m + a.w + g, 9); expect(b.y).toBeCloseTo(m, 9);
    expect(b.w).toBeCloseTo(iw - g - a.w, 9); expect(b.h).toBeCloseTo((ih - g) / 2, 9);
    expect(c.x).toBeCloseTo(b.x, 9); expect(c.y).toBeCloseTo(m + b.h + g, 9);
    expect(c.w).toBeCloseTo(b.w, 9); expect(c.h).toBeCloseTo(b.h, 9);
    expect(L.cells.map((x) => x.itemIndex)).toEqual([0, 1, 2]);
    // free 'big' uses 2x2 for the height formula
    const q = makeProject([[4000, 3000]], (x) => { x.arrange.mode = 'grid'; x.arrange.template = 'big'; });
    const LQ = computeLayout(q);
    expect(LQ.height).toBeCloseTo(W / (4 / 3), 9);
    expect(LQ.cells.map((x) => x.itemIndex)).toEqual([0, -1, -1]);
  });
});

describe('auto row partition', () => {
  // aspects [4/3, 2/3, 2, 1, 3/2, 3/4]
  const six: [number, number][] = [[4000, 3000], [2000, 3000], [4000, 2000], [3000, 3000], [3000, 2000], [3000, 4000]];

  it('6-photo square fill: no single-photo row and only mild vertical stretch', () => {
    const p = makeProject(six, (q) => { q.frame = { shape: 1, fit: 'fill' }; });
    const L = computeLayout(p);
    const { margin, gap } = p.arrange;
    const rows = rowsOf(L.cells);
    expect(rows.map((r) => r.length)).toEqual([2, 2, 2]);
    for (const r of rows) expect(r.length).toBeGreaterThan(1);
    expect(L.cells.map((c) => c.itemIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(L.height).toBeCloseTo(W, 9);
    // vy = displayed / natural row height (natural: row spans inner width at true aspects)
    const iw = W - 2 * margin;
    const nat = rows.reduce((s, r) => {
      const asum = r.reduce((t, c) => t + p.assets[c.itemIndex].width / p.assets[c.itemIndex].height, 0);
      return s + (iw - gap * (r.length - 1)) / asum;
    }, 0);
    const fixedPart = 2 * margin + gap * (rows.length - 1);
    const vy = (W - fixedPart) / nat;
    // Best achievable with justified rows for this input is vy ~0.783 (k=3, rows of 2);
    // the old greedy split ([3],[1],[2]) gave a lone full-width square and vy ~0.6.
    expect(vy).toBeGreaterThan(0.75);
    expect(vy).toBeLessThan(1.25);
    for (const r of rows) expect(Math.abs(r[0].h / ((iw - gap * (r.length - 1)) / r.reduce((t, c) => t + p.assets[c.itemIndex].width / p.assets[c.itemIndex].height, 0)) - vy)).toBeLessThan(1e-9);
  });

  it('partitions are contiguous, in order, non-empty, each item exactly once, with k rows', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (const n of [1, 2, 5, 13, 40]) {
      const as = Array.from({ length: n }, () => 0.4 + rnd() * 2.5);
      const parts = optimalPartitions(as);
      expect(parts).toHaveLength(n + 1);
      for (let k = 1; k <= n; k++) {
        const rows = parts[k];
        expect(rows).toHaveLength(k);
        for (const r of rows) expect(r.length).toBeGreaterThan(0);
        expect(rows.flat()).toEqual([...Array(n).keys()]);
      }
      // k = n: one item per row
      expect(parts[n].every((r) => r.length === 1)).toBe(true);
    }
  });

  it('partition is optimal (matches brute force) for small n', () => {
    const as = [4 / 3, 2 / 3, 2, 1, 1.5, 0.75, 1.78];
    const n = as.length;
    const total = as.reduce((a, b) => a + b, 0);
    const cost = (rows: number[][], k: number) => rows.reduce((s, r) => s + (r.reduce((t, i) => t + as[i], 0) - total / k) ** 2, 0);
    const parts = optimalPartitions(as);
    for (let k = 1; k <= n; k++) {
      let best = Infinity;
      for (let mask = 0; mask < 1 << (n - 1); mask++) {
        let bits = 0; for (let b = mask; b; b &= b - 1) bits++;
        if (bits !== k - 1) continue;
        const rows: number[][] = [[0]];
        for (let i = 1; i < n; i++) (mask & (1 << (i - 1)) ? rows.push([i]) : rows[rows.length - 1].push(i));
        best = Math.min(best, cost(rows, k));
      }
      expect(cost(parts[k], k)).toBeCloseTo(best, 9);
    }
  });

  it('large n falls back to greedy and stays valid', () => {
    const n = OPTIMAL_PARTITION_MAX + 50;
    const as = Array.from({ length: n }, (_, i) => 0.5 + (i % 7) * 0.3);
    const parts = partitionRows(as);
    for (const k of [1, 10, n]) {
      expect(parts[k]).toHaveLength(k);
      expect(parts[k].flat()).toEqual([...Array(n).keys()]);
    }
  });

  it('200 items lay out in under 200 ms', () => {
    const dims: [number, number][] = Array.from({ length: 200 }, (_, i) => mixed[i % mixed.length]);
    for (const frame of [{ shape: 'free', fit: 'fill' }, { shape: 1, fit: 'fill' }] as const) {
      const p = makeProject(dims, (q) => { q.frame = { ...frame } as Project['frame']; });
      const t0 = performance.now();
      const L = computeLayout(p);
      const dt = performance.now() - t0;
      expect(L.cells).toHaveLength(200);
      expect(dt).toBeLessThan(200);
    }
  });
});
