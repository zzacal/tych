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

// ------------------------------------------------------------------------------------------------ integer geometry
// Every frame produced here has integer x/y/w/h (document units ≈ px at 100%), so snapping to other items' edges
// lands on whole pixels. Layouts round EDGES, not sizes: in a run of cells the first left edge is fixed, every right
// edge is the rounded ideal right edge, the next left edge = right + gap (gap is an integer, so gaps stay exact), and
// the last right edge is pinned to the run's end (it absorbs the accumulated rounding, so a row spans its region
// exactly). Cell sizes therefore differ from the ideal by < 1 unit.

/** Math.round without negative zero. */
export const ri = (v: number): number => Math.round(v) + 0;
/** Rotation rounded to 0.1° (no negative zero). */
export const roundRotation = (r: number): number => Math.round(r * 10) / 10 + 0;
/** Frame with integer x/y/w/h and rotation rounded to 0.1°. */
export function intFrame<T extends FrameRect>(f: T): T {
  return { ...f, x: ri(f.x), y: ri(f.y), w: ri(f.w), h: ri(f.h), rotation: roundRotation(f.rotation) };
}

/**
 * Integer [start, end] edge pairs for a run of cells along one axis. `ends[i]` = ideal end (right/bottom) edge of
 * cell i; `start`/`end` (integers) = the run's first and last edge; `gap` (integer) between cells. Each cell is at
 * least 1 unit long.
 */
