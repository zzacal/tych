// Pure layout engine (no DOM). Port of justifiedRows / layoutAuto / layoutTemplate from result/prototype.html.
import { DOC_WIDTH } from './model';
import type { Cell, LayoutResult, Project } from './model';

const W = DOC_WIDTH;
const FALLBACK_ASPECT = 4 / 3;

interface Row { idx: number[]; h: number }

function aspects(project: Project): number[] {
  const byId = new Map(project.assets.map((a) => [a.id, a]));
  return project.items.map((it) => {
    const a = byId.get(it.assetId);
    if (!a || !(a.width > 0) || !(a.height > 0)) return FALLBACK_ASPECT;
    const r = a.width / a.height;
    return Number.isFinite(r) && r > 0 ? r : FALLBACK_ASPECT;
  });
}

function fixedShape(project: Project): number | null {
  const s = project.frame.shape;
  return typeof s === 'number' && s > 0 && Number.isFinite(s) ? s : null;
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
 * Minimises sum over rows of (rowAspectSum - total/k)^2. Since the row sums always add up to
 * `total`, that equals sum(rowSum^2) - total^2/k, so a single DP minimising sum(rowSum^2)
 * serves all k at once: O(kMax * n^2).
 * Returns partitions[k] (index 0 unused), each a list of contiguous, in-order index rows.
 */
export function optimalPartitions(as: number[], kMax: number = as.length): number[][][] {
  const n = as.length;
  kMax = Math.max(0, Math.min(kMax, n));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + as[i];
  // dp[k][j]: min cost splitting the first j items into k rows; par[k][j]: start of last row.
  const dp: Float64Array[] = [];
  const par: Int32Array[] = [];
  dp[0] = new Float64Array(n + 1).fill(Infinity);
  dp[0][0] = 0;
  par[0] = new Int32Array(n + 1);
  for (let k = 1; k <= kMax; k++) {
    const prev = dp[k - 1];
    const cur = new Float64Array(n + 1).fill(Infinity);
    const pk = new Int32Array(n + 1).fill(-1);
    for (let j = k; j <= n; j++) {
      let best = Infinity, bi = -1;
      for (let i = k - 1; i < j; i++) {
        const pv = prev[i];
        if (pv === Infinity) continue;
        const sgm = pre[j] - pre[i];
        const c = pv + sgm * sgm;
        if (c < best) { best = c; bi = i; }
      }
      cur[j] = best;
      pk[j] = bi;
    }
    dp[k] = cur;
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

/** In-order partitions of the photos for k = 1..n (optimal for n <= OPTIMAL_PARTITION_MAX, greedy above). */
export function partitionRows(as: number[]): number[][][] {
  if (as.length <= OPTIMAL_PARTITION_MAX) return optimalPartitions(as);
  const out: number[][][] = [[]];
  for (let k = 1; k <= as.length; k++) out.push(greedyPartition(as, k));
  return out;
}

/** Row heights that make each row span the inner width exactly. */
function justify(as: number[], rows: number[][], margin: number, gap: number): Row[] {
  const iw = W - 2 * margin;
  return rows.map((r) => ({ idx: r, h: (iw - gap * (r.length - 1)) / r.reduce((s, i) => s + as[i], 0) }));
}

function rowsHeight(rows: Row[], margin: number, gap: number): number {
  return rows.reduce((s, r) => s + r.h, 0) + gap * (rows.length - 1) + 2 * margin;
}

function layoutAuto(project: Project): LayoutResult {
  const { margin, gap } = project.arrange;
  const as = aspects(project);
  const n = as.length;
  const fixed = fixedShape(project);
  if (!n) return { width: W, height: fixed ? W / fixed : (W * 3) / 4, cells: [], overflow: 0 };
  const goal = fixed ? W / fixed : W / (4 / 3);
  let best: { rows: Row[]; d: number } | null = null;
  const parts = partitionRows(as);
  for (let k = 1; k <= n; k++) {
    const rows = justify(as, parts[k], margin, gap);
    const d = Math.abs(Math.log(rowsHeight(rows, margin, gap) / goal));
    if (!best || d < best.d) best = { rows, d };
  }
  const rows = best!.rows;
  const ch = rowsHeight(rows, margin, gap);
  let H = ch, s = 1, ox = 0, oy = 0, vy = 1;
  if (fixed) {
    H = W / fixed;
    if (project.frame.fit === 'fill') {
      const fixedPart = 2 * margin + gap * (rows.length - 1);
      vy = (H - fixedPart) / (ch - fixedPart);
    } else {
      s = Math.min(1, H / ch);
      ox = (W - W * s) / 2;
      oy = (H - ch * s) / 2;
    }
  }
  const cells: Cell[] = [];
  let y = margin;
  for (const r of rows) {
    const rh = r.h * vy;
    let x = margin;
    for (const i of r.idx) {
      const w = as[i] * r.h;
      cells.push({ x: ox + x * s, y: oy + y * s, w: w * s, h: rh * s, itemIndex: i });
      x += w + gap;
    }
    y += rh + gap;
  }
  return { width: W, height: H, cells, overflow: 0 };
}

function layoutTemplate(project: Project): LayoutResult {
  const { margin: m, gap: g, template } = project.arrange;
  const as = aspects(project);
  const fixed = fixedShape(project);
  const [r, c] = template === 'big' ? [2, 2] : template.split('x').map(Number);
  const avgA = as.length ? as.reduce((s, a) => s + a, 0) / as.length : 4 / 3;
  const H = fixed ? W / fixed : (W * r) / (c * avgA);
  const iw = W - 2 * m, ih = H - 2 * m;
  let rects: { x: number; y: number; w: number; h: number }[] = [];
  if (template === 'big') {
    const lw = ((iw - g) * 2) / 3, rw = iw - g - lw, rh = (ih - g) / 2;
    rects = [
      { x: m, y: m, w: lw, h: ih },
      { x: m + lw + g, y: m, w: rw, h: rh },
      { x: m + lw + g, y: m + rh + g, w: rw, h: rh },
    ];
  } else {
    const cw = (iw - g * (c - 1)) / c, chh = (ih - g * (r - 1)) / r;
    for (let i = 0; i < r; i++)
      for (let j = 0; j < c; j++) rects.push({ x: m + j * (cw + g), y: m + i * (chh + g), w: cw, h: chh });
  }
  const n = as.length;
  const cells: Cell[] = rects.map((rc, j) => ({ ...rc, itemIndex: j < n ? j : -1 }));
  return { width: W, height: H, cells, overflow: Math.max(0, n - cells.length) };
}

export function computeLayout(project: Project): LayoutResult {
  return project.arrange.mode === 'grid' ? layoutTemplate(project) : layoutAuto(project);
}
