import { describe, expect, it } from 'vitest';
import {
  arrangeFrames, defaultPhotoFrame, gutterMove, mulberry32, optimalPartitions, partitionRows,
  templateCells, GUTTER_MIN_SIZE, OPTIMAL_PARTITION_MAX,
} from './arrange';
import type { ArrangeOpts } from './arrange';
import { ARRANGE_WIDTH } from './model';
import type { FrameRect, Template } from './model';

const W = ARRANGE_WIDTH;
const canvas = { x: 0, y: 0, width: W, height: 2250 };
const opts = (o: Partial<ArrangeOpts> = {}): ArrangeOpts => ({ template: 'auto-rows', gap: 24, margin: 48, fit: 'fill', resizeFrame: true, ...o });
const close = (a: number, b: number, eps = 1e-6) => expect(Math.abs(a - b)).toBeLessThan(eps);
const allInt = (fs: FrameRect[]) => fs.forEach((f) => [f.x, f.y, f.w, f.h].forEach((v) => expect(Number.isInteger(v)).toBe(true)));

/** Group frames into rows by y (auto rows). */
function rowsOf(frames: FrameRect[]): FrameRect[][] {
  const m = new Map<number, FrameRect[]>();
  for (const f of frames) {
    const k = Math.round(f.y * 1000);
    m.set(k, [...(m.get(k) ?? []), f]);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r.sort((a, b) => a.x - b.x));
}

describe('partitions', () => {
  it('optimal partition is in order and covers every index', () => {
    const as = [1.5, 0.7, 1.3, 1, 2, 0.6, 1.5];
    const parts = optimalPartitions(as);
    expect(parts.length).toBe(as.length + 1);
    for (let k = 1; k <= as.length; k++) {
      expect(parts[k].length).toBe(k);
      expect(parts[k].flat()).toEqual(as.map((_, i) => i));
    }
  });
  it('optimal beats or equals any 2-row split', () => {
    const as = [1, 2, 3, 1, 1];
    const total = as.reduce((a, b) => a + b);
    const cost = (rows: number[][]) => rows.reduce((s, r) => s + (r.reduce((t, i) => t + as[i], 0) - total / rows.length) ** 2, 0);
    const best = cost(optimalPartitions(as)[2]);
    for (let cut = 1; cut < as.length; cut++) {
      const rows = [as.slice(0, cut).map((_, i) => i), as.slice(cut).map((_, i) => i + cut)];
      expect(best).toBeLessThanOrEqual(cost(rows) + 1e-9);
    }
  });
  it('partitionRows falls back to greedy for very large n', () => {
    const as = Array.from({ length: OPTIMAL_PARTITION_MAX + 5 }, (_, i) => 1 + (i % 3) * 0.3);
    const parts = partitionRows(as);
    expect(parts[3].length).toBe(3);
    expect(parts[3].flat().length).toBe(as.length);
  });
});

