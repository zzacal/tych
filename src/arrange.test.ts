import { describe, expect, it } from 'vitest';
import { arrangeFrames, defaultPhotoFrame, fitCanvasToContent, optimalPartitions, partitionRows, templateCells, OPTIMAL_PARTITION_MAX } from './arrange';
import type { ArrangeOpts } from './arrange';
import { DOC_WIDTH, rotatedBounds } from './model';
import type { FrameRect, Template } from './model';

const W = DOC_WIDTH;
const canvas = { width: W, height: 2250 };
const opts = (o: Partial<ArrangeOpts> = {}): ArrangeOpts => ({ template: 'auto-rows', gap: 24, margin: 48, fit: 'fill', resizeCanvas: true, ...o });
const close = (a: number, b: number, eps = 1e-6) => expect(Math.abs(a - b)).toBeLessThan(eps);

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

  it('rows span the width exactly, aspect preserved with resizeCanvas, rotation 0', () => {
    const r = arrangeFrames(as, canvas, opts());
    expect(r.placed).toBe(as.length);
    expect(r.frames.length).toBe(as.length);
    r.frames.forEach((f, i) => { close(f.w / f.h, as[i]); expect(f.rotation).toBe(0); });
    for (const row of rowsOf(r.frames)) {
      close(row[0].x, 48);
      close(row[row.length - 1].x + row[row.length - 1].w, W - 48);
      for (let j = 1; j < row.length; j++) close(row[j].x - (row[j - 1].x + row[j - 1].w), 24);
    }
    const last = r.frames.reduce((m, f) => Math.max(m, f.y + f.h), 0);
    close(r.height, last + 48);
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
    const c = { width: W, height: 3000 };
    const r = arrangeFrames(as, c, opts({ resizeCanvas: false, fit: 'fill' }));
    expect(r.height).toBe(3000);
    const rows = rowsOf(r.frames);
    close(rows[0][0].y, 48);
    const bottom = Math.max(...r.frames.map((f) => f.y + f.h));
    close(bottom, 3000 - 48);
    for (const row of rows) close(row[row.length - 1].x + row[row.length - 1].w, W - 48);
  });

  it('pad fits inside the canvas, keeps aspect and centres the block', () => {
    const c = { width: W, height: 1000 };
    const r = arrangeFrames([1, 1, 1, 1, 0.5, 0.5], c, opts({ resizeCanvas: false, fit: 'pad' }));
    expect(r.height).toBe(1000);
    r.frames.forEach((f, i) => close(f.w / f.h, [1, 1, 1, 1, 0.5, 0.5][i]));
    const x0 = Math.min(...r.frames.map((f) => f.x)), x1 = Math.max(...r.frames.map((f) => f.x + f.w));
    const y0 = Math.min(...r.frames.map((f) => f.y)), y1 = Math.max(...r.frames.map((f) => f.y + f.h));
    expect(y0).toBeGreaterThanOrEqual(-1e-9);
    expect(y1).toBeLessThanOrEqual(1000 + 1e-9);
    expect(x0).toBeGreaterThanOrEqual(0);
    expect(x1).toBeLessThanOrEqual(W + 1e-9);
    close(x0, W - x1, 1e-6);
    close(y0, 1000 - y1, 1e-6);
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
      const res = arrangeFrames(Array(n).fill(1.5), canvas, opts({ template: t, resizeCanvas: false }));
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
    it(`${t}: resizeCanvas makes cells match the average aspect`, () => {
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
    const res = arrangeFrames([1, 1, 1], canvas, opts({ template: 'big-left', resizeCanvas: false }));
    const [a, b, c] = res.frames;
    const iw = W - 96, ih = 2250 - 96;
    close(a.x, 48); close(a.y, 48); close(a.h, ih); close(a.w, ((iw - 24) * 2) / 3);
    close(b.x, a.x + a.w + 24); close(b.w, iw - 24 - a.w); close(b.y, 48);
    close(c.x, b.x); close(c.y, b.y + b.h + 24); close(c.y + c.h, 2250 - 48); close(b.h, c.h);
  });

  it('big-top: top 2/3 full width, two side by side below', () => {
    const res = arrangeFrames([1, 1, 1], canvas, opts({ template: 'big-top', resizeCanvas: false }));
    const [a, b, c] = res.frames;
    const iw = W - 96, ih = 2250 - 96;
    close(a.x, 48); close(a.y, 48); close(a.w, iw); close(a.h, ((ih - 24) * 2) / 3);
    close(b.y, a.y + a.h + 24); close(c.y, b.y); close(b.x, 48); close(c.x, b.x + b.w + 24);
    close(c.x + c.w, W - 48); close(b.y + b.h, 2250 - 48); close(b.w, c.w);
  });

  it('big-left/big-top with resizeCanvas: small cells match the average aspect', () => {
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

describe('fitCanvasToContent', () => {
  it('union of rotated bounds plus margin spans exactly the width', () => {
    const frames: FrameRect[] = [
      { x: 100, y: 100, w: 400, h: 200, rotation: 0 },
      { x: 700, y: 300, w: 300, h: 300, rotation: 45 },
      { x: 200, y: 900, w: 500, h: 100, rotation: 90 },
    ];
    const r = fitCanvasToContent(frames, 50, 3000);
    const bs = r.frames.map(rotatedBounds);
    const x0 = Math.min(...bs.map((b) => b.x)), x1 = Math.max(...bs.map((b) => b.x + b.w));
    const y0 = Math.min(...bs.map((b) => b.y)), y1 = Math.max(...bs.map((b) => b.y + b.h));
    close(x0, 50); close(x1, 2950); close(y0, 50); close(y1 + 50, r.height);
    // rotation preserved, uniform scale
    r.frames.forEach((f, i) => { expect(f.rotation).toBe(frames[i].rotation); close(f.w / f.h, frames[i].w / frames[i].h); });
    const s = r.frames[0].w / frames[0].w;
    r.frames.forEach((f, i) => close(f.w, frames[i].w * s));
  });
  it('empty input', () => {
    expect(fitCanvasToContent([], 10, 3000).frames).toEqual([]);
  });
});

describe('defaultPhotoFrame', () => {
  it('width/3, centred, aspect kept', () => {
    const f = defaultPhotoFrame(1.5, canvas, 0);
    close(f.w, 1000); close(f.h, 1000 / 1.5); close(f.x + f.w / 2, W / 2); close(f.y + f.h / 2, 1125);
    expect(f.rotation).toBe(0);
  });
  it('cascades +60,+60 per index', () => {
    const a = defaultPhotoFrame(1.5, canvas, 0), b = defaultPhotoFrame(1.5, canvas, 3);
    close(b.x - a.x, 180); close(b.y - a.y, 180); close(b.w, a.w);
  });
  it('shrinks very tall photos to fit inside the canvas', () => {
    const f = defaultPhotoFrame(0.1, { width: W, height: 2000 }, 0);
    close(f.h, 2000); close(f.w, 200); close(f.y, 0);
  });
});
