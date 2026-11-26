// Application state, actions and undo/redo. Module-level singleton.
import { computeLayout } from './layout';
import { defaultCrop, defaultProject } from './model';
import type { Asset, Crop, LayoutResult, Project } from './model';

export interface UIState { selected: number; cropMode: boolean; projectPath: string | null; dirty: boolean }

const UNDO_CAP = 200;
const CROP_COALESCE_MS = 800;

let project: Project = defaultProject();
let ui: UIState = { selected: -1, cropMode: false, projectPath: null, dirty: false };
let undoStack: Project[] = [];
let redoStack: Project[] = [];
let layoutCache: { project: Project; layout: LayoutResult } | null = null;
let nextAssetId = 1;
let nextItemId = 1;
let lastCrop: { itemId: string; t: number } | null = null;
const listeners = new Set<() => void>();

let now: () => number = () => Date.now();
/** Test hook: inject a clock (pass undefined to restore Date.now). */
export function __setNow(fn?: () => number): void { now = fn ?? (() => Date.now()); }

export function getProject(): Readonly<Project> { return project; }
export function getUI(): Readonly<UIState> { return ui; }
export function getLayout(): LayoutResult {
  if (!layoutCache || layoutCache.project !== project) layoutCache = { project, layout: computeLayout(project) };
  return layoutCache.layout;
}
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function emit(): void { for (const fn of [...listeners]) fn(); }

export function canUndo(): boolean { return undoStack.length > 0; }
export function canRedo(): boolean { return redoStack.length > 0; }

function clampSelection(): void {
  const n = project.items.length;
  if (ui.selected >= n) ui = { ...ui, selected: n - 1 };
  if (ui.selected < 0 && ui.selected !== -1) ui = { ...ui, selected: -1 };
  if (ui.selected === -1 && ui.cropMode) ui = { ...ui, cropMode: false };
}

export function undo(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(project);
  project = prev;
  lastCrop = null;
  ui = { ...ui, dirty: true };
  clampSelection();
  emit();
}
export function redo(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(project);
  if (undoStack.length > UNDO_CAP) undoStack.shift();
  project = next;
  lastCrop = null;
  ui = { ...ui, dirty: true };
  clampSelection();
  emit();
}

/** Run an undoable mutation on a fresh clone of the project. */
function commit(mutate: (p: Project) => number | void, opts: { coalesce?: boolean } = {}): void {
  const before = project;
  const next = structuredClone(project) as Project;
  const sel = mutate(next);
  if (!opts.coalesce) {
    undoStack.push(before);
    if (undoStack.length > UNDO_CAP) undoStack.shift();
    lastCrop = null;
  }
  redoStack = [];
  project = next;
  ui = { ...ui, dirty: true };
  if (typeof sel === 'number') ui = { ...ui, selected: sel };
  clampSelection();
  emit();
}

function idNum(id: string, prefix: string): number {
  if (!id.startsWith(prefix)) return 0;
  const n = Number(id.slice(prefix.length));
  return Number.isInteger(n) && n > 0 ? n : 0;
}
const newItem = (assetId: string) => ({ id: `i${nextItemId++}`, assetId, crop: defaultCrop() });

/** Map an old selection index through a move of element from -> to. */
function moveIndex(sel: number, from: number, to: number): number {
  if (sel === from) return to;
  if (from < sel && sel <= to) return sel - 1;
  if (to <= sel && sel < from) return sel + 1;
  return sel;
}