export function intEdges(ends: number[], start: number, end: number, gap: number): [number, number][] {
  const out: [number, number][] = [];
  let a = start;
  ends.forEach((e, i) => {
    const b = Math.max(a + 1, i === ends.length - 1 ? end : ri(e));
    out.push([a, b]);
    a = b + gap;
  });
  return out;
}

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
  if (o.resizeFrame) H = ri(ch);
  // Integer edges (see intEdges): ideal geometry → scaled/shifted → rounded edges with an exact integer gap.
  const G = s === 1 ? gap : ri(gap * s);
  const sx = (v: number) => ox + v * s, sy = (v: number) => oy + v * s;
  const contentH = o.resizeFrame || o.fit === 'fill' ? H : ch;
  const xStart = ri(sx(margin)), xEnd = ri(sx(width - margin));
  const yStart = ri(sy(margin)), yEnd = ri(sy(contentH - margin));
  const rowEnds: number[] = [];
  let y = margin;
  for (const r of rows) { y += r.h * vy; rowEnds.push(sy(y)); y += gap; }
  const ys = intEdges(rowEnds, yStart, yEnd, G);
  const frames: FrameRect[] = new Array(n);
  rows.forEach((r, k) => {
    const ends: number[] = [];
    let x = margin;
    for (const i of r.idx) { x += as[i] * r.h; ends.push(sx(x)); x += gap; }
    const xs = intEdges(ends, xStart, xEnd, G);
    const [y0, y1] = ys[k];
    r.idx.forEach((i, j) => { frames[i] = { x: xs[j][0], y: y0, w: xs[j][1] - xs[j][0], h: y1 - y0, rotation: 0 }; });
  });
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
  const rect = ([x0, x1]: [number, number], [y0, y1]: [number, number]): Rect => ({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  // Integer edges (see intEdges): the outer cells are pinned to the margins, gaps are exactly g.
  if (template === 'big-left') {
    // left 2/3 full height, two stacked cells on the right
    const lw = ((iw - g) * 2) / 3, rw = iw - g - lw;
    if (o.resizeFrame) H = ri(2 * (rw / avgA) + g + 2 * m);
    const ih = H - 2 * m, rh = (ih - g) / 2;
    const [cl, cr] = intEdges([m + lw, width - m], m, width - m, g);
    const [rt, rb] = intEdges([m + rh, H - m], m, H - m, g);
    rects = [rect(cl, [m, H - m]), rect(cr, rt), rect(cr, rb)];
  } else if (template === 'big-top') {
    // top 2/3 full width, two side-by-side cells below
    const bw = (iw - g) / 2;
    if (o.resizeFrame) H = ri(3 * (bw / avgA) + g + 2 * m);
    const ih = H - 2 * m, th = ((ih - g) * 2) / 3;
    const [rt, rb] = intEdges([m + th, H - m], m, H - m, g);
    const [cl, cr] = intEdges([m + bw, width - m], m, width - m, g);
    rects = [rect([m, width - m], rt), rect(cl, rb), rect(cr, rb)];
  } else {
    const [r, c] = gridDims(template, n);
    const cw = (iw - g * (c - 1)) / c;
    if (o.resizeFrame) H = ri(r * (cw / avgA) + g * (r - 1) + 2 * m);
    const chh = (H - 2 * m - g * (r - 1)) / r;
    const cols = intEdges(Array.from({ length: c }, (_, j) => m + (j + 1) * cw + j * g), m, width - m, g);
    const rowsE = intEdges(Array.from({ length: r }, (_, i) => m + (i + 1) * chh + i * g), m, H - m, g);
    for (let i = 0; i < r; i++) for (let j = 0; j < c; j++) rects.push(rect(cols[j], rowsE[i]));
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
export function arrangeFrames(aspects: number[], rawRegion: ArrangeRegion, rawOpts: ArrangeOpts): ArrangeResult {
  const as = aspects.map(cleanAspect);
  // integer geometry: region, gap and margin are rounded first; every returned frame (and height) is integer
  const region = { x: ri(rawRegion.x), y: ri(rawRegion.y), width: ri(rawRegion.width), height: ri(rawRegion.height) };
  const opts = { ...rawOpts, gap: ri(rawOpts.gap), margin: ri(rawOpts.margin) };
  let res: ArrangeResult;
  if (opts.template === 'auto-rows') {
    if (!as.length) return { frames: [], height: opts.resizeFrame ? ri(region.width / PLEASANT_ASPECT) : region.height, placed: 0 };
    res = autoRows(as, region.width, region.height, opts);
  } else res = gridLayout(as, region.width, region.height, opts);
  if (region.x || region.y) res.frames = res.frames.map((f) => ({ ...f, x: f.x + region.x, y: f.y + region.y }));
  return res;
}

/** Longest side of a newly added photo, document units. */
export const DEFAULT_PHOTO_SIZE = 900;

/**
 * Frame for a newly added photo: 900 wide (long side max 900), centred on `center` (to the nearest unit), cascading
 * +60,+60 per index. Integer x/y/w/h (the short side is rounded).
 */
export function defaultPhotoFrame(aspect: number, center: { x: number; y: number }, index: number): FrameRect {
  const a = cleanAspect(aspect);
  let w = DEFAULT_PHOTO_SIZE, h = Math.max(1, ri(w / a));
  if (h > DEFAULT_PHOTO_SIZE) { h = DEFAULT_PHOTO_SIZE; w = Math.max(1, ri(h * a)); }
  const d = 60 * index;
  return { x: ri(center.x - w / 2) + d, y: ri(center.y - h / 2) + d, w, h, rotation: 0 };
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
 * ±PILE_ROTATION. Sizes are kept. Deterministic for a given `rand`. Integer x/y/w/h, rotation to 0.1°.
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
    return intFrame({ x: x - f.w / 2, y: y - f.h / 2, w: f.w, h: f.h, rotation });
  });
}

/**
 * Spread evenly: iterative pairwise separation of overlapping rotated bounds along the axis of least penetration
 * (each item of a pair moves half), until nothing overlaps or `maxIter` sweeps. Keeps size and rotation.
 * `gap` = minimum clearance between bounds (default 0 = touching allowed). Positions are rounded to integers.
 */
export function spreadFrames(frames: FrameRect[], opts: { gap?: number; maxIter?: number } = {}): FrameRect[] {
  // Integer positions: separate, round x/y; if rounding re-created an overlap (it shifts a pair by < 1 relative to
  // each other), separate the rounded frames again with 1 extra unit of clearance (survives rounding) and round.
  const gap = opts.gap ?? 0;
  const round = (fs: FrameRect[]) => fs.map((f) => ({ ...f, x: ri(f.x), y: ri(f.y) }));
  const ok = (fs: FrameRect[]) => {
    const bs = fs.map(rotatedBounds), grow = gap / 2;
    const g = (b: Box) => ({ x: b.x - grow, y: b.y - grow, w: b.w + 2 * grow, h: b.h + 2 * grow });
    for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) if (boxesOverlap(g(bs[i]), g(bs[j]))) return false;
    return true;
  };
  const once = round(spreadOnce(frames, opts));
  return ok(once) ? once : round(spreadOnce(once, { ...opts, gap: gap + 1 }));
}

