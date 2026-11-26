import { describe, expect, it } from 'vitest';
import {
  arrangeFrames, boxesOverlap, defaultPhotoFrame, gutterMove, mulberry32, optimalPartitions, packFrames, partitionRows, pileFrames, spreadFrames,
  templateCells, GUTTER_MIN_SIZE, OPTIMAL_PARTITION_MAX, PILE_ROTATION,
} from './arrange';
import type { ArrangeOpts } from './arrange';
import { ARRANGE_WIDTH, rotatedBounds } from './model';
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

describe('grid templates', () => {
  const dims: [Template, number, number][] = [
    ['1x2', 1, 2], ['2x1', 2, 1], ['1x3', 1, 3], ['3x1', 3, 1], ['2x2', 2, 2], ['2x3', 2, 3], ['3x2', 3, 2], ['3x3', 3, 3],
  ];
  for (const [t, r, c] of dims) {
    it(`${t}: ${r * c} equal cells, gaps and margins, keeps canvas height`, () => {
      const n = r * c;
      const res = arrangeFrames(Array(n).fill(1.5), canvas, opts({ template: t, resizeFrame: false }));
      expect(templateCells(t as Exclude<Template, 'auto-rows'>, n)).toBe(n);
      expect(res.placed).toBe(n);
      expect(res.height).toBe(2250);
      const cw = (W - 96 - 24 * (c - 1)) / c, ch = (2250 - 96 - 24 * (r - 1)) / r;
      res.frames.forEach((f, k) => {
        const i = Math.floor(k / c), j = k % c;
        close(f.x, 48 + j * (cw + 24)); close(f.y, 48 + i * (ch + 24)); close(f.w, cw); close(f.h, ch);
        expect(f.rotation).toBe(0);
      });
    });
    it(`${t}: resizeFrame makes cells match the average aspect`, () => {
      const res = arrangeFrames(Array(r * c).fill(0.8), canvas, opts({ template: t }));
      res.frames.forEach((f) => close(f.w / f.h, 0.8));
      close(res.height, Math.max(...res.frames.map((f) => f.y + f.h)) + 48);
    });
  }

  it('grid-auto uses ceil(sqrt(n)) columns', () => {
    for (const [n, cols, rows] of [[1, 1, 1], [2, 2, 1], [5, 3, 2], [9, 3, 3], [10, 4, 3]]) {
      const res = arrangeFrames(Array(n).fill(1), canvas, opts({ template: 'grid-auto' }));
      expect(res.placed).toBe(n);
      const xs = new Set(res.frames.map((f) => Math.round(f.x))), ys = new Set(res.frames.map((f) => Math.round(f.y)));
      expect(xs.size).toBe(cols);
      expect(ys.size).toBe(rows);
      res.frames.forEach((f) => { close(f.w, res.frames[0].w); close(f.h, res.frames[0].h); close(f.w / f.h, 1); });
    }
  });

  it('big-left: left 2/3 full height, two stacked on the right', () => {
    const res = arrangeFrames([1, 1, 1], canvas, opts({ template: 'big-left', resizeFrame: false }));
    const [a, b, c] = res.frames;
    const iw = W - 96, ih = 2250 - 96;
    close(a.x, 48); close(a.y, 48); close(a.h, ih); close(a.w, ((iw - 24) * 2) / 3);
    close(b.x, a.x + a.w + 24); close(b.w, iw - 24 - a.w); close(b.y, 48);
    close(c.x, b.x); close(c.y, b.y + b.h + 24); close(c.y + c.h, 2250 - 48); close(b.h, c.h);
  });

  it('big-top: top 2/3 full width, two side by side below', () => {
    const res = arrangeFrames([1, 1, 1], canvas, opts({ template: 'big-top', resizeFrame: false }));
    const [a, b, c] = res.frames;
    const iw = W - 96, ih = 2250 - 96;
    close(a.x, 48); close(a.y, 48); close(a.w, iw); close(a.h, ((ih - 24) * 2) / 3);
    close(b.y, a.y + a.h + 24); close(c.y, b.y); close(b.x, 48); close(c.x, b.x + b.w + 24);
    close(c.x + c.w, W - 48); close(b.y + b.h, 2250 - 48); close(b.w, c.w);
  });

  it('big-left/big-top with resizeFrame: small cells match the average aspect', () => {
    for (const t of ['big-left', 'big-top'] as const) {
      const res = arrangeFrames([1.5, 1.5, 1.5], canvas, opts({ template: t }));
      close(res.frames[1].w / res.frames[1].h, 1.5);
      close(res.frames[2].w / res.frames[2].h, 1.5);
    }
  });

  it('items beyond the cell count are not placed', () => {
    const res = arrangeFrames([1, 1, 1, 1, 1], canvas, opts({ template: '2x2' }));
    expect(res.placed).toBe(4);
    expect(res.frames.length).toBe(4);
    const big = arrangeFrames([1, 1, 1, 1], canvas, opts({ template: 'big-top' }));
    expect(big.placed).toBe(3);
    // fewer photos than cells: only those get frames
    const few = arrangeFrames([1, 1], canvas, opts({ template: '3x3' }));
    expect(few.placed).toBe(2);
    expect(few.frames.length).toBe(2);
  });
});

