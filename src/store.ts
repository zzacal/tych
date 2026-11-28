// Application state, actions and undo/redo (v4: infinite workspace, optional frame, live layout groups).
// Module-level singleton, no DOM.
//
// v4 notes (decisions the contract left to the store):
// - Geometry actions (setFrames, updateItem.frame, align, distribute, fillFrame, arrange, straighten,
//   sizeFrameToPhoto, setGroup/moveGutter frame writes) skip locked/hidden items (isFree/canMove).
// - Group invariants are enforced after every undoable commit: a member whose frame changed through any action other
//   than arrange/setGroup/moveGutter is detached (groupId = null); dangling ids are dropped; groups with < 2 members
//   are dissolved (remaining member's groupId cleared). So remove()/removeAsset() clean groups too.
// - arrange(ids, { template?, order? }) → group id (null when < 2 photos were placed). If the chosen photos are
//   exactly the members of an existing group, that group is re-used (same id, same region origin/width). Settings:
//   project.arrange (+ opts.template) — except a re-used group with `order` given and no `template`, which keeps the
//   group's own template/gap/margin/fit (Inspector "order" buttons). The group's radius = re-used group's radius, else
//   the first member's style.radius (arrange itself never rewrites style.radius; setGroup({radius}) does).
//   Order: 'current' = re-used group's order, else z-order; 'name' = asset name (numeric collation), ascending;
//   'date' = asset.takenAt (dated first, then by name), ascending; 'shuffle' = random permutation (differs from the
//   current order when possible). 'name'/'date' always sort ascending — no reverse-on-repeat.
// - setGroup re-runs the layout over the members in group order; members a grid template cannot hold keep their
//   frames AND stay members. A group whose region matches the frame's x/y/w is laid out into the frame (resizeFrame
//   honoured), otherwise at region x/y with region w and natural height.
// - moveGutter(groupId, edge: { axis: 'x' | 'y'; at: number; ids?: string[] }, delta, opts = { onlyNeighbours:
//   false }, coalesce?) → applied delta (number). axis 'x' = a vertical gutter line x = at (centre of the gap) moved
//   horizontally; 'y' = horizontal gutter line y = at moved vertically. Members (not hidden) whose right/bottom edge
//   ≈ at − gap/2 (±0.5) grow by delta, members whose left/top edge ≈ at + gap/2 move by delta and shrink by delta
//   (gap constant). onlyNeighbours + edge.ids (the two members either side, any order) limits the move to those.
//   delta is clamped so affected members keep >= 40 on that axis; photos stay 'cover' (crop covers by definition).
//   The caller should add the returned delta to `at` for the next incremental call of the same drag. Coalesce key
//   (true) ignores `at` so a drag is one undo step.
// - straighten does NOT create groups (a group re-run needs a template); it detaches members.
//   null ids = every visible, unlocked item (any kind).
// - duplicate() records a +60,+60 / 0° delta; recordDuplicateDelta(from, to) records to[0] − from[0] (centre offset
//   and rotation). duplicateRepeat() duplicates the current selection (or the last copies when nothing is selected)
//   with that delta, copies directly above their originals, and selects them. Falls back to +60,+60.
// - frameSelection(ids): ids = [] while editingFrame → removes the frame and leaves frame editing (toggle off).
// - Integer geometry: every stored item frame has integer x/y/w/h and rotation rounded to 0.1°; canvas.frame,
//   group regions, arrange/group gap & margin are integers. Layout actions round EDGES (see arrange.ts) so gaps stay
//   exact; setFrames/updateItem/setFrame/setCanvas/loadProject round their input, and commit() rounds any item frame
//   that is still fractional (defensive). Content-fitting frames (frameToContent/frameSelection/fitFrameAxis) use
//   floor(left/top) and ceil(right/bottom) of the (possibly fractional, rotated) bounds so content is never clipped.
//   distribute: integer gaps; when the free space does not divide evenly the remainder goes to the FIRST gaps
//   (left→right / top→bottom), each 1 unit larger. moveGutter rounds the delta to whole units (a sub-unit delta → 0).
import {
  arrangeFrames, defaultPhotoFrame, gutterMove, intFrame, ri, roundRotation,
} from './arrange';
import {
  ARRANGE_WIDTH, contentBounds, defaultAdjust, defaultCrop, defaultProject, defaultStyle, defaultText, normalizeProject,
  rotatedBounds,
} from './model';
import type {
  AlignOp, Asset, CanvasFrame, FitMode, FrameRect, Item, ItemPatch, LayoutGroup, Project, Sheet, Template, ZOp,
} from './model';
import { getStationery, stationeryItemKinds } from './stationery';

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

export type ArrangeOrder = 'current' | 'name' | 'date' | 'shuffle';
export interface ArrangeActionOpts { template?: Template; order?: ArrangeOrder }
export type GroupPatch = Partial<Pick<LayoutGroup, 'template' | 'gap' | 'margin' | 'radius' | 'fit'>>;
export interface GutterEdge { axis: 'x' | 'y'; at: number; ids?: string[] }

const UNDO_CAP = 200;
/** Consecutive coalescible edits with the same key within this (sliding) window merge into one undo entry. */
const COALESCE_MS = 800;
const MIN_SIZE = 20;
const STEP = 60;

const freshUI = (path: string | null = null): UIState =>
  ({ selection: [], cropItem: null, editingText: null, projectPath: path, dirty: false, message: null, editingFrame: false });

let project: Project = defaultProject();
let ui: UIState = freshUI();
let undoStack: Project[] = [];
let redoStack: Project[] = [];
let lastEdit: { key: string; t: number } | null = null;
let nextAssetId = 1;
let nextItemId = 1;
let nextGroupId = 1;
let nextSheetId = 1;
let clipboard: Item[] = [];
let pasteCount = 0;
/** Last duplicate delta (centre offset + rotation) and the copies it produced. Not undoable. */
let lastDup: { ids: string[]; dx: number; dy: number; drot: number } | null = null;
const listeners = new Set<() => void>();