describe('auto-rows', () => {
  const as = [1.5, 0.75, 1.333, 1, 1.777, 0.66, 1.5];

  it('rows span the width exactly, aspect preserved (to the unit) with resizeFrame, rotation 0', () => {
    const r = arrangeFrames(as, canvas, opts());
    expect(r.placed).toBe(as.length);
    expect(r.frames.length).toBe(as.length);
    r.frames.forEach((f, i) => { close(f.w / f.h, as[i], 0.01); expect(f.rotation).toBe(0); });
    allInt(r.frames);
    for (const row of rowsOf(r.frames)) {
      expect(row[0].x).toBe(48);
      expect(row[row.length - 1].x + row[row.length - 1].w).toBe(W - 48);
      for (let j = 1; j < row.length; j++) expect(row[j].x - (row[j - 1].x + row[j - 1].w)).toBe(24);
    }
    const last = r.frames.reduce((m, f) => Math.max(m, f.y + f.h), 0);
    expect(r.height).toBe(last + 48);
    // pleasant-ish overall aspect
    expect(W / r.height).toBeGreaterThan(0.6);
    expect(W / r.height).toBeLessThan(3);
  });

  it('keeps the input order (reading order)', () => {
    const r = arrangeFrames(as, canvas, opts());
    const order = rowsOf(r.frames).flat();
    expect(order).toEqual(r.frames);
  });

  it('is deterministic', () => {
    expect(arrangeFrames(as, canvas, opts())).toEqual(arrangeFrames(as, canvas, opts()));
  });

  it('fill hits the canvas height exactly and rows still span the width', () => {
    const c = { x: 0, y: 0, width: W, height: 3000 };
    const r = arrangeFrames(as, c, opts({ resizeFrame: false, fit: 'fill' }));
    expect(r.height).toBe(3000);
    const rows = rowsOf(r.frames);
    close(rows[0][0].y, 48);
    const bottom = Math.max(...r.frames.map((f) => f.y + f.h));
    close(bottom, 3000 - 48);
    for (const row of rows) close(row[row.length - 1].x + row[row.length - 1].w, W - 48);
  });

  it('pad fits inside the canvas, keeps aspect and centres the block', () => {
    const c = { x: 0, y: 0, width: W, height: 1000 };
    const r = arrangeFrames([1, 1, 1, 1, 0.5, 0.5], c, opts({ resizeFrame: false, fit: 'pad' }));
    expect(r.height).toBe(1000);
    r.frames.forEach((f, i) => close(f.w / f.h, [1, 1, 1, 1, 0.5, 0.5][i], 0.01));
    allInt(r.frames);
    const x0 = Math.min(...r.frames.map((f) => f.x)), x1 = Math.max(...r.frames.map((f) => f.x + f.w));
    const y0 = Math.min(...r.frames.map((f) => f.y)), y1 = Math.max(...r.frames.map((f) => f.y + f.h));
    expect(y0).toBeGreaterThanOrEqual(-1e-9);
    expect(y1).toBeLessThanOrEqual(1000 + 1e-9);
    expect(x0).toBeGreaterThanOrEqual(0);
    expect(x1).toBeLessThanOrEqual(W + 1e-9);
    close(x0, W - x1, 1.01);
    close(y0, 1000 - y1, 1.01);
  });

  it('single photo and invalid aspects', () => {
    const r = arrangeFrames([NaN], canvas, opts());
    close(r.frames[0].w / r.frames[0].h, 4 / 3);
    close(r.frames[0].w, W - 96);
    expect(arrangeFrames([], canvas, opts()).placed).toBe(0);
  });
});

describe('grid-auto', () => {
  it('ceil(sqrt(n)) columns, equal cells, gaps and margins, keeps canvas height', () => {
    const cases: [number, number, number][] = [[1, 1, 1], [2, 2, 1], [5, 3, 2], [9, 3, 3], [10, 4, 3]];
    for (const [n, cols, rows] of cases) {
      const res = arrangeFrames(Array(n).fill(1), canvas, opts({ template: 'grid-auto', resizeFrame: false }));
      expect(templateCells('grid-auto', n)).toBe(cols * rows);
      expect(res.placed).toBe(n);
      expect(res.height).toBe(2250);
      const xs = new Set(res.frames.map((f) => Math.round(f.x))), ys = new Set(res.frames.map((f) => Math.round(f.y)));
      expect(xs.size).toBe(cols);
      expect(ys.size).toBe(rows);
      res.frames.forEach((f) => { close(f.w, res.frames[0].w); close(f.h, res.frames[0].h); });
    }
  });

  it('resizeFrame makes cells match the average aspect', () => {
    const res = arrangeFrames(Array(9).fill(0.8), canvas, opts({ template: 'grid-auto' }));
    res.frames.forEach((f) => close(f.w / f.h, 0.8));
    close(res.height, Math.max(...res.frames.map((f) => f.y + f.h)) + 48);
  });

  it('every item always gets a cell (cols×rows >= n): placed === n', () => {
    for (const n of [1, 2, 3, 4, 5, 7, 10]) {
      const res = arrangeFrames(Array(n).fill(1), canvas, opts({ template: 'grid-auto' }));
      expect(res.placed).toBe(n);
      expect(res.frames.length).toBe(n);
    }
  });
});

describe('region offset', () => {
  it('frames are translated by region.x/y, everything else identical', () => {
    for (const t of ['auto-rows', 'grid-auto'] as Template[]) {
      for (const resizeFrame of [true, false]) {
        const a = arrangeFrames([1.5, 1, 0.7, 1.2], canvas, opts({ template: t, resizeFrame }));
        const b = arrangeFrames([1.5, 1, 0.7, 1.2], { ...canvas, x: -500, y: 1234 }, opts({ template: t, resizeFrame }));
        expect(b.height).toBe(a.height);
        expect(b.placed).toBe(a.placed);
        b.frames.forEach((f, i) => {
          close(f.x, a.frames[i].x - 500); close(f.y, a.frames[i].y + 1234);
          close(f.w, a.frames[i].w); close(f.h, a.frames[i].h);
        });
      }
    }
  });
});

