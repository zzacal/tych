// Pure snapping engine (no Konva / DOM): move + resize snapping to edges, centres, the frame, equal gaps,
// gap centring and equal sizes, plus Figma-style measurement guides. All coordinates are doc units; the caller
// converts its screen-px threshold (6–8 px) to doc units and passes only visible, non-moving items' rotated
// bounds as `others` (never the dragged set — tldraw rule).
//
// Implementation note: every algorithm is written once for the X axis. The Y axis runs the same code on
// transposed boxes (x↔y, w↔h) and transposes the resulting guides back.

export interface Box { x: number; y: number; w: number; h: number }
export type Guide =
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }                     // alignment guide (edge/centre)
  | { kind: 'gap'; x1: number; y1: number; x2: number; y2: number; label: string }       // a matched/centred gap, drawn as a bar with px label
  | { kind: 'size'; x1: number; y1: number; x2: number; y2: number; label: string }      // equal width/height marker
  | { kind: 'measure'; x1: number; y1: number; x2: number; y2: number; label: string }   // Alt-hover distance
  | { kind: 'distance'; x1: number; y1: number; x2: number; y2: number; label: string }; // live spacing to a neighbour / frame edge
/** others = visible, non-moving items' rotatedBounds (caller filters to viewport). */
export interface SnapTargets { others: Box[]; frame?: Box | null }

/** Tolerance for "equal" when classifying matches at the final position (doc units). */
const EPS = 1e-3;

// ---------------------------------------------------------------- axis helpers (X-oriented)
interface GapRec { a: Box; b: Box; size: number }   // a is left of b, size = b.x - right(a) > 0
interface AxisCtx {
  others: Box[];
  frame: Box | null;
  lines: number[];      // x of every left edge, centre, right edge (others + frame)
  gaps: GapRec[];       // existing gaps between adjacent pairs of others on this axis
  gapSizes: number[];   // unique gap sizes (sorted)
}

const right = (b: Box) => b.x + b.w;
const bottom = (b: Box) => b.y + b.h;
const tr = (b: Box): Box => ({ x: b.y, y: b.x, w: b.h, h: b.w });
const trGuide = (g: Guide): Guide => ({ ...g, x1: g.y1, y1: g.x1, x2: g.y2, y2: g.x2 });
const label = (d: number) => String(Math.round(d) || 0);
/** Positive length of the y-range overlap of two boxes (≤ 0 = no overlap). */
const yOverlap = (a: Box, b: Box) => Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);

function makeCtx(others: Box[], frame: Box | null): AxisCtx {
  const lines: number[] = [];
  for (const o of others) lines.push(o.x, o.x + o.w / 2, right(o));
  if (frame) lines.push(frame.x, frame.x + frame.w / 2, right(frame));
  // Adjacent pairs: for each a, its nearest right neighbour(s) among boxes sharing part of its row.
  const gaps: GapRec[] = [];
  for (const a of others) {
    const ar = right(a);
    let bestX = Infinity;
    let best: Box[] = [];
    for (const b of others) {
      if (b === a || b.x - ar <= EPS || yOverlap(a, b) <= EPS) continue;
      if (b.x < bestX - EPS) { bestX = b.x; best = [b]; }
      else if (Math.abs(b.x - bestX) <= EPS) best.push(b);
    }
    for (const b of best) gaps.push({ a, b, size: b.x - ar });
  }
  const sorted = gaps.map(g => g.size).sort((p, q) => p - q);
  const gapSizes: number[] = [];
  for (const s of sorted) if (!gapSizes.length || s - gapSizes[gapSizes.length - 1] > EPS) gapSizes.push(s);
  return { others, frame, lines, gaps, gapSizes };
}

function ctxPair(t: SnapTargets): [AxisCtx, AxisCtx] {
  const frame = t.frame ?? null;
  return [makeCtx(t.others, frame), makeCtx(t.others.map(tr), frame ? tr(frame) : null)];
}

/** Others sharing part of the box's row band (strict y-overlap). */
const bandOf = (b: Box, others: Box[]) => others.filter(o => o.w > 0 && o.h > 0 && yOverlap(o, b) > EPS);

