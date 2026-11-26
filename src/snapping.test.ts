import { describe, it, expect } from 'vitest';
import { snapMove, snapResize, measure, spacing, roundResize, roundRotation, type Box, type Guide } from './snapping';

const B = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h });
const kinds = (gs: Guide[], k: Guide['kind']) => gs.filter(g => g.kind === k);
const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);
const boxClose = (a: Box, b: Box) => { close(a.x, b.x); close(a.y, b.y); close(a.w, b.w); close(a.h, b.h); };

describe('snapMove — alignment', () => {
  it('snaps a left edge to a neighbour right edge and draws a spanning line', () => {
    const r = snapMove(B(103, 200, 50, 50), { others: [B(0, 0, 100, 100)] }, 5);
    close(r.dx, -3); close(r.dy, 0);
    expect(r.guides).toEqual([{ kind: 'line', x1: 100, y1: 0, x2: 100, y2: 250 }]);
  });

  it('snaps centre to centre', () => {
    const r = snapMove(B(27, 300, 50, 50), { others: [B(0, 0, 100, 100)] }, 5);
    close(r.dx, -2); close(r.dy, 0);
    expect(kinds(r.guides, 'line')).toEqual([{ kind: 'line', x1: 50, y1: 0, x2: 50, y2: 350 }]);
  });

  it('snaps to the frame centre and edges', () => {
    const frame = B(0, 0, 1000, 800);
    const r = snapMove(B(448, 310, 100, 100), { others: [], frame }, 5);
    close(r.dx, 2); close(r.dy, 0);
    expect(r.guides).toEqual([{ kind: 'line', x1: 500, y1: 0, x2: 500, y2: 800 }]);
    const e = snapMove(B(996, 3, 50, 50), { others: [], frame: B(0, 0, 1000, 800) }, 5);
    close(e.dx, 4); close(e.dy, -3);   // left edge → frame right, top → frame top
  });

  it('snaps both axes independently', () => {
    const r = snapMove(B(102, 98, 20, 20), { others: [B(0, 0, 100, 100)] }, 5);
    close(r.dx, -2); close(r.dy, 2);
    expect(kinds(r.guides, 'line')).toHaveLength(2);
    expect(r.guides).toContainEqual({ kind: 'line', x1: 100, y1: 0, x2: 100, y2: 120 });
    expect(r.guides).toContainEqual({ kind: 'line', x1: 0, y1: 100, x2: 120, y2: 100 });
  });

  it('threshold is inclusive and nothing snaps beyond it', () => {
    const others = [B(0, 0, 100, 100)];
    close(snapMove(B(105, 300, 10, 10), { others }, 5).dx, -5);
    const far = snapMove(B(105.01, 300, 10, 10), { others }, 5);
    expect(far.dx).toBe(0); expect(far.dy).toBe(0); expect(far.guides).toEqual([]);
  });

  it('chooses the closest candidate', () => {
    // left edge 103 is 3 from 100; right edge 113 is 1 from 114
    const r = snapMove(B(103, 300, 10, 10), { others: [B(0, 0, 100, 100), B(114, 500, 10, 10)] }, 5);
    close(r.dx, 1);
  });

  it('returns no guides without targets', () => {
    expect(snapMove(B(0, 0, 10, 10), { others: [] }, 5)).toEqual({ dx: 0, dy: 0, guides: [] });
  });
});

