import { describe, expect, it } from 'vitest';
import { computeLayout } from './layout';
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

function rowsOf(cells: { y: number; x: number; w: number; h: number }[]) {
  const rows = new Map<number, typeof cells>();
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
