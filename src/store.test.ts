import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetForTests, __setNow, __setRandom, actions, canRedo, canUndo, getAsset, getGroup, getItem, getProject, getStationeryOptions, getUI, redo, subscribe, undo,
} from './store';
import { mulberry32 } from './arrange';
import { ARRANGE_WIDTH, contentBounds, defaultCrop, defaultProject, rotatedBounds, sheetAt, sheetGuideBoxes } from './model';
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
    close(a.x + a.w / 2, 5000, 0.51); close(a.y + a.h / 2, -1000, 0.51);   // integer frames: centred to the unit
    close(b.x + b.w / 2, 5060, 0.51); close(b.y + b.h / 2, -940, 0.51);
    expect(ids().slice(-2)).toEqual(out);
    expect(getProject().canvas.frame).toBe(null);
    // no `at` → centre of the default 3000×2250 view rect (or the frame centre)
    const [c] = add(4);
    close(frame(c).x + frame(c).w / 2, 1500, 0.51); close(frame(c).y + frame(c).h / 2, 1125, 0.51);
    actions.setFrame({ x: 100, y: 100, w: 400, h: 200 });
    const [d] = add(5);
    close(frame(d).x + frame(d).w / 2, 300, 0.51); close(frame(d).y + frame(d).h / 2, 200, 0.51);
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
    close(frame(b).x + frame(b).w / 2, 1000, 0.51); close(frame(b).y + frame(b).h / 2, 800, 0.51);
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

  it('addText', () => {
    const tId = actions.addText();
    const it = getItem(tId)!;
    expect(it.kind).toBe('text');
    expect(it.text!.content).toBe('Text');
    expect(it.frame).toEqual({ x: (ARRANGE_WIDTH - 1200) / 2, y: (2250 - 200) / 2, w: 1200, h: 200, rotation: 0 });
    expect(getUI().selection).toEqual([tId]);
    expect(getUI().editingText).toBe(tId);
    undo();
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
    actions.addText();   // i1
    actions.addText();   // i2
    actions.addText();   // i3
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
    const s1 = actions.addText();
    actions.setFrames([{ id: s1, frame: { x: -400, y: -300, w: 800, h: 600, rotation: 0 } }]);   // -400..400 x -300..300
    const s2 = actions.addText();
    actions.setFrames([{ id: s2, frame: { x: 600, y: 700, w: 800, h: 600, rotation: 0 } }]);
    actions.updateItem(s2, { frame: { rotation: 90 } });     // bounds 700..1300 x 600..1400
    const hid = actions.addText();
    actions.setFrames([{ id: hid, frame: { x: 9000, y: 9000, w: 800, h: 600, rotation: 0 } }]);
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
      // integer frame: centre to the unit, area / ratio to rounding
      close(f.x + f.w / 2, cx, 0.51); close(f.y + f.h / 2, cy, 0.51); close(f.w * f.h / area, 1, 1e-3); close(f.w / f.h, ratio, 1e-3);
      [f.x, f.y, f.w, f.h].forEach((v) => expect(Number.isInteger(v)).toBe(true));
    };
    actions.setFrameAspect(1);
    check(getProject().canvas.frame!, 1500, 1125, 3000 * 2250, 1);
    actions.setFrame(null);
    actions.setFrameAspect(0);   // invalid → no-op
    expect(getProject().canvas.frame).toBe(null);
    const s = actions.addText();
    actions.setFrames([{ id: s, frame: { x: -400, y: -300, w: 800, h: 600, rotation: 0 } }]);   // 800×600 centred at 0,0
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
    actions.setArrange({ template: 'grid-auto', resizeFrame: false });   // resizeFrame/fit ignored without a frame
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
    actions.setArrange({ template: 'grid-auto', resizeFrame: false });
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
    expect(getProject().arrange.template).toBe('grid-auto');
    expect(getProject().export.format).toBe('png');
  });

  it('arrange(ids) uses only those photos (non-photos ignored), in z-order', () => {
    add(1, 2, 3);
    const tx = actions.addText();
    const f2 = frame('i2'), ft = frame(tx);
    actions.setArrange({ template: 'grid-auto', resizeFrame: true });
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
    expect(p.arrange).toEqual({ template: 'grid-auto', gap: 10, margin: 20, fit: 'fill', resizeFrame: true });
    expect(p.canvas).toEqual({ frame: null, background: '#ffffff', padding: 48 });
    expect(p.items.map((i) => i.kind)).toEqual(['photo', 'photo']);
    expect(getItem('i9')!.crop).toEqual({ zoom: 2, offsetX: 0.1, offsetY: 0.5 });
    // arranged in a grid (2 photos → grid-auto 2x1)
    close(frame('i9').y, 20);
    expect(canUndo()).toBe(false);
    // counters continue
    expect(actions.addAssets([asset(5)])).toEqual(['i13']);
    expect(getProject().assets[getProject().assets.length - 1].id).toBe('a9');
    // input not mutated / unknown template falls back
    expect((v1.items[0] as { frame?: FrameRect }).frame).toBeUndefined();
    actions.loadProject({ arrange: { template: 'big' } }, '/x');
    expect(getProject().arrange.template).toBe('grid-auto');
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
    expect(p.arrange).toEqual({ template: 'grid-auto', gap: 8, margin: 16, fit: 'pad', resizeFrame: false });
    expect(p.export.format).toBe('png');   // webp → png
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

  it('loadProject drops kind:"shape" items and reports how many (singular for 1)', () => {
    actions.loadProject({ items: [
      { id: 'i1', kind: 'shape', shape: { type: 'rect', fill: '#fff' } },
      { id: 'i2', kind: 'text', text: { content: 'hi' } },
    ] }, '/shapes.tych');
    expect(getProject().items.map((it) => it.kind)).toEqual(['text']);
    expect(getUI().message).toBe('1 shape from an older version was removed');

    actions.loadProject({ items: [
      { id: 'i1', kind: 'shape' }, { id: 'i2', kind: 'shape' }, { id: 'i3', kind: 'text', text: { content: 'hi' } },
    ] }, '/shapes2.tych');
    expect(getProject().items.map((it) => it.kind)).toEqual(['text']);
    expect(getUI().message).toBe('2 shapes from an older version were removed');

    actions.loadProject({ items: [{ id: 'i1', kind: 'text', text: { content: 'hi' } }] }, '/noshapes.tych');
    expect(getUI().message).toBe(null);
  });

  it('loadProject migrates lockPosition: true to locked: true', () => {
    actions.loadProject({ items: [{ id: 'i1', kind: 'text', text: { content: 'hi' }, lockPosition: true }] }, '/lock.tych');
    expect(getItem('i1')!.locked).toBe(true);
  });

  it('loadProject maps webp export format to png', () => {
    actions.loadProject({ export: { format: 'webp', longEdge: 2000, quality: 80 } }, '/webp.tych');
    expect(getProject().export.format).toBe('png');
  });

  it('loadProject ignores canvas.backgroundImage', () => {
    actions.loadProject({ canvas: { backgroundImage: { assetId: 'a1', mode: 'cover', blur: 0, tileSize: 100 } } }, '/bgimg.tych');
    expect('backgroundImage' in getProject().canvas).toBe(false);
  });

  it('loadProject maps unknown arrange/group templates to grid-auto', () => {
    actions.loadProject({
      arrange: { template: 'big-left' },
      groups: [{ id: 'g1', template: '3x3', gap: 10, margin: 10, radius: 0, fit: 'fill', region: { x: 0, y: 0, w: 10, h: 10 }, itemIds: [] }],
    }, '/tmpl.tych');
    expect(getProject().arrange.template).toBe('grid-auto');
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

// ------------------------------------------------------------------------------------------------------------ v4
const named = (name: string, takenAt?: string, w = 4000, h = 3000): Omit<Asset, 'id'> =>
  ({ path: `/n/${name}`, name, width: w, height: h, ...(takenAt ? { takenAt } : {}) });
const spread = (idList: string[], step = 1200) =>
  actions.setFrames(idList.map((id, i) => ({ id, frame: { x: i * step, y: 0 } })));

describe('v4 photos', () => {
  it('swapPhotos swaps asset + adjust, keeps frames/styles, resets crops; one undo step', () => {
    actions.addAssets([asset(1), asset(2, 3000, 4000)]);
    actions.updateItem('i1', { crop: { zoom: 2, offsetX: 0.1 }, adjust: { brightness: 0.5 }, style: { radius: 9 } });
    const f1 = frame('i1'), f2 = frame('i2');
    actions.swapPhotos('i1', 'i2');
    expect(getItem('i1')!.assetId).toBe('a2');
    expect(getItem('i2')!.assetId).toBe('a1');
    expect(getItem('i2')!.adjust!.brightness).toBe(0.5);
    expect(getItem('i1')!.adjust!.brightness).toBe(0);
    expect(getItem('i1')!.crop).toEqual(defaultCrop());
    expect(frame('i1')).toEqual(f1); expect(frame('i2')).toEqual(f2);
    expect(getItem('i1')!.style.radius).toBe(9);
    undo();
    expect(getItem('i1')!.assetId).toBe('a1');
    expect(getItem('i1')!.crop!.zoom).toBe(2);
    const tx = actions.addText();
    actions.swapPhotos('i1', tx);   // non-photo → no-op
    expect(getItem('i1')!.assetId).toBe('a1');
  });

  it('sizeFrameToPhoto keeps centre + long side, takes the photo aspect, resets crop', () => {
    actions.addAssets([asset(1, 3000, 4000)]);
    actions.setFrames([{ id: 'i1', frame: { x: 0, y: 0, w: 1000, h: 500 } }]);
    actions.updateItem('i1', { crop: { zoom: 3 } });
    actions.sizeFrameToPhoto('i1');
    const f = frame('i1');
    close(f.h, 1000); close(f.w, 750);
    close(f.x + f.w / 2, 500); close(f.y + f.h / 2, 250);
    expect(getItem('i1')!.crop).toEqual(defaultCrop());
  });
});

describe('v4 arrange & layout groups', () => {
  it('arrange creates a group and returns its id; same set re-uses it', () => {
    add(1, 2, 3);
    actions.updateItem('i1', { style: { radius: 12 } });
    const g = actions.arrange(null)!;
    expect(g).toBe('g1');
    const grp = getProject().groups[0];
    expect(grp).toMatchObject({ id: 'g1', template: 'auto-rows', gap: 24, margin: 48, fit: 'fill', radius: 12, itemIds: ['i1', 'i2', 'i3'] });
    expect(grp.region.w).toBe(ARRANGE_WIDTH);
    expect(ids().map((id) => getItem(id)!.groupId)).toEqual(['g1', 'g1', 'g1']);
    expect(actions.arrange(['i3', 'i1', 'i2'])).toBe('g1');
    expect(getProject().groups.length).toBe(1);
    // subset → new group; old group keeps the rest only if >= 2 remain
    expect(actions.arrange(['i1', 'i2'])).toBe('g2');
    expect(getProject().groups.map((x) => x.id)).toEqual(['g2']);
    expect(getItem('i3')!.groupId).toBe(null);
    // a single photo → no group
    expect(actions.arrange(['i3'])).toBe(null);
    expect(actions.arrange([])).toBe(null);
    undo();
    expect(getProject().groups.map((x) => x.id)).toEqual(['g2']);
  });

  it('order by name/date is always ascending — repeating does NOT reverse', () => {
    actions.addAssets([named('10.jpg', '2024-01-03T00:00:00Z'), named('2.jpg'), named('1.jpg', '2024-01-01T00:00:00Z'), named('3.jpg')]);
    const order = () => getProject().groups[0].itemIds.map((id) => getAsset(getItem(id)!.assetId!)!.name);
    actions.arrange(null, { order: 'name' });
    expect(order()).toEqual(['1.jpg', '2.jpg', '3.jpg', '10.jpg']);
    actions.arrange(null, { order: 'name' });   // repeat: same ascending order, no reverse
    expect(order()).toEqual(['1.jpg', '2.jpg', '3.jpg', '10.jpg']);
    actions.arrange(null, { order: 'date' });
    expect(order()).toEqual(['1.jpg', '10.jpg', '2.jpg', '3.jpg']);
    actions.arrange(null, { order: 'date' });   // repeat: same ascending order, no reverse
    expect(order()).toEqual(['1.jpg', '10.jpg', '2.jpg', '3.jpg']);
    // 'current' keeps the group order; frames follow it (first member top-left)
    actions.arrange(null);
    expect(order()).toEqual(['1.jpg', '10.jpg', '2.jpg', '3.jpg']);
    const first = getProject().groups[0].itemIds[0];
    expect(Math.min(...ids().map((id) => frame(id).y))).toBe(frame(first).y);
    expect(Math.min(...ids().map((id) => frame(id).x))).toBe(frame(first).x);
  });

  it('shuffle is deterministic with an injected rand and changes the order', () => {
    add(1, 2, 3, 4, 5);
    actions.arrange(null);
    __setRandom(mulberry32(7));
    actions.arrange(null, { order: 'shuffle' });
    const a = [...getProject().groups[0].itemIds];
    expect(a).not.toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
    expect([...a].sort()).toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
    undo();
    __setRandom(mulberry32(7));
    actions.arrange(null, { order: 'shuffle' });
    expect(getProject().groups[0].itemIds).toEqual(a);
  });

  it('order on a re-used group keeps the group settings; otherwise project.arrange is used', () => {
    add(1, 2, 3);
    const g = actions.arrange(null)!;
    actions.setGroup(g, { gap: 80, template: 'grid-auto' });
    actions.arrange(null, { order: 'name' });
    expect(getGroup(g)).toMatchObject({ gap: 80, template: 'grid-auto' });
    actions.arrange(null);
    expect(getGroup(g)).toMatchObject({ gap: 24, template: 'auto-rows' });
  });

  it('setGroup re-runs the layout live, keeps membership/order, coalesces, applies radius', () => {
    add(1, 2, 3, 4);
    const g = actions.arrange(null, { order: 'name' })!;
    actions.arrange(null, { order: 'name' });   // ascending again: same order (no reverse)
    const members = [...getGroup(g)!.itemIds];
    expect(members).toEqual(['i1', 'i2', 'i3', 'i4']);
    const depth = () => { let n = 0; while (canUndo()) { undo(); n++; } return n; };
    actions.setGroup(g, { gap: 40 }, true); tick(100);
    actions.setGroup(g, { gap: 60 }, true); tick(100);
    actions.setGroup(g, { gap: 100 }, true);
    expect(getGroup(g)!.itemIds).toEqual(members);
    expect(ids().every((id) => getItem(id)!.groupId === g)).toBe(true);
    // gap between the first two members of the first row = 100
    const [a, b] = members.map(frame);
    if (Math.abs(a.y - b.y) < 1e-6) close(b.x - (a.x + a.w), 100);
    actions.setGroup(g, { radius: 30 });
    expect(ids().every((id) => getItem(id)!.style.radius === 30)).toBe(true);
    expect(getGroup(g)!.radius).toBe(30);
    actions.setGroup(g, { template: 'grid-auto' });   // grid-auto always holds every member
    expect(getGroup(g)!.itemIds).toEqual(members);
    expect(getUI().message).toBe(null);
    actions.setGroup(g, { margin: 0 });
    expect(Math.min(...ids().map((id) => frame(id).x))).toBe(getGroup(g)!.region.x);
    // undo steps: add, arrange, arrange, setGroup(gap ×3 coalesced), radius, template, margin
    expect(depth()).toBe(7);
  });

  it('setGroup lays a frame group out into the frame', () => {
    add(1, 2, 3, 4);
    actions.setFrame({ x: 100, y: 100, w: 2000, h: 1000 });
    actions.setArrange({ template: 'grid-auto', resizeFrame: false });
    const g = actions.arrange(null)!;
    actions.setGroup(g, { margin: 0, gap: 0 });
    close(frame('i1').x, 100); close(frame('i4').x + frame('i4').w, 2100);
    close(frame('i4').y + frame('i4').h, 1100);
  });

  it('manual frame changes detach members; < 2 members dissolves; style edits do not detach', () => {
    add(1, 2, 3);
    const g = actions.arrange(null)!;
    actions.updateItem('i1', { style: { opacity: 0.5 }, crop: { zoom: 2 } });
    expect(getItem('i1')!.groupId).toBe(g);
    actions.setFrames([{ id: 'i1', frame: { x: frame('i1').x } }]);   // unchanged frame → stays
    expect(getItem('i1')!.groupId).toBe(g);
    actions.setFrames([{ id: 'i1', frame: { x: 5000 } }]);
    expect(getItem('i1')!.groupId).toBe(null);
    expect(getGroup(g)!.itemIds).toEqual(['i2', 'i3']);
    actions.updateItem('i2', { frame: { rotation: 5 } });
    expect(getProject().groups).toEqual([]);
    expect(ids().map((id) => getItem(id)!.groupId)).toEqual([null, null, null]);
    undo();
    expect(getGroup(g)!.itemIds).toEqual(['i2', 'i3']);
    undo();
    expect(getGroup(g)!.itemIds).toEqual(['i1', 'i2', 'i3']);
  });

  it('remove() and removeAsset() clean groups; duplicates are not members; ungroup keeps frames', () => {
    add(1, 2, 3);
    const g = actions.arrange(null)!;
    const [c] = actions.duplicate(['i1']);
    expect(getItem(c)!.groupId).toBe(null);
    actions.remove(['i2']);
    expect(getGroup(g)!.itemIds).toEqual(['i1', 'i3']);
    actions.removeAsset('a3');
    expect(getProject().groups).toEqual([]);
    expect(getItem('i1')!.groupId).toBe(null);
    undo(); undo();
    const fs = ids().map(frame);
    actions.ungroup(g);
    expect(getProject().groups).toEqual([]);
    expect(ids().map(frame)).toEqual(fs);
    expect(ids().every((id) => getItem(id)!.groupId === null)).toBe(true);
    undo();
    expect(getGroup(g)!.itemIds.length).toBe(3);
  });

  it('moveGutter keeps the gap, clamps at 40, stays grouped, coalesces into one undo', () => {
    add(1, 2);
    actions.setArrange({ template: 'grid-auto' });
    const g = actions.arrange(null)!;
    const gap = getGroup(g)!.gap;
    const L0 = frame('i1'), R0 = frame('i2');
    const at = L0.x + L0.w + gap / 2;
    const before = canUndo();
    expect(actions.moveGutter(g, { axis: 'x', at }, 100, { onlyNeighbours: false }, true)).toBe(100);
    tick(50);
    expect(actions.moveGutter(g, { axis: 'x', at: at + 100 }, 50, { onlyNeighbours: false }, true)).toBe(50);
    const L = frame('i1'), R = frame('i2');
    close(L.w, L0.w + 150); close(R.x, R0.x + 150); close(R.w, R0.w - 150);
    close(R.x - (L.x + L.w), gap);
    close(R.x + R.w, R0.x + R0.w);
    expect(getItem('i1')!.groupId).toBe(g);
    // clamp
    const applied = actions.moveGutter(g, { axis: 'x', at: at + 150 }, 1e6, { onlyNeighbours: false });
    close(frame('i2').w, 40);
    close(applied, R0.w - 150 - 40);
    close(frame('i2').x - (frame('i1').x + frame('i1').w), gap);
    // wrong position → no-op
    expect(actions.moveGutter(g, { axis: 'x', at: -99999 }, 10, { onlyNeighbours: false })).toBe(0);
    undo(); undo();
    expect(frame('i1')).toEqual(L0);
    expect(canUndo()).toBe(before);
  });

  it('moveGutter onlyNeighbours limits the move to the two given members', () => {
    add(1, 2, 3, 4);
    actions.setArrange({ template: 'grid-auto' });
    const g = actions.arrange(null)!;   // i1 i2 / i3 i4
    const gap = getGroup(g)!.gap;
    const f = ids().map(frame);
    const at = f[0].x + f[0].w + gap / 2;
    actions.moveGutter(g, { axis: 'x', at, ids: ['i2', 'i1'] }, 80, { onlyNeighbours: true });
    close(frame('i1').w, f[0].w + 80); close(frame('i2').x, f[1].x + 80);
    expect(frame('i3')).toEqual(f[2]); expect(frame('i4')).toEqual(f[3]);
    actions.moveGutter(g, { axis: 'x', at, ids: ['i3', 'i4'] }, 30, { onlyNeighbours: false });   // ids ignored → all
    close(frame('i3').w, f[2].w + 30); close(frame('i4').x, f[3].x + 30);
    // horizontal gutter
    const atY = f[0].y + f[0].h + gap / 2;
    actions.moveGutter(g, { axis: 'y', at: atY }, -50, { onlyNeighbours: false });
    close(frame('i1').h, f[0].h - 50); close(frame('i3').y, f[2].y - 50); close(frame('i3').h, f[2].h + 50);
    close(frame('i3').y - (frame('i1').y + frame('i1').h), gap);
  });

  it('straighten sets rotation 0 about the centre', () => {
    add(1, 2);
    actions.setFrames([{ id: 'i1', frame: { rotation: 20 } }, { id: 'i2', frame: { rotation: -5 } }]);
    const f1 = frame('i1');
    actions.straighten(null);
    expect(frame('i1')).toEqual({ ...f1, rotation: 0 });
    expect(frame('i2').rotation).toBe(0);
    const before = canUndo();
    actions.straighten(null);   // nothing to do → no entry
    expect(canUndo()).toBe(before);
  });

  it('normalize height from first / area from average keeps centres and aspects', () => {
    actions.addAssets([asset(1), asset(2, 3000, 4000), asset(3, 1000, 1000)]);
    spread(ids(), 2000);
    const c = ids().map((id) => ({ x: frame(id).x + frame(id).w / 2, y: frame(id).y + frame(id).h / 2, a: frame(id).w / frame(id).h }));
    actions.normalize(['i2', 'i1', 'i3'], 'height', 'first');
    const h2 = frame('i2').h;
    ids().forEach((id, i) => {
      close(frame(id).h, h2);
      close(frame(id).x + frame(id).w / 2, c[i].x, 0.51); close(frame(id).y + frame(id).h / 2, c[i].y, 0.51);
      close(frame(id).w / frame(id).h, c[i].a, 0.01);
    });
    const areas = ids().map((id) => frame(id).w * frame(id).h);
    const avg = areas.reduce((s, v) => s + v, 0) / 3;
    actions.normalize(ids(), 'area', 'average');
    ids().forEach((id) => close(frame(id).w * frame(id).h / avg, 1, 5e-3));
    actions.normalize(ids(), 'width', 'average');
    ids().forEach((id) => close(frame(id).w, frame('i1').w));
  });
});

describe('v4 frame / duplicate', () => {
  it('frameSelection: single photo → 0 padding, else canvas.padding; toggles off when editing the frame', () => {
    add(1, 2);
    spread(ids());
    actions.frameSelection(['i1']);
    const f1 = frame('i1');
    expect(getProject().canvas.frame).toEqual({ x: f1.x, y: f1.y, w: f1.w, h: f1.h });
    actions.frameSelection(['i1', 'i2']);
    const b = contentBounds(['i1', 'i2'].map((id) => getItem(id)!))!, pad = getProject().canvas.padding;
    expect(getProject().canvas.frame).toEqual({ x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad });
    const tx = actions.addText();
    actions.frameSelection([tx]);   // single non-photo → padding
    close(getProject().canvas.frame!.w, frame(tx).w + 2 * pad);
    actions.frameSelection([]);     // not editing → no-op
    expect(getProject().canvas.frame).not.toBe(null);
    actions.setEditingFrame(true);
    actions.frameSelection([]);
    expect(getProject().canvas.frame).toBe(null);
    expect(getUI().editingFrame).toBe(false);
    undo();
    expect(getProject().canvas.frame).not.toBe(null);
  });

  it('fitFrameAxis fits one axis and keeps the other', () => {
    add(1, 2);
    spread(ids());
    const F = { x: -500, y: -400, w: 100, h: 100 };
    actions.setFrame(F);
    const b = contentBounds(getProject().items)!, pad = getProject().canvas.padding;
    actions.fitFrameAxis('x');
    expect(getProject().canvas.frame).toEqual({ x: b.x - pad, w: b.w + 2 * pad, y: F.y, h: F.h });
    actions.fitFrameAxis('y');
    expect(getProject().canvas.frame).toEqual({ x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad });
    actions.remove(['i2']);
    actions.setFrame(F);
    actions.fitFrameAxis('both');   // single photo → 0 padding
    const f1 = frame('i1');
    expect(getProject().canvas.frame).toEqual({ x: f1.x, y: f1.y, w: f1.w, h: f1.h });
    actions.setFrame(null);
    actions.fitFrameAxis('both');
    expect(getProject().canvas.frame).toBe(null);
  });

  it('duplicateRepeat repeats an Alt-drag delta (offset + rotation); after duplicate() it repeats +60,+60', () => {
    add(1);
    const f0 = frame('i1');
    // Alt-drag: canvas makes a copy (here via duplicate), moves it, then records the delta
    const [c1] = actions.duplicate(['i1']);
    actions.setFrames([{ id: c1, frame: { x: f0.x + 300, y: f0.y - 20, rotation: 15 } }]);
    actions.recordDuplicateDelta(['i1'], [c1]);
    const [c2] = actions.duplicateRepeat();
    expect(frame(c2)).toEqual({ ...f0, x: f0.x + 600, y: f0.y - 40, rotation: 30 });
    expect(getUI().selection).toEqual([c2]);
    const [c3] = actions.duplicateRepeat();
    expect(frame(c3)).toEqual({ ...f0, x: f0.x + 900, y: f0.y - 60, rotation: 45 });
    expect(ids()).toEqual(['i1', c1, c2, c3]);
    undo();
    expect(getItem(c3)).toBeUndefined();
    // a plain duplicate resets the delta to +60,+60
    actions.select(['i1']);
    const [d1] = actions.duplicate(['i1']);
    const [d2] = actions.duplicateRepeat();
    expect(frame(d2)).toEqual({ ...frame(d1), x: frame(d1).x + 60, y: frame(d1).y + 60 });
    // nothing remembered (fresh project) → +60 on the selection
    actions.newProject();
    add(9);
    actions.select([ids()[0]]);
    const [e] = actions.duplicateRepeat();
    expect(frame(e).x).toBe(frame(ids()[0]).x + 60);
  });

  it('loadProject keeps groups and drops invalid ones; group ids continue', () => {
    add(1, 2, 3);
    actions.arrange(null);
    const saved = structuredClone(getProject()) as ReturnType<typeof getProject>;
    actions.loadProject(saved, '/g.tych');
    expect(getProject()).toEqual(saved);
    expect(actions.arrange(['i1', 'i2'])).toBe('g2');
    const bad = structuredClone(saved) as { groups: { itemIds: string[] }[] };
    bad.groups[0].itemIds = ['i1'];
    actions.loadProject(bad, '/b.tych');
    expect(getProject().groups).toEqual([]);
    expect(getItem('i2')!.groupId).toBe(null);
  });
});

describe('integer geometry', () => {
  const isInt = (f: { x: number; y: number; w: number; h: number }) => [f.x, f.y, f.w, f.h].every(Number.isInteger);
  const allInt = () => getProject().items.forEach((it) => expect(isInt(it.frame)).toBe(true));

  it('setFrames / updateItem / setFrame / setCanvas round to whole units (rotation to 0.1°)', () => {
    add(1, 2);
    actions.setFrames([{ id: 'i1', frame: { x: 5.4, y: 7.6, w: 100.5, h: 99.49, rotation: 12.345 } }]);
    expect(frame('i1')).toEqual({ x: 5, y: 8, w: 101, h: 99, rotation: 12.3 });
    actions.updateItem('i2', { frame: { x: -3.5, y: -0.2, rotation: -0.04 } });
    expect(frame('i2').x).toBe(-3); expect(frame('i2').y).toBe(0); expect(Object.is(frame('i2').y, 0)).toBe(true);
    expect(Object.is(frame('i2').rotation, 0)).toBe(true);
    actions.setFrames([{ id: 'i1', frame: { w: 19.6 } }]);   // rounds, then clamps
    expect(frame('i1').w).toBe(20);
    actions.setFrame({ x: 0.4, y: 1.6, w: 1000.5, h: 700.49 });
    expect(getProject().canvas.frame).toEqual({ x: 0, y: 2, w: 1001, h: 700 });
    actions.setCanvas({ frame: { x: 1.2, y: 2.7, w: 300.3, h: 200.8 } });
    expect(getProject().canvas.frame).toEqual({ x: 1, y: 3, w: 300, h: 201 });
    // a frame equal after rounding is a no-op
    actions.setFrame({ x: 1.1, y: 3, w: 300, h: 201 });
    undo();
    expect(getProject().canvas.frame).toEqual({ x: 0, y: 2, w: 1001, h: 700 });
  });

  it('setArrange / setGroup round gap and margin', () => {
    actions.setArrange({ gap: 23.6, margin: 10.2 });
    expect(getProject().arrange).toMatchObject({ gap: 24, margin: 10 });
    add(1, 2, 3);
    const g = actions.arrange(null)!;
    actions.setGroup(g, { gap: 7.5, margin: 3.4 });
    expect(getGroup(g)).toMatchObject({ gap: 8, margin: 3 });
    allInt();
  });

  it('arrange into an awkward frame (w 2999, odd aspects, odd gap) → integer frames, exact gaps, rows span the frame', () => {
    const dims: [number, number][] = [[4000, 2919], [1000, 1639], [3001, 1033], [1234, 1222], [777, 1009], [1618, 1000], [333, 1000]];
    actions.addAssets(dims.map(([w, h], i) => asset(i + 1, w, h)));
    actions.setFrame({ x: 13, y: -7, w: 2999, h: 2001 });
    actions.setArrange({ gap: 23, margin: 37 });
    for (const resizeFrame of [true, false]) {
      actions.setArrange({ resizeFrame, template: 'auto-rows' });
      actions.arrange(null);
      allInt();
      const f = getProject().canvas.frame!;
      expect(isInt(f)).toBe(true);
      const fs = ids().map(frame);
      const rows = new Map<number, FrameRect[]>();
      for (const q of fs) rows.set(q.y, [...(rows.get(q.y) ?? []), q]);
      const sorted = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r.sort((a, b) => a.x - b.x));
      for (const row of sorted) {
        expect(row[0].x).toBe(13 + 37);
        expect(row[row.length - 1].x + row[row.length - 1].w).toBe(13 + 2999 - 37);
        for (let j = 1; j < row.length; j++) expect(row[j].x - (row[j - 1].x + row[j - 1].w)).toBe(23);
      }
      for (let k = 1; k < sorted.length; k++) expect(sorted[k][0].y - (sorted[k - 1][0].y + sorted[k - 1][0].h)).toBe(23);
      const last = sorted[sorted.length - 1][0];
      expect(last.y + last.h).toBe(f.y + f.h - 37);
    }
    actions.setArrange({ template: 'grid-auto' });
    actions.arrange(null);
    allInt();
  });

  it('moveGutter stays integer (fractional deltas are rounded) and keeps the gap', () => {
    add(1, 2, 3);
    actions.setArrange({ template: 'grid-auto', gap: 23 });
    const g = actions.arrange(null)!;
    const L0 = frame('i1');
    const at = L0.x + L0.w + 23 / 2;
    expect(actions.moveGutter(g, { axis: 'x', at }, 10.7)).toBe(11);
    allInt();
    expect(frame('i2').x - (frame('i1').x + frame('i1').w)).toBe(23);
    expect(actions.moveGutter(g, { axis: 'x', at: at + 11 }, 0.3)).toBe(0);
    expect(getItem('i1')!.groupId).toBe(g);
  });

  it('align / distribute / normalize / sizeFrameToPhoto / duplicate keep frames integer', () => {
    actions.addAssets([asset(1, 4001, 2999), asset(2, 1001, 1777), asset(3, 999, 1000)]);
    actions.setFrames([
      { id: 'i1', frame: { x: 0, y: 0, w: 333, h: 211, rotation: 13 } },
      { id: 'i2', frame: { x: 501, y: 97, w: 171, h: 303 } },
      { id: 'i3', frame: { x: 1203, y: 41, w: 99, h: 101, rotation: -31 } },
    ]);
    const all = ['i1', 'i2', 'i3'];
    for (const op of ['left', 'right', 'hcenter', 'top', 'bottom', 'vcenter'] as const) { actions.align(all, op); allInt(); undo(); }
    actions.distribute(all, 'h'); allInt();
    actions.distribute(all, 'v'); allInt();
    actions.normalize(all, 'area', 'average'); allInt();
    actions.normalize(all, 'width', 'first'); allInt();
    actions.sizeFrameToPhoto('i2'); allInt();
    const [c] = actions.duplicate(['i1']);
    actions.setFrames([{ id: c, frame: { w: frame('i1').w + 1 } }]);   // centre offset becomes x.5
    actions.recordDuplicateDelta(['i1'], [c]);
    actions.select([c]);
    actions.duplicateRepeat(); allInt();
    actions.copy(['i1']); actions.paste(); allInt();
    const tx = actions.addText({ x: 10.5, y: 3.3 }); expect(isInt(frame(tx))).toBe(true);
    actions.placeAsset('a2', 0.3, 0.6); allInt();
  });

  it('distribute: integer gaps, the remainder goes to the first gaps', () => {
    const mk = (xs: number[]) => {
      __resetForTests(); __setNow(() => t);
      xs.forEach((x) => { const id = actions.addText(); actions.setFrames([{ id, frame: { x, y: 0, w: 100, h: 50 } }]); });
    };
    mk([0, 10, 301]);                 // free = 401 - 300 = 101 over 2 gaps → 51, 50
    actions.distribute(['i1', 'i2', 'i3'], 'h');
    expect(['i1', 'i2', 'i3'].map((id) => frame(id).x)).toEqual([0, 151, 301]);
    mk([0, 5, 7, 503]);               // free = 603 - 400 = 203 over 3 gaps → 68, 68, 67
    actions.distribute(['i1', 'i2', 'i3', 'i4'], 'h');
    expect(['i1', 'i2', 'i3', 'i4'].map((id) => frame(id).x)).toEqual([0, 168, 336, 503]);
    mk([0, 100, 400]);                // free 200 divides evenly → 100, 100
    actions.distribute(['i1', 'i2', 'i3'], 'h');
    expect(['i1', 'i2', 'i3'].map((id) => frame(id).x)).toEqual([0, 200, 400]);
  });

  it('frameToContent / frameSelection / fitFrameAxis / setFrameAspect give integer frames enclosing the content', () => {
    const s1 = actions.addText();
    actions.setFrames([{ id: s1, frame: { x: -400, y: -300, w: 800, h: 600, rotation: 0 } }]);
    actions.updateItem(s1, { frame: { rotation: 17 } });   // fractional rotated bounds
    const s2 = actions.addText();
    actions.setFrames([{ id: s2, frame: { x: 1001 - 400, y: 333 - 300, w: 800, h: 600, rotation: 0 } }]);
    const b = contentBounds(getProject().items)!, pad = getProject().canvas.padding;
    actions.frameToContent();
    const f = getProject().canvas.frame!;
    expect(isInt(f)).toBe(true);
    const fl = (v: number) => Math.floor(v + 1e-6), ce = (v: number) => Math.ceil(v - 1e-6);   // float-noise tolerant
    expect(f.x).toBe(fl(b.x - pad)); expect(f.y).toBe(fl(b.y - pad));
    expect(f.x + f.w).toBe(ce(b.x + b.w + pad)); expect(f.y + f.h).toBe(ce(b.y + b.h + pad));
    actions.frameSelection([s1]);
    expect(isInt(getProject().canvas.frame!)).toBe(true);
    actions.fitFrameAxis('x');
    expect(isInt(getProject().canvas.frame!)).toBe(true);
    actions.setFrameAspect(16 / 9);
    expect(isInt(getProject().canvas.frame!)).toBe(true);
  });

  it('loadProject rounds legacy fractional frames, canvas frame, arrange and group settings', () => {
    const raw = {
      version: 3,
      canvas: { frame: { x: 0.4, y: -0.6, w: 1000.5, h: 800.49 }, background: '#ffffff', padding: 48 },
      arrange: { template: 'grid-auto', gap: 10.6, margin: 20.4, fit: 'fill', resizeFrame: false },
      assets: [{ id: 'a1', path: '/p/1.jpg', name: '1.jpg', width: 400, height: 300 }],
      items: [
        { id: 'i1', kind: 'photo', assetId: 'a1', groupId: 'g1', frame: { x: 10.4, y: 20.6, w: 400.5, h: 299.5, rotation: 5.04 } },
        { id: 'i2', kind: 'photo', assetId: 'a1', groupId: 'g1', frame: { x: 420.9, y: 20.6, w: 400.5, h: 299.5, rotation: 0 } },
      ],
      groups: [{ id: 'g1', template: 'grid-auto', gap: 9.5, margin: 0.4, radius: 0, fit: 'fill', region: { x: 10.4, y: 20.6, w: 811.2, h: 300.1 }, itemIds: ['i1', 'i2'] }],
    };
    actions.loadProject(raw, '/legacy.tych');
    const p = getProject();
    expect(frame('i1')).toEqual({ x: 10, y: 21, w: 401, h: 300, rotation: 5 });
    expect(frame('i2')).toEqual({ x: 421, y: 21, w: 401, h: 300, rotation: 0 });
    expect(p.canvas.frame).toEqual({ x: 0, y: -1, w: 1001, h: 800 });
    expect(p.arrange).toMatchObject({ gap: 11, margin: 20 });
    expect(getGroup('g1')).toMatchObject({ gap: 10, margin: 0, region: { x: 10, y: 21, w: 811, h: 300 }, itemIds: ['i1', 'i2'] });
    expect(getItem('i1')!.groupId).toBe('g1');   // rounding on load does not detach
    expect(canUndo()).toBe(false);
  });
});

describe('stationery (v8)', () => {
  const sheets = () => getProject().sheets;
  const grids = () => getProject().items.filter((it) => it.kind === 'calendar');

  it('creates sheets and one immutable month grid per month, leaving photos alone', () => {
    const [photo] = add(1);
    const before = { ...frame(photo) };
    const n = actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 1 });
    expect(n).toBe(12);
    expect(sheets()).toHaveLength(12);
    expect(grids()).toHaveLength(12);
    expect(grids().map((g) => g.calendar!.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(grids().every((g) => g.calendar!.year === 2026)).toBe(true);
    expect(frame(photo)).toEqual(before);                  // the user's photo never moves
    // v11: the sheets are placed beside existing work instead of on top of it, and a rebuild keeps them there
    const right = before.x + before.w;
    expect(sheets().every((s) => s.x >= right)).toBe(true);
    expect(grids().every((g) => g.frame.x >= right)).toBe(true);
    const origin = { x: sheets()[0].x, y: sheets()[0].y };
    actions.applyStationery('calendar-monthwise', { year: 2027, monthsPerSheet: 2 });
    expect({ x: sheets()[0].x, y: sheets()[0].y }).toEqual(origin);
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 1 });
    expect(getProject().items[getProject().items.length - 1].kind).toBe('calendar');  // grids on top
    expect(getProject().stationery).toMatchObject({ kind: 'calendar-monthwise' });
    expect(getUI().dirty).toBe(true);
  });

  it('months per sheet decides the number of sheets, months stay twelve', () => {
    for (const [mps, count] of [[1, 12], [2, 6], [3, 4], [4, 3], [6, 2], [12, 1]] as const) {
      __resetForTests();
      actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: mps });
      expect(sheets()).toHaveLength(count);
      expect(grids()).toHaveLength(12);
    }
  });

  it('each grid sits inside a sheet and covers half of its month cell', () => {
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 2, ratioW: 2, ratioH: 3 });
    const sheetArea = sheets()[0].w * sheets()[0].h;
    for (const s of sheets()) {
      const on = grids().filter((g) => g.frame.x >= s.x && g.frame.x < s.x + s.w && g.frame.y >= s.y && g.frame.y < s.y + s.h);
      expect(on).toHaveLength(2);
      const area = on.reduce((a, g) => a + g.frame.w * g.frame.h, 0);
      close(area / sheetArea, 0.5, 0.01);
    }
  });

  it('a geometry option rebuilds; a style option patches the grids in place', () => {
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 1 });
    const movedId = grids()[0].id;
    actions.setFrames([{ id: movedId, frame: { x: 123, y: 456 } }]);
    actions.setStationeryOptions({ fontFamily: 'Helvetica', color: '#ff0000' });
    expect(frame(movedId)).toMatchObject({ x: 123, y: 456 });
    expect(grids().every((g) => g.calendar!.fontFamily === 'Helvetica' && g.calendar!.color === '#ff0000')).toBe(true);
    expect(getStationeryOptions()).toMatchObject({ fontFamily: 'Helvetica', color: '#ff0000' });
    actions.setStationeryOptions({ year: 2027 });
    expect(grids().every((g) => g.calendar!.year === 2027)).toBe(true);
    expect(grids().every((g) => g.calendar!.fontFamily === 'Helvetica')).toBe(true);   // style is kept
    expect(frame(grids()[0].id)).not.toMatchObject({ x: 123, y: 456 });
    expect(sheets()).toHaveLength(12);
  });

  it('rebuilding replaces the grids without touching photos or duplicating ids', () => {
    const [photo] = add(1);
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    expect(grids()).toHaveLength(12);
    expect(new Set(getProject().items.map((it) => it.id)).size).toBe(getProject().items.length);
    expect(new Set(sheets().map((s) => s.id)).size).toBe(12);
    expect(getItem(photo)).toBeTruthy();
  });

  it('removing the stationery drops sheets and grids only', () => {
    const [photo] = add(1);
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    actions.removeStationery();
    expect(sheets()).toEqual([]);
    expect(grids()).toEqual([]);
    expect(getProject().stationery).toBeNull();
    expect(getItem(photo)).toBeTruthy();
    expect(getStationeryOptions()).toBeNull();
  });

  it('is undoable in one step, both ways', () => {
    add(1);
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    undo();
    expect(sheets()).toEqual([]);
    expect(grids()).toEqual([]);
    redo();
    expect(sheets()).toHaveLength(12);
    actions.removeStationery();
    undo();
    expect(sheets()).toHaveLength(12);
    expect(grids()).toHaveLength(12);
  });

  it('ignores unknown plugins and no-op option changes', () => {
    expect(actions.applyStationery('postcard-deluxe', {})).toBe(0);
    expect(sheets()).toEqual([]);
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    const n = getProject().items.length;
    actions.setStationeryOptions({ year: 2026 });   // same value
    expect(getProject().items.length).toBe(n);
    actions.removeStationery();
    actions.setStationeryOptions({ year: 2030 });   // nothing to change
    expect(getProject().stationery).toBeNull();
  });

  it('never auto-arranges photos onto a stationery project', () => {
    actions.applyStationery('calendar-monthwise', { year: 2026 });
    const at = { x: 5000, y: 4000 };
    const [a, b] = actions.addAssets([asset(1), asset(2)], at);
    for (const id of [a, b]) {
      const f = frame(id);
      expect(Math.abs(f.x + f.w / 2 - at.x)).toBeLessThan(300);   // cascade near the drop point
      expect(Math.abs(f.y + f.h / 2 - at.y)).toBeLessThan(300);
    }
  });

  it('survives save / load, keeping dates, sheets and options', () => {
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 3, fontFamily: 'Helvetica' });
    const saved = JSON.parse(JSON.stringify(getProject()));
    __resetForTests();
    actions.loadProject(saved, '/cal.tych');
    expect(sheets()).toHaveLength(4);
    expect(grids()).toHaveLength(12);
    expect(grids()[5].calendar).toMatchObject({ year: 2026, month: 6, fontFamily: 'Helvetica' });
    expect(getStationeryOptions()).toMatchObject({ year: 2026, monthsPerSheet: 3 });
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 3 });
    expect(new Set(getProject().items.map((it) => it.id)).size).toBe(getProject().items.length);
    expect(new Set(sheets().map((s) => s.id)).size).toBe(4);
  });

  it('margin guides: every sheet and photo area inset on all sides, snappable and undoable', () => {
    actions.applyStationery('calendar-monthwise', { year: 2026, monthsPerSheet: 1, ratioW: 3, ratioH: 2 });
    expect(getProject().sheetMargin).toBe(100);
    const s = sheets()[0];
    expect(s.areas).toEqual([{ x: 0, y: 0, w: 1500, h: 2000 }]);          // the photo half of January
    let boxes = sheetGuideBoxes(getProject());
    expect(boxes).toHaveLength(24);                                         // 12 sheets + 12 photo areas
    expect(boxes).toContainEqual({ x: 100, y: 100, w: 2800, h: 1800 });     // sheet 1 inset
    expect(boxes).toContainEqual({ x: 100, y: 100, w: 1300, h: 1800 });     // its photo half inset
    actions.setSheetMargin(60.4);
    expect(getProject().sheetMargin).toBe(60);
    expect(sheetGuideBoxes(getProject())).toContainEqual({ x: 60, y: 60, w: 1380, h: 1880 });
    undo();
    expect(getProject().sheetMargin).toBe(100);
    actions.setSheetMargin(0);
    expect(sheetGuideBoxes(getProject())).toEqual([]);                      // 0 = off
    actions.setSheetMargin(5000);                                           // larger than a sheet: nothing to draw
    expect(sheetGuideBoxes(getProject())).toEqual([]);
    // flipped layout: the photo area follows
    actions.setSheetMargin(100);
    actions.setStationeryOptions({ gridFirstHalf: true });
    expect(sheets()[0].areas).toEqual([{ x: 1500, y: 0, w: 1500, h: 2000 }]);
    // survives save / load
    const saved = JSON.parse(JSON.stringify(getProject()));
    __resetForTests();
    actions.loadProject(saved, '/m.tych');
    expect(getProject().sheetMargin).toBe(100);
    expect(sheets()[0].areas).toEqual([{ x: 1500, y: 0, w: 1500, h: 2000 }]);
    expect(sheetAt(getProject(), 10, 10)?.id).toBe(sheets()[0].id);
    expect(sheetAt(getProject(), -50, 10)).toBeNull();
  });

  it('repairs broken sheets / stationery on load', () => {
    actions.loadProject({
      version: 3,
      items: [{ id: 'i1', kind: 'calendar', frame: { x: 0, y: 0, w: 0, h: 0, rotation: 0 }, calendar: { year: 2026.4, month: 99 } }],
      sheets: [{ id: 's1', label: 'January', x: 0.4, y: 0, w: 1000.6, h: 800 }, { id: 's2', label: 'bad', x: 0, y: 0, w: 0, h: 0 }, null],
      stationery: { kind: 'calendar-monthwise', options: { year: 2026, monthsPerSheet: 7 } },
    }, '/broken.tych');
    expect(sheets()).toEqual([{ id: 's1', label: 'January', x: 0, y: 0, w: 1001, h: 800 }]);
    expect(getItem('i1')!.calendar).toMatchObject({ year: 2026, month: 12 });
    expect(getItem('i1')!.frame.w).toBeGreaterThan(0);          // a sizeless grid still gets a frame
    expect(getStationeryOptions()!.monthsPerSheet).toBe(1);     // invalid value falls back
  });
});
