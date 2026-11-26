// Pure arrangement engine (no DOM, no store). One-shot "Arrange" actions rewrite item frames.
// Auto rows = justified rows with the optimal in-order partition; grids = fixed cell templates.
import { rotatedBounds } from './model';
import type { FitMode, FrameRect, Template } from './model';

export interface ArrangeOpts { template: Template; gap: number; margin: number; fit: FitMode; resizeFrame: boolean }
export interface ArrangeResult { frames: FrameRect[]; height: number; placed: number }

const FALLBACK_ASPECT = 4 / 3;
/** Target overall aspect (width / height) for auto rows when the frame/region is resized to fit. */
const PLEASANT_ASPECT = 4 / 3;

const cleanAspect = (a: number) => (Number.isFinite(a) && a > 0 ? a : FALLBACK_ASPECT);

/** Largest item count for which the optimal (DP) partition is used; above this, fall back to greedy. */
export const OPTIMAL_PARTITION_MAX = 200;

/** Greedy in-order split into k rows (fallback for very large n). */
function greedyPartition(as: number[], k: number): number[][] {
  const total = as.reduce((a, b) => a + b, 0);
  const target = total / k;
  const rows: number[][] = [];
  let cur: number[] = [];
  let acc = 0;
  as.forEach((a, i) => {
    cur.push(i);
    acc += a;
    const remainingItems = as.length - i - 1;
    const remainingRows = k - rows.length - 1;
    if (remainingRows > 0 && (acc >= target * (rows.length + 1) - a / 2 || remainingItems === remainingRows)) {
      rows.push(cur);
      cur = [];
    }
  });
  if (cur.length) rows.push(cur);
  return rows;
}

/**
 * Optimal ordered (linear) partitions for every row count k = 1..kMax.
 * Minimises sum over rows of (rowAspectSum - total/k)^2 (== sum(rowSum^2) - total^2/k), one DP for all k.
 * Returns partitions[k] (index 0 unused), each a list of contiguous, in-order index rows.
 */
export function optimalPartitions(as: number[], kMax: number = as.length): number[][][] {
  const n = as.length;
  kMax = Math.max(0, Math.min(kMax, n));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + as[i];
  const par: Int32Array[] = [new Int32Array(n + 1)];
  let prev = new Float64Array(n + 1).fill(Infinity);
  prev[0] = 0;
  for (let k = 1; k <= kMax; k++) {
    const cur = new Float64Array(n + 1).fill(Infinity);
    const pk = new Int32Array(n + 1).fill(-1);
    for (let j = k; j <= n; j++) {
      let best = Infinity, bi = -1;
      for (let i = k - 1; i < j; i++) {
        const pv = prev[i];
        if (pv === Infinity) continue;
        const s = pre[j] - pre[i];
        const c = pv + s * s;
        if (c < best) { best = c; bi = i; }
      }
      cur[j] = best;
      pk[j] = bi;
    }
    prev = cur;
    par[k] = pk;
  }
  const out: number[][][] = [[]];
  for (let k = 1; k <= kMax; k++) {
    const rows: number[][] = [];
    let j = n;
    for (let kk = k; kk >= 1; kk--) {
      const i = par[kk][j];
      const row: number[] = [];
      for (let t = i; t < j; t++) row.push(t);
      rows.push(row);
      j = i;
    }
    out.push(rows.reverse());
  }
  return out;
}

/** In-order partitions for k = 1..n (optimal for n <= OPTIMAL_PARTITION_MAX, greedy above). */
export function partitionRows(as: number[]): number[][][] {
  if (as.length <= OPTIMAL_PARTITION_MAX) return optimalPartitions(as);
  const out: number[][][] = [[]];
  for (let k = 1; k <= as.length; k++) out.push(greedyPartition(as, k));
  return out;
}

interface Row { idx: number[]; h: number }

