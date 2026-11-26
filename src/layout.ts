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

/** Split photos (in order) into k rows; each row's height makes it span the inner width exactly. */
function justifiedRows(as: number[], k: number, margin: number, gap: number): Row[] {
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
  for (let k = 1; k <= n; k++) {
    const rows = justifiedRows(as, k, margin, gap);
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