/** Nearest band box entirely left of b (max right edge ≤ b.x). */
function nearestLeft(b: Box, band: Box[]): Box | null {
  let best: Box | null = null;
  for (const o of band) if (right(o) <= b.x + EPS && (!best || right(o) > right(best))) best = o;
  return best;
}
/** Nearest band box entirely right of b (min left edge ≥ right(b)). */
function nearestRight(b: Box, band: Box[]): Box | null {
  let best: Box | null = null;
  for (const o of band) if (o.x >= right(b) - EPS && (!best || o.x < best.x)) best = o;
  return best;
}

/** Gap bar between a (left) and b (right), at the middle of their shared y-range. */
function gapBar(a: Box, b: Box): Guide {
  const y = (Math.max(a.y, b.y) + Math.min(bottom(a), bottom(b))) / 2;
  return { kind: 'gap', x1: right(a), y1: y, x2: b.x, y2: y, label: label(b.x - right(a)) };
}

/** Running "closest candidate within threshold" tracker. */
class Best {
  d = Infinity;
  constructor(readonly thr: number) {}
  /** True if |d| is within threshold and strictly better than the current best. */
  ok(d: number) { return Math.abs(d) <= this.thr && Math.abs(d) < Math.abs(this.d); }
  offer(d: number) { if (this.ok(d)) this.d = d; }
  get found() { return Number.isFinite(this.d); }
}

/** Best X delta for a moving box: alignment, equal-gap repeat and gap centring. */
function moveAxis(m: Box, c: AxisCtx, thr: number): number {
  const best = new Best(thr);
  const edges = [m.x, m.x + m.w / 2, right(m)];
  for (const l of c.lines) for (const e of edges) best.offer(l - e);
  const band = bandOf(m, c.others);
  if (band.length) {
    for (const n of band) {
      for (const g of c.gapSizes) {
        // m to the right of n with gap g
        let nx = right(n) + g;
        if (best.ok(nx - m.x)) {
          const l = nearestLeft({ ...m, x: nx }, band);
          if (l && Math.abs(right(l) - right(n)) <= EPS) best.d = nx - m.x;
        }
        // m to the left of n with gap g
        nx = n.x - g - m.w;
        if (best.ok(nx - m.x)) {
          const r = nearestRight({ ...m, x: nx }, band);
          if (r && Math.abs(r.x - n.x) <= EPS) best.d = nx - m.x;
        }
      }
    }
    // centre between two band neighbours
    for (const a of band) {
      const ar = right(a);
      for (const b of band) {
        if (b.x - ar < m.w) continue;
        const nx = (ar + b.x - m.w) / 2;
        if (!best.ok(nx - m.x)) continue;
        const p = { ...m, x: nx };
        const l = nearestLeft(p, band), r = nearestRight(p, band);
        if (l && r && Math.abs(right(l) - ar) <= EPS && Math.abs(r.x - b.x) <= EPS) best.d = nx - m.x;
      }
    }
  }
  return best.found ? best.d : 0;
}

/** Vertical alignment lines for the given x values of box f that coincide with other/frame lines. */
function alignGuides(f: Box, xs: number[], c: AxisCtx): Guide[] {
  const out: Guide[] = [];
  const targets = c.frame ? [...c.others, c.frame] : c.others;
  const done: number[] = [];
  for (const x of xs) {
    if (done.some(d => Math.abs(d - x) <= EPS)) continue;
    done.push(x);
    let y1 = Infinity, y2 = -Infinity;
    for (const o of targets) {
      if (Math.abs(o.x - x) <= EPS || Math.abs(o.x + o.w / 2 - x) <= EPS || Math.abs(right(o) - x) <= EPS) {
        y1 = Math.min(y1, o.y); y2 = Math.max(y2, bottom(o));
      }
    }
    if (y1 === Infinity) continue;
    y1 = Math.min(y1, f.y); y2 = Math.max(y2, bottom(f));
    out.push({ kind: 'line', x1: x, y1, x2: x, y2 });
  }
  return out;
}