describe('defaultPhotoFrame', () => {
  it('900 wide for landscape, centred on the point, aspect kept', () => {
    const f = defaultPhotoFrame(1.5, { x: 700, y: -200 }, 0);
    close(f.w, 900); close(f.h, 600); close(f.x + f.w / 2, 700); close(f.y + f.h / 2, -200);
    expect(f.rotation).toBe(0);
  });
  it('portrait: long side capped at 900', () => {
    const f = defaultPhotoFrame(0.5, { x: 0, y: 0 }, 0);
    close(f.h, 900); close(f.w, 450); close(f.x, -225); close(f.y, -450);
    const sq = defaultPhotoFrame(1, { x: 0, y: 0 }, 0);
    close(sq.w, 900); close(sq.h, 900);
  });
  it('cascades +60,+60 per index; invalid aspect falls back to 4:3', () => {
    const a = defaultPhotoFrame(1.5, { x: 0, y: 0 }, 0), b = defaultPhotoFrame(1.5, { x: 0, y: 0 }, 3);
    close(b.x - a.x, 180); close(b.y - a.y, 180); close(b.w, a.w);
    const n = defaultPhotoFrame(NaN, { x: 0, y: 0 }, 0);
    close(n.w / n.h, 4 / 3);
  });
});

describe('v4 helpers', () => {
  it('mulberry32 is deterministic and in [0,1)', () => {
    const a = mulberry32(1), b = mulberry32(1);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(mulberry32(2)()).not.toBe(xs[0]);
  });

  it('gutterMove: gap constant, clamps at GUTTER_MIN_SIZE, `only`, no-op with one side empty', () => {
    const f = (x: number, y: number, w = 100, h = 80, rotation = 0): FrameRect => ({ x, y, w, h, rotation });
    const fs = [f(0, 0, 100, 100), f(120, 0, 100, 100), f(0, 120, 100, 100), f(120, 120, 100, 100)];
    const r = gutterMove(fs, 'x', 110, 20, 30);
    expect(r.applied).toBe(30);
    expect(r.before).toEqual([0, 2]); expect(r.after).toEqual([1, 3]);
    expect(r.frames[0].w).toBe(130); expect(r.frames[1].x).toBe(150); expect(r.frames[1].w).toBe(70);
    expect(r.frames[1].x - (r.frames[0].x + r.frames[0].w)).toBe(20);
    const c = gutterMove(fs, 'x', 110, 20, -500);
    expect(c.applied).toBe(-(100 - GUTTER_MIN_SIZE));
    expect(c.frames[0].w).toBe(GUTTER_MIN_SIZE);
    const o = gutterMove(fs, 'y', 110, 20, 10, { only: [0, 2] });
    expect(o.frames[0].h).toBe(110); expect(o.frames[2].y).toBe(130);
    expect(o.frames[1]).toEqual(fs[1]); expect(o.frames[3]).toEqual(fs[3]);
    const none = gutterMove(fs, 'x', 230, 20, 10);   // outer edge: no "after" side
    expect(none.applied).toBe(0); expect(none.frames).toBe(fs);
  });
});