function autoRows(as: number[], width: number, height: number, o: ArrangeOpts): ArrangeResult {
  const { gap, margin } = o;
  const n = as.length;
  const iw = width - 2 * margin;
  const justify = (rows: number[][]): Row[] =>
    rows.map((r) => ({ idx: r, h: (iw - gap * (r.length - 1)) / r.reduce((s, i) => s + as[i], 0) }));
  const rowsHeight = (rows: Row[]) => rows.reduce((s, r) => s + r.h, 0) + gap * (rows.length - 1) + 2 * margin;

  const goal = o.resizeFrame ? width / PLEASANT_ASPECT : height;
  let best: { rows: Row[]; d: number } | null = null;
  const parts = partitionRows(as);
  for (let k = 1; k <= n; k++) {
    const rows = justify(parts[k]);
    const d = Math.abs(Math.log(rowsHeight(rows) / goal));
    if (!best || d < best.d) best = { rows, d };
  }
  const rows = best!.rows;
  const ch = rowsHeight(rows);
  let H = ch, s = 1, ox = 0, oy = 0, vy = 1;
  if (!o.resizeFrame) {
    H = height;
    if (o.fit === 'fill') {
      const fixedPart = 2 * margin + gap * (rows.length - 1);
      vy = Math.max(1e-6, (H - fixedPart) / (ch - fixedPart));
    } else {
      s = Math.min(1, H / ch);
      ox = (width - width * s) / 2;
      oy = (H - ch * s) / 2;
    }
  }
  const frames: FrameRect[] = new Array(n);
  let y = margin;
  for (const r of rows) {
    const rh = r.h * vy;
    let x = margin;
    for (const i of r.idx) {
      const w = as[i] * r.h;
      frames[i] = { x: ox + x * s, y: oy + y * s, w: w * s, h: rh * s, rotation: 0 };
      x += w + gap;
    }
    y += rh + gap;
  }
  return { frames, height: H, placed: n };
}

type Rect = { x: number; y: number; w: number; h: number };

/** Number of cells a template holds (grid-auto depends on n). */
export function templateCells(template: Exclude<Template, 'auto-rows'>, n: number): number {
  if (template === 'big-left' || template === 'big-top') return 3;
  const [r, c] = gridDims(template, n);
  return r * c;
}

function gridDims(template: Exclude<Template, 'auto-rows' | 'big-left' | 'big-top'>, n: number): [number, number] {
  if (template === 'grid-auto') {
    const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
    return [Math.max(1, Math.ceil(n / cols)), cols];
  }
  const [r, c] = template.split('x').map(Number);
  return [r, c];
}

function gridLayout(as: number[], width: number, height: number, o: ArrangeOpts): ArrangeResult {
  const { gap: g, margin: m } = o;
  const template = o.template as Exclude<Template, 'auto-rows'>;
  const n = as.length;
  const count = templateCells(template, n);
  const placed = Math.min(n, count);
  const used = as.slice(0, placed);
  const avgA = used.length ? used.reduce((s, a) => s + a, 0) / used.length : FALLBACK_ASPECT;
  const iw = width - 2 * m;
  let rects: Rect[] = [];
  let H = height;
  if (template === 'big-left') {
    // left 2/3 full height, two stacked cells on the right
    const lw = ((iw - g) * 2) / 3, rw = iw - g - lw;
    if (o.resizeFrame) H = 2 * (rw / avgA) + g + 2 * m;
    const ih = H - 2 * m, rh = (ih - g) / 2;
    rects = [
      { x: m, y: m, w: lw, h: ih },
      { x: m + lw + g, y: m, w: rw, h: rh },
      { x: m + lw + g, y: m + rh + g, w: rw, h: rh },
    ];
  } else if (template === 'big-top') {
    // top 2/3 full width, two side-by-side cells below
    const bw = (iw - g) / 2;
    if (o.resizeFrame) H = 3 * (bw / avgA) + g + 2 * m;
    const ih = H - 2 * m, th = ((ih - g) * 2) / 3, bh = ih - g - th;
    rects = [
      { x: m, y: m, w: iw, h: th },
      { x: m, y: m + th + g, w: bw, h: bh },
      { x: m + bw + g, y: m + th + g, w: bw, h: bh },
    ];
  } else {
    const [r, c] = gridDims(template, n);
    const cw = (iw - g * (c - 1)) / c;
    if (o.resizeFrame) H = r * (cw / avgA) + g * (r - 1) + 2 * m;
    const chh = (H - 2 * m - g * (r - 1)) / r;
    for (let i = 0; i < r; i++)
      for (let j = 0; j < c; j++) rects.push({ x: m + j * (cw + g), y: m + i * (chh + g), w: cw, h: chh });
  }
  const frames = rects.slice(0, placed).map((rc) => ({ ...rc, rotation: 0 }));
  return { frames, height: H, placed };
}

/** Arrange target: top-left corner + width (+ height used when resizeFrame is false), document units. */
export interface ArrangeRegion { x: number; y: number; width: number; height: number }

/**
 * Compute frames for `aspects.length` photos (in order) inside `region`. `frames[i]` belongs to photo i for i < placed.
 * Frames are absolute (offset by region.x/y). `height` = region height to use (natural height with resizeFrame,
 * else region.height).
 */