describe('snapMove — equal gaps', () => {
  const row = [B(0, 0, 100, 100), B(124, 0, 100, 100), B(248, 0, 100, 100)];

  it('repeats an existing gap to the right of a row', () => {
    const r = snapMove(B(375, 10, 50, 50), { others: row }, 5);
    close(r.dx, -3); close(r.dy, 0);
    const gaps = kinds(r.guides, 'gap');
    expect(gaps).toHaveLength(3);
    expect(gaps.every(g => g.kind === 'gap' && g.label === '24')).toBe(true);
    expect(gaps).toContainEqual({ kind: 'gap', x1: 348, y1: 35, x2: 372, y2: 35, label: '24' });
    expect(gaps).toContainEqual({ kind: 'gap', x1: 100, y1: 50, x2: 124, y2: 50, label: '24' });
    expect(gaps).toContainEqual({ kind: 'gap', x1: 224, y1: 50, x2: 248, y2: 50, label: '24' });
  });

  it('repeats a gap to the left of a row', () => {
    const r = snapMove(B(-77, 10, 50, 50), { others: row }, 5);
    close(r.dx, 3);   // right edge at -24
    expect(kinds(r.guides, 'gap')).toContainEqual({ kind: 'gap', x1: -24, y1: 35, x2: 0, y2: 35, label: '24' });
  });

  it('does not gap-snap to boxes outside the row band', () => {
    const r = snapMove(B(375, 500, 50, 50), { others: row }, 5);
    expect(r.dx).toBe(0);
    expect(kinds(r.guides, 'gap')).toEqual([]);
  });

  it('matches gaps from another row (all visible pairs)', () => {
    const others = [B(0, 0, 100, 100), B(130, 0, 100, 100), B(0, 300, 100, 100)];
    const r = snapMove(B(132, 310, 50, 50), { others }, 5);
    close(r.dx, -2);  // 30 gap next to the lower-row box
    expect(kinds(r.guides, 'gap')).toHaveLength(2);
  });

  it('does not repeat a gap through a box in between', () => {
    // neighbour candidate A, but B sits between A and the candidate position
    const others = [B(0, 0, 100, 100), B(110, 0, 10, 100), B(500, 500, 10, 10), B(530, 500, 10, 10)];
    // gap sizes: 10 (A-B), 20 (pair below). Candidate right of A at 120 is blocked by B (nearest left = B).
    const r = snapMove(B(118, 20, 50, 50), { others }, 5);
    // valid snap is 20 gap right of B → x = 140? too far; or 10 gap right of B → 130 too far; B right edge 120 alignment → 120
    close(r.dx, 2);
    expect(kinds(r.guides, 'gap')).toEqual([]);
  });

  it('centres between two neighbours', () => {
    const r = snapMove(B(172, 10, 50, 50), { others: [B(0, 0, 100, 100), B(300, 0, 100, 100)] }, 5);
    close(r.dx, 3);
    const gaps = kinds(r.guides, 'gap');
    expect(gaps).toEqual([
      { kind: 'gap', x1: 100, y1: 35, x2: 175, y2: 35, label: '75' },
      { kind: 'gap', x1: 225, y1: 35, x2: 300, y2: 35, label: '75' },
    ]);
  });

  it('vertical gap repeat (column)', () => {
    const col = [B(0, 0, 100, 100), B(0, 124, 100, 100), B(0, 248, 100, 100)];
    const r = snapMove(B(10, 375, 50, 50), { others: col }, 5);
    close(r.dx, 0); close(r.dy, -3);
    const gaps = kinds(r.guides, 'gap');
    expect(gaps).toHaveLength(3);
    expect(gaps).toContainEqual({ kind: 'gap', x1: 35, y1: 348, x2: 35, y2: 372, label: '24' });
  });

  it('vertical centring between two neighbours', () => {
    const r = snapMove(B(10, 172, 50, 50), { others: [B(0, 0, 100, 100), B(0, 300, 100, 100)] }, 5);
    close(r.dy, 3);
    expect(kinds(r.guides, 'gap')).toContainEqual({ kind: 'gap', x1: 35, y1: 100, x2: 35, y2: 175, label: '75' });
  });

  it('prefers a closer alignment over a farther gap', () => {
    // gap snap would need -3, aligning right edge (424) to a line at 425 needs +1
    const r = snapMove(B(375, 10, 49, 50), { others: [...row, B(425, 600, 10, 10)] }, 5);
    close(r.dx, 1);
  });
});