function spreadOnce(frames: FrameRect[], opts: { gap?: number; maxIter?: number }): FrameRect[] {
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
 * centre (to within a unit). Keeps size and rotation; integer positions. Packed bounds never overlap.
 */
export function packFrames(frames: FrameRect[], rawGap: number): FrameRect[] {
  if (!frames.length) return [];
  const gap = ri(rawGap);
  const bs = frames.map(rotatedBounds);
  // Integer slots: an item whose bounds sit on whole units (unrotated, or rotated by 90° with an even size
  // difference) gets a slot of exactly its bounds; any other gets ceil + 1 so that rounding its frame position (≤ 0.5)
  // keeps the bounds inside the slot. Slot positions and the block origin are integers.
  const EPS = 1e-6;
  const slots = frames.map((f, i) => {
    const b = bs[i], off = { x: (f.w - b.w) / 2, y: (f.h - b.h) / 2 };
    const exact = (v: number) => Math.abs(v - ri(v)) < EPS;
    const sw = exact(b.w) && exact(off.x) ? ri(b.w) : Math.ceil(b.w - EPS) + 1;
    const sh = exact(b.h) && exact(off.y) ? ri(b.h) : Math.ceil(b.h - EPS) + 1;
    return { w: sw, h: sh };
  });
  const u = unionBox(bs);
  const cx = u.x + u.w / 2, cy = u.y + u.h / 2;
  const area = slots.reduce((s, b) => s + (b.w + gap) * (b.h + gap), 0);
  const aspect = u.h > 0 && u.w > 0 ? Math.min(3, Math.max(0.5, u.w / u.h)) : 4 / 3;
  const W = Math.max(...slots.map((b) => b.w), Math.sqrt(area * aspect));
  const pos: { x: number; y: number }[] = [];
  let x = 0, y = 0, rowH = 0, pw = 0;
  for (const b of slots) {
    if (x > 0 && x + b.w > W + 1e-9) { y += rowH + gap; x = 0; rowH = 0; }
    pos.push({ x, y });
    pw = Math.max(pw, x + b.w);
    x += b.w + gap;
    rowH = Math.max(rowH, b.h);
  }
  const ph = y + rowH;
  const ox = ri(cx - pw / 2), oy = ri(cy - ph / 2);
  return frames.map((f, i) => {
    const bx = ox + pos[i].x + slots[i].w / 2, by = oy + pos[i].y + slots[i].h / 2;
    return { ...f, x: ri(bx - f.w / 2), y: ri(by - f.h / 2) };
  });
}

/** Minimum member size kept by gutter moves. */
export const GUTTER_MIN_SIZE = 40;

/**
 * Move the gutter centred at `at` on `axis` ('x' = the vertical gutter line x = at, moved horizontally) by `delta`.
 * Frames whose right/bottom edge ≈ at - gap/2 ("before") grow by delta; frames whose left/top edge ≈ at + gap/2
 * ("after") move by delta and shrink by delta — the gap stays constant. `only` restricts both sides to those indices.
 * delta is rounded to a whole unit, then clamped so every affected frame keeps size >= minSize. Returns new frames, the applied delta (0 and the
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
  // whole units: the delta is rounded (then clamped; lo/hi are integers for integer frames) and the moved edges are
  // rounded, so integer frames stay integer and the gap stays exact
  const d = Math.min(hi, Math.max(lo, ri(delta)));
  if (!d) return { frames, applied: 0, before, after };
  const out = frames.map((f, i) => {
    if (before.includes(i)) return axis === 'x' ? { ...f, w: ri(f.x + f.w + d) - f.x } : { ...f, h: ri(f.y + f.h + d) - f.y };
    if (after.includes(i)) {
      if (axis === 'x') { const x = ri(f.x + d); return { ...f, x, w: f.x + f.w - x }; }
      const y = ri(f.y + d); return { ...f, y, h: f.y + f.h - y };
    }
    return f;
  });
  return { frames: out, applied: d, before, after };
}