export const actions = {
  addAssets(assets: Omit<Asset, 'id'>[]): void {
    const have = new Set(project.assets.map((a) => a.path));
    const fresh: Omit<Asset, 'id'>[] = [];
    for (const a of assets) {
      if (have.has(a.path)) continue;
      have.add(a.path);
      fresh.push(a);
    }
    if (!fresh.length) return;
    commit((p) => {
      for (const a of fresh) {
        const asset: Asset = { ...a, id: `a${nextAssetId++}` };
        p.assets.push(asset);
        p.items.push(newItem(asset.id));
      }
    });
  },

  toggleInclude(assetId: string): void {
    if (!project.assets.some((a) => a.id === assetId)) return;
    const idx = project.items.findIndex((it) => it.assetId === assetId);
    if (idx >= 0) {
      actions.removeItem(idx);
      return;
    }
    commit((p) => { p.items.push(newItem(assetId)); });
  },

  insertAt(assetId: string, index: number): void {
    if (!project.assets.some((a) => a.id === assetId)) return;
    const from = project.items.findIndex((it) => it.assetId === assetId);
    const n = project.items.length;
    if (from >= 0) {
      const to = Math.max(0, Math.min(n - 1, Math.floor(index)));
      if (to === from) return;
      const sel = ui.selected;
      commit((p) => {
        const [it] = p.items.splice(from, 1);
        p.items.splice(to, 0, it);
        return sel >= 0 ? moveIndex(sel, from, to) : sel;
      });
    } else {
      const to = Math.max(0, Math.min(n, Math.floor(index)));
      const sel = ui.selected;
      commit((p) => {
        p.items.splice(to, 0, newItem(assetId));
        return sel >= 0 && sel >= to ? sel + 1 : sel;
      });
    }
  },

  swap(i: number, j: number): void {
    const n = project.items.length;
    if (i === j || i < 0 || j < 0 || i >= n || j >= n) return;
    const sel = ui.selected;
    commit((p) => {
      [p.items[i], p.items[j]] = [p.items[j], p.items[i]];
      return sel === i ? j : sel === j ? i : sel;
    });
  },

  removeItem(i: number): void {
    if (i < 0 || i >= project.items.length) return;
    const sel = ui.selected;
    ui = { ...ui, cropMode: false };
    commit((p) => {
      p.items.splice(i, 1);
      if (sel === i) return Math.min(i, p.items.length - 1);
      return sel > i ? sel - 1 : sel;
    });
  },

  shuffle(rand: () => number = Math.random): void {
    if (project.items.length < 2) return;
    const selId = ui.selected >= 0 ? project.items[ui.selected]?.id : undefined;
    commit((p) => {
      const a = p.items;
      for (let k = a.length - 1; k > 0; k--) {
        const r = Math.min(k, Math.floor(rand() * (k + 1)));
        [a[k], a[r]] = [a[r], a[k]];
      }
      return selId !== undefined ? a.findIndex((it) => it.id === selId) : ui.selected;
    });
  },

  setArrange(patch: Partial<Project['arrange']>): void {
    commit((p) => { p.arrange = { ...p.arrange, ...patch }; });
  },

  setFrame(patch: Partial<Project['frame']>): void {
    commit((p) => { p.frame = { ...p.frame, ...patch }; });
  },

  setExport(patch: Partial<Project['export']>): void {
    project = { ...project, export: { ...project.export, ...patch } };
    emit();
  },

  setCrop(i: number, crop: Partial<Crop>): void {
    const it = project.items[i];
    if (!it) return;
    const t = now();
    const coalesce = !!lastCrop && lastCrop.itemId === it.id && t - lastCrop.t < CROP_COALESCE_MS && undoStack.length > 0;
    commit((p) => { p.items[i].crop = { ...p.items[i].crop, ...crop }; }, { coalesce });
    lastCrop = { itemId: it.id, t };
  },

  select(i: number): void {
    const sel = i >= 0 && i < project.items.length ? i : -1;
    const cropMode = sel === ui.selected ? ui.cropMode : false;
    ui = { ...ui, selected: sel, cropMode: sel === -1 ? false : cropMode };
    emit();
  },

  setCropMode(on: boolean): void {
    ui = { ...ui, cropMode: on && ui.selected >= 0 && ui.selected < project.items.length };
    emit();
  },

  newProject(): void {
    resetState(defaultProject(), null);
    emit();
  },

  loadProject(p: Project, path: string): void {
    resetState(structuredClone(p) as Project, path);
    emit();
  },

  markSaved(path: string): void {
    ui = { ...ui, projectPath: path, dirty: false };
    emit();
  },
};

function resetState(p: Project, path: string | null): void {
  project = p;
  ui = { selected: -1, cropMode: false, projectPath: path, dirty: false };
  undoStack = [];
  redoStack = [];
  lastCrop = null;
  layoutCache = null;
  nextAssetId = Math.max(nextAssetId, 1 + Math.max(0, ...p.assets.map((a) => idNum(a.id, 'a'))));
  nextItemId = Math.max(nextItemId, 1 + Math.max(0, ...p.items.map((it) => idNum(it.id, 'i'))));
}

/** Test helper: reset everything including id counters, listeners and clock. */
export function __resetForTests(): void {
  nextAssetId = 1;
  nextItemId = 1;
  resetState(defaultProject(), null);
  listeners.clear();
  now = () => Date.now();
}
