// Pure arrangement engine (no DOM, no store). One-shot "Arrange" actions rewrite item frames.
// Auto rows = justified rows with the optimal in-order partition; grids = fixed cell templates.
import { rotatedBounds } from './model';
import type { FitMode, FrameRect, Template } from './model';

export interface ArrangeOpts { template: Template; gap: number; margin: number; fit: FitMode; resizeCanvas: boolean }
export interface ArrangeResult { frames: FrameRect[]; height: number; placed: number }

const FALLBACK_ASPECT = 4 / 3;
/** Target overall aspect (width / height) for auto rows when the canvas is resized to fit. */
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

  const goal = o.resizeCanvas ? width / PLEASANT_ASPECT : height;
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
  if (!o.resizeCanvas) {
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
    if (o.resizeCanvas) H = 2 * (rw / avgA) + g + 2 * m;
    const ih = H - 2 * m, rh = (ih - g) / 2;
    rects = [
      { x: m, y: m, w: lw, h: ih },
      { x: m + lw + g, y: m, w: rw, h: rh },
      { x: m + lw + g, y: m + rh + g, w: rw, h: rh },
    ];
  } else if (template === 'big-top') {
    // top 2/3 full width, two side-by-side cells below
    const bw = (iw - g) / 2;
    if (o.resizeCanvas) H = 3 * (bw / avgA) + g + 2 * m;
    const ih = H - 2 * m, th = ((ih - g) * 2) / 3, bh = ih - g - th;
    rects = [
      { x: m, y: m, w: iw, h: th },
      { x: m, y: m + th + g, w: bw, h: bh },
      { x: m + bw + g, y: m + th + g, w: bw, h: bh },
    ];
  } else {
    const [r, c] = gridDims(template, n);
    const cw = (iw - g * (c - 1)) / c;
    if (o.resizeCanvas) H = r * (cw / avgA) + g * (r - 1) + 2 * m;
    const chh = (H - 2 * m - g * (r - 1)) / r;
    for (let i = 0; i < r; i++)
      for (let j = 0; j < c; j++) rects.push({ x: m + j * (cw + g), y: m + i * (chh + g), w: cw, h: chh });
  }
  const frames = rects.slice(0, placed).map((rc) => ({ ...rc, rotation: 0 }));
  return { frames, height: H, placed };
}

/**
 * Compute frames for `aspects.length` photos (in order). `frames[i]` belongs to photo i for i < placed.
 * `height` = canvas height to use (natural height with resizeCanvas, else canvas.height).
 */
export function arrangeFrames(
  aspects: number[],
  canvas: { width: number; height: number },
  opts: ArrangeOpts,
): ArrangeResult {
  const as = aspects.map(cleanAspect);
  if (opts.template === 'auto-rows') {
    if (!as.length) return { frames: [], height: opts.resizeCanvas ? canvas.width / PLEASANT_ASPECT : canvas.height, placed: 0 };
    return autoRows(as, canvas.width, canvas.height, opts);
  }
  return gridLayout(as, canvas.width, canvas.height, opts);
}

/**
 * Uniform scale + translate so the union of rotatedBounds plus `margin` spans exactly `width`; height follows.
 * Rotation is preserved. Empty input → no frames, height = width * 3/4.
 */
export function fitCanvasToContent(frames: FrameRect[], margin: number, width: number): { frames: FrameRect[]; height: number } {
  if (!frames.length) return { frames: [], height: width / PLEASANT_ASPECT };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of frames) {
    const b = rotatedBounds(f);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  const bw = x1 - x0, bh = y1 - y0;
  const s = bw > 0 ? (width - 2 * margin) / bw : 1;
  const out = frames.map((f) => {
    const cx = margin + (f.x + f.w / 2 - x0) * s, cy = margin + (f.y + f.h / 2 - y0) * s;
    const w = f.w * s, h = f.h * s;
    return { x: cx - w / 2, y: cy - h / 2, w, h, rotation: f.rotation };
  });
  return { frames: out, height: bh * s + 2 * margin };
}

/** Frame for a newly added photo: width/3 (shrunk to fit the canvas), centred, cascading +60,+60 per index. */
export function defaultPhotoFrame(aspect: number, canvas: { width: number; height: number }, index: number): FrameRect {
  const a = cleanAspect(aspect);
  let w = canvas.width / 3, h = w / a;
  const k = Math.min(1, canvas.width / w, canvas.height / h);
  w *= k; h *= k;
  const d = 60 * index;
  return { x: (canvas.width - w) / 2 + d, y: (canvas.height - h) / 2 + d, w, h, rotation: 0 };
}