export function arrangeFrames(aspects: number[], region: ArrangeRegion, opts: ArrangeOpts): ArrangeResult {
  const as = aspects.map(cleanAspect);
  let res: ArrangeResult;
  if (opts.template === 'auto-rows') {
    if (!as.length) return { frames: [], height: opts.resizeFrame ? region.width / PLEASANT_ASPECT : region.height, placed: 0 };
    res = autoRows(as, region.width, region.height, opts);
  } else res = gridLayout(as, region.width, region.height, opts);
  if (region.x || region.y) res.frames = res.frames.map((f) => ({ ...f, x: f.x + region.x, y: f.y + region.y }));
  return res;
}

/** Longest side of a newly added photo, document units. */
export const DEFAULT_PHOTO_SIZE = 900;

/** Frame for a newly added photo: 900 wide (long side max 900), centred on `center`, cascading +60,+60 per index. */
export function defaultPhotoFrame(aspect: number, center: { x: number; y: number }, index: number): FrameRect {
  const a = cleanAspect(aspect);
  let w = DEFAULT_PHOTO_SIZE, h = w / a;
  if (h > DEFAULT_PHOTO_SIZE) { h = DEFAULT_PHOTO_SIZE; w = h * a; }
  const d = 60 * index;
  return { x: center.x - w / 2 + d, y: center.y - h / 2 + d, w, h, rotation: 0 };
}

// ---------------------------------------------------------------------------------------------------------- v4 helpers
// Pure geometry for the one-shot layouts (pile / spread / pack) and group gutter moves. Frames keep w/h/rotation
// unless stated; overlap tests use rotatedBounds.

type Box = { x: number; y: number; w: number; h: number };

/** Small seeded PRNG (mulberry32), returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function unionBox(bs: Box[]): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bs) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Strict overlap of two axis-aligned boxes (touching is not overlapping), with tolerance eps. */
export function boxesOverlap(a: Box, b: Box, eps = 1e-6): boolean {
  return a.x + a.w - b.x > eps && b.x + b.w - a.x > eps && a.y + a.h - b.y > eps && b.y + b.h - a.y > eps;
}

/** Max rotation (degrees, ±) used by pile. */
export const PILE_ROTATION = 8;
/** Fraction of the average item size neighbours overlap by in a pile. */
export const PILE_OVERLAP = 0.3;

/**
 * Pile / scatter: items (in order) on a loose grid around the union centre of their current bounds, spaced at
 * (1 - PILE_OVERLAP) × average size (so neighbours overlap ~30%), with ±10% jitter and a random rotation
 * ±PILE_ROTATION. Sizes are kept. Deterministic for a given `rand`.
 */
export function pileFrames(frames: FrameRect[], rand: () => number): FrameRect[] {
  const n = frames.length;
  if (!n) return [];
  const u = unionBox(frames.map(rotatedBounds));
  const cx = u.x + u.w / 2, cy = u.y + u.h / 2;
  const aw = frames.reduce((s, f) => s + f.w, 0) / n, ah = frames.reduce((s, f) => s + f.h, 0) / n;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n))), rows = Math.ceil(n / cols);
  const sx = aw * (1 - PILE_OVERLAP), sy = ah * (1 - PILE_OVERLAP);
  return frames.map((f, i) => {
    const col = i % cols, row = Math.floor(i / cols);
    const x = cx + (col - (cols - 1) / 2) * sx + (rand() - 0.5) * 0.2 * sx;
    const y = cy + (row - (rows - 1) / 2) * sy + (rand() - 0.5) * 0.2 * sy;
    const rotation = (rand() * 2 - 1) * PILE_ROTATION;
    return { x: x - f.w / 2, y: y - f.h / 2, w: f.w, h: f.h, rotation };
  });
}

/**
 * Spread evenly: iterative pairwise separation of overlapping rotated bounds along the axis of least penetration
 * (each item of a pair moves half), until nothing overlaps or `maxIter` sweeps. Keeps size and rotation.
 * `gap` = minimum clearance between bounds (default 0 = touching allowed).
 */
export function spreadFrames(frames: FrameRect[], opts: { gap?: number; maxIter?: number } = {}): FrameRect[] {
  const gap = opts.gap ?? 0, maxIter = opts.maxIter ?? 1000;
  const bs = frames.map(rotatedBounds);
  const c0 = bs.map((b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 }));
  const c = c0.map((p) => ({ ...p }));
  const EPS = 1e-6, PUSH = 1e-3;
  for (let iter = 0; iter < maxIter; iter++) {
    let any = false;
    for (let i = 0; i < c.length; i++) {
      for (let j = i + 1; j < c.length; j++) {
        const dx = c[j].x - c[i].x, dy = c[j].y - c[i].y;
        const ox = (bs[i].w + bs[j].w) / 2 + gap - Math.abs(dx);
        const oy = (bs[i].h + bs[j].h) / 2 + gap - Math.abs(dy);
        if (ox <= EPS || oy <= EPS) continue;
        any = true;
        if (ox <= oy) {
          const s = dx < 0 ? -1 : 1, d = ox / 2 + PUSH;
          c[i].x -= s * d; c[j].x += s * d;
        } else {
          const s = dy < 0 ? -1 : 1, d = oy / 2 + PUSH;
          c[i].y -= s * d; c[j].y += s * d;
        }
      }
    }
    if (!any) break;
  }
  return frames.map((f, i) => ({ ...f, x: f.x + c[i].x - c0[i].x, y: f.y + c[i].y - c0[i].y }));
}