describe('integer geometry (awkward sizes)', () => {
  const as7 = [1.37, 0.61, 2.9, 1.01, 0.77, 1.618, 0.333];
  const region = { x: 13, y: -7, width: 2999, height: 2001 };
  const g = 23, m = 37;
  const left = region.x + m, right = region.x + region.width - m, top = region.y + m;
  const all: Template[] = ['auto-rows', 'grid-auto'];
  const modes: [boolean, 'fill' | 'pad'][] = [[true, 'fill'], [false, 'fill'], [false, 'pad']];

  function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, eps = 1e-6) {
    return a.x + a.w - b.x > eps && b.x + b.w - a.x > eps && a.y + a.h - b.y > eps && b.y + b.h - a.y > eps;
  }

  for (const t of all) {
    for (const [resizeFrame, fit] of modes) {
      it(`${t} (resizeFrame=${resizeFrame}, ${fit}): integer frames, exact gaps, spans the region`, () => {
        const res = arrangeFrames(as7, region, opts({ template: t, gap: g, margin: m, resizeFrame, fit }));
        const fs = res.frames;
        expect(fs.length).toBe(res.placed);
        allInt(fs);
        expect(Number.isInteger(res.height)).toBe(true);
        if (!resizeFrame) expect(res.height).toBe(region.height);
        fs.forEach((f) => { expect(f.w).toBeGreaterThan(0); expect(f.h).toBeGreaterThan(0); });
        for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) expect(overlap(fs[i], fs[j])).toBe(false);
        const bottom = region.y + res.height - m;
        const scaled = t === 'auto-rows' && fit === 'pad' && !resizeFrame;   // pad: block scaled down & centred
        const rows = rowsOf(fs);
        const G = scaled ? (rows.length > 1 ? rows[1][0].y - (rows[0][0].y + rows[0][0].h) : rows[0].length > 1 ? rows[0][1].x - (rows[0][0].x + rows[0][0].w) : 0) : g;
        rows.forEach((row) => {
          row.forEach((f) => { expect(f.y).toBe(row[0].y); expect(f.h).toBe(row[0].h); });
          for (let j = 1; j < row.length; j++) expect(row[j].x - (row[j - 1].x + row[j - 1].w)).toBe(G);
          if (!scaled) expect(row[0].x).toBe(left);
          if (t === 'auto-rows' && !scaled) expect(row[row.length - 1].x + row[row.length - 1].w).toBe(right);
        });
        for (let k = 1; k < rows.length; k++) expect(rows[k][0].y - (rows[k - 1][0].y + rows[k - 1][0].h)).toBe(G);
        if (!scaled) expect(rows[0][0].y).toBe(top);
        // full grids / auto rows end exactly at the region's inner bottom-right
        const full = t === 'auto-rows' || templateCells(t as Exclude<Template, 'auto-rows'>, as7.length) === fs.length;
        if (!scaled && full) {
          expect(Math.max(...fs.map((f) => f.x + f.w))).toBe(right);
          expect(Math.max(...fs.map((f) => f.y + f.h))).toBe(bottom);
        }
        if (scaled) {
          // inside the region, all rows equally wide, block centred to the unit
          const x0 = Math.min(...fs.map((f) => f.x)), x1 = Math.max(...fs.map((f) => f.x + f.w));
          rows.forEach((row) => { expect(row[0].x).toBe(x0); expect(row[row.length - 1].x + row[row.length - 1].w).toBe(x1); });
          expect(x0).toBeGreaterThanOrEqual(region.x); expect(x1).toBeLessThanOrEqual(region.x + region.width);
        }
        // grid cells differ by at most 1 unit from each other
        if (t !== 'auto-rows') {
          const ws = fs.map((f) => f.w), hs = fs.map((f) => f.h);
          expect(Math.max(...ws) - Math.min(...ws)).toBeLessThanOrEqual(1);
          expect(Math.max(...hs) - Math.min(...hs)).toBeLessThanOrEqual(1);
        }
      });
    }
  }

  it('fractional region / gap / margin inputs are rounded', () => {
    const res = arrangeFrames([1.3, 0.7, 1], { x: 0.4, y: 10.6, width: 1000.5, height: 800.2 }, opts({ gap: 10.6, margin: 20.4 }));
    allInt(res.frames);
    expect(Number.isInteger(res.height)).toBe(true);
    expect(res.frames[0].x).toBe(20);
    expect(res.frames[0].y).toBe(31);
    const r0 = rowsOf(res.frames)[0];
    for (let j = 1; j < r0.length; j++) expect(r0[j].x - (r0[j - 1].x + r0[j - 1].w)).toBe(11);
  });

  it('defaultPhotoFrame is integer', () => {
    const d = defaultPhotoFrame(1.37, { x: 100.3, y: -50.7 }, 2);
    allInt([d]);
    expect(d.w).toBe(900); expect(d.h).toBe(657);
  });

  it('gutterMove rounds the delta to whole units; sub-unit deltas are a no-op', () => {
    const fs = [{ x: 0, y: 0, w: 100, h: 100 }, { x: 123, y: 0, w: 100, h: 100 }];
    const r = gutterMove(fs, 'x', 111.5, 23, 10.6);
    expect(r.applied).toBe(11);
    allInt(r.frames.map((f) => ({ ...f, rotation: 0 })));
    expect(r.frames[0].w).toBe(111); expect(r.frames[1].x).toBe(134); expect(r.frames[1].w).toBe(89);
    expect(r.frames[1].x - (r.frames[0].x + r.frames[0].w)).toBe(23);
    const z = gutterMove(fs, 'x', 111.5, 23, 0.4);
    expect(z.applied).toBe(0); expect(z.frames).toBe(fs);
    const neg = gutterMove(fs, 'x', 111.5, 23, -7.5);
    expect(neg.applied).toBe(-7);   // Math.round(-7.5) = -7
    expect(neg.frames[1].x - (neg.frames[0].x + neg.frames[0].w)).toBe(23);
  });
});