describe('region offset', () => {
  it('frames are translated by region.x/y, everything else identical', () => {
    for (const t of ['auto-rows', '2x2', 'big-left'] as Template[]) {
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
  const f = (x: number, y: number, w = 100, h = 80, rotation = 0): FrameRect => ({ x, y, w, h, rotation });
  const allClear = (fs: FrameRect[]) => {
    for (let i = 0; i < fs.length; i++)
      for (let j = i + 1; j < fs.length; j++) expect(boxesOverlap(rotatedBounds(fs[i]), rotatedBounds(fs[j]))).toBe(false);
  };
  const centre = (fs: FrameRect[]) => {
    const bs = fs.map(rotatedBounds);
    const x0 = Math.min(...bs.map((b) => b.x)), x1 = Math.max(...bs.map((b) => b.x + b.w));
    const y0 = Math.min(...bs.map((b) => b.y)), y1 = Math.max(...bs.map((b) => b.y + b.h));
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
  };

  it('mulberry32 is deterministic and in [0,1)', () => {
    const a = mulberry32(1), b = mulberry32(1);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(mulberry32(2)()).not.toBe(xs[0]);
  });

  it('pileFrames: deterministic, sizes kept, rotation within ±8°, centred near the original', () => {
    const fs = [f(0, 0), f(500, 0), f(0, 500), f(500, 500), f(1000, 1000, 200, 100)];
    const a = pileFrames(fs, mulberry32(3)), b = pileFrames(fs, mulberry32(3));
    expect(a).toEqual(b);
    a.forEach((p, i) => { expect(p.w).toBe(fs[i].w); expect(p.h).toBe(fs[i].h); expect(Math.abs(p.rotation)).toBeLessThanOrEqual(PILE_ROTATION); });
    const c0 = centre(fs), c1 = centre(a);
    expect(Math.hypot(c1.x - c0.x, c1.y - c0.y)).toBeLessThan(60);
    expect(pileFrames([], mulberry32(1))).toEqual([]);
  });

  it('spreadFrames removes every overlap (incl. identical positions), keeps rotation, moves little', () => {
    const fs = [f(0, 0), f(0, 0), f(0, 0), f(10, 5, 100, 80, 20), f(300, 300)];
    const out = spreadFrames(fs);
    allClear(out);
    out.forEach((p, i) => expect(p.rotation).toBe(fs[i].rotation));
    expect(out[4]).toEqual(fs[4]);   // a non-overlapping item does not move
    const two = spreadFrames([f(0, 0), f(90, 0)]);   // 10 overlap in x → each moves ~5
    expect(Math.abs(two[0].x + 5)).toBeLessThan(0.01);
    expect(Math.abs(two[1].x - 95)).toBeLessThan(0.01);
    expect(two[0].y).toBe(0);
  });

  it('packFrames: order kept in shelves, no overlaps, gap respected, union centre preserved', () => {
    const fs = Array.from({ length: 9 }, (_, i) => f((i * 137) % 700, (i * 91) % 500, 100 + (i % 3) * 40, 80 + (i % 2) * 30, i === 4 ? 25 : 0));
    const out = packFrames(fs, 20);
    allClear(out);
    const grow = (r: FrameRect) => { const b = rotatedBounds(r); return { x: b.x - 9.99, y: b.y - 9.99, w: b.w + 19.98, h: b.h + 19.98 }; };
    for (let i = 0; i < out.length; i++)
      for (let j = i + 1; j < out.length; j++) expect(boxesOverlap(grow(out[i]), grow(out[j]))).toBe(false);
    const c0 = centre(fs), c1 = centre(out);
    close(c0.x, c1.x, 1.01); close(c0.y, c1.y, 1.01);
    out.forEach((o) => { expect(Number.isInteger(o.x)).toBe(true); expect(Number.isInteger(o.y)).toBe(true); });
    expect(out[4].rotation).toBe(25);
    // first item is top-left of the first shelf
    const b0 = rotatedBounds(out[0]);
    expect(out.every((o) => rotatedBounds(o).y >= b0.y - 1e-9)).toBe(true);
    expect(out.every((o) => rotatedBounds(o).x >= b0.x - 1e-9)).toBe(true);
  });

  it('gutterMove: gap constant, clamps at GUTTER_MIN_SIZE, `only`, no-op with one side empty', () => {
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
  const all: Template[] = ['auto-rows', 'grid-auto', '1x2', '2x1', '1x3', '3x1', '2x2', '2x3', '3x2', '3x3', 'big-left', 'big-top'];
  const modes: [boolean, 'fill' | 'pad'][] = [[true, 'fill'], [false, 'fill'], [false, 'pad']];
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
        for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) expect(boxesOverlap(fs[i], fs[j])).toBe(false);
        const bottom = region.y + res.height - m;
        const scaled = t === 'auto-rows' && fit === 'pad' && !resizeFrame;   // pad: block scaled down & centred
        if (t === 'big-left') {
          const [a, b, c] = fs;
          expect([a.x, a.y, a.y + a.h]).toEqual([left, top, bottom]);
          expect(b.x - (a.x + a.w)).toBe(g); expect(b.x + b.w).toBe(right); expect(c.x).toBe(b.x); expect(c.w).toBe(b.w);
          expect(b.y).toBe(top); expect(c.y - (b.y + b.h)).toBe(g); expect(c.y + c.h).toBe(bottom);
          return;
        }
        if (t === 'big-top') {
          const [a, b, c] = fs;
          expect([a.x, a.y, a.x + a.w]).toEqual([left, top, right]);
          expect(b.y - (a.y + a.h)).toBe(g); expect(c.y).toBe(b.y); expect(b.y + b.h).toBe(bottom); expect(c.h).toBe(b.h);
          expect(b.x).toBe(left); expect(c.x - (b.x + b.w)).toBe(g); expect(c.x + c.w).toBe(right);
          return;
        }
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

  it('defaultPhotoFrame, pile, spread are integer', () => {
    const d = defaultPhotoFrame(1.37, { x: 100.3, y: -50.7 }, 2);
    allInt([d]);
    expect(d.w).toBe(900); expect(d.h).toBe(657);
    const fs = [0, 1, 2, 3, 4].map((i) => ({ x: i * 37, y: i * 11, w: 333, h: 211, rotation: i * 7 }));
    const p = pileFrames(fs, mulberry32(5));
    allInt(p);
    p.forEach((f) => expect(f.rotation).toBe(Math.round(f.rotation * 10) / 10));
    const sp = spreadFrames(fs);
    allInt(sp);
    for (let i = 0; i < sp.length; i++)
      for (let j = i + 1; j < sp.length; j++) expect(boxesOverlap(rotatedBounds(sp[i]), rotatedBounds(sp[j]))).toBe(false);
    const pk = packFrames(fs, 7);
    allInt(pk);
    for (let i = 0; i < pk.length; i++)
      for (let j = i + 1; j < pk.length; j++) expect(boxesOverlap(rotatedBounds(pk[i]), rotatedBounds(pk[j]))).toBe(false);
    // unrotated integer frames pack with exactly `gap` between neighbours on a shelf
    const flat = packFrames([0, 1, 2].map((i) => ({ x: i * 10, y: 0, w: 101, h: 50, rotation: 0 })), 7);
    allInt(flat);
    const sorted = [...flat].sort((a, b) => a.y - b.y || a.x - b.x);
    if (sorted[1].y === sorted[0].y) expect(sorted[1].x - (sorted[0].x + sorted[0].w)).toBe(7);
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
