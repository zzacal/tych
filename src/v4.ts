// v4 store / canvas APIs the shell uses (CONTRACT.md § v4). They are developed concurrently, so the shell
// feature-detects them: a missing action makes its control disabled instead of throwing. Trivial geometry
// actions get a shell-side fallback so they work either way.
import { actions, getItem } from './store';
import { rotatedBounds, type FrameRect, type Item, type LayoutGroup, type Template } from './model';
import type { CanvasApi } from './canvas';

export type ArrangeOrder = 'current' | 'name' | 'date' | 'shuffle';

export interface V4Actions {
  swapPhotos(aId: string, bId: string): void;
  sizeFrameToPhoto(id: string): void;
  arrange(ids: string[] | null, opts?: { template?: Template; order?: ArrangeOrder }): string | null | void;
  setGroup(groupId: string, patch: Partial<Pick<LayoutGroup, 'template' | 'gap' | 'margin' | 'radius' | 'fit'>>, coalesce?: boolean | string): void;
  ungroup(groupId: string): void;
  pile(ids: string[] | null): void;
  straighten(ids: string[] | null): void;
  spreadEvenly(ids: string[] | null): void;
  pack(ids: string[] | null): void;
  normalize(ids: string[], dim: 'height' | 'width' | 'area', from: 'first' | 'average'): void;
  frameSelection(ids: string[]): void;
  fitFrameAxis(axis: 'x' | 'y' | 'both'): void;
  duplicateRepeat(): string[];
  nudgeResize(ids: string[], dw: number, dh: number): void;
}

export interface V4Canvas {
  fitSelection(): void;
  fitAll(): void;
  isContentOffscreen(): boolean;
  onOffscreenChange(cb: (offscreen: boolean) => void): (() => void) | void;
  setHoverHighlight(id: string | null): void;
}

const A = actions as unknown as Partial<V4Actions>;
export const has = (name: keyof V4Actions) => typeof A[name] === 'function';
/** The store's v4 action if it exists. */
export const act = <K extends keyof V4Actions>(name: K): V4Actions[K] | undefined =>
  typeof A[name] === 'function'
    ? ((...args: unknown[]) => (A[name] as unknown as (...a: unknown[]) => unknown).apply(actions, args)) as unknown as V4Actions[K]
    : undefined;
export const v4canvas = (c: CanvasApi | null): Partial<V4Canvas> => (c ?? {}) as Partial<V4Canvas>;

// ---------- fallbacks for trivial actions ----------
const movable = (it: Readonly<Item> | undefined): it is Readonly<Item> => !!it && !it.locked && !it.lockPosition;

export function arrangeWith(ids: string[] | null, opts?: { template?: Template; order?: ArrangeOrder }) {
  return (actions.arrange as unknown as V4Actions['arrange'])(ids, opts);
}

export function straighten(ids: string[]) {
  const f = act('straighten');
  if (f) { f(ids); return; }
  const ups = ids.map(getItem).filter(movable).filter(it => it.frame.rotation !== 0).map(it => ({ id: it.id, frame: { rotation: 0 } }));
  if (ups.length) actions.setFrames(ups);
}

export function nudgeResize(ids: string[], dw: number, dh: number) {
  const f = act('nudgeResize');
  if (f) { f(ids, dw, dh); return; }
  const ups = ids.map(getItem).filter(movable)
    .map(it => ({ id: it.id, frame: { w: Math.max(20, it.frame.w + dw), h: Math.max(20, it.frame.h + dh) } }));
  if (ups.length) actions.setFrames(ups, 'nudge-resize:' + ids.join(','));
}

export function normalize(ids: string[], dim: 'height' | 'width' | 'area', from: 'first' | 'average') {
  const f = act('normalize');
  if (f) { f(ids, dim, from); return; }
  const items = ids.map(getItem).filter((x): x is Readonly<Item> => !!x);
  if (items.length < 2) return;
  const val = (fr: FrameRect) => (dim === 'height' ? fr.h : dim === 'width' ? fr.w : fr.w * fr.h);
  const target = from === 'first' ? val(items[0].frame) : items.reduce((s, it) => s + val(it.frame), 0) / items.length;
  const ups = items.filter(movable).map(it => {
    const fr = it.frame, k = dim === 'area' ? Math.sqrt(target / val(fr)) : target / val(fr);
    const w = fr.w * k, h = fr.h * k;
    return { id: it.id, frame: { x: fr.x + fr.w / 2 - w / 2, y: fr.y + fr.h / 2 - h / 2, w, h } };
  });
  if (ups.length) actions.setFrames(ups);
}

/** Union of rotatedBounds of the given items (hidden ones included — they're selected explicitly). */
export function selectionBounds(ids: string[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids) {
    const it = getItem(id);
    if (!it || it.frame.w <= 0 || it.frame.h <= 0) continue;
    const b = rotatedBounds(it.frame);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
