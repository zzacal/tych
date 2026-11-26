import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetForTests, __setNow, actions, canRedo, canUndo, getAsset, getItem, getProject, getUI, redo, subscribe, undo,
} from './store';
import { ARRANGE_WIDTH, contentBounds, defaultCrop, defaultProject, rotatedBounds } from './model';
import type { Asset, FrameRect } from './model';

const asset = (n: number, w = 4000, h = 3000): Omit<Asset, 'id'> => ({ path: `/photos/${n}.jpg`, name: `${n}.jpg`, width: w, height: h });
const add = (...ns: number[]) => actions.addAssets(ns.map((n) => asset(n)));
const ids = () => getProject().items.map((i) => i.id);
const frame = (id: string) => getItem(id)!.frame;
const close = (a: number, b: number, eps = 1e-6) => expect(Math.abs(a - b)).toBeLessThan(eps);
let t = 0;
const tick = (ms: number) => { t += ms; };

beforeEach(() => {
  __resetForTests();
  t = 1_000_000;
  __setNow(() => t);
});

describe('addAssets', () => {
  it('first import auto-arranges (auto rows) at (0,0), creates no frame, selects new items', () => {
    const out = actions.addAssets([asset(1), asset(2), asset(3)], { x: 9000, y: 9000 });   // `at` ignored for the first import
    expect(out).toEqual(['i1', 'i2', 'i3']);
    const p = getProject();
    expect(p.assets.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
    expect(p.items.every((it) => it.kind === 'photo' && it.crop!.zoom === 1)).toBe(true);
    const right = Math.max(...p.items.map((it) => it.frame.x + it.frame.w));
    close(right, ARRANGE_WIDTH - p.arrange.margin);
    close(Math.min(...p.items.map((it) => it.frame.x)), p.arrange.margin);
    close(Math.min(...p.items.map((it) => it.frame.y)), p.arrange.margin);
    p.items.forEach((it) => close(it.frame.w / it.frame.h, 4 / 3));
    expect(p.canvas.frame).toBe(null);
    expect(getUI().selection).toEqual(out);
    expect(getUI().dirty).toBe(true);
    undo();
    expect(getProject().items).toEqual([]);
  });

  it('first import with a frame arranges into it (resizeFrame → height follows, x/y/w kept)', () => {
    actions.setFrame({ x: 1000, y: -500, w: 2000, h: 4000 });
    add(1, 2, 3);
    const p = getProject(), m = p.arrange.margin;
    const bs = p.items.map((it) => it.frame);
    close(Math.min(...bs.map((f) => f.x)), 1000 + m);
    close(Math.max(...bs.map((f) => f.x + f.w)), 3000 - m);
    close(Math.min(...bs.map((f) => f.y)), -500 + m);
    const f = p.canvas.frame!;
    expect([f.x, f.y, f.w]).toEqual([1000, -500, 2000]);
    close(f.y + f.h, Math.max(...bs.map((q) => q.y + q.h)) + m);
    undo();
    expect(getProject().canvas.frame).toEqual({ x: 1000, y: -500, w: 2000, h: 4000 });
  });

  it('later imports: default 900-wide frames centred on `at`, cascading, on top', () => {
    add(1);
    const out = actions.addAssets([asset(2), asset(3, 3000, 4000)], { x: 5000, y: -1000 });
    const a = frame(out[0]), b = frame(out[1]);
    close(a.w, 900); close(a.h, 675);
    close(b.h, 900); close(b.w, 675);
    close(a.x + a.w / 2, 5000); close(a.y + a.h / 2, -1000);
    close(b.x + b.w / 2, 5060); close(b.y + b.h / 2, -940);
    expect(ids().slice(-2)).toEqual(out);
    expect(getProject().canvas.frame).toBe(null);
    // no `at` → centre of the default 3000×2250 view rect (or the frame centre)
    const [c] = add(4);
    close(frame(c).x + frame(c).w / 2, 1500); close(frame(c).y + frame(c).h / 2, 1125);
    actions.setFrame({ x: 100, y: 100, w: 400, h: 200 });
    const [d] = add(5);
    close(frame(d).x + frame(d).w / 2, 300); close(frame(d).y + frame(d).h / 2, 200);
  });

  it('dedupes by path; existing asset is reused, never a duplicate item', () => {
    add(1, 2);
    const out = actions.addAssets([asset(2), asset(4), asset(4)]);
    expect(getProject().assets.map((a) => a.path)).toEqual(['/photos/1.jpg', '/photos/2.jpg', '/photos/4.jpg']);
    expect(out.length).toBe(1);
    expect(getItem(out[0])!.assetId).toBe('a3');
    const before = canUndo();
    actions.addAssets([asset(1)]);
    expect(getProject().items.length).toBe(3);
    expect(before).toBe(true);
    // asset in tray but unused on canvas → gets an item again
    actions.remove(['i1']);
    const again = actions.addAssets([asset(1)]);
    expect(getItem(again[0])!.assetId).toBe('a1');
    expect(actions.addAssets([])).toEqual([]);
  });

  it('first-import rule looks at photo items only', () => {
    actions.addText();
    const out = add(1, 2);
    const right = Math.max(...out.map((id) => frame(id).x + frame(id).w));
    close(right, ARRANGE_WIDTH - 48);
  });
});

describe('content actions', () => {
  it('placeAsset always creates a new item centred at the point, on top, selected', () => {
    add(1);
    const a = actions.placeAsset('a1', 1000, 800);
    const b = actions.placeAsset('a1', 1000, 800);
    expect(a).not.toBe(b);
    expect(ids()).toEqual(['i1', a, b]);
    close(frame(b).x + frame(b).w / 2, 1000); close(frame(b).y + frame(b).h / 2, 800);
    expect(getUI().selection).toEqual([b]);
    expect(actions.placeAsset('nope', 0, 0)).toBe('');
  });

  it('replacePhoto keeps frame/style, resets crop', () => {
    add(1, 2);
    actions.updateItem('i1', { crop: { zoom: 3 }, style: { opacity: 0.5 } });
    const f = frame('i1');
    actions.replacePhoto('i1', 'a2');
    const it = getItem('i1')!;
    expect(it.assetId).toBe('a2');
    expect(it.crop).toEqual(defaultCrop());
    expect(it.style.opacity).toBe(0.5);
    expect(it.frame).toEqual(f);
    undo();
    expect(getItem('i1')!.assetId).toBe('a1');
  });

  it('relinkAsset updates path/dims and clears missing', () => {
    add(1);
    actions.loadProject({ ...structuredClone(getProject()), assets: [{ ...getProject().assets[0], missing: true }] }, '/p.tych');
    actions.relinkAsset('a1', { path: '/new/1.jpg', name: '1.jpg', width: 10, height: 20 });
    expect(getAsset('a1')).toEqual({ id: 'a1', path: '/new/1.jpg', name: '1.jpg', width: 10, height: 20, missing: false });
  });

  it('removeAsset removes from tray and every item using it; selection cleaned', () => {
    add(1, 2);
    actions.placeAsset('a1', 0, 0);
    actions.select(['i1', 'i3', 'i2']);
    actions.removeAsset('a1');
    expect(getProject().assets.map((a) => a.id)).toEqual(['a2']);
    expect(ids()).toEqual(['i2']);
    expect(getUI().selection).toEqual(['i2']);
    undo();
    expect(ids()).toEqual(['i1', 'i2', 'i3']);
  });

  it('addText / addShape', () => {
    const tId = actions.addText();
    const it = getItem(tId)!;
    expect(it.kind).toBe('text');
    expect(it.text!.content).toBe('Text');
    expect(it.frame).toEqual({ x: (ARRANGE_WIDTH - 1200) / 2, y: (2250 - 200) / 2, w: 1200, h: 200, rotation: 0 });
    expect(getUI().selection).toEqual([tId]);
    expect(getUI().editingText).toBe(tId);
    const s = actions.addShape('ellipse', { x: 100, y: 100 });
    expect(getItem(s)!.shape).toEqual({ type: 'ellipse', fill: '#e0e0e0' });
    expect(getItem(s)!.frame).toEqual({ x: -300, y: -200, w: 800, h: 600, rotation: 0 });
    expect(getUI().selection).toEqual([s]);
    expect(getUI().editingText).toBe(null);
    undo(); undo();
    expect(ids()).toEqual([]);
    expect(getUI().selection).toEqual([]);
  });
});

describe('editing', () => {
  it('updateItem deep-patches and round-trips through undo/redo', () => {
    add(1);
    actions.updateItem('i1', { style: { shadow: { enabled: true } }, adjust: { brightness: 0.2 }, frame: { rotation: 30 } });
    const it = getItem('i1')!;
    expect(it.style.shadow.enabled).toBe(true);
    expect(it.style.shadow.blur).toBe(30);
    expect(it.adjust!.brightness).toBe(0.2);
    expect(it.frame.rotation).toBe(30);
    const after = structuredClone(getProject());
    undo();
    expect(getItem('i1')!.style.shadow.enabled).toBe(false);
    expect(canRedo()).toBe(true);
    redo();
    expect(getProject()).toEqual(after);
    // text patch ignored on photos
    actions.updateItem('i1', { text: { content: 'x' } });
    expect(getItem('i1')!.text).toBeUndefined();
  });

  it('setFrames moves several items, clamps w/h >= 20', () => {
    add(1, 2);
    actions.setFrames([{ id: 'i1', frame: { x: 5, w: 3 } }, { id: 'i2', frame: { y: 7, h: -10 } }]);
    expect(frame('i1').x).toBe(5); expect(frame('i1').w).toBe(20);
    expect(frame('i2').y).toBe(7); expect(frame('i2').h).toBe(20);
    undo();
    expect(frame('i1').w).toBeGreaterThan(20);
  });

  it('remove drops items from selection / crop / edit', () => {
    add(1, 2);
    const tx = actions.addText();
    actions.select(['i1', 'i2', tx]);
    actions.setCropItem('i1');
    actions.remove(['i1']);
    expect(getUI().selection).toEqual(['i2', tx]);
    expect(getUI().cropItem).toBe(null);
    actions.setEditingText(tx);
    actions.remove([tx]);
    expect(getUI().editingText).toBe(null);
    undo(); undo();
    expect(ids()).toEqual(['i1', 'i2', tx]);
  });

  it('new undoable action clears redo; undo cap 200', () => {
    add(1);
    actions.updateItem('i1', { locked: true });
    undo();
    expect(canRedo()).toBe(true);
    actions.updateItem('i1', { hidden: true });
    expect(canRedo()).toBe(false);
    for (let i = 0; i < 250; i++) actions.updateItem('i1', { frame: { x: i } });
    let n = 0;
    while (canUndo()) { undo(); n++; }
    expect(n).toBe(200);
  });
});

describe('coalescing', () => {
  it('slider-like rapid updates = one undo entry (sliding window)', () => {
    add(1);
    const x0 = frame('i1').x;
    for (let i = 1; i <= 20; i++) { tick(300); actions.updateItem('i1', { style: { opacity: 1 - i / 40 } }, true); }
    expect(getItem('i1')!.style.opacity).toBe(0.5);
    undo();
    expect(getItem('i1')!.style.opacity).toBe(1);
    expect(frame('i1').x).toBe(x0);
    undo();
    expect(canUndo()).toBe(false);
  });

  it('separated by 1 s = two entries', () => {
    add(1);
    actions.updateItem('i1', { style: { opacity: 0.8 } }, true);
    tick(1000);
    actions.updateItem('i1', { style: { opacity: 0.6 } }, true);
    undo();
    expect(getItem('i1')!.style.opacity).toBe(0.8);
  });

  it('different ids / different keys do not merge', () => {
    add(1, 2);
    actions.updateItem('i1', { style: { opacity: 0.8 } }, true);
    tick(10);
    actions.updateItem('i2', { style: { opacity: 0.8 } }, true);
    tick(10);
    actions.updateItem('i2', { style: { radius: 5 } }, true);
    undo();
    expect(getItem('i2')!.style.radius).toBe(0);
    expect(getItem('i2')!.style.opacity).toBe(0.8);
    undo();
    expect(getItem('i2')!.style.opacity).toBe(1);
    expect(getItem('i1')!.style.opacity).toBe(0.8);
  });

  it('another action or undo ends the run; explicit string keys merge across actions', () => {
    add(1, 2);
    actions.setFrames([{ id: 'i1', frame: { x: 1 } }, { id: 'i2', frame: { x: 1 } }], true);
    tick(10);
    actions.setFrames([{ id: 'i2', frame: { x: 2 } }, { id: 'i1', frame: { x: 2 } }], true);   // same ids, other order → merge
    tick(10);
    actions.select(['i1']);   // ui only, does not end the run
    actions.setFrames([{ id: 'i1', frame: { x: 3 } }, { id: 'i2', frame: { x: 3 } }], true);
    tick(10);
    actions.updateItem('i1', { locked: true });   // ends it
    tick(10);
    actions.setFrames([{ id: 'i1', frame: { x: 4 } }, { id: 'i2', frame: { x: 4 } }], true);
    undo();
    expect(frame('i1').x).toBe(3);
    undo(); // locked
    undo(); // whole drag
    expect(frame('i1').x).not.toBe(1);
    expect(getProject().items.length).toBe(2);
    undo();
    expect(getProject().items.length).toBe(0);
    // explicit key
    __resetForTests(); __setNow(() => t);
    add(1);
    actions.updateItem('i1', { frame: { x: 10 } }, 'drag');
    tick(100);
    actions.setFrames([{ id: 'i1', frame: { w: 500 } }], 'drag');
    undo();
    expect(getProject().items.length).toBe(1);
    expect(frame('i1').x).not.toBe(10);
  });

  it('undo between coalesced edits starts a new entry', () => {
    add(1);
    actions.updateItem('i1', { crop: { zoom: 2 } }, true);
    tick(10);
    undo();
    tick(10);
    actions.updateItem('i1', { crop: { zoom: 3 } }, true);
    undo();
    expect(getItem('i1')!.crop!.zoom).toBe(1);
  });
});

describe('selection', () => {
  it('select / toggle / selectAll skips locked & hidden', () => {
    add(1, 2, 3);
    actions.updateItem('i2', { locked: true });
    actions.updateItem('i3', { hidden: true });
    actions.selectAll();
    expect(getUI().selection).toEqual(['i1']);
    actions.select(['i3', 'i2', 'zz', 'i3']);
    expect(getUI().selection).toEqual(['i3', 'i2']);
    actions.toggleSelect('i1');
    expect(getUI().selection).toEqual(['i3', 'i2', 'i1']);
    actions.toggleSelect('i2');
    expect(getUI().selection).toEqual(['i3', 'i1']);
  });

  it('crop / edit modes', () => {
    add(1);
    const tx = actions.addText();
    actions.setCropItem(tx);
    expect(getUI().cropItem).toBe(null);
    actions.setCropItem('i1');
    expect(getUI().cropItem).toBe('i1');
    expect(getUI().selection).toEqual(['i1']);
    actions.select([tx]);
    expect(getUI().cropItem).toBe(null);
    actions.setEditingText(tx);
    expect(getUI().editingText).toBe(tx);
    actions.setEditingText(null);
    expect(getUI().editingText).toBe(null);
    expect(canUndo()).toBe(true);
  });
});

describe('duplicate / copy / paste', () => {
  it('duplicate inserts each copy directly above its original, +60 offset, selects copies', () => {
    add(1, 2, 3);
    const out = actions.duplicate(['i3', 'i1']);
    expect(out).toEqual(['i4', 'i5']);
    expect(ids()).toEqual(['i1', 'i4', 'i2', 'i3', 'i5']);
    close(frame('i4').x, frame('i1').x + 60); close(frame('i4').y, frame('i1').y + 60);
    expect(getItem('i4')!.assetId).toBe('a1');
    expect(getUI().selection).toEqual(['i4', 'i5']);
    undo();
    expect(ids()).toEqual(['i1', 'i2', 'i3']);
  });

  it('copy/paste: fresh ids, cumulative offsets, on top', () => {
    add(1, 2);
    actions.copy(['i2', 'i1']);
    const p1 = actions.paste();
    const p2 = actions.paste();
    expect(p1).toEqual(['i3', 'i4']);
    expect(p2).toEqual(['i5', 'i6']);
    expect(ids()).toEqual(['i1', 'i2', 'i3', 'i4', 'i5', 'i6']);
    close(frame('i3').x, frame('i1').x + 60);
    close(frame('i5').x, frame('i1').x + 120);
    close(frame('i6').y, frame('i2').y + 120);
    expect(getUI().selection).toEqual(p2);
    // clipboard is a snapshot
    actions.updateItem('i1', { style: { opacity: 0.1 } });
    expect(getItem(actions.paste()[0])!.style.opacity).toBe(1);
    // photos whose asset is gone are skipped
    actions.removeAsset('a1');
    expect(actions.paste().map((id) => getItem(id)!.assetId)).toEqual(['a2']);
  });
});

describe('reorder', () => {
  beforeEach(() => { add(1, 2, 3, 4, 5); });   // i1..i5 bottom→top
  it('front / back keep relative order', () => {
    actions.reorder(['i3', 'i1'], 'front');
    expect(ids()).toEqual(['i2', 'i4', 'i5', 'i1', 'i3']);
    actions.reorder(['i5', 'i4'], 'back');
    expect(ids()).toEqual(['i4', 'i5', 'i2', 'i1', 'i3']);
  });
  it('forward / backward step past the neighbour', () => {
    actions.reorder(['i1', 'i3'], 'forward');
    expect(ids()).toEqual(['i2', 'i1', 'i4', 'i3', 'i5']);
    actions.reorder(['i4', 'i5'], 'forward');
    expect(ids()).toEqual(['i2', 'i1', 'i3', 'i4', 'i5']);
    actions.reorder(['i4', 'i5'], 'forward');   // already on top
    expect(ids()).toEqual(['i2', 'i1', 'i3', 'i4', 'i5']);
    actions.reorder(['i1', 'i5'], 'backward');
    expect(ids()).toEqual(['i1', 'i2', 'i3', 'i5', 'i4']);
    undo();
    expect(ids()).toEqual(['i2', 'i1', 'i3', 'i4', 'i5']);
  });
  it('no-op adds no undo entry', () => {
    const before = ids();
    actions.reorder(['i5'], 'front');
    actions.reorder(['i1'], 'backward');
    expect(ids()).toEqual(before);
    undo();
    expect(ids()).toEqual([]);
  });
});

describe('align & distribute', () => {
  const setup = () => {
    actions.addShape('rect');   // i1
    actions.addShape('rect');   // i2
    actions.addShape('rect');   // i3
    actions.setFrames([
      { id: 'i1', frame: { x: 100, y: 100, w: 200, h: 100, rotation: 0 } },
      { id: 'i2', frame: { x: 800, y: 500, w: 400, h: 200, rotation: 90 } },   // bounds 900..1100 x 400..800
      { id: 'i3', frame: { x: 400, y: 1000, w: 100, h: 300, rotation: 0 } },
    ]);
  };
  const b = (id: string) => rotatedBounds(frame(id));

  it('single item: no-op without a frame', () => {
    setup();
    const f = frame('i2');
    for (const op of ['left', 'right', 'hcenter', 'top', 'bottom', 'vcenter'] as const) actions.align(['i2'], op);
    expect(frame('i2')).toEqual(f);
  });

  it('single item aligns to the frame using rotated bounds (all 6 ops)', () => {
    setup();
    const F = { x: -200, y: 50, w: 2000, h: 1500 };
    actions.setFrame(F);
    const cases: [Parameters<typeof actions.align>[1], (r: ReturnType<typeof b>) => void][] = [
      ['left', (r) => close(r.x, F.x)],
      ['right', (r) => close(r.x + r.w, F.x + F.w)],
      ['hcenter', (r) => close(r.x + r.w / 2, F.x + F.w / 2)],
      ['top', (r) => close(r.y, F.y)],
      ['bottom', (r) => close(r.y + r.h, F.y + F.h)],
      ['vcenter', (r) => close(r.y + r.h / 2, F.y + F.h / 2)],
    ];
    for (const [op, check] of cases) {
      actions.align(['i2'], op);
      check(b('i2'));
      expect(frame('i2').rotation).toBe(90);
      expect(frame('i2').w).toBe(400);
    }
  });

  it('several items align to the union bounds (all 6 ops)', () => {
    setup();
    const all = ['i1', 'i2', 'i3'];
    const u0 = { x: 100, y: 100, r: 1100, btm: 1300 };
    actions.align(all, 'left');
    all.forEach((id) => close(b(id).x, u0.x));
    undo();
    actions.align(all, 'right');
    all.forEach((id) => close(b(id).x + b(id).w, u0.r));
    undo();
    actions.align(all, 'hcenter');
    all.forEach((id) => close(b(id).x + b(id).w / 2, (u0.x + u0.r) / 2));
    undo();
    actions.align(all, 'top');
    all.forEach((id) => close(b(id).y, u0.y));
    undo();
    actions.align(all, 'bottom');
    all.forEach((id) => close(b(id).y + b(id).h, u0.btm));
    undo();
    actions.align(all, 'vcenter');
    all.forEach((id) => close(b(id).y + b(id).h / 2, (u0.y + u0.btm) / 2));
    undo();
    expect(frame('i2').x).toBe(800);
  });

  it('align skips locked/hidden items', () => {
    setup();
    actions.updateItem('i3', { locked: true });
    actions.align(['i1', 'i2', 'i3'], 'left');
    close(b('i2').x, 100);
    expect(frame('i3').x).toBe(400);
  });

  it('distribute: equal gaps between rotated bounds, ends fixed, needs >= 3', () => {
    setup();
    actions.distribute(['i1', 'i2'], 'h');
    expect(frame('i1').x).toBe(100);
    actions.distribute(['i1', 'i2', 'i3'], 'h');
    // sorted by centre x: i1 (200), i3 (450), i2 (1000)
    const g1 = b('i3').x - (b('i1').x + b('i1').w), g2 = b('i2').x - (b('i3').x + b('i3').w);
    close(g1, g2);
    close(b('i1').x, 100); close(b('i2').x + b('i2').w, 1100);
    actions.distribute(['i1', 'i2', 'i3'], 'v');
    const ys = ['i1', 'i2', 'i3'].map(b).sort((p, q) => p.y - q.y);
    close(ys[1].y - (ys[0].y + ys[0].h), ys[2].y - (ys[1].y + ys[1].h));
    close(ys[0].y, 100); close(ys[2].y + ys[2].h, 1300);
  });
});

describe('frame & canvas actions', () => {
  it('fillFrame covers the frame, rotation 0, sends to back; no-op without a frame', () => {
    add(1, 2);
    actions.updateItem('i2', { frame: { rotation: 20 } });
    const f2 = frame('i2');
    actions.fillFrame('i2');
    expect(frame('i2')).toEqual(f2);
    expect(ids()).toEqual(['i1', 'i2']);
    actions.setFrame({ x: 10, y: 20, w: 1000, h: 800 });
    actions.fillFrame('i2');
    expect(ids()).toEqual(['i2', 'i1']);
    expect(frame('i2')).toEqual({ x: 10, y: 20, w: 1000, h: 800, rotation: 0 });
    undo();
    expect(ids()).toEqual(['i1', 'i2']);
    expect(frame('i2')).toEqual(f2);
  });

  it('setFrame: undoable, clamps w/h >= 20, null removes, coalesces, no-op when equal', () => {
    actions.setFrame({ x: 5, y: 6, w: 3, h: -1 });
    expect(getProject().canvas.frame).toEqual({ x: 5, y: 6, w: 20, h: 20 });
    expect(getUI().dirty).toBe(true);
    actions.setFrame({ x: 0, y: 0, w: 100, h: 100 }, true);
    tick(100);
    actions.setFrame({ x: 0, y: 0, w: 200, h: 100 }, true);
    tick(100);
    actions.setFrame({ x: 0, y: 0, w: 300, h: 100 }, true);
    actions.setFrame({ x: 0, y: 0, w: 300, h: 100 });   // equal → no entry
    actions.setFrame(null);
    expect(getProject().canvas.frame).toBe(null);
    undo();
    expect(getProject().canvas.frame).toEqual({ x: 0, y: 0, w: 300, h: 100 });
    undo();
    expect(getProject().canvas.frame).toEqual({ x: 5, y: 6, w: 20, h: 20 });
    undo();
    expect(getProject().canvas.frame).toBe(null);
    expect(canUndo()).toBe(false);
  });

  it('frameToContent = visible content bounds + padding; no-op without content', () => {
    actions.frameToContent();
    expect(canUndo()).toBe(false);
    actions.addShape('rect', { x: 0, y: 0 });                  // -400..400 x -300..300
    const s2 = actions.addShape('rect', { x: 1000, y: 1000 });
    actions.updateItem(s2, { frame: { rotation: 90 } });     // bounds 700..1300 x 600..1400
    const hid = actions.addShape('rect', { x: 9000, y: 9000 });
    actions.updateItem(hid, { hidden: true });
    actions.frameToContent();
    const pad = getProject().canvas.padding;
    const f = getProject().canvas.frame!;
    close(f.x, -400 - pad); close(f.y, -300 - pad); close(f.x + f.w, 1300 + pad); close(f.y + f.h, 1400 + pad);
    undo();
    expect(getProject().canvas.frame).toBe(null);
  });

  it('setFrameAspect keeps centre and area (from frame, content+padding, or 3000×2250 at 0,0)', () => {
    const check = (f: { x: number; y: number; w: number; h: number }, cx: number, cy: number, area: number, ratio: number) => {
      close(f.x + f.w / 2, cx, 1e-6); close(f.y + f.h / 2, cy, 1e-6); close(f.w * f.h, area, 1e-3); close(f.w / f.h, ratio);
    };
    actions.setFrameAspect(1);
    check(getProject().canvas.frame!, 1500, 1125, 3000 * 2250, 1);
    actions.setFrame(null);
    actions.setFrameAspect(0);   // invalid → no-op
    expect(getProject().canvas.frame).toBe(null);
    actions.addShape('rect', { x: 0, y: 0 });   // 800×600
    const pad = getProject().canvas.padding;
    actions.setFrameAspect(16 / 9);
    check(getProject().canvas.frame!, 0, 0, (800 + 2 * pad) * (600 + 2 * pad), 16 / 9);
    actions.setFrame({ x: 100, y: 100, w: 400, h: 100 });
    actions.setFrameAspect(1);
    expect(getProject().canvas.frame).toEqual({ x: 200, y: 50, w: 200, h: 200 });
    undo();
    expect(getProject().canvas.frame).toEqual({ x: 100, y: 100, w: 400, h: 100 });
  });

  it('arrange without a frame: ARRANGE_WIDTH from the photos\' content top-left, never creates a frame', () => {
    add(1, 2, 3, 4);
    actions.setFrames([{ id: 'i1', frame: { x: -700, y: 400 } }, { id: 'i3', frame: { x: 200, y: -300 } }]);
    actions.updateItem('i4', { hidden: true });
    const f4 = frame('i4');
    actions.addText();
    const ft = frame('i5');
    const tl = contentBounds(['i1', 'i2', 'i3'].map((id) => getItem(id)!))!;
    actions.setArrange({ template: '2x2', resizeFrame: false });   // resizeFrame/fit ignored without a frame
    actions.arrange(null);
    const m = getProject().arrange.margin;
    expect(getProject().canvas.frame).toBe(null);
    close(frame('i1').x, tl.x + m); close(frame('i1').y, tl.y + m);
    close(frame('i2').x + frame('i2').w, tl.x + ARRANGE_WIDTH - m);
    // cells match the average aspect (resizeFrame logic)
    ['i1', 'i2', 'i3'].forEach((id) => close(frame(id).w / frame(id).h, 4 / 3));
    expect(frame('i4')).toEqual(f4);
    expect(frame('i5')).toEqual(ft);
    actions.setArrange({ template: 'auto-rows' });
    actions.arrange(['i2']);
    close(frame('i2').w, ARRANGE_WIDTH - 2 * m);
    expect(getProject().canvas.frame).toBe(null);
  });

  it('arrange with a frame: fill keeps frame height; resizeFrame keeps x/y/w and sets h', () => {
    add(1, 2, 3, 4);
    actions.markSaved('/x.tych');
    actions.setArrange({ template: '2x2', resizeFrame: false });
    actions.setExport({ format: 'png', longEdge: 4000 });
    expect(getUI().dirty).toBe(false);
    expect(canRedo()).toBe(false);
    const F = { x: 500, y: -200, w: 2000, h: 1000 };
    actions.setFrame(F);
    actions.arrange(null);
    const cw = (2000 - 96 - 24) / 2;
    close(frame('i1').w, cw); close(frame('i1').x, 548); close(frame('i3').y + frame('i3').h, 800 - 48);
    expect(getProject().canvas.frame).toEqual(F);
    expect(getUI().message).toBe(null);
    actions.setArrange({ resizeFrame: true });
    actions.arrange(null);
    const f = getProject().canvas.frame!;
    expect([f.x, f.y, f.w]).toEqual([500, -200, 2000]);
    close(f.y + f.h, frame('i4').y + frame('i4').h + 48);
    close(frame('i1').w / frame('i1').h, 4 / 3);
    // undo does not revert settings
    undo();
    expect(getProject().canvas.frame).toEqual(F);
    expect(getProject().arrange.template).toBe('2x2');
    expect(getProject().export.format).toBe('png');
  });

  it('arrange message when photos did not fit; they keep their frames', () => {
    add(1, 2, 3, 4);
    actions.setArrange({ template: 'big-left' });
    const f3 = frame('i3'), f4 = frame('i4');
    actions.arrange(null);
    expect(frame('i3')).not.toEqual(f3);
    expect(frame('i4')).toEqual(f4);
    expect(getUI().message).toBe("1 photo didn't fit this grid — it was left where it was");
    actions.clearMessage();
    expect(getUI().message).toBe(null);
    add(5);
    actions.setArrange({ template: '1x2' });
    actions.arrange(null);
    expect(getUI().message).toBe("3 photos didn't fit this grid — they were left where they were");
  });

  it('arrange(ids) uses only those photos (non-photos ignored), in z-order', () => {
    add(1, 2, 3);
    const tx = actions.addText();
    const f2 = frame('i2'), ft = frame(tx);
    actions.setArrange({ template: '1x2', resizeFrame: true });
    actions.arrange(['i3', tx, 'i1']);
    expect(frame('i2')).toEqual(f2);
    expect(frame(tx)).toEqual(ft);
    expect(frame('i3').x).toBeGreaterThan(frame('i1').x);
    close(frame('i3').y, frame('i1').y);
    close(frame('i1').w / frame('i1').h, 4 / 3);
  });

  it('setCanvas patches background/padding/frame; coalesces; items stay', () => {
    add(1);
    const f = frame('i1');
    actions.setCanvas({ padding: 10 }, true);
    tick(100);
    actions.setCanvas({ padding: 20 }, true);
    expect(getProject().canvas.padding).toBe(20);
    expect(frame('i1')).toEqual(f);
    actions.setCanvas({ background: null });
    expect(getProject().canvas.background).toBe(null);
    actions.setCanvas({ frame: { x: 0, y: 0, w: 1, h: 50 } });
    expect(getProject().canvas.frame).toEqual({ x: 0, y: 0, w: 20, h: 50 });
    undo(); undo(); undo();
    expect(getProject().canvas.padding).toBe(48);
    expect(getProject().canvas.background).toBe('#ffffff');
    expect(getProject().canvas.frame).toBe(null);
  });
});

describe('editingFrame', () => {
  it('entering clears selection/crop/text edit; not undoable, not dirty; reset on load/new', () => {
    add(1);
    const tx = actions.addText();
    actions.markSaved('/e.tych');
    actions.setCropItem('i1');
    const fn = vi.fn();
    subscribe(fn);
    actions.setEditingFrame(true);
    expect(getUI()).toMatchObject({ editingFrame: true, selection: [], cropItem: null, editingText: null, dirty: false });
    actions.setEditingFrame(true);   // no change → no emit
    expect(fn).toHaveBeenCalledTimes(1);
    actions.setEditingFrame(false);
    expect(getUI().editingFrame).toBe(false);
    actions.setEditingText(tx);
    actions.setEditingFrame(true);
    expect(getUI().editingText).toBe(null);
    undo();
    expect(getUI().editingFrame).toBe(true);
    actions.newProject();
    expect(getUI().editingFrame).toBe(false);
  });
});

describe('file', () => {
  it('loadProject migrates a v1-shaped project and continues id counters', () => {
    add(1);
    const v1 = {
      version: 1,
      frame: { shape: 'auto', fit: 'fill' },
      arrange: { mode: 'auto', template: '2x2', gap: 10, margin: 20 },
      export: { longEdge: 2000, format: 'png', quality: 90 },
      assets: [
        { id: 'a7', path: '/p/7.jpg', name: '7.jpg', width: 3000, height: 2000 },
        { id: 'a8', path: '/p/8.jpg', name: '8.jpg', width: 2000, height: 3000 },
      ],
      items: [{ id: 'i9', assetId: 'a7', crop: { zoom: 2, offsetX: 0.1, offsetY: 0.5 } }, { id: 'i12', assetId: 'a8' }],
    };
    actions.loadProject(v1, '/old.tych');
    const p = getProject();
    expect(p.version).toBe(3);
    expect(p.arrange).toEqual({ template: '2x2', gap: 10, margin: 20, fit: 'fill', resizeFrame: true });
    expect(p.canvas).toEqual({ frame: null, background: '#ffffff', padding: 48 });
    expect(p.items.map((i) => i.kind)).toEqual(['photo', 'photo']);
    expect(getItem('i9')!.crop).toEqual({ zoom: 2, offsetX: 0.1, offsetY: 0.5 });
    // arranged in auto rows
    close(frame('i9').x, 20);
    close(frame('i9').w / frame('i9').h, 1.5);
    close(frame('i12').w / frame('i12').h, 2 / 3);
    close(frame('i12').x + frame('i12').w, ARRANGE_WIDTH - 20);
    close(frame('i9').y, 20);
    expect(getUI()).toEqual({ selection: [], cropItem: null, editingText: null, projectPath: '/old.tych', dirty: false, message: null, editingFrame: false });
    expect(canUndo()).toBe(false);
    // counters continue
    expect(actions.addAssets([asset(5)])).toEqual(['i13']);
    expect(getProject().assets[getProject().assets.length - 1].id).toBe('a9');
    // input not mutated / unknown template falls back
    expect((v1.items[0] as { frame?: FrameRect }).frame).toBeUndefined();
    actions.loadProject({ arrange: { template: 'big' } }, '/x');
    expect(getProject().arrange.template).toBe('auto-rows');
    actions.loadProject(null, '/y');
    expect(getProject().items).toEqual([]);
  });

  it('loadProject migrates a v2-shaped project: canvas height → frame {0,0,3000,h}', () => {
    const v2 = {
      version: 2,
      canvas: { height: 1700, background: '#123456' },
      arrange: { template: '3x3', gap: 8, margin: 16, fit: 'pad', resizeCanvas: false },
      export: { longEdge: 2400, format: 'webp', quality: 80 },
      assets: [{ id: 'a1', path: '/p/1.jpg', name: '1.jpg', width: 400, height: 300 }],
      items: [
        { id: 'i1', kind: 'photo', assetId: 'a1', frame: { x: 10, y: 20, w: 400, h: 300, rotation: 5 } },
        { id: 'i4', kind: 'text', frame: { x: 100, y: 200, w: 1200, h: 200, rotation: 0 }, text: { content: 'Hi' } },
      ],
    };
    actions.loadProject(v2, '/v2.tych');
    const p = getProject();
    expect(p.version).toBe(3);
    expect(p.canvas).toEqual({ frame: { x: 0, y: 0, w: 3000, h: 1700 }, background: '#123456', padding: 48 });
    expect(p.arrange).toEqual({ template: '3x3', gap: 8, margin: 16, fit: 'pad', resizeFrame: false });
    expect(frame('i1')).toEqual({ x: 10, y: 20, w: 400, h: 300, rotation: 5 });
    expect(getItem('i4')!.text!.content).toBe('Hi');
    expect(canUndo()).toBe(false);
    expect(add(2)).toEqual(['i5']);
    // invalid frame dropped
    actions.loadProject({ canvas: { frame: { x: 0, y: 0, w: 0, h: 10 } } }, '/bad');
    expect(getProject().canvas.frame).toBe(null);
  });

  it('loadProject keeps existing v3 frames', () => {
    add(1, 2);
    actions.updateItem('i1', { frame: { rotation: 10 } });
    actions.setFrame({ x: -10, y: -20, w: 500, h: 600 });
    actions.setCanvas({ background: null, padding: 0 });
    const saved = structuredClone(getProject());
    actions.loadProject(saved, '/a.tych');
    expect(getProject()).toEqual(saved);
  });

  it('newProject resets but ids keep increasing; markSaved clears dirty', () => {
    add(1, 2);
    actions.newProject();
    expect(getProject()).toEqual(defaultProject());
    expect(getUI().dirty).toBe(false);
    expect(canUndo()).toBe(false);
    expect(add(3)).toEqual(['i3']);
    expect(getProject().assets[0].id).toBe('a3');
    expect(getUI().dirty).toBe(true);
    actions.markSaved('/s.tych');
    expect(getUI().dirty).toBe(false);
    expect(getUI().projectPath).toBe('/s.tych');
  });

  it('subscribe notifies and unsubscribes', () => {
    const fn = vi.fn();
    const off = subscribe(fn);
    add(1);
    actions.select([]);
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    add(2);
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