/** Gap bars for box f's gaps on the requested sides that equal an existing gap (or each other, if `centre`). */
function gapGuides(f: Box, c: AxisCtx, sides: { lo: boolean; hi: boolean }, centre: boolean): Guide[] {
  const band = bandOf(f, c.others);
  if (!band.length) return [];
  const l = sides.lo ? nearestLeft(f, band) : null;
  const r = sides.hi ? nearestRight(f, band) : null;
  const gl = l ? f.x - right(l) : 0, gr = r ? r.x - right(f) : 0;
  const out: Guide[] = [];
  const sizes: number[] = [];
  if (centre && l && r && gl > EPS && Math.abs(gl - gr) <= EPS) {
    out.push(gapBar(l, f), gapBar(f, r)); sizes.push(gl);
  }
  const matches = (g: number) => c.gaps.some(x => Math.abs(x.size - g) <= EPS);
  if (l && gl > EPS && matches(gl)) { out.push(gapBar(l, f)); sizes.push(gl); }
  if (r && gr > EPS && matches(gr)) { out.push(gapBar(f, r)); sizes.push(gr); }
  for (const s of sizes) for (const g of c.gaps) if (Math.abs(g.size - s) <= EPS) out.push(gapBar(g.a, g.b));
  return out;
}

function dedupe(gs: Guide[]): Guide[] {
  const seen = new Set<string>();
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  return gs.filter(g => {
    const k = `${g.kind}|${r6(g.x1)}|${r6(g.y1)}|${r6(g.x2)}|${r6(g.y2)}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}

// ---------------------------------------------------------------- move
/**
 * Snap a moving box (its current, unsnapped position) to the targets. Each axis independently picks the closest
 * candidate within `threshold` among: moving left/centre/right ↔ others' and frame's left/centre/right;
 * equal-gap repeats (gap to a row-band neighbour = an existing gap between two adjacent others, anywhere in view);
 * centring between two row-band neighbours. Returns the correction and the guides valid at the final position.
 */
export function snapMove(moving: Box, t: SnapTargets, threshold: number): { dx: number; dy: number; guides: Guide[] } {
  const [cx, cy] = ctxPair(t);
  const dx = moveAxis(moving, cx, threshold);
  const dy = moveAxis(tr(moving), cy, threshold);
  const f: Box = { ...moving, x: moving.x + dx, y: moving.y + dy };
  const ft = tr(f);
  const both = { lo: true, hi: true };
  const guides = [
    ...alignGuides(f, [f.x, f.x + f.w / 2, right(f)], cx),
    ...gapGuides(f, cx, both, true),
    ...[...alignGuides(ft, [ft.x, ft.x + ft.w / 2, right(ft)], cy), ...gapGuides(ft, cy, both, true)].map(trGuide),
  ];
  return { dx, dy, guides: dedupe(guides) };
}

// ---------------------------------------------------------------- resize
type Side = 'lo' | 'hi';
interface RAxis { lo: number; hi: number; lo0: number; hi0: number; drag: Side | null }
const size0 = (a: RAxis) => a.hi0 - a.lo0;
const mid0 = (a: RAxis) => (a.lo0 + a.hi0) / 2;

/** Move the dragged edge to v (mirroring the opposite edge around the start centre when centred). */
function setEdge(a: RAxis, v: number, centered: boolean) {
  if (a.drag === 'lo') { a.lo = v; if (centered) a.hi = 2 * mid0(a) - v; }
  else if (a.drag === 'hi') { a.hi = v; if (centered) a.lo = 2 * mid0(a) - v; }
}
/** Resize an axis to `size`: the non-dragged edge stays, or around the start centre if centred / not dragged. */
function setSize(a: RAxis, size: number, centered: boolean) {
  if (centered || !a.drag) { a.lo = mid0(a) - size / 2; a.hi = a.lo + size; }
  else if (a.drag === 'lo') { a.hi = a.hi0; a.lo = a.hi - size; }
  else { a.lo = a.lo0; a.hi = a.lo + size; }
}

/**
 * Best new position (X-oriented) for the dragged edge of `a`, given the perpendicular extent [y, y+h] of the box:
 * alignment with lines, equal width with any other, equal gap to the neighbour on the dragged side.
 */
function resizeAxis(a: RAxis, y: number, h: number, centered: boolean, c: AxisCtx, thr: number): number | null {
  if (!a.drag) return null;
  const side = a.drag;
  const v = a[side];
  const best = new Best(thr);
  const at = (nv: number): Box => {
    const t: RAxis = { ...a };
    setEdge(t, nv, centered);
    return { x: Math.min(t.lo, t.hi), y, w: Math.abs(t.hi - t.lo), h };
  };
  for (const l of c.lines) best.offer(l - v);
  // equal size
  const fixed = side === 'hi' ? a.lo : a.hi;
  for (const o of c.others) {
    if (!(o.w > 0)) continue;
    const nv = centered ? (side === 'hi' ? mid0(a) + o.w / 2 : mid0(a) - o.w / 2)
      : (side === 'hi' ? fixed + o.w : fixed - o.w);
    best.offer(nv - v);
  }
  // equal gap on the dragged side
  if (c.gapSizes.length) {
    const band = bandOf({ x: Math.min(a.lo, a.hi), y, w: Math.abs(a.hi - a.lo), h }, c.others);
    for (const n of band) for (const g of c.gapSizes) {
      const nv = side === 'hi' ? n.x - g : right(n) + g;
      if (!best.ok(nv - v)) continue;
      const b = at(nv);
      if (side === 'hi') { const r = nearestRight(b, band); if (r && Math.abs(r.x - n.x) <= EPS) best.d = nv - v; }
      else { const l = nearestLeft(b, band); if (l && Math.abs(right(l) - right(n)) <= EPS) best.d = nv - v; }
    }
  }
  return best.found ? v + best.d : null;
}

/** Size markers: if f's width equals other boxes' widths, a bar along the top edge of f and of each match. */
function sizeGuides(f: Box, c: AxisCtx): Guide[] {
  const hits = c.others.filter(o => Math.abs(o.w - f.w) <= EPS);
  if (!hits.length) return [];
  const lab = `= ${label(f.w)}`;
  return [f, ...hits].map(b => ({ kind: 'size' as const, x1: b.x, y1: b.y, x2: right(b), y2: b.y, label: lab }));
}

/**
 * Snap a resize gesture. `start` = box at pointer-down, `proposed` = free (unsnapped) box from the handle; only the
 * edges flagged in `opts.edges` follow the proposal (corner = two flags → both axes; side = one flag → that axis
 * only). Dragged edges snap to other/frame edges & centres, to equal widths/heights of others ('size' guides) and to
 * equal gaps ('gap' guides). `centered`: the opposite edge mirrors around the start centre. `keepRatio`: the
 * dominant axis (larger relative change; a side handle's own axis) is snapped — falling back to the other axis on
 * corners if only that one has a candidate — and the other axis is derived from the start ratio (a non-dragged
 * axis stays centred on the start centre). w/h never drop below 1. If both left+right (or top+bottom) are flagged,
 * right/bottom wins.
 */
export function snapResize(start: Box, proposed: Box, t: SnapTargets, threshold: number,
  opts: { edges: { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean }; keepRatio: boolean; centered: boolean }): { box: Box; guides: Guide[] } {
  const { edges, keepRatio, centered } = opts;
  const mk = (lo0: number, hi0: number, drag: Side | null): RAxis => ({ lo: lo0, hi: hi0, lo0, hi0, drag });
  const X = mk(start.x, right(start), edges.right ? 'hi' : edges.left ? 'lo' : null);
  const Y = mk(start.y, bottom(start), edges.bottom ? 'hi' : edges.top ? 'lo' : null);
  if (X.drag) setEdge(X, X.drag === 'hi' ? right(proposed) : proposed.x, centered);
  if (Y.drag) setEdge(Y, Y.drag === 'hi' ? bottom(proposed) : proposed.y, centered);
  const [cx, cy] = ctxPair(t);
  // Snap one axis in place; returns whether it snapped. Y works in transposed space.
  const snap = (ax: RAxis): boolean => {
    const isX = ax === X, o = isX ? Y : X;
    const nv = resizeAxis(ax, Math.min(o.lo, o.hi), Math.abs(o.hi - o.lo), centered, isX ? cx : cy, threshold);
    if (nv === null) return false;
    setEdge(ax, nv, centered);
    return true;
  };
  if (!keepRatio) {
    for (const ax of [X, Y]) {
      if (!ax.drag) continue;
      snap(ax);
      if (ax.hi - ax.lo < 1) setSize(ax, 1, centered);
    }
  } else if (X.drag || Y.drag) {
    let drv: RAxis, oth: RAxis;
    const corner = !!(X.drag && Y.drag);
    if (corner) {
      const sx = (X.hi - X.lo) / size0(X), sy = (Y.hi - Y.lo) / size0(Y);
      [drv, oth] = Math.abs(sx - 1) >= Math.abs(sy - 1) ? [X, Y] : [Y, X];
    } else [drv, oth] = X.drag ? [X, Y] : [Y, X];
    // The perpendicular extent used for the driving axis' band should be the ratio-derived one.
    const derive = () => setSize(oth, ((drv.hi - drv.lo) / size0(drv)) * size0(oth), centered);
    const othProposed = { ...oth };
    derive();
    if (!snap(drv) && corner) {
      const keep = { ...drv };
      Object.assign(oth, othProposed);
      setSize(drv, ((oth.hi - oth.lo) / size0(oth)) * size0(drv), centered);
      if (snap(oth)) [drv, oth] = [oth, drv];
      else Object.assign(drv, keep);
    }
    let k = (drv.hi - drv.lo) / size0(drv);
    const kmin = Math.max(1 / size0(X), 1 / size0(Y));
    if (!(k >= kmin)) k = kmin;
    setSize(drv, k * size0(drv), centered);
    setSize(oth, k * size0(oth), centered);
  }
  const box: Box = { x: X.lo, y: Y.lo, w: X.hi - X.lo, h: Y.hi - Y.lo };
  // Guides at the final box, for axes that are being resized.
  const guides: Guide[] = [];
  const axisGuides = (ax: RAxis, f: Box, c: AxisCtx): Guide[] => {
    const changed = Math.abs(ax.lo - ax.lo0) > EPS || Math.abs(ax.hi - ax.hi0) > EPS;
    if (!ax.drag && !changed) return [];
    const xs: number[] = [];
    if (ax.drag === 'lo' || Math.abs(ax.lo - ax.lo0) > EPS) xs.push(f.x);
    if (ax.drag === 'hi' || Math.abs(ax.hi - ax.hi0) > EPS) xs.push(right(f));
    const sides = { lo: ax.drag === 'lo' || (centered && !!ax.drag), hi: ax.drag === 'hi' || (centered && !!ax.drag) };
    return [...alignGuides(f, xs, c), ...sizeGuides(f, c), ...gapGuides(f, c, sides, false)];
  };
  guides.push(...axisGuides(X, box, cx), ...axisGuides(Y, tr(box), cy).map(trGuide));
  return { box, guides: dedupe(guides) };
}

// ---------------------------------------------------------------- measure
/**
 * Figma-style Alt-hover distances from box a (selected) to box b (hovered), as 'measure' guides with rounded px
 * labels. Separated on an axis → one line between the facing edges (at the middle of the shared perpendicular
 * range, or a's centre line if they don't share one). Intersecting / containing → per axis, lines between the
 * left edges and between the right edges (top/top, bottom/bottom vertically) inside the overlap. Zero-length
 * distances are omitted.
 */
export function measure(a: Box, b: Box): Guide[] {
  const out: Guide[] = [];
  const axis = (p: Box, q: Box, sepOther: boolean): Guide[] => {
    const res: Guide[] = [];
    const ov = yOverlap(p, q);
    const y = ov > 0 ? (Math.max(p.y, q.y) + Math.min(bottom(p), bottom(q))) / 2 : p.y + p.h / 2;
    const line = (x1: number, x2: number) => {
      if (Math.abs(x2 - x1) > EPS) res.push({ kind: 'measure', x1: Math.min(x1, x2), y1: y, x2: Math.max(x1, x2), y2: y, label: label(Math.abs(x2 - x1)) });
    };
    if (right(p) <= q.x) line(right(p), q.x);
    else if (right(q) <= p.x) line(right(q), p.x);
    else if (!sepOther) { line(p.x, q.x); line(right(p), right(q)); }
    return res;
  };
  const sepX = right(a) <= b.x || right(b) <= a.x;
  const sepY = bottom(a) <= b.y || bottom(b) <= a.y;
  out.push(...axis(a, b, sepY), ...axis(tr(a), tr(b), sepX).map(trGuide));
  return out;
}

// ---------------------------------------------------------------- live spacing
/** Distance guides on the left/right side of m (X-oriented). */
function spacingAxis(m: Box, others: Box[], frame: Box | null): Guide[] {
  const out: Guide[] = [];
  const band = bandOf(m, others);
  const add = (x1: number, x2: number, y: number) => {
    if (x2 - x1 > EPS) out.push({ kind: 'distance', x1, y1: y, x2, y2: y, label: label(x2 - x1) });
  };
  // same y as gapBar so a matched gap bar coincides exactly with its distance line
  const midY = (o: Box) => (Math.max(m.y, o.y) + Math.min(bottom(m), bottom(o))) / 2;
  const inside = !!frame && m.x >= frame.x - EPS && right(m) <= right(frame) + EPS && m.y >= frame.y - EPS && bottom(m) <= bottom(frame) + EPS;
  const l = nearestLeft(m, band), r = nearestRight(m, band);
  // frame edge (when the box is inside the frame) competes with the band neighbour: nearest wins
  if (l && !(inside && frame!.x > right(l) + EPS)) add(right(l), m.x, midY(l));
  else if (inside) add(frame!.x, m.x, m.y + m.h / 2);
  if (r && !(inside && right(frame!) < r.x - EPS)) add(right(m), r.x, midY(r));
  else if (inside) add(right(m), right(frame!), m.y + m.h / 2);
  return out;
}

/**
 * Always-on spacing for a moving / resizing box: per side, a 'distance' guide (integer px label) to the nearest
 * visible neighbour sharing the box's band (left/right: overlapping its rows, top/bottom: its columns). With no
 * neighbour on a side, or a nearer frame edge, the frame edge on that side is used — only while the box lies inside
 * the frame. Neighbours overlapping the box on the axis (not entirely on that side) and zero distances give no line.
 */
export function spacing(moving: Box, t: SnapTargets): Guide[] {
  const frame = t.frame ?? null;
  return [
    ...spacingAxis(moving, t.others, frame),
    ...spacingAxis(tr(moving), t.others.map(tr), frame ? tr(frame) : null).map(trGuide),
  ];
}

// ---------------------------------------------------------------- whole-pixel rounding
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6;
/** Math.round without float-noise flips (x.4999999999 → x.5 first). */
const rnd = (v: number) => Math.round(Math.round(v * 1e6) / 1e6);
/** Round one axis [lo, lo+size]; `s` = forced integer size (ratio lock), placed by whichever start edge stayed. */
function roundAxis(lo: number, size: number, lo0: number, size0: number, s?: number): [number, number] {
  if (s === undefined) {
    if (near(size, size0)) return [rnd(lo), Math.max(1, rnd(size))]; // translated only: keep the size
    const a = rnd(lo), b = rnd(lo + size);
    return [a, Math.max(1, b - a)];
  }
  if (near(lo, lo0)) return [rnd(lo), s];
  if (near(lo + size, lo0 + size0)) return [rnd(lo + size) - s, s];
  return [rnd(lo + size / 2 - s / 2), s];
}

/**
 * Whole-pixel version of a resized box (`raw`) given the gesture's start box. Free resize: every edge is rounded on
 * its own, so integer (snapped or fixed) edges stay exactly where they are. keepRatio: one dimension is rounded and
 * the other derived from the start ratio then rounded (whichever pair is closer to `raw`; ties → the larger one),
 * then placed against the edge that did not move (or the centre). w/h ≥ 1.
 */
export function roundResize(raw: Box, start: Box, keepRatio: boolean): Box {
  if (!keepRatio || !(start.w > 0 && start.h > 0)) {
    const [x, w] = roundAxis(raw.x, raw.w, start.x, start.w);
    const [y, h] = roundAxis(raw.y, raw.h, start.y, start.h);
    return { x, y, w, h };
  }
  const r = start.w / start.h;
  const wa = Math.max(1, rnd(raw.w)), a = { w: wa, h: Math.max(1, rnd(wa / r)) };
  const hb = Math.max(1, rnd(raw.h)), b = { w: Math.max(1, rnd(hb * r)), h: hb };
  const err = (c: { w: number; h: number }) => Math.abs(c.w - raw.w) + Math.abs(c.h - raw.h);
  const ea = err(a), eb = err(b);
  const c = ea < eb - 1e-9 ? a : eb < ea - 1e-9 ? b : raw.w >= raw.h ? a : b;
  const [x] = roundAxis(raw.x, raw.w, start.x, start.w, c.w);
  const [y] = roundAxis(raw.y, raw.h, start.y, start.h, c.h);
  return { x, y, w: c.w, h: c.h };
}

/** Rotation in degrees: exact 15° snaps are kept, anything else is rounded to 0.1°. */
export function roundRotation(deg: number): number {
  const s = Math.round(deg / 15) * 15;
  if (Math.abs(deg - s) <= 1e-6) return s;
  return Math.round(deg * 10) / 10;
}
