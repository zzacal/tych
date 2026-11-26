// Application state, actions and undo/redo (v3: infinite workspace, optional frame). Module-level singleton, no DOM.
import { arrangeFrames, defaultPhotoFrame } from './arrange';
import {
  ARRANGE_WIDTH, contentBounds, defaultAdjust, defaultCrop, defaultProject, defaultShape, defaultStyle, defaultText, normalizeProject,
  rotatedBounds,
} from './model';
import type { AlignOp, Asset, CanvasFrame, FrameRect, Item, ItemPatch, Project, Template, ZOp } from './model';

export interface UIState {
  selection: string[];          // item ids, in selection order
  cropItem: string | null;      // photo in crop mode
  editingText: string | null;   // text item being edited in place
  projectPath: string | null;
  dirty: boolean;
  message: string | null;       // last action feedback
  editingFrame: boolean;        // canvas frame is being edited (UI-only)
}

/** true = key derived from (action, ids, patched key paths); string = explicit key. */
export type Coalesce = boolean | string;

const UNDO_CAP = 200;
/** Consecutive coalescible edits with the same key within this (sliding) window merge into one undo entry. */
const COALESCE_MS = 800;
const MIN_SIZE = 20;
const STEP = 60;
const TEMPLATES: Template[] = ['auto-rows', 'grid-auto', '1x2', '2x1', '1x3', '3x1', '2x2', '2x3', '3x2', '3x3', 'big-left', 'big-top'];

const freshUI = (path: string | null = null): UIState =>
  ({ selection: [], cropItem: null, editingText: null, projectPath: path, dirty: false, message: null, editingFrame: false });

let project: Project = defaultProject();
let ui: UIState = freshUI();
let undoStack: Project[] = [];
let redoStack: Project[] = [];
let lastEdit: { key: string; t: number } | null = null;
let nextAssetId = 1;
let nextItemId = 1;
let clipboard: Item[] = [];
let pasteCount = 0;
const listeners = new Set<() => void>();

let now: () => number = () => Date.now();
/** Test hook: inject a clock (pass undefined to restore Date.now). */
export function __setNow(fn?: () => number): void { now = fn ?? (() => Date.now()); }

export function getProject(): Readonly<Project> { return project; }
export function getUI(): Readonly<UIState> { return ui; }
export function getItem(id: string): Readonly<Item> | undefined { return project.items.find((it) => it.id === id); }
export function getAsset(id: string): Readonly<Asset> | undefined { return project.assets.find((a) => a.id === id); }
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function emit(): void { for (const fn of [...listeners]) fn(); }

export function canUndo(): boolean { return undoStack.length > 0; }
export function canRedo(): boolean { return redoStack.length > 0; }

/** Drop ids that no longer exist from selection / crop / text edit. */
function sanitizeUI(): void {
  const ids = new Set(project.items.map((it) => it.id));
  const selection = ui.selection.filter((id) => ids.has(id));
  const cropItem = ui.cropItem && ids.has(ui.cropItem) ? ui.cropItem : null;
  const editingText = ui.editingText && ids.has(ui.editingText) ? ui.editingText : null;
  if (selection.length !== ui.selection.length || cropItem !== ui.cropItem || editingText !== ui.editingText)
    ui = { ...ui, selection, cropItem, editingText };
}

/** Settings that are not undoable (arrange/export) survive undo/redo. */
const keepSettings = (p: Project): Project => ({ ...p, arrange: project.arrange, export: project.export });

export function undo(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(project);
  project = keepSettings(prev);
  lastEdit = null;
  ui = { ...ui, dirty: true };
  sanitizeUI();
  emit();
}
export function redo(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(project);
  if (undoStack.length > UNDO_CAP) undoStack.shift();
  project = keepSettings(next);
  lastEdit = null;
  ui = { ...ui, dirty: true };
  sanitizeUI();
  emit();
}

/**
 * Run an undoable mutation on a fresh clone of the project. Return `false` from `mutate` to abort (no-op).
 * With `coalesceKey`, a call following another with the same key within COALESCE_MS (sliding; no other undoable
 * change / undo / redo in between) amends the previous undo entry. `uiPatch` (evaluated after `mutate`) updates the UI.
 */