describe('snapResize', () => {
  const free = { keepRatio: false, centered: false };

  it('snaps a right edge to a neighbour left edge', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 197, 100), { others: [B(200, 0, 100, 100)] }, 5, { ...free, edges: { right: true } });
    boxClose(r.box, B(0, 0, 200, 100));
    expect(kinds(r.guides, 'line')).toEqual([{ kind: 'line', x1: 200, y1: 0, x2: 200, y2: 100 }]);
  });

  it('snaps to an equal width with size markers', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 147, 100), { others: [B(500, 300, 150, 80)] }, 5, { ...free, edges: { right: true } });
    boxClose(r.box, B(0, 0, 150, 100));
    expect(kinds(r.guides, 'size')).toEqual([
      { kind: 'size', x1: 0, y1: 0, x2: 150, y2: 0, label: '= 150' },
      { kind: 'size', x1: 500, y1: 300, x2: 650, y2: 300, label: '= 150' },
    ]);
  });

  it('snaps to an equal height (left edge marker)', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 100, 118), { others: [B(500, 500, 30, 120)] }, 5, { ...free, edges: { bottom: true } });
    boxClose(r.box, B(0, 0, 100, 120));
    expect(kinds(r.guides, 'size')).toContainEqual({ kind: 'size', x1: 0, y1: 0, x2: 0, y2: 120, label: '= 120' });
  });

  it('a side handle snaps only its own axis', () => {
    const others = [B(300, 150, 50, 50), B(105, 500, 10, 10)];   // y line 150, x line 105
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 103, 147), { others }, 5, { ...free, edges: { bottom: true } });
    boxClose(r.box, B(0, 0, 100, 150));
    expect(r.guides.every(g => g.kind !== 'line' || g.y1 === g.y2)).toBe(true);
  });

  it('a corner handle snaps both axes', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 197, 198), { others: [B(200, 200, 50, 50)] }, 5, { ...free, edges: { right: true, bottom: true } });
    boxClose(r.box, B(0, 0, 200, 200));
    expect(kinds(r.guides, 'line')).toHaveLength(2);
  });

  it('left/top corner moves the origin', () => {
    const r = snapResize(B(100, 100, 100, 100), B(52, 47, 148, 153), { others: [B(0, 0, 50, 50)] }, 5, { ...free, edges: { left: true, top: true } });
    boxClose(r.box, B(50, 50, 150, 150));
  });

  it('keepRatio: dominant axis snaps, the other follows the ratio', () => {
    const r = snapResize(B(0, 0, 100, 50), B(0, 0, 197, 60), { others: [B(200, 500, 10, 10)] }, 5,
      { keepRatio: true, centered: false, edges: { right: true, bottom: true } });
    boxClose(r.box, B(0, 0, 200, 100));
  });

  it('keepRatio corner falls back to the other axis when only it has a candidate', () => {
    // X dominant (1.5 vs 1.4) but nothing near x=150; y=72 near line 70 → height drives: h=70, w=140
    const r = snapResize(B(0, 0, 100, 50), B(0, 0, 150, 72), { others: [B(500, 70, 10, 10)] }, 2,
      { keepRatio: true, centered: false, edges: { right: true, bottom: true } });
    boxClose(r.box, B(0, 0, 140, 70));
  });

  it('keepRatio side handle centres the derived axis', () => {
    const r = snapResize(B(0, 0, 100, 50), B(0, 0, 197, 50), { others: [B(200, 500, 10, 10)] }, 5,
      { keepRatio: true, centered: false, edges: { right: true } });
    boxClose(r.box, B(0, -25, 200, 100));
  });

  it('centered: the opposite edge mirrors around the start centre (with snapping)', () => {
    const r = snapResize(B(100, 100, 100, 100), B(100, 100, 147, 100), { others: [B(250, 500, 20, 20)] }, 5,
      { keepRatio: false, centered: true, edges: { right: true } });
    boxClose(r.box, B(50, 100, 200, 100));
    const n = snapResize(B(100, 100, 100, 100), B(100, 100, 120, 100), { others: [] }, 5,
      { keepRatio: false, centered: true, edges: { right: true } });
    boxClose(n.box, B(80, 100, 140, 100));
  });

  it('centered + keepRatio corner', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 120, 110), { others: [] }, 5,
      { keepRatio: true, centered: true, edges: { right: true, bottom: true } });
    boxClose(r.box, B(-20, -20, 140, 140));
  });

  it('snaps a dragged edge to an equal gap', () => {
    const others = [B(0, 0, 100, 100), B(124, 0, 100, 100)];
    const r = snapResize(B(260, 0, 100, 100), B(251, 0, 109, 100), { others }, 5, { ...free, edges: { left: true } });
    boxClose(r.box, B(248, 0, 112, 100));
    const gaps = kinds(r.guides, 'gap');
    expect(gaps).toHaveLength(2);
    expect(gaps).toContainEqual({ kind: 'gap', x1: 224, y1: 50, x2: 248, y2: 50, label: '24' });
  });

  it('never returns w/h < 1', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, -50, 100), { others: [] }, 5, { ...free, edges: { right: true } });
    boxClose(r.box, B(0, 0, 1, 100));
    const k = snapResize(B(0, 0, 100, 50), B(0, 0, -30, -30), { others: [] }, 5,
      { keepRatio: true, centered: false, edges: { right: true, bottom: true } });
    expect(k.box.w).toBeGreaterThanOrEqual(1); expect(k.box.h).toBeGreaterThanOrEqual(1);
    close(k.box.w / k.box.h, 2);
  });

  it('no snap and no guides when nothing is near', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 130, 100), { others: [B(500, 500, 10, 10)] }, 5, { ...free, edges: { right: true } });
    boxClose(r.box, B(0, 0, 130, 100));
    expect(r.guides).toEqual([]);
  });

  it('snaps to the frame edge', () => {
    const r = snapResize(B(0, 0, 100, 100), B(0, 0, 996, 100), { others: [], frame: B(0, 0, 1000, 800) }, 5, { ...free, edges: { right: true } });
    boxClose(r.box, B(0, 0, 1000, 100));
  });
});