let now: () => number = () => Date.now();
/** Test hook: inject a clock (pass undefined to restore Date.now). */
export function __setNow(fn?: () => number): void { now = fn ?? (() => Date.now()); }
let rand: () => number = Math.random;
/** Test hook: inject the random source used by shuffle (pass undefined to restore Math.random). */
export function __setRandom(fn?: () => number): void { rand = fn ?? Math.random; }

export function getProject(): Readonly<Project> { return project; }
export function getUI(): Readonly<UIState> { return ui; }
export function getItem(id: string): Readonly<Item> | undefined { return project.items.find((it) => it.id === id); }
export function getAsset(id: string): Readonly<Asset> | undefined { return project.assets.find((a) => a.id === id); }
export function getGroup(id: string): Readonly<LayoutGroup> | undefined { return project.groups.find((g) => g.id === id); }
export function getSheet(id: string): Readonly<Sheet> | undefined { return project.sheets.find((s) => s.id === id); }
/** The current stationery's options, validated by its plugin (null = none / plugin not in this build). */
export function getStationeryOptions(): Readonly<Record<string, unknown>> | null {
  const st = project.stationery;
  const def = st ? getStationery(st.kind) : undefined;
  return st && def ? (def.normalize(st.options) as Record<string, unknown>) : null;
}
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