function commit(mutate: (p: Project) => boolean | void, coalesceKey?: string, uiPatch?: () => Partial<UIState>): boolean {
  const before = project;
  const next = structuredClone(project) as Project;
  if (mutate(next) === false) return false;
  const t = now();
  const merge = coalesceKey !== undefined && !!lastEdit && lastEdit.key === coalesceKey
    && t - lastEdit.t < COALESCE_MS && undoStack.length > 0;
  if (!merge) {
    undoStack.push(before);
    if (undoStack.length > UNDO_CAP) undoStack.shift();
  }
  lastEdit = coalesceKey !== undefined ? { key: coalesceKey, t } : null;
  redoStack = [];
  project = next;
  ui = { ...ui, ...(uiPatch ? uiPatch() : {}), dirty: true };
  sanitizeUI();
  emit();
  return true;
}

/** Flattened key paths of a (nested) patch object, e.g. ['frame.x', 'style.shadow.blur']. */
function keyPaths(o: object, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...keyPaths(v, p));
    else out.push(p);
  }
  return out;
}
function coalesceKey(action: string, ids: string[], paths: string[], c: Coalesce | undefined): string | undefined {
  if (typeof c === 'string') return c;
  if (!c) return undefined;
  return `${action}|${[...new Set(ids)].sort().join(',')}|${[...new Set(paths)].sort().join(',')}`;
}

function idNum(id: unknown, prefix: string): number {
  if (typeof id !== 'string' || !id.startsWith(prefix)) return 0;
  const n = Number(id.slice(prefix.length));
  return Number.isInteger(n) && n > 0 ? n : 0;
}
const newItemId = () => `i${nextItemId++}`;
const newAssetId = () => `a${nextAssetId++}`;

/** Rect used when there is neither a frame nor content (first view / setFrameAspect on an empty collage). */
const EMPTY_RECT: CanvasFrame = { x: 0, y: 0, w: ARRANGE_WIDTH, h: 2250 };
/** Fallback centre for new items when the shell passes no `at`: frame centre, else the centre of EMPTY_RECT. */
const defaultCenter = (p: Project) => {
  const r = p.canvas.frame ?? EMPTY_RECT;
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
};
/** Visible content bounds + padding (the unconstrained export region), or null without content. */
function contentRegion(p: Project): CanvasFrame | null {
  const b = contentBounds(p.items);
  if (!b) return null;
  const pad = p.canvas.padding;
  return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
}
const clampCanvasFrame = (f: CanvasFrame): CanvasFrame =>
  ({ x: f.x, y: f.y, w: Math.max(MIN_SIZE, f.w), h: Math.max(MIN_SIZE, f.h) });
const assetAspect = (p: Project, assetId: string | undefined) => {
  const a = p.assets.find((x) => x.id === assetId);
  return a && a.width > 0 && a.height > 0 ? a.width / a.height : 4 / 3;
};
const isFree = (it: Item) => !it.locked && !it.hidden;
const clampFrame = (f: FrameRect): FrameRect => ({ ...f, w: Math.max(MIN_SIZE, f.w), h: Math.max(MIN_SIZE, f.h) });
const selectOnly = (ids: string[]) => (): Partial<UIState> => ({ selection: [...ids], cropItem: null, editingText: null });

function photoItem(assetId: string, frame: FrameRect): Item {
  return {
    id: newItemId(), kind: 'photo', frame, style: defaultStyle(), locked: false, hidden: false,
    assetId, crop: defaultCrop(), adjust: defaultAdjust(),
  };
}
function centredFrame(p: Project, w: number, h: number, at?: { x: number; y: number }): FrameRect {
  const { x: cx, y: cy } = at ?? defaultCenter(p);
  return { x: cx - w / 2, y: cy - h / 2, w, h, rotation: 0 };
}

/** Items with the given ids in current z-order (bottom → top), filtered. */
function inZOrder(p: Project, ids: string[], pred: (it: Item) => boolean = () => true): Item[] {
  const set = new Set(ids);
  return p.items.filter((it) => set.has(it.id) && pred(it));
}