describe('measure', () => {
  it('separated horizontally → one line between facing edges', () => {
    expect(measure(B(0, 0, 100, 100), B(150, 20, 50, 50))).toEqual([
      { kind: 'measure', x1: 100, y1: 45, x2: 150, y2: 45, label: '50' },
    ]);
  });

  it('separated vertically', () => {
    expect(measure(B(0, 0, 100, 100), B(20, 130, 50, 50))).toEqual([
      { kind: 'measure', x1: 45, y1: 100, x2: 45, y2: 130, label: '30' },
    ]);
  });

  it('diagonal → horizontal and vertical lines from a\'s centre lines', () => {
    expect(measure(B(0, 0, 100, 100), B(150, 170, 50, 50))).toEqual([
      { kind: 'measure', x1: 100, y1: 50, x2: 150, y2: 50, label: '50' },
      { kind: 'measure', x1: 50, y1: 100, x2: 50, y2: 170, label: '70' },
    ]);
  });

  it('contained → four edge-to-edge distances', () => {
    const g = measure(B(0, 0, 100, 100), B(20, 30, 50, 40));
    expect(g).toHaveLength(4);
    expect(g).toContainEqual({ kind: 'measure', x1: 0, y1: 50, x2: 20, y2: 50, label: '20' });
    expect(g).toContainEqual({ kind: 'measure', x1: 70, y1: 50, x2: 100, y2: 50, label: '30' });
    expect(g).toContainEqual({ kind: 'measure', x1: 45, y1: 0, x2: 45, y2: 30, label: '30' });
    expect(g).toContainEqual({ kind: 'measure', x1: 45, y1: 70, x2: 45, y2: 100, label: '30' });
  });

  it('partially overlapping', () => {
    const g = measure(B(0, 0, 100, 100), B(50, 60, 100, 100));
    expect(g).toHaveLength(4);
    expect(g).toContainEqual({ kind: 'measure', x1: 0, y1: 80, x2: 50, y2: 80, label: '50' });
    expect(g).toContainEqual({ kind: 'measure', x1: 100, y1: 80, x2: 150, y2: 80, label: '50' });
  });

  it('rounds labels and omits zero distances', () => {
    expect(measure(B(0, 0, 100, 100), B(150.4, 0, 50, 100)).map(g => g.kind === 'measure' ? g.label : '')[0]).toBe('50');
    expect(measure(B(0, 0, 100, 100), B(100, 0, 50, 100))).toEqual([]);   // touching
    expect(measure(B(0, 0, 100, 100), B(0, 0, 100, 100))).toEqual([]);   // identical
  });
});

describe('performance', () => {
  it('snapMove with 200 others runs well under 2 ms', () => {
    const others: Box[] = [];
    for (let i = 0; i < 200; i++) others.push(B((i % 20) * 130 + (i % 7), Math.floor(i / 20) * 120 + (i % 5), 100 + (i % 9), 90 + (i % 11)));
    const moving = B(1233, 487, 80, 70);
    for (let i = 0; i < 20; i++) snapMove(moving, { others, frame: B(0, 0, 2600, 1200) }, 6);
    const n = 50;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) snapMove({ ...moving, x: moving.x + i * 0.3 }, { others, frame: B(0, 0, 2600, 1200) }, 6);
    const avg = (performance.now() - t0) / n;
    expect(avg).toBeLessThan(2);
  });
});