/**
 * Shelf pack (in the given order) of the items' rotated bounds with `gap` between them; the shelf width is chosen so
 * the result has roughly the current union's aspect (clamped 0.5..3); the result is centred on the original union
 * centre. Keeps size and rotation. Packed bounds never overlap.
 */
export function packFrames(frames: FrameRect[], gap: number): FrameRect[] {
  if (!frames.length) return [];
  const bs = frames.map(rotatedBounds);
  const u = unionBox(bs);
  const cx = u.x + u.w / 2, cy = u.y + u.h / 2;
  const area = bs.reduce((s, b) => s + (b.w + gap) * (b.h + gap), 0);
  const aspect = u.h > 0 && u.w > 0 ? Math.min(3, Math.max(0.5, u.w / u.h)) : 4 / 3;
  const W = Math.max(...bs.map((b) => b.w), Math.sqrt(area * aspect));
  const pos: { x: number; y: number }[] = [];
  let x = 0, y = 0, rowH = 0, pw = 0;
  for (const b of bs) {
    if (x > 0 && x + b.w > W + 1e-9) { y += rowH + gap; x = 0; rowH = 0; }
    pos.push({ x, y });
    pw = Math.max(pw, x + b.w);
    x += b.w + gap;
    rowH = Math.max(rowH, b.h);
  }
  const ph = y + rowH;
  const ox = cx - pw / 2, oy = cy - ph / 2;
  return frames.map((f, i) => {
    const bx = ox + pos[i].x + bs[i].w / 2, by = oy + pos[i].y + bs[i].h / 2;
    return { ...f, x: bx - f.w / 2, y: by - f.h / 2 };
  });
}

/** Minimum member size kept by gutter moves. */
export const GUTTER_MIN_SIZE = 40;

/**
 * Move the gutter centred at `at` on `axis` ('x' = the vertical gutter line x = at, moved horizontally) by `delta`.
 * Frames whose right/bottom edge ≈ at - gap/2 ("before") grow by delta; frames whose left/top edge ≈ at + gap/2
 * ("after") move by delta and shrink by delta — the gap stays constant. `only` restricts both sides to those indices.
 * delta is clamped so every affected frame keeps size >= minSize. Returns new frames, the applied delta (0 and the
 * input frames when one side is empty) and the affected indices.
 */
export function gutterMove<T extends Box>(
  frames: T[], axis: 'x' | 'y', at: number, gap: number, delta: number,
  opts: { only?: number[]; minSize?: number; tol?: number } = {},
): { frames: T[]; applied: number; before: number[]; after: number[] } {
  const min = opts.minSize ?? GUTTER_MIN_SIZE, tol = opts.tol ?? 0.5;
  const pos = (f: Box) => (axis === 'x' ? f.x : f.y), size = (f: Box) => (axis === 'x' ? f.w : f.h);
  const allow = (i: number) => !opts.only || opts.only.includes(i);
  const before: number[] = [], after: number[] = [];
  frames.forEach((f, i) => {
    if (!allow(i)) return;
    if (Math.abs(pos(f) + size(f) - (at - gap / 2)) <= tol) before.push(i);
    else if (Math.abs(pos(f) - (at + gap / 2)) <= tol) after.push(i);
  });
  if (!before.length || !after.length) return { frames, applied: 0, before, after };
  const lo = Math.min(0, Math.max(...before.map((i) => min - size(frames[i]))));
  const hi = Math.max(0, Math.min(...after.map((i) => size(frames[i]) - min)));
  const d = Math.min(hi, Math.max(lo, delta));
  const out = frames.map((f, i) => {
    if (before.includes(i)) return axis === 'x' ? { ...f, w: f.w + d } : { ...f, h: f.h + d };
    if (after.includes(i)) return axis === 'x' ? { ...f, x: f.x + d, w: f.w - d } : { ...f, y: f.y + d, h: f.h - d };
    return f;
  });
  return { frames: out, applied: d, before, after };
}