function unionBounds(items: Item[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) {
    const b = rotatedBounds(it.frame);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Arrange `items` (mutable, inside `p`) with the project's settings (optionally another template). Returns #not placed.
 * With a frame: arranged into it (resizeFrame → frame height follows, x/y/w kept).
 * Without: width ARRANGE_WIDTH at `origin` (default: top-left of the items' current content bounds, else 0,0),
 * natural height; never creates a frame.
 */
function arrangeInto(p: Project, items: Item[], template: Template = p.arrange.template, origin?: { x: number; y: number }): number {
  if (!items.length) return 0;
  const { gap, margin, fit, resizeFrame } = p.arrange;
  const aspects = items.map((it) => assetAspect(p, it.assetId));
  const f = p.canvas.frame;
  if (f) {
    const res = arrangeFrames(aspects, { x: f.x, y: f.y, width: f.w, height: f.h }, { template, gap, margin, fit, resizeFrame });
    for (let i = 0; i < res.placed; i++) items[i].frame = res.frames[i];
    if (resizeFrame) p.canvas.frame = clampCanvasFrame({ ...f, h: res.height });
    return items.length - res.placed;
  }
  const o = origin ?? contentBounds(items) ?? { x: 0, y: 0 };
  const res = arrangeFrames(aspects, { x: o.x, y: o.y, width: ARRANGE_WIDTH, height: EMPTY_RECT.h }, { template, gap, margin, fit, resizeFrame: true });
  for (let i = 0; i < res.placed; i++) items[i].frame = res.frames[i];
  return items.length - res.placed;
}

function deepPatch(it: Item, patch: ItemPatch): void {
  if (patch.frame) it.frame = { ...it.frame, ...patch.frame };
  if (patch.style) {
    const { shadow, ...rest } = patch.style;
    it.style = { ...it.style, ...rest, shadow: { ...it.style.shadow, ...(shadow ?? {}) } };
  }
  if (patch.crop && it.crop) it.crop = { ...it.crop, ...patch.crop };
  if (patch.adjust && it.adjust) it.adjust = { ...it.adjust, ...patch.adjust };
  if (patch.text && it.text) it.text = { ...it.text, ...patch.text };
  if (patch.shape && it.shape) it.shape = { ...it.shape, ...patch.shape };
  if (patch.locked !== undefined) it.locked = patch.locked;
  if (patch.hidden !== undefined) it.hidden = patch.hidden;
}

function cloneWithOffset(src: Item, d: number): Item {
  const c = structuredClone(src) as Item;
  c.id = newItemId();
  c.frame = { ...c.frame, x: c.frame.x + d, y: c.frame.y + d };
  return c;
}

export const actions = {
  // ---------------------------------------------------------------- content
  /**
   * Adds assets to the tray (deduped by path) and one item per new photo. A path already in the tray reuses
   * its asset and only gets an item if no item shows it yet. First photos of a collage are auto-arranged
   * (auto rows) into the frame, or at (0,0) without one; later ones cascade centred on `at`. New items are selected.
   */
  addAssets(assets: Omit<Asset, 'id'>[], at?: { x: number; y: number }): string[] {
    const byPath = new Map(project.assets.map((a) => [a.path, a.id]));
    const shown = new Set(project.items.map((it) => it.assetId));
    const fresh: Asset[] = [];
    const itemAssets: string[] = [];
    for (const a of assets) {
      let id = byPath.get(a.path);
      if (id === undefined) {
        id = newAssetId();
        fresh.push({ ...a, id });
        byPath.set(a.path, id);
      }
      if (shown.has(id)) continue;
      shown.add(id);
      itemAssets.push(id);
    }
    if (!fresh.length && !itemAssets.length) return [];
    const newIds: string[] = [];
    commit((p) => {
      const hadPhotos = p.items.some((it) => it.kind === 'photo');
      p.assets.push(...fresh);
      const center = at ?? defaultCenter(p);
      const created = itemAssets.map((aid, i) => photoItem(aid, defaultPhotoFrame(assetAspect(p, aid), center, i)));
      if (!hadPhotos) arrangeInto(p, created, 'auto-rows', { x: 0, y: 0 });
      p.items.push(...created);
      newIds.push(...created.map((it) => it.id));
    }, undefined, selectOnly(newIds));
    return newIds;
  },

  placeAsset(assetId: string, x: number, y: number): string {
    if (!getAsset(assetId)) return '';
    const ids: string[] = [];
    commit((p) => {
      const it = photoItem(assetId, defaultPhotoFrame(assetAspect(p, assetId), { x, y }, 0));
      ids.push(it.id);
      p.items.push(it);
    }, undefined, selectOnly(ids));
    return ids[0];
  },

  replacePhoto(itemId: string, assetId: string): void {
    const it = getItem(itemId);
    if (!it || it.kind !== 'photo' || !getAsset(assetId)) return;
    commit((p) => {
      const t = p.items.find((x) => x.id === itemId)!;
      t.assetId = assetId;
      t.crop = defaultCrop();
    });
  },

  relinkAsset(assetId: string, info: Omit<Asset, 'id'>): void {
    if (!getAsset(assetId)) return;
    commit((p) => {
      const i = p.assets.findIndex((a) => a.id === assetId);
      p.assets[i] = { ...info, id: assetId, missing: false };
    });
  },

  removeAsset(assetId: string): void {
    if (!getAsset(assetId)) return;
    commit((p) => {
      p.assets = p.assets.filter((a) => a.id !== assetId);
      p.items = p.items.filter((it) => it.assetId !== assetId);
    });
  },

  addText(at?: { x: number; y: number }): string {
    const id = newItemId();
    commit((p) => {
      p.items.push({ id, kind: 'text', frame: centredFrame(p, 1200, 200, at), style: defaultStyle(), locked: false, hidden: false, text: defaultText() });
    }, undefined, () => ({ selection: [id], editingText: id, cropItem: null }));
    return id;
  },

  addShape(type: 'rect' | 'ellipse', at?: { x: number; y: number }): string {
    const id = newItemId();
    commit((p) => {
      p.items.push({ id, kind: 'shape', frame: centredFrame(p, 800, 600, at), style: defaultStyle(), locked: false, hidden: false, shape: defaultShape(type) });
    }, undefined, selectOnly([id]));
    return id;
  },

  // ---------------------------------------------------------------- editing
  updateItem(id: string, patch: ItemPatch, coalesce?: Coalesce): void {
    if (!getItem(id)) return;
    commit((p) => {
      const it = p.items.find((x) => x.id === id)!;
      deepPatch(it, patch);
      if (patch.frame) it.frame = clampFrame(it.frame);
    }, coalesceKey('updateItem', [id], keyPaths(patch), coalesce));
  },

  setFrames(updates: { id: string; frame: Partial<FrameRect> }[], coalesce?: Coalesce): void {
    const valid = updates.filter((u) => getItem(u.id));
    if (!valid.length) return;
    const paths = valid.flatMap((u) => Object.keys(u.frame).map((k) => `frame.${k}`));
    commit((p) => {
      for (const u of valid) {
        const it = p.items.find((x) => x.id === u.id)!;
        it.frame = clampFrame({ ...it.frame, ...u.frame });
      }
    }, coalesceKey('setFrames', valid.map((u) => u.id), paths, coalesce));
  },

  remove(ids: string[]): void {
    const set = new Set(ids);
    if (!project.items.some((it) => set.has(it.id))) return;
    commit((p) => { p.items = p.items.filter((it) => !set.has(it.id)); });
  },

  duplicate(ids: string[]): string[] {
    const set = new Set(ids);
    if (!project.items.some((it) => set.has(it.id))) return [];
    const copies: string[] = [];
    commit((p) => {
      const out: Item[] = [];
      for (const it of p.items) {
        out.push(it);
        if (set.has(it.id)) { const c = cloneWithOffset(it, STEP); copies.push(c.id); out.push(c); }
      }
      p.items = out;
    }, undefined, selectOnly(copies));
    return copies;
  },

  copy(ids: string[]): void {
    clipboard = inZOrder(project, ids).map((it) => structuredClone(it) as Item);
    pasteCount = 0;
  },

  /** Pastes the clipboard on top, offset +60 more per paste (photos whose asset was removed are skipped). */
  paste(): string[] {
    const assetIds = new Set(project.assets.map((a) => a.id));
    const src = clipboard.filter((it) => it.kind !== 'photo' || (it.assetId !== undefined && assetIds.has(it.assetId)));
    if (!src.length) return [];
    pasteCount++;
    const ids: string[] = [];
    commit((p) => {
      for (const it of src) { const c = cloneWithOffset(it, STEP * pasteCount); ids.push(c.id); p.items.push(c); }
    }, undefined, selectOnly(ids));
    return ids;
  },

  reorder(ids: string[], op: ZOp): void {
    const set = new Set(ids);
    const items = project.items;
    let order: Item[];
    if (op === 'front') order = [...items.filter((it) => !set.has(it.id)), ...items.filter((it) => set.has(it.id))];
    else if (op === 'back') order = [...items.filter((it) => set.has(it.id)), ...items.filter((it) => !set.has(it.id))];
    else {
      order = [...items];
      if (op === 'forward') {
        for (let i = order.length - 2; i >= 0; i--)
          if (set.has(order[i].id) && !set.has(order[i + 1].id)) [order[i], order[i + 1]] = [order[i + 1], order[i]];
      } else {
        for (let i = 1; i < order.length; i++)
          if (set.has(order[i].id) && !set.has(order[i - 1].id)) [order[i], order[i - 1]] = [order[i - 1], order[i]];
      }
    }
    const newIds = order.map((it) => it.id);
    if (newIds.every((id, i) => id === items[i].id)) return;
    commit((p) => {
      const byId = new Map(p.items.map((it) => [it.id, it]));
      p.items = newIds.map((id) => byId.get(id)!);
    });
  },

  align(ids: string[], op: AlignOp): void {
    const targets = inZOrder(project, ids, isFree);
    if (!targets.length) return;
    if (targets.length === 1 && !project.canvas.frame) return;   // single item aligns to the frame only
    const ref = targets.length === 1 ? project.canvas.frame! : unionBounds(targets);
    const moves = new Map<string, { dx: number; dy: number }>();
    for (const it of targets) {
      const b = rotatedBounds(it.frame);
      let dx = 0, dy = 0;
      if (op === 'left') dx = ref.x - b.x;
      else if (op === 'right') dx = ref.x + ref.w - (b.x + b.w);
      else if (op === 'hcenter') dx = ref.x + ref.w / 2 - (b.x + b.w / 2);
      else if (op === 'top') dy = ref.y - b.y;
      else if (op === 'bottom') dy = ref.y + ref.h - (b.y + b.h);
      else dy = ref.y + ref.h / 2 - (b.y + b.h / 2);
      if (dx || dy) moves.set(it.id, { dx, dy });
    }
    if (!moves.size) return;
    commit((p) => {
      for (const it of p.items) {
        const m = moves.get(it.id);
        if (m) it.frame = { ...it.frame, x: it.frame.x + m.dx, y: it.frame.y + m.dy };
      }
    });
  },

  distribute(ids: string[], axis: 'h' | 'v'): void {
    const targets = inZOrder(project, ids, isFree);
    if (targets.length < 3) return;
    const h = axis === 'h';
    const entries = targets.map((it) => {
      const b = rotatedBounds(it.frame);
      return { id: it.id, start: h ? b.x : b.y, size: h ? b.w : b.h };
    }).sort((a, b) => (a.start + a.size / 2) - (b.start + b.size / 2));
    const first = entries[0], last = entries[entries.length - 1];
    const span = last.start + last.size - first.start;
    const gap = (span - entries.reduce((s, e) => s + e.size, 0)) / (entries.length - 1);
    const delta = new Map<string, number>();
    let pos = first.start;
    for (const e of entries) { delta.set(e.id, pos - e.start); pos += e.size + gap; }
    if ([...delta.values()].every((d) => Math.abs(d) < 1e-9)) return;
    commit((p) => {
      for (const it of p.items) {
        const d = delta.get(it.id);
        if (d) it.frame = h ? { ...it.frame, x: it.frame.x + d } : { ...it.frame, y: it.frame.y + d };
      }
    });
  },

  /** Item frame = canvas frame (rotation 0), sent to back. No-op without a frame. */
  fillFrame(id: string): void {
    const f = project.canvas.frame;
    if (!getItem(id) || !f) return;
    commit((p) => {
      const i = p.items.findIndex((x) => x.id === id);
      const [it] = p.items.splice(i, 1);
      it.frame = { x: f.x, y: f.y, w: f.w, h: f.h, rotation: 0 };
      p.items.unshift(it);
    });
  },

  arrange(ids: string[] | null): void {
    const isTarget = (it: Item) => it.kind === 'photo' && isFree(it);
    const chosen = (ids === null ? project.items.filter(isTarget) : inZOrder(project, ids, isTarget)).map((it) => it.id);
    if (!chosen.length) return;
    let left = 0;
    commit((p) => { left = arrangeInto(p, inZOrder(p, chosen)); }, undefined, () => ({
      message: left === 0 ? null : left === 1
        ? "1 photo didn't fit this grid — it was left where it was"
        : `${left} photos didn't fit this grid — they were left where they were`,
    }));
  },

  setCanvas(patch: Partial<Project['canvas']>, coalesce?: Coalesce): void {
    commit((p) => {
      p.canvas = { ...p.canvas, ...patch };
      if (p.canvas.frame) p.canvas.frame = clampCanvasFrame(p.canvas.frame);
    }, coalesceKey('setCanvas', [], Object.keys(patch), coalesce));
  },

  /** Set (or remove with null) the optional export frame. Clamps w,h >= 20. Undoable. */
  setFrame(frame: CanvasFrame | null, coalesce?: Coalesce): void {
    const next = frame ? clampCanvasFrame(frame) : null;
    const cur = project.canvas.frame;
    if (next === cur || (next && cur && next.x === cur.x && next.y === cur.y && next.w === cur.w && next.h === cur.h)) return;
    commit((p) => { p.canvas.frame = next; }, coalesceKey('setFrame', [], ['frame'], coalesce));
  },

  /** Frame = visible content bounds + padding. No-op without content. */
  frameToContent(): void {
    const r = contentRegion(project);
    if (!r) return;
    actions.setFrame(r);
  },

  /** Frame w/h = ratio keeping the centre and the area (starting from content+padding, or 3000×2250 at 0,0). */
  setFrameAspect(ratio: number): void {
    if (!(Number.isFinite(ratio) && ratio > 0)) return;
    const start = project.canvas.frame ?? contentRegion(project) ?? EMPTY_RECT;
    const area = start.w * start.h;
    const w = Math.sqrt(area * ratio), h = Math.sqrt(area / ratio);
    const cx = start.x + start.w / 2, cy = start.y + start.h / 2;
    actions.setFrame({ x: cx - w / 2, y: cy - h / 2, w, h });
  },

  setArrange(patch: Partial<Project['arrange']>): void {
    project = { ...project, arrange: { ...project.arrange, ...patch } };
    emit();
  },

  setExport(patch: Partial<Project['export']>): void {
    project = { ...project, export: { ...project.export, ...patch } };
    emit();
  },

  // ---------------------------------------------------------------- ui (not undoable)
  select(ids: string[]): void {
    const exist = new Set(project.items.map((it) => it.id));
    const selection = [...new Set(ids)].filter((id) => exist.has(id));
    ui = {
      ...ui, selection,
      cropItem: ui.cropItem && selection.includes(ui.cropItem) ? ui.cropItem : null,
      editingText: ui.editingText && selection.includes(ui.editingText) ? ui.editingText : null,
    };
    emit();
  },

  toggleSelect(id: string): void {
    if (!getItem(id)) return;
    actions.select(ui.selection.includes(id) ? ui.selection.filter((x) => x !== id) : [...ui.selection, id]);
  },

  selectAll(): void {
    actions.select(project.items.filter(isFree).map((it) => it.id));
  },

  /** Enter (photo id) / leave (null) crop mode; entering also selects the photo. */
  setCropItem(id: string | null): void {
    if (id !== null && getItem(id)?.kind !== 'photo') return;
    ui = { ...ui, cropItem: id, editingText: null, selection: id === null || ui.selection.includes(id) ? ui.selection : [id] };
    emit();
  },

  setEditingText(id: string | null): void {
    if (id !== null && getItem(id)?.kind !== 'text') return;
    ui = { ...ui, editingText: id, cropItem: null, selection: id === null || ui.selection.includes(id) ? ui.selection : [id] };
    emit();
  },

  /** Enter/leave frame editing (UI-only). Entering clears selection, crop and text edit. */
  setEditingFrame(on: boolean): void {
    if (on === ui.editingFrame && (!on || (!ui.selection.length && !ui.cropItem && !ui.editingText))) return;
    ui = on ? { ...ui, editingFrame: true, selection: [], cropItem: null, editingText: null } : { ...ui, editingFrame: false };
    emit();
  },

  clearMessage(): void {
    if (ui.message === null) return;
    ui = { ...ui, message: null };
    emit();
  },

  // ---------------------------------------------------------------- file
  newProject(): void {
    resetState(defaultProject(), null);
    emit();
  },

  /** normalizeProject + migration: photo items without a usable frame get auto-arranged. Clears history. */
  loadProject(raw: unknown, path: string): void {
    const src = (raw && typeof raw === 'object' ? structuredClone(raw) : {}) as Parameters<typeof normalizeProject>[0];
    const p = normalizeProject(src);
    // keep only known arrange keys / valid values (v1 files carried `mode` and other templates)
    const d = defaultProject();
    const a = p.arrange;
    p.arrange = {
      template: TEMPLATES.includes(a.template) ? a.template : d.arrange.template,
      gap: Number.isFinite(a.gap) ? a.gap : d.arrange.gap,
      margin: Number.isFinite(a.margin) ? a.margin : d.arrange.margin,
      fit: a.fit === 'pad' ? 'pad' : 'fill',
      resizeFrame: typeof a.resizeFrame === 'boolean' ? a.resizeFrame : d.arrange.resizeFrame,
    };
    const f = p.canvas.frame;
    p.canvas.frame = f && typeof f === 'object' && [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0
      ? { x: f.x, y: f.y, w: f.w, h: f.h } : null;
    if (!(Number.isFinite(p.canvas.padding) && p.canvas.padding >= 0)) p.canvas.padding = d.canvas.padding;
    if (p.canvas.background !== null && typeof p.canvas.background !== 'string') p.canvas.background = d.canvas.background;
    const unframed = p.items.filter((it) => it.kind === 'photo' && !(it.frame.w > 0 && it.frame.h > 0));
    arrangeInto(p, unframed, 'auto-rows');
    for (const it of p.items) {
      if (it.frame.w > 0 && it.frame.h > 0) continue;
      if (it.kind === 'text') it.frame = centredFrame(p, 1200, 200);
      if (it.kind === 'shape') it.frame = centredFrame(p, 800, 600);
    }
    resetState(p, path);
    emit();
  },

  markSaved(path: string): void {
    ui = { ...ui, projectPath: path, dirty: false };
    emit();
  },
};

function resetState(p: Project, path: string | null): void {
  project = p;
  ui = freshUI(path);
  undoStack = [];
  redoStack = [];
  lastEdit = null;
  nextAssetId = Math.max(nextAssetId, 1 + Math.max(0, ...p.assets.map((a) => idNum(a.id, 'a'))));
  nextItemId = Math.max(nextItemId, 1 + Math.max(0, ...p.items.map((it) => idNum(it.id, 'i'))));
}

/** Test helper: reset everything including id counters, clipboard, listeners and clock. */
export function __resetForTests(): void {
  nextAssetId = 1;
  nextItemId = 1;
  clipboard = [];
  pasteCount = 0;
  resetState(defaultProject(), null);
  listeners.clear();
  now = () => Date.now();
}