describe('spacing — always-on distances', () => {
  const D = (x1: number, y1: number, x2: number, y2: number, label: string): Guide => ({ kind: 'distance', x1, y1, x2, y2, label });

  it('measures to the nearest band neighbour on each side', () => {
    const m = B(200, 200, 100, 100);
    const others = [B(50, 220, 100, 50), B(0, 200, 30, 100), B(340, 150, 60, 100), B(500, 200, 50, 50), B(220, 40, 50, 100), B(210, 360, 30, 30)];
    const gs = spacing(m, { others });
    expect(gs).toHaveLength(4);
    expect(gs).toContainEqual(D(150, 245, 200, 245, '50'));   // left: nearest of x=150 and x=30
    expect(gs).toContainEqual(D(300, 225, 340, 225, '40'));   // right: shared y range 200..250
    expect(gs).toContainEqual(D(245, 140, 245, 200, '60'));   // top
    expect(gs).toContainEqual(D(225, 300, 225, 360, '60'));   // bottom
  });

  it('ignores boxes outside the band and overlapping / touching ones', () => {
    const m = B(100, 100, 100, 100);
    // above-left diagonal (no band), overlapping on x, touching on the right
    const gs = spacing(m, { others: [B(0, 0, 50, 50), B(150, 120, 100, 30), B(200, 0, 50, 90)] });
    expect(gs).toEqual([]);
    // only a strictly-overlapping band box on the right → no right line
    expect(spacing(m, { others: [B(180, 150, 100, 20)] }).filter(g => g.y1 === g.y2)).toEqual([]);
  });

  it('falls back to the frame edges when inside the frame', () => {
    const frame = B(0, 0, 1000, 800);
    const gs = spacing(B(100, 200, 300, 100), { others: [], frame });
    expect(gs).toEqual([
      D(0, 250, 100, 250, '100'), D(400, 250, 1000, 250, '600'),
      D(250, 0, 250, 200, '200'), D(250, 300, 250, 800, '500'),
    ]);
  });

  it('frame edge competes with neighbours: nearest wins', () => {
    const frame = B(100, 0, 1000, 800);
    const gs = spacing(B(300, 300, 100, 100), { others: [B(0, 300, 50, 100), B(500, 300, 50, 100)], frame });
    expect(gs).toContainEqual(D(100, 350, 300, 350, '200'));  // frame left (100) nearer than the box at 0..50 (outside)
    expect(gs).toContainEqual(D(400, 350, 500, 350, '100'));  // neighbour nearer than frame right
  });

  it('no frame lines when the box is not inside the frame', () => {
    expect(spacing(B(-50, 100, 100, 100), { others: [], frame: B(0, 0, 500, 500) })).toEqual([]);
  });

  it('labels are rounded integers', () => {
    const gs = spacing(B(100.4, 0, 50, 50), { others: [B(0, 0, 49.7, 50)] });
    expect(gs).toEqual([D(49.7, 25, 100.4, 25, '51')]);
  });

  it('a matched gap bar coincides with the distance line', () => {
    const others = [B(0, 0, 100, 100), B(120, 0, 100, 100)];
    const r = snapMove(B(241, 0, 100, 100), { others }, 5);
    const f = B(241 + r.dx, 0, 100, 100);
    const gap = kinds(r.guides, 'gap').find(g => g.x1 === 220)!;
    const d = spacing(f, { others }).find(g => g.x1 === 220)!;
    expect({ ...d, kind: 'gap' }).toEqual(gap);
  });
});

describe('roundResize / roundRotation — whole pixels', () => {
  it('free resize rounds each edge, keeping integer edges exact', () => {
    expect(roundResize(B(10, 20, 100.6, 49.3), B(10, 20, 80, 40), false)).toEqual(B(10, 20, 101, 49));
    expect(roundResize(B(9.6, 20, 100.4, 40), B(30, 20, 80, 40), false)).toEqual(B(10, 20, 100, 40)); // right fixed at 110
  });
  it('pure translation keeps the size', () => {
    expect(roundResize(B(10.5, 3.2, 80, 40), B(0, 0, 80, 40), false)).toEqual(B(11, 3, 80, 40));
  });
  it('ratio lock: rounds one dimension and derives the other from the start ratio', () => {
    const r = roundResize(B(0, 0, 150.4, 112.8), B(0, 0, 400, 300), true);
    expect(r).toEqual(B(0, 0, 150, 113)); // 150 / (4/3) = 112.5 → 113
    expect(Number.isInteger(r.w) && Number.isInteger(r.h)).toBe(true);
  });
  it('ratio lock keeps a snapped (integer) dimension and the fixed edge', () => {
    // dragging the top-left corner: bottom-right (400, 300) fixed; width snapped to 200
    const r = roundResize(B(200, 150, 200, 150), B(0, 0, 400, 300), true);
    expect(r).toEqual(B(200, 150, 200, 150));
    const r2 = roundResize(B(203.3, 152.475, 196.7, 147.525), B(0, 0, 400, 300), true);
    expect(r2.x + r2.w).toBe(400); expect(r2.y + r2.h).toBe(300);
    expect(Math.abs(r2.w / r2.h - 4 / 3)).toBeLessThan(0.01);
  });
  it('ratio lock centred: stays about the centre', () => {
    const r = roundResize(B(50.2, 37.65, 299.6, 224.7), B(0, 0, 400, 300), true);
    expect(r.w).toBe(300); expect(r.h).toBe(225);
    expect(r.x).toBe(50); expect(r.y).toBe(38);
  });
  it('rotation: 15° snaps exact, else 0.1°', () => {
    expect(roundRotation(45)).toBe(45);
    expect(roundRotation(12.3456)).toBe(12.3);
    expect(roundRotation(359.96)).toBe(360);
  });
});
