import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetForTests, __setNow, actions, canRedo, canUndo, getLayout, getProject, getUI, redo, subscribe, undo,
} from './store';
import { defaultCrop, defaultProject } from './model';
import type { Asset, Project } from './model';

const asset = (n: number): Omit<Asset, 'id'> => ({ path: `/photos/${n}.jpg`, name: `${n}.jpg`, width: 4000, height: 3000 });
const add = (...ns: number[]) => actions.addAssets(ns.map(asset));
const itemAssets = () => getProject().items.map((it) => it.assetId);

beforeEach(() => __resetForTests());

describe('store basics', () => {
  it('addAssets assigns ids, dedupes paths and appends items', () => {
    add(1, 2, 3);
    expect(getProject().assets.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
    expect(getProject().items.map((i) => i.id)).toEqual(['i1', 'i2', 'i3']);
    expect(itemAssets()).toEqual(['a1', 'a2', 'a3']);
    expect(getProject().items[0].crop).toEqual(defaultCrop());
    actions.addAssets([asset(2), asset(4), asset(4)]);
    expect(getProject().assets.map((a) => a.path)).toEqual(['/photos/1.jpg', '/photos/2.jpg', '/photos/3.jpg', '/photos/4.jpg']);
    expect(itemAssets()).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(getUI().dirty).toBe(true);
    // nothing new => no undo entry
    __resetForTests();
    actions.addAssets([]);
    expect(canUndo()).toBe(false);
  });

  it('toggleInclude removes and re-adds with a fresh item id', () => {
    add(1, 2);
    actions.toggleInclude('a1');
    expect(itemAssets()).toEqual(['a2']);
    actions.toggleInclude('a1');
    expect(itemAssets()).toEqual(['a2', 'a1']);
    expect(getProject().items[1].id).toBe('i3');
    actions.toggleInclude('zzz');
    expect(itemAssets()).toEqual(['a2', 'a1']);
  });

  it('insertAt moves an existing item or creates one; selection follows', () => {
    add(1, 2, 3, 4);
    actions.select(0);
    actions.insertAt('a1', 2);
    expect(itemAssets()).toEqual(['a2', 'a3', 'a1', 'a4']);
    expect(getUI().selected).toBe(2);
    actions.select(1); // a3
    actions.insertAt('a4', 0);
    expect(itemAssets()).toEqual(['a4', 'a2', 'a3', 'a1']);
    expect(getUI().selected).toBe(2); // still a3
    actions.toggleInclude('a2'); // remove a2 -> [a4,a3,a1]
    expect(getUI().selected).toBe(1);
    actions.insertAt('a2', 0);
    expect(itemAssets()).toEqual(['a2', 'a4', 'a3', 'a1']);
    expect(getUI().selected).toBe(2); // still a3
    actions.insertAt('a2', 99);
    expect(itemAssets()).toEqual(['a4', 'a3', 'a1', 'a2']);
  });

  it('swap swaps and selection follows the moved item', () => {
    add(1, 2, 3);
    actions.select(0);
    actions.swap(0, 2);
    expect(itemAssets()).toEqual(['a3', 'a2', 'a1']);
    expect(getUI().selected).toBe(2);
    actions.swap(1, 2);
    expect(getUI().selected).toBe(1);
    actions.swap(0, 2);
    expect(getUI().selected).toBe(1);
  });

  it('removeItem clamps / clears selection and exits crop mode', () => {
    add(1, 2, 3);
    actions.select(2);
    actions.setCropMode(true);
    expect(getUI().cropMode).toBe(true);
    actions.removeItem(2);
    expect(getUI().selected).toBe(1);
    expect(getUI().cropMode).toBe(false);
    actions.select(1);
    actions.removeItem(0);
    expect(getUI().selected).toBe(0);
    actions.removeItem(0);
    expect(getUI().selected).toBe(-1);
    expect(getProject().items).toHaveLength(0);
  });

  it('shuffle uses injected rand and keeps selection on the same item', () => {
    add(1, 2, 3, 4);
    actions.select(0);
    actions.shuffle(() => 0); // Fisher–Yates with r=0 each step
    expect(itemAssets()).toEqual(['a2', 'a3', 'a4', 'a1']);
    expect(getUI().selected).toBe(3);
    actions.shuffle(() => 0.999999); // identity
    expect(itemAssets()).toEqual(['a2', 'a3', 'a4', 'a1']);
  });

  it('select exits crop mode when choosing another item', () => {
    add(1, 2);
    actions.select(0);
    actions.setCropMode(true);
    actions.select(0);
    expect(getUI().cropMode).toBe(true);
    actions.select(1);
    expect(getUI().cropMode).toBe(false);
    actions.select(5);
    expect(getUI().selected).toBe(-1);
    actions.setCropMode(true);
    expect(getUI().cropMode).toBe(false);
    expect(canUndo()).toBe(true); // from addAssets only
    undo();
    expect(canUndo()).toBe(false);
  });
});

describe('undo / redo', () => {
  it('round trips', () => {
    add(1, 2);
    actions.setArrange({ gap: 10 });
    actions.setFrame({ shape: 1 });
    expect(getProject().arrange.gap).toBe(10);
    undo();
    expect(getProject().frame.shape).toBe('free');
    undo();
    expect(getProject().arrange.gap).toBe(24);
    expect(canRedo()).toBe(true);
    redo();
    expect(getProject().arrange.gap).toBe(10);
    redo();
    expect(getProject().frame.shape).toBe(1);
    expect(canRedo()).toBe(false);
    undo(); undo(); undo();
    expect(getProject().items).toHaveLength(0);
    expect(canUndo()).toBe(false);
    undo(); // no-op
    redo();
    expect(getProject().items).toHaveLength(2);
    actions.setArrange({ margin: 0 });
    expect(canRedo()).toBe(false);
    expect(getUI().dirty).toBe(true);
  });

  it('undo snapshots are independent copies', () => {
    add(1);
    const before = getProject();
    actions.setCrop(0, { zoom: 2 });
    expect(before.items[0].crop.zoom).toBe(1);
    undo();
    expect(getProject().items[0].crop.zoom).toBe(1);
  });

  it('caps history at 200', () => {
    add(1);
    for (let k = 0; k < 250; k++) actions.setArrange({ gap: k });
    let n = 0;
    while (canUndo()) { undo(); n++; }
    expect(n).toBe(200);
    expect(getProject().arrange.gap).toBe(49);
  });

  it('setCrop coalesces calls on the same item within 800ms', () => {
    let t = 1000;
    __setNow(() => t);
    add(1, 2);
    actions.setCrop(0, { zoom: 2 });
    t += 100;
    actions.setCrop(0, { offsetX: 0.1 });
    expect(getProject().items[0].crop).toEqual({ zoom: 2, offsetX: 0.1, offsetY: 0.5 });
    undo();
    expect(getProject().items[0].crop).toEqual(defaultCrop());
    redo();
    t += 2000;
    actions.setCrop(0, { zoom: 3 });
    t += 1000;
    actions.setCrop(0, { zoom: 4 });
    undo();
    expect(getProject().items[0].crop.zoom).toBe(3);
    undo();
    expect(getProject().items[0].crop.zoom).toBe(2);
    // different item does not coalesce
    actions.setCrop(0, { zoom: 5 });
    t += 10;
    actions.setCrop(1, { zoom: 6 });
    undo();
    expect(getProject().items[1].crop.zoom).toBe(1);
    expect(getProject().items[0].crop.zoom).toBe(5);
  });

  it('setArrange/setFrame coalesce same-field edits within 800ms when asked', () => {
    let t = 1000;
    __setNow(() => t);
    add(1);
    const gap0 = getProject().arrange.gap;
    const margin0 = getProject().arrange.margin;
    // typing "1", "12", "120" into Gap => one undo entry
    for (const g of [1, 12, 120]) { actions.setArrange({ gap: g }, true); t += 300; }
    expect(getProject().arrange.gap).toBe(120);
    undo();
    expect(getProject().arrange.gap).toBe(gap0);
    expect(getProject().items).toHaveLength(1); // addAssets entry still there
    redo();
    expect(getProject().arrange.gap).toBe(120);
    // a different field starts a new entry
    actions.setArrange({ margin: 7 }, true);
    t += 100;
    actions.setArrange({ margin: 8 }, true);
    undo();
    expect(getProject().arrange).toMatchObject({ gap: 120, margin: margin0 });
    // window expiry splits entries
    actions.setArrange({ margin: 9 }, true);
    t += 900;
    actions.setArrange({ margin: 10 }, true);
    undo();
    expect(getProject().arrange.margin).toBe(9);
    // without the flag each call is its own entry (backward compatible)
    actions.setArrange({ gap: 1 });
    t += 10;
    actions.setArrange({ gap: 2 });
    undo();
    expect(getProject().arrange.gap).toBe(1);
  });

  it('coalescing is broken by other undoable actions and by undo; explicit keys work', () => {
    let t = 1000;
    __setNow(() => t);
    add(1, 2);
    actions.setArrange({ background: '#111111' }, 'arrange:bg');
    t += 50;
    actions.swap(0, 1);
    t += 50;
    actions.setArrange({ background: '#222222' }, 'arrange:bg');
    undo();
    expect(getProject().arrange.background).toBe('#111111');
    expect(itemAssets()).toEqual(['a2', 'a1']);
    // after undo the next edit gets its own entry
    actions.setArrange({ background: '#333333' }, 'arrange:bg');
    t += 50;
    actions.setArrange({ background: '#444444' }, 'arrange:bg');
    undo();
    expect(getProject().arrange.background).toBe('#111111');
    redo();
    expect(getProject().arrange.background).toBe('#444444');
    expect(canRedo()).toBe(false);
    undo();
    // setFrame shares the mechanism; crop and arrange keys don't merge with each other
    actions.setFrame({ shape: 1 }, true);
    t += 50;
    actions.setFrame({ shape: 2 }, true);
    t += 50;
    actions.setCrop(0, { zoom: 2 });
    undo();
    expect(getProject().frame.shape).toBe(2);
    undo();
    expect(getProject().frame.shape).toBe('free');
  });

  it('setExport is not undoable', () => {
    add(1);
    undo();
    expect(canUndo()).toBe(false);
    actions.setExport({ longEdge: 6000, format: 'png' });
    expect(getProject().export.longEdge).toBe(6000);
    expect(canUndo()).toBe(false);
  });
});

describe('subscribe, layout, project lifecycle', () => {
  it('subscribe / unsubscribe', () => {
    const fn = vi.fn();
    const off = subscribe(fn);
    add(1);
    actions.select(0);
    actions.setExport({ quality: 50 });
    expect(fn).toHaveBeenCalledTimes(3);
    off();
    add(2);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('getLayout is memoised and invalidated on change', () => {
    add(1, 2);
    const l1 = getLayout();
    expect(getLayout()).toBe(l1);
    actions.select(1);
    expect(getLayout()).toBe(l1);
    actions.setArrange({ gap: 0 });
    const l2 = getLayout();
    expect(l2).not.toBe(l1);
    expect(l2.cells).toHaveLength(2);
  });

  it('loadProject resets history/dirty and continues id counters', () => {
    const p: Project = defaultProject();
    p.assets = [{ id: 'a7', path: '/x/7.jpg', name: '7.jpg', width: 10, height: 10 }];
    p.items = [{ id: 'i12', assetId: 'a7', crop: defaultCrop() }];
    add(1);
    actions.loadProject(p, '/proj.tych.json');
    expect(canUndo()).toBe(false);
    expect(canRedo()).toBe(false);
    expect(getUI()).toEqual({ selected: -1, cropMode: false, projectPath: '/proj.tych.json', dirty: false });
    add(8);
    expect(getProject().assets.map((a) => a.id)).toEqual(['a7', 'a8']);
    expect(getProject().items.map((i) => i.id)).toEqual(['i12', 'i13']);
    // loaded object isn't aliased
    expect(p.assets).toHaveLength(1);
    // never reuse ids even after loading a project with lower ids
    const q = defaultProject();
    actions.loadProject(q, '/q.json');
    add(9);
    expect(getProject().assets[0].id).toBe('a9');
    expect(getProject().items[0].id).toBe('i14');
  });

  it('markSaved and newProject', () => {
    add(1);
    expect(getUI().dirty).toBe(true);
    actions.markSaved('/s.tych.json');
    expect(getUI()).toMatchObject({ projectPath: '/s.tych.json', dirty: false });
    undo();
    expect(getUI().dirty).toBe(true);
    actions.newProject();
    expect(getProject().assets).toHaveLength(0);
    expect(getUI()).toEqual({ selected: -1, cropMode: false, projectPath: null, dirty: false });
    expect(canRedo()).toBe(false);
  });
});