const sameFrame = (a: FrameRect, b: FrameRect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.rotation === b.rotation;

/** Group members whose frame changed (vs `before`) are detached. */
function detachChanged(before: Project, next: Project): void {
  const old = new Map(before.items.map((it) => [it.id, it]));
  for (const it of next.items) {
    if (it.groupId === null) continue;
    const b = old.get(it.id);
    if (!b || !sameFrame(b.frame, it.frame)) it.groupId = null;
  }
}

/** Enforce group invariants: members exist and point back, no dangling groupIds, groups have >= 2 members. */
function cleanGroups(p: Project): void {
  const byId = new Map(p.items.map((it) => [it.id, it]));
  const keep = new Map<string, LayoutGroup>();
  for (const g of p.groups) {
    if (keep.has(g.id)) continue;
    g.itemIds = [...new Set(g.itemIds)].filter((id) => byId.get(id)?.groupId === g.id);
    if (g.itemIds.length >= 2) keep.set(g.id, g);
    else for (const id of g.itemIds) byId.get(id)!.groupId = null;
  }
  p.groups = [...keep.values()];
  for (const it of p.items) {
    if (it.groupId !== null && !keep.get(it.groupId)?.itemIds.includes(it.id)) it.groupId = null;
  }
}

/**
 * Run an undoable mutation on a fresh clone of the project. Return `false` from `mutate` to abort (no-op).
 * With `coalesceKey`, a call following another with the same key within COALESCE_MS (sliding; no other undoable
 * change / undo / redo in between) amends the previous undo entry. `uiPatch` (evaluated after `mutate`) updates the UI.
 * Unless `layout` (arrange / setGroup / moveGutter), group members whose frame changed are detached.
 */
function commit(mutate: (p: Project) => boolean | void, coalesceKey?: string, uiPatch?: () => Partial<UIState>, layout = false): boolean {
  const before = project;
  const next = structuredClone(project) as Project;
  if (mutate(next) === false) return false;
  roundGeometry(next);
  if (!layout) detachChanged(before, next);
  cleanGroups(next);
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

/** Space left between existing work and stationery sheets placed beside it (doc units). */
const STATIONERY_GAP = 240;
/**
 * Where a stationery build (made at 0,0) goes. Existing sheets: their top-left, so a rebuild does not jump.
 * Otherwise (0,0), unless that would cover the user's items or own sheet (canvas.frame) — then right of them, tops aligned.
 */
function stationeryOrigin(p: Project, kept: Item[], built: Sheet[]): { x: number; y: number } {
  if (p.sheets.length) return { x: Math.min(...p.sheets.map((s) => s.x)), y: Math.min(...p.sheets.map((s) => s.y)) };
  if (!built.length) return { x: 0, y: 0 };
  const boxes: CanvasFrame[] = kept.filter((it) => it.frame.w > 0 && it.frame.h > 0).map((it) => rotatedBounds(it.frame));
  if (p.canvas.frame) boxes.push(p.canvas.frame);
  if (!boxes.length) return { x: 0, y: 0 };
  const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const sx0 = Math.min(...built.map((s) => s.x)), sy0 = Math.min(...built.map((s) => s.y));
  const sx1 = Math.max(...built.map((s) => s.x + s.w)), sy1 = Math.max(...built.map((s) => s.y + s.h));
  if (x1 <= sx0 || x0 >= sx1 || y1 <= sy0 || y0 >= sy1) return { x: 0, y: 0 };
  return { x: ri(x1 + STATIONERY_GAP - sx0), y: ri(y0 - sy0) };
}

const isIntFrame = (f: FrameRect) =>
  Number.isInteger(f.x) && Number.isInteger(f.y) && Number.isInteger(f.w) && Number.isInteger(f.h) && f.rotation === roundRotation(f.rotation);
/** Integer geometry invariant (defensive): round every item frame / the canvas frame that is still fractional. */
function roundGeometry(p: Project): void {
  for (const it of p.items) if (!isIntFrame(it.frame)) it.frame = intFrame(it.frame);
  const f = p.canvas.frame;
  if (f && ![f.x, f.y, f.w, f.h].every(Number.isInteger)) p.canvas.frame = intRect(f);
  for (let i = 0; i < p.sheets.length; i++) {
    const s = p.sheets[i];
    if (![s.x, s.y, s.w, s.h].every(Number.isInteger)) p.sheets[i] = { ...s, ...intRect(s) };
  }
}
const intRect = (f: CanvasFrame): CanvasFrame => ({ x: ri(f.x), y: ri(f.y), w: ri(f.w), h: ri(f.h) });
/** Integer rect enclosing fractional edges (floor left/top, ceil right/bottom, 1e-6 tolerance). */
function enclosing(x0: number, y0: number, x1: number, y1: number): CanvasFrame {
  const fl = (v: number) => Math.floor(v + 1e-6) + 0, ce = (v: number) => Math.ceil(v - 1e-6) + 0;
  const x = fl(x0), y = fl(y0);
  return { x, y, w: ce(x1) - x, h: ce(y1) - y };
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
const newGroupId = () => `g${nextGroupId++}`;
const newSheetId = () => `s${nextSheetId++}`;

/** Rect used when there is neither a frame nor content (first view / setFrameAspect on an empty collage). */
const EMPTY_RECT: CanvasFrame = { x: 0, y: 0, w: ARRANGE_WIDTH, h: 2250 };
/** Fallback centre for new items when the shell passes no `at`: frame centre, else the centre of EMPTY_RECT. */
const defaultCenter = (p: Project) => {
  const r = p.canvas.frame ?? EMPTY_RECT;
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
};
/** Padding around `items` for frame fitting: 0 when the content is a single photo, else canvas.padding. */
const fitPadding = (p: Project, items: Item[]) => (items.length === 1 && items[0].kind === 'photo' ? 0 : p.canvas.padding);
/** Visible content bounds + padding (with single0: a single photo → 0), or null without content. */
function contentRegion(p: Project, single0 = false): CanvasFrame | null {
  const b = contentBounds(p.items);
  if (!b) return null;
  const pad = ri(single0 ? fitPadding(p, p.items.filter((it) => !it.hidden && it.frame.w > 0 && it.frame.h > 0)) : p.canvas.padding);
  return enclosing(b.x - pad, b.y - pad, b.x + b.w + pad, b.y + b.h + pad);
}
/** Integer x/y/w/h, w/h >= MIN_SIZE. */
const clampCanvasFrame = (f: CanvasFrame): CanvasFrame =>
  ({ x: ri(f.x), y: ri(f.y), w: Math.max(MIN_SIZE, ri(f.w)), h: Math.max(MIN_SIZE, ri(f.h)) });
const assetAspect = (p: Project, assetId: string | undefined) => {
  const a = p.assets.find((x) => x.id === assetId);
  return a && a.width > 0 && a.height > 0 ? a.width / a.height : 4 / 3;
};
const isFree = (it: Item) => !it.locked && !it.hidden;
/** Eligible for geometry actions: visible and unlocked. */
const canMove = isFree;
/** Integer x/y/w/h (rotation to 0.1°), w/h >= MIN_SIZE. */
const clampFrame = (f: FrameRect): FrameRect => { const r = intFrame(f); return { ...r, w: Math.max(MIN_SIZE, r.w), h: Math.max(MIN_SIZE, r.h) }; };
const selectOnly = (ids: string[]) => (): Partial<UIState> => ({ selection: [...ids], cropItem: null, editingText: null });
const findItem = (p: Project, id: string) => p.items.find((x) => x.id === id);

function photoItem(assetId: string, frame: FrameRect): Item {
  return {
    id: newItemId(), kind: 'photo', frame, style: defaultStyle(), locked: false, groupId: null, hidden: false,
    assetId, crop: defaultCrop(), fit: 'cover', adjust: defaultAdjust(),
  };
}
function centredFrame(p: Project, w: number, h: number, at?: { x: number; y: number }): FrameRect {
  const { x: cx, y: cy } = at ?? defaultCenter(p);
  return intFrame({ x: cx - w / 2, y: cy - h / 2, w, h, rotation: 0 });
}

/** Items with the given ids in current z-order (bottom → top), filtered. */
function inZOrder(p: Project, ids: string[], pred: (it: Item) => boolean = () => true): Item[] {
  const set = new Set(ids);
  return p.items.filter((it) => set.has(it.id) && pred(it));
}
/** Items with the given ids in the given order (deduped), filtered. */
function inIdOrder(p: Project, ids: string[], pred: (it: Item) => boolean = () => true): Item[] {
  return [...new Set(ids)].map((id) => findItem(p, id)).filter((it): it is Item => !!it && pred(it));
}
/** ids | null → targets in z-order; null = every item passing `pred` and `nullPred`. */
function targetsOf(p: Project, ids: string[] | null, pred: (it: Item) => boolean, nullPred: (it: Item) => boolean = () => true): Item[] {
  return ids === null ? p.items.filter((it) => pred(it) && nullPred(it)) : inZOrder(p, ids, pred);
}
const isPhoto = (it: Item) => it.kind === 'photo';

function unionBounds(items: Item[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) {
    const b = rotatedBounds(it.frame);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

interface LayoutSettings { template: Template; gap: number; margin: number; fit: FitMode }
/** Lay out into the canvas frame, or freestanding at x/y with width w (natural height). */
type LayoutTarget = { frame: true } | { frame: false; x: number; y: number; w: number };

/**
 * Lay out `items` (mutable, inside `p`) in order. Returns #placed (the first
 * `placed` items got frames) and the region used. Into the frame: resizeFrame → the frame height follows.
 */
function layoutInto(p: Project, items: Item[], s: LayoutSettings, target: LayoutTarget): { placed: number; region: LayoutGroup['region'] } {
  const aspects = items.map((it) => assetAspect(p, it.assetId));
  const f = p.canvas.frame;
  const opts = { template: s.template, gap: ri(s.gap), margin: ri(s.margin), fit: s.fit };
  const write = (frames: FrameRect[], placed: number) => {
    for (let i = 0; i < placed; i++) items[i].frame = intFrame(frames[i]);
  };
  if (target.frame && f) {
    const resizeFrame = p.arrange.resizeFrame;
    const fi = clampCanvasFrame(f);
    const res = arrangeFrames(aspects, { x: fi.x, y: fi.y, width: fi.w, height: fi.h }, { ...opts, resizeFrame });
    write(res.frames, res.placed);
    p.canvas.frame = clampCanvasFrame({ ...fi, h: resizeFrame ? res.height : fi.h });
    const nf = p.canvas.frame!;
    return { placed: res.placed, region: { x: nf.x, y: nf.y, w: nf.w, h: nf.h } };
  }
  const t = target.frame ? { x: 0, y: 0, w: ARRANGE_WIDTH } : { x: ri(target.x), y: ri(target.y), w: ri(target.w) };
  const res = arrangeFrames(aspects, { x: t.x, y: t.y, width: t.w, height: EMPTY_RECT.h }, { ...opts, resizeFrame: true });
  write(res.frames, res.placed);
  return { placed: res.placed, region: { x: t.x, y: t.y, w: t.w, h: res.height } };
}

/**
 * Arrange `items` with the project's settings (optionally another template). Returns #not placed.
 * With a frame: arranged into it (resizeFrame → frame height follows, x/y/w kept).
 * Without: width ARRANGE_WIDTH at `origin` (default: top-left of the items' current content bounds, else 0,0),
 * natural height; never creates a frame.
 */
function arrangeInto(p: Project, items: Item[], template: Template = p.arrange.template, origin?: { x: number; y: number }): number {
  if (!items.length) return 0;
  const { gap, margin, fit } = p.arrange;
  const o = origin ?? contentBounds(items) ?? { x: 0, y: 0 };
  const target: LayoutTarget = p.canvas.frame ? { frame: true } : { frame: false, x: o.x, y: o.y, w: ARRANGE_WIDTH };
  return items.length - layoutInto(p, items, { template, gap, margin, fit }, target).placed;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
function groupTarget(p: Project, g: LayoutGroup): LayoutTarget {
  const f = p.canvas.frame;
  if (f && near(f.x, g.region.x) && near(f.y, g.region.y) && near(f.w, g.region.w)) return { frame: true };
  return { frame: false, x: g.region.x, y: g.region.y, w: g.region.w };
}

const notFitMessage = (left: number) => (left <= 0 ? null : left === 1
  ? "1 photo didn't fit this grid — it was left where it was"
  : `${left} photos didn't fit this grid — they were left where they were`);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function assetName(p: Project, it: Item): string { return p.assets.find((a) => a.id === it.assetId)?.name ?? ''; }
function byName(p: Project) {
  return (a: Item, b: Item) => collator.compare(assetName(p, a), assetName(p, b)) || collator.compare(a.id, b.id);
}
function takenAt(p: Project, it: Item): number {
  const s = p.assets.find((a) => a.id === it.assetId)?.takenAt;
  return s ? Date.parse(s) : NaN;
}
function byDate(p: Project) {
  const name = byName(p);
  return (a: Item, b: Item) => {
    const ta = takenAt(p, a), tb = takenAt(p, b);
    const da = Number.isFinite(ta), db = Number.isFinite(tb);
    if (da && db && ta !== tb) return ta - tb;
    if (da !== db) return da ? -1 : 1;
    return name(a, b);
  };
}
/** Random permutation (Fisher–Yates with `rand`), retried so it differs from the input when possible. */
function shuffled<T>(xs: T[]): T[] {
  let out = [...xs];
  for (let attempt = 0; attempt < 10; attempt++) {
    out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    if (xs.length < 2 || out.some((x, i) => x !== xs[i])) break;
  }
  return out;
}

function deepPatch(it: Item, patch: ItemPatch): void {
  if (patch.frame) it.frame = clampFrame({ ...it.frame, ...patch.frame });
  if (patch.style) {
    const { shadow, ...rest } = patch.style;
    it.style = { ...it.style, ...rest, shadow: { ...it.style.shadow, ...(shadow ?? {}) } };
  }
  if (patch.crop && it.crop) it.crop = { ...it.crop, ...patch.crop };
  if (patch.adjust && it.adjust) it.adjust = { ...it.adjust, ...patch.adjust };
  if (patch.text && it.text) it.text = { ...it.text, ...patch.text };
  if (patch.calendar && it.calendar) it.calendar = { ...it.calendar, ...patch.calendar };
  if (patch.fit !== undefined && it.kind === 'photo') it.fit = patch.fit;
  if (patch.locked !== undefined) it.locked = patch.locked;
  if (patch.hidden !== undefined) it.hidden = patch.hidden;
}

/** Copy with a fresh id, offset (dx, dy) and rotation delta; never a group member. */
function cloneWith(src: Item, dx: number, dy: number, drot = 0): Item {
  const c = structuredClone(src) as Item;
  c.id = newItemId();
  c.groupId = null;
  c.frame = intFrame({ ...c.frame, x: c.frame.x + dx, y: c.frame.y + dy, rotation: c.frame.rotation + drot });
  return c;
}

/** Inserts a copy of each `ids` item directly above its original; returns the copy ids (in z-order). */
function duplicateWith(ids: string[], dx: number, dy: number, drot: number): string[] {
  const set = new Set(ids);
  if (!project.items.some((it) => set.has(it.id))) return [];
  const copies: string[] = [];
  commit((p) => {
    const out: Item[] = [];
    for (const it of p.items) {
      out.push(it);
      if (set.has(it.id)) { const c = cloneWith(it, dx, dy, drot); copies.push(c.id); out.push(c); }
    }
    p.items = out;
  }, undefined, selectOnly(copies));
  return copies;
}

/** Apply new frames (by id) to movable items in one undoable step; no-op when nothing changes. */
function applyFrames(raw: Map<string, FrameRect>, coalesce?: string): void {
  const frames = new Map([...raw].map(([id, f]) => [id, intFrame(f)] as const));
  const changed = [...frames].filter(([id, f]) => { const it = getItem(id); return !!it && canMove(it as Item) && !sameFrame(it.frame, f); });
  if (!changed.length) return;
  commit((p) => { for (const [id, f] of changed) findItem(p, id)!.frame = { ...f }; }, coalesce);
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
      // A stationery project (sheets) never auto-arranges: the user places photos on the sheets themselves.
      const hadPhotos = p.items.some((it) => it.kind === 'photo') || p.sheets.length > 0;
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
      const t = findItem(p, itemId)!;
      t.assetId = assetId;
      t.crop = defaultCrop();
    });
  },

  /** Swap assetId + adjust between two photo items; frames/styles/fit stay; both crops reset to centred (zoom 1). */
  swapPhotos(aId: string, bId: string): void {
    const a = getItem(aId), b = getItem(bId);
    if (!a || !b || aId === bId || a.kind !== 'photo' || b.kind !== 'photo') return;
    commit((p) => {
      const x = findItem(p, aId)!, y = findItem(p, bId)!;
      [x.assetId, y.assetId] = [y.assetId, x.assetId];
      [x.adjust, y.adjust] = [y.adjust, x.adjust];
      x.crop = defaultCrop();
      y.crop = defaultCrop();
    });
  },

  /** Keep the centre and the frame's long side, set the aspect to the photo's; crop reset. */
  sizeFrameToPhoto(id: string): void {
    const it = getItem(id);
    if (!it || it.kind !== 'photo') return;
    commit((p) => {
      const t = findItem(p, id)!;
      const a = assetAspect(p, t.assetId), f = t.frame, L = Math.max(f.w, f.h);
      const w = a >= 1 ? L : ri(L * a), h = a >= 1 ? ri(L / a) : L;
      t.frame = clampFrame({ ...f, x: ri(f.x + f.w / 2 - w / 2), y: ri(f.y + f.h / 2 - h / 2), w, h });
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
      p.items.push({
        id, kind: 'text', frame: centredFrame(p, 1200, 200, at), style: defaultStyle(), locked: false, groupId: null,
        hidden: false, text: defaultText(),
      });
    }, undefined, () => ({ selection: [id], editingText: id, cropItem: null }));
    return id;
  },

  // ---------------------------------------------------------------- editing
  /** Deep patch. */
  updateItem(id: string, patch: ItemPatch, coalesce?: Coalesce): void {
    if (!getItem(id)) return;
    commit((p) => { deepPatch(findItem(p, id)!, patch); }, coalesceKey('updateItem', [id], keyPaths(patch), coalesce));
  },

  /** Clamps w/h >= 20. */
  setFrames(updates: { id: string; frame: Partial<FrameRect> }[], coalesce?: Coalesce): void {
    const valid = updates.filter((u) => !!getItem(u.id));
    if (!valid.length) return;
    const paths = valid.flatMap((u) => Object.keys(u.frame).map((k) => `frame.${k}`));
    commit((p) => {
      for (const u of valid) {
        const it = findItem(p, u.id)!;
        it.frame = clampFrame({ ...it.frame, ...u.frame });
      }
    }, coalesceKey('setFrames', valid.map((u) => u.id), paths, coalesce));
  },

  remove(ids: string[]): void {
    const set = new Set(ids);
    if (!project.items.some((it) => set.has(it.id))) return;
    commit((p) => { p.items = p.items.filter((it) => !set.has(it.id)); });
  },

  /** Copies directly above their originals, +60,+60; selects the copies; remembers the delta for duplicateRepeat. */
  duplicate(ids: string[]): string[] {
    const copies = duplicateWith(ids, STEP, STEP, 0);
    if (copies.length) lastDup = { ids: copies, dx: STEP, dy: STEP, drot: 0 };
    return copies;
  },

  /** Canvas calls this after an Alt-drag duplicate: delta = to[0] − from[0] (centre offset, rotation). */
  recordDuplicateDelta(fromIds: string[], toIds: string[]): void {
    const a = fromIds.length ? getItem(fromIds[0]) : undefined, b = toIds.length ? getItem(toIds[0]) : undefined;
    if (!a || !b) return;
    const ca = { x: a.frame.x + a.frame.w / 2, y: a.frame.y + a.frame.h / 2 };
    const cb = { x: b.frame.x + b.frame.w / 2, y: b.frame.y + b.frame.h / 2 };
    lastDup = { ids: toIds.filter((id) => getItem(id)), dx: ri(cb.x - ca.x), dy: ri(cb.y - ca.y), drot: roundRotation(b.frame.rotation - a.frame.rotation) };
  },

  /** Ctrl+D: duplicate the selection (or the last copies) with the remembered offset + rotation delta. */
  duplicateRepeat(): string[] {
    const d = lastDup ?? { ids: [], dx: STEP, dy: STEP, drot: 0 };
    const src = ui.selection.length ? ui.selection : d.ids;
    const copies = duplicateWith(src, d.dx, d.dy, d.drot);
    if (copies.length) lastDup = { ids: copies, dx: d.dx, dy: d.dy, drot: d.drot };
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
      for (const it of src) { const c = cloneWith(it, STEP * pasteCount, STEP * pasteCount); ids.push(c.id); p.items.push(c); }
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
    const targets = inZOrder(project, ids, canMove);
    if (!targets.length) return;
    if (targets.length === 1 && !project.canvas.frame) return;   // single item aligns to the frame only
    const ref = targets.length === 1 ? project.canvas.frame! : unionBounds(targets);
    const frames = new Map<string, FrameRect>();
    for (const it of targets) {
      const b = rotatedBounds(it.frame);
      let dx = 0, dy = 0;
      if (op === 'left') dx = ref.x - b.x;
      else if (op === 'right') dx = ref.x + ref.w - (b.x + b.w);
      else if (op === 'hcenter') dx = ref.x + ref.w / 2 - (b.x + b.w / 2);
      else if (op === 'top') dy = ref.y - b.y;
      else if (op === 'bottom') dy = ref.y + ref.h - (b.y + b.h);
      else dy = ref.y + ref.h / 2 - (b.y + b.h / 2);
      if (dx || dy) frames.set(it.id, { ...it.frame, x: it.frame.x + dx, y: it.frame.y + dy });
    }
    applyFrames(frames);
  },

  distribute(ids: string[], axis: 'h' | 'v'): void {
    const targets = inZOrder(project, ids, canMove);
    if (targets.length < 3) return;
    const h = axis === 'h';
    const entries = targets.map((it) => {
      const b = rotatedBounds(it.frame);
      return { it, start: h ? b.x : b.y, size: h ? b.w : b.h };
    }).sort((a, b) => (a.start + a.size / 2) - (b.start + b.size / 2));
    const first = entries[0], last = entries[entries.length - 1];
    const span = last.start + last.size - first.start;
    // integer gaps: base = floor(free / (n-1)); the remainder goes to the FIRST gaps (each 1 unit larger)
    const n1 = entries.length - 1, free = span - entries.reduce((s, e) => s + e.size, 0);
    const base = Math.floor(free / n1 + 1e-9), rem = ri(free - base * n1);
    const frames = new Map<string, FrameRect>();
    let pos = first.start;
    entries.forEach((e, k) => {
      const d = k === n1 ? 0 : ri(pos - e.start);   // integer shifts keep integer frames integer; the last end is fixed
      if (d) frames.set(e.it.id, h ? { ...e.it.frame, x: e.it.frame.x + d } : { ...e.it.frame, y: e.it.frame.y + d });
      pos += e.size + base + (k < rem ? 1 : 0);
    });
    applyFrames(frames);
  },

  /** Item frame = canvas frame (rotation 0), sent to back. No-op without a frame. */
  fillFrame(id: string): void {
    const f = project.canvas.frame;
    const cur = getItem(id);
    if (!cur || !f) return;
    commit((p) => {
      const i = p.items.findIndex((x) => x.id === id);
      const [it] = p.items.splice(i, 1);
      it.frame = clampFrame({ x: f.x, y: f.y, w: f.w, h: f.h, rotation: 0 });
      p.items.unshift(it);
    });
  },

  // ---------------------------------------------------------------- arrange & layout groups
  /** See the top-of-file notes. Returns the layout group id (null when nothing / fewer than 2 photos were placed). */
  arrange(ids: string[] | null, opts: ArrangeActionOpts = {}): string | null {
    const isTarget = (it: Item) => isPhoto(it) && canMove(it);
    const chosen = targetsOf(project, ids, isTarget);
    if (!chosen.length) return null;
    const setKey = chosen.map((it) => it.id).sort().join(',');
    const reuse = project.groups.find((g) => g.itemIds.length === chosen.length && [...g.itemIds].sort().join(',') === setKey);
    const byId = new Map(chosen.map((it) => [it.id, it]));
    const base = reuse ? reuse.itemIds.map((id) => byId.get(id)!) : chosen;
    const order = opts.order ?? 'current';
    let ordered = [...base];
    if (order === 'name' || order === 'date') {
      ordered.sort(order === 'name' ? byName(project) : byDate(project));
    } else if (order === 'shuffle') ordered = shuffled(base);
    const orderIds = ordered.map((it) => it.id);
    const s: LayoutSettings = reuse && opts.order !== undefined && opts.template === undefined
      ? { template: reuse.template, gap: reuse.gap, margin: reuse.margin, fit: reuse.fit }
      : { template: opts.template ?? project.arrange.template, gap: project.arrange.gap, margin: project.arrange.margin, fit: project.arrange.fit };
    let left = 0;
    let gid: string | null = null;
    commit((p) => {
      const items = orderIds.map((id) => findItem(p, id)!);
      let target: LayoutTarget;
      if (p.canvas.frame) target = { frame: true };
      else if (reuse) target = { frame: false, x: reuse.region.x, y: reuse.region.y, w: reuse.region.w };
      else { const o = contentBounds(items) ?? { x: 0, y: 0 }; target = { frame: false, x: o.x, y: o.y, w: ARRANGE_WIDTH }; }
      const { placed, region } = layoutInto(p, items, s, target);
      left = items.length - placed;
      for (const it of items) it.groupId = null;
      if (placed < 2) return;
      const members = items.slice(0, placed);
      const id = reuse?.id ?? newGroupId();
      const g: LayoutGroup = {
        id, template: s.template, gap: s.gap, margin: s.margin, fit: s.fit,
        radius: reuse ? reuse.radius : members[0].style.radius, region, itemIds: members.map((it) => it.id),
      };
      for (const it of members) it.groupId = id;
      p.groups = [...p.groups.filter((x) => x.id !== id), g];
      gid = id;
    }, undefined, () => ({ message: notFitMessage(left) }), true);
    return gid;
  },

  /** Patch a group's settings and re-run its layout live (radius → members' style.radius). */
  setGroup(groupId: string, patch: GroupPatch, coalesce?: Coalesce): void {
    if (!getGroup(groupId)) return;
    let left = 0;
    commit((p) => {
      const g = p.groups.find((x) => x.id === groupId)!;
      Object.assign(g, patch);
      g.gap = ri(g.gap); g.margin = ri(g.margin);
      const items = g.itemIds.map((id) => findItem(p, id)!);
      const { placed, region } = layoutInto(p, items, g, groupTarget(p, g));
      g.region = region;
      left = items.length - placed;
      if (patch.radius !== undefined) for (const it of items) it.style.radius = patch.radius;
    }, coalesceKey('setGroup', [groupId], Object.keys(patch), coalesce), () => ({ message: notFitMessage(left) }), true);
  },

  /** Drag a group gutter; see the top-of-file notes. Returns the applied (clamped) delta. */
  moveGutter(groupId: string, edge: GutterEdge, delta: number, opts: { onlyNeighbours: boolean } = { onlyNeighbours: false }, coalesce?: Coalesce): number {
    const g = getGroup(groupId);
    if (!g || !delta) return 0;
    const members = g.itemIds.map((id) => getItem(id)).filter((it): it is Readonly<Item> => !!it && !it.hidden);
    const only = opts.onlyNeighbours && edge.ids?.length
      ? members.map((it, i) => (edge.ids!.includes(it.id) ? i : -1)).filter((i) => i >= 0) : undefined;
    const res = gutterMove(members.map((it) => it.frame), edge.axis, edge.at, g.gap, delta, { only });
    if (!res.applied) return 0;
    commit((p) => {
      res.frames.forEach((f, i) => { findItem(p, members[i].id)!.frame = intFrame(f); });
    }, coalesceKey('moveGutter', [groupId], [edge.axis], coalesce), undefined, true);
    return res.applied;
  },

  /** Keep frames, clear groupIds, drop the group. */
  ungroup(groupId: string): void {
    if (!getGroup(groupId)) return;
    commit((p) => {
      p.groups = p.groups.filter((g) => g.id !== groupId);
      for (const it of p.items) if (it.groupId === groupId) it.groupId = null;
    });
  },

  // ---------------------------------------------------------------- stationery (v8)
  /**
   * Create or rebuild a stationery (sheets + the plugin's own items, e.g. a calendar's date grids). The user's
   * photos and text are never touched or moved — only items of the plugin's own kinds are replaced, and they go
   * on top so the dates stay readable over a full-bleed photo. Returns the number of sheets (0 = unknown plugin).
   */
  applyStationery(kind: string, rawOptions?: unknown): number {
    const def = getStationery(kind);
    if (!def) return 0;
    const fallback = project.stationery?.kind === kind ? project.stationery.options : undefined;
    const options = def.normalize(rawOptions ?? fallback);
    const owned = new Set(def.itemKinds);
    let sheets = 0, beside = false;
    commit((p) => {
      const built = def.build(options, { sheetId: newSheetId, itemId: newItemId });
      const kept = p.items.filter((it) => !owned.has(it.kind));
      // v11: the plugin builds at (0,0). A rebuild stays where the sheets already are; a first build that would
      // land on existing work is placed beside it instead (the user's items and own sheet never move).
      const at = stationeryOrigin(p, kept, built.sheets);
      beside = !p.sheets.length && (at.x !== 0 || at.y !== 0);
      if (at.x || at.y) {
        for (const s of built.sheets) {
          s.x += at.x; s.y += at.y;
          for (const a of s.areas ?? []) { a.x += at.x; a.y += at.y; }
        }
        for (const it of built.items) { it.frame.x += at.x; it.frame.y += at.y; }
      }
      p.items = [...kept, ...built.items];
      p.sheets = built.sheets;
      p.stationery = { kind, options: options as Record<string, unknown> };
      sheets = built.sheets.length;
    }, undefined, () => ({
      selection: [], cropItem: null, editingText: null, editingFrame: false,
      message: `${def.label}: ${sheets} sheet${sheets === 1 ? '' : 's'}${beside ? ' placed beside your collage' : ''} — drop photos into the empty half of each sheet`,
    }));
    return sheets;
  },

  /**
   * Change the current stationery's options. A field the plugin marks 'geometry' (year, ratio, months per sheet…)
   * rebuilds the sheets and its items; a 'style' field (font, colour…) is patched into the existing items, so
   * nothing the user arranged moves. No-op without a stationery or with an unknown plugin.
   */
  setStationeryOptions(patch: Record<string, unknown>, coalesce?: Coalesce): void {
    const st = project.stationery;
    const def = st ? getStationery(st.kind) : undefined;
    if (!st || !def) return;
    const cur = def.normalize(st.options) as Record<string, unknown>;
    const next = def.normalize({ ...cur, ...patch }) as Record<string, unknown>;
    const changed = Object.keys({ ...cur, ...patch }).filter((k) => next[k] !== cur[k]);
    if (!changed.length) return;
    // an unknown key is treated as geometry (rebuild) — never silently ignored
    if (changed.some((k) => def.fields.find((f) => f.key === k)?.effect !== 'style')) {
      actions.applyStationery(st.kind, next);
      return;
    }
    const style = def.stylePatch(next);
    const owned = new Set(def.itemKinds);
    commit((p) => {
      p.stationery = { kind: st.kind, options: next };
      for (const it of p.items) if (owned.has(it.kind)) deepPatch(it, style);
    }, coalesceKey('stationery', [], changed, coalesce));
  },

  /** Margin guide distance inside every sheet / free area (doc units, integer ≥ 0; 0 hides the guides). Undoable. */
  setSheetMargin(margin: number, coalesce?: Coalesce): void {
    const m = Number.isFinite(margin) ? Math.max(0, ri(margin)) : 0;
    if (m === project.sheetMargin) return;
    commit((p) => { p.sheetMargin = m; }, coalesceKey('setSheetMargin', [], ['sheetMargin'], coalesce));
  },

  /** Drop the sheets and the plugin's items. Photos and text stay exactly where they are. */
  removeStationery(): void {
    if (!project.stationery && !project.sheets.length) return;
    const def = project.stationery ? getStationery(project.stationery.kind) : undefined;
    const owned = new Set(def ? def.itemKinds : stationeryItemKinds());
    commit((p) => {
      p.items = p.items.filter((it) => !owned.has(it.kind));
      p.sheets = [];
      p.stationery = null;
    });
  },

  /** Rotation → 0 (about the centre). */
  straighten(ids: string[] | null): void {
    const targets = targetsOf(project, ids, canMove);
    applyFrames(new Map(targets.map((it) => [it.id, { ...it.frame, rotation: 0 }])));
  },

  /** Same height / width / area, from the first id or the average; keeps each centre and aspect. */
  normalize(ids: string[], dim: 'height' | 'width' | 'area', from: 'first' | 'average'): void {
    const targets = inIdOrder(project, ids, canMove);
    if (targets.length < 2) return;
    const val = (f: FrameRect) => (dim === 'height' ? f.h : dim === 'width' ? f.w : f.w * f.h);
    const ref = from === 'first' ? val(targets[0].frame) : targets.reduce((s, it) => s + val(it.frame), 0) / targets.length;
    const frames = new Map<string, FrameRect>();
    for (const it of targets) {
      const f = it.frame, v = val(f);
      if (!(v > 0)) continue;
      const k = dim === 'area' ? Math.sqrt(ref / v) : ref / v;
      const w = Math.max(1, ri(f.w * k)), h = Math.max(1, ri(f.h * k));
      frames.set(it.id, { ...f, x: ri(f.x + f.w / 2 - w / 2), y: ri(f.y + f.h / 2 - h / 2), w, h });
    }
    applyFrames(frames);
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

  /**
   * Ctrl+Alt+G: frame = bounds of the (visible) ids + padding (a single photo → 0 padding). With nothing selected
   * while editing the frame, toggles the frame OFF (removed, frame editing left) — one undo step.
   */
  frameSelection(ids: string[]): void {
    const items = inZOrder(project, ids, (it) => !it.hidden && it.frame.w > 0 && it.frame.h > 0);
    if (!items.length) {
      if (ids.length || !ui.editingFrame || !project.canvas.frame) return;
      commit((p) => { p.canvas.frame = null; }, undefined, () => ({ editingFrame: false }));
      return;
    }
    const b = unionBounds(items), pad = ri(fitPadding(project, items));
    actions.setFrame(enclosing(b.x - pad, b.y - pad, b.x + b.w + pad, b.y + b.h + pad));
  },

  /** Fit the frame to content (+padding; single photo → 0) on one axis, keeping the other. No-op without a frame. */
  fitFrameAxis(axis: 'x' | 'y' | 'both'): void {
    const f = project.canvas.frame, r = contentRegion(project, true);
    if (!f || !r) return;
    actions.setFrame({
      x: axis === 'y' ? f.x : r.x, w: axis === 'y' ? f.w : r.w,
      y: axis === 'x' ? f.y : r.y, h: axis === 'x' ? f.h : r.h,
    });
  },

  /** Frame w/h = ratio keeping the centre and the area (starting from content+padding, or 3000×2250 at 0,0). */
  setFrameAspect(ratio: number): void {
    if (!(Number.isFinite(ratio) && ratio > 0)) return;
    const start = project.canvas.frame ?? contentRegion(project) ?? EMPTY_RECT;
    const area = start.w * start.h;
    const w = ri(Math.sqrt(area * ratio)), h = ri(Math.sqrt(area / ratio));
    const cx = start.x + start.w / 2, cy = start.y + start.h / 2;
    actions.setFrame({ x: ri(cx - w / 2), y: ri(cy - h / 2), w, h });
  },

  /** gap/margin are rounded to integers. */
  setArrange(patch: Partial<Project['arrange']>): void {
    const q = { ...patch };
    if (q.gap !== undefined) q.gap = ri(q.gap);
    if (q.margin !== undefined) q.margin = ri(q.margin);
    project = { ...project, arrange: { ...project.arrange, ...q } };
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
    const shapesDropped = Array.isArray(src.items)
      ? src.items.filter((it) => it && (it as { kind?: string }).kind === 'shape').length : 0;
    const p = normalizeProject(src);
    // keep only known arrange keys / valid values (v1 files carried `mode`; normalizeProject already validated template)
    const d = defaultProject();
    const a = p.arrange;
    p.arrange = {
      template: a.template,
      gap: Number.isFinite(a.gap) ? ri(a.gap) : d.arrange.gap,
      margin: Number.isFinite(a.margin) ? ri(a.margin) : d.arrange.margin,
      fit: a.fit === 'pad' ? 'pad' : 'fill',
      resizeFrame: typeof a.resizeFrame === 'boolean' ? a.resizeFrame : d.arrange.resizeFrame,
    };
    const f = p.canvas.frame;
    p.canvas.frame = f && typeof f === 'object' && [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0
      ? clampCanvasFrame(f) : null;
    if (!(Number.isFinite(p.canvas.padding) && p.canvas.padding >= 0)) p.canvas.padding = d.canvas.padding;
    if (p.canvas.background !== null && typeof p.canvas.background !== 'string') p.canvas.background = d.canvas.background;
    p.groups = (Array.isArray(p.groups) ? p.groups : []).filter((g) => g && typeof g.id === 'string' && Array.isArray(g.itemIds));
    // integer geometry: legacy fractional frames / group settings are rounded (members stay members)
    for (const g of p.groups) {
      if (Number.isFinite(g.gap)) g.gap = ri(g.gap);
      if (Number.isFinite(g.margin)) g.margin = ri(g.margin);
      if (g.region && [g.region.x, g.region.y, g.region.w, g.region.h].every(Number.isFinite)) g.region = intRect(g.region);
    }
    for (const it of p.items) if ([it.frame.x, it.frame.y, it.frame.w, it.frame.h, it.frame.rotation].every(Number.isFinite)) it.frame = intFrame(it.frame);
    const unframed = p.items.filter((it) => it.kind === 'photo' && !(it.frame.w > 0 && it.frame.h > 0));
    for (const it of unframed) it.groupId = null;
    arrangeInto(p, unframed, 'auto-rows');
    for (const it of p.items) {
      if (it.frame.w > 0 && it.frame.h > 0) continue;
      if (it.kind === 'text') it.frame = centredFrame(p, 1200, 200);
      if (it.kind === 'calendar') it.frame = centredFrame(p, 1200, 900);
    }
    p.sheets = p.sheets.map((s) => ({ ...s, ...intRect(s) }));
    cleanGroups(p);
    resetState(p, path);
    if (shapesDropped > 0) {
      ui = { ...ui, message: shapesDropped === 1 ? '1 shape from an older version was removed' : `${shapesDropped} shapes from an older version were removed` };
    }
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
  lastDup = null;
  nextAssetId = Math.max(nextAssetId, 1 + Math.max(0, ...p.assets.map((a) => idNum(a.id, 'a'))));
  nextItemId = Math.max(nextItemId, 1 + Math.max(0, ...p.items.map((it) => idNum(it.id, 'i'))));
  nextGroupId = Math.max(nextGroupId, 1 + Math.max(0, ...p.groups.map((g) => idNum(g.id, 'g'))));
  nextSheetId = Math.max(nextSheetId, 1 + Math.max(0, ...p.sheets.map((s) => idNum(s.id, 's'))));
}

/** Test helper: reset everything including id counters, clipboard, listeners, clock and random source. */
export function __resetForTests(): void {
  nextAssetId = 1;
  nextItemId = 1;
  nextGroupId = 1;
  nextSheetId = 1;
  clipboard = [];
  pasteCount = 0;
  resetState(defaultProject(), null);
  listeners.clear();
  now = () => Date.now();
  rand = Math.random;
}
