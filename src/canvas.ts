// Konva-based freeform editor canvas (v4: infinite workspace, optional frame). Draws the project via render.ts
// (nodes reused by item id) and handles selection / marquee / move + resize snapping (src/snapping.ts: edges, centres,
// equal gaps, equal sizes) / Transformer resize+rotate (Ctrl/Cmd/Shift = keep ratio, Alt = from centre, Space held =
// no snapping) / Ctrl-drag photo swap / Alt-drag duplicate / Alt = resize from centre / context menu / layout-group
// gutters / frame editing / crop mode / in-place text editing / view zoom+pan.
// Owner: canvas worker. See CONTRACT.md § Canvas, § v3 Canvas and § v4 Canvas.
import Konva from 'konva';
import { contentBounds, exportRegion, photoPlacement, rotatedBounds, sheetAt, sheetGuideBoxes } from './model';
import type { CanvasFrame, FrameRect, Item, LayoutGroup } from './model';
import { actions, getItem, getProject, getUI, subscribe } from './store';
import { buildItemNode, localImageAttrs, updateItemNode, type RenderCtx } from './render';
import { openContextMenu, type MenuEntry, type OpenMenu } from './ctxmenu';
import { measure, roundResize, roundRotation, snapMove, snapResize, spacing, type Guide, type SnapTargets } from './snapping';

export interface CanvasApi {
  refresh(): void;
  fitView(): void;
  /** Fit everything (= fitView). */
  fitAll(): void;
  /** Fit the selected items (falls back to fitView without a selection). */
  fitSelection(): void;
  zoomBy(f: number): void;
  zoomTo100(): void;
  /** Document coordinates of the viewport centre. */
  viewCenter(): { x: number; y: number };
  clientToDoc(clientX: number, clientY: number): { x: number; y: number };
  hitTest(clientX: number, clientY: number): string | null;
  setDropHighlight(clientX: number | null, clientY?: number): void;
  /** Outline an item (layers-panel hover); null clears. */
  setHoverHighlight(id: string | null): void;
  /** true when there is content (items or frame) but none of it intersects the viewport. */
  isContentOffscreen(): boolean;
  /** Called whenever isContentOffscreen() changes. Returns an unsubscribe function. */
  onOffscreenChange(cb: (offscreen: boolean) => void): () => void;
  /** View scale: 1 = one document unit per CSS pixel (the toolbar shows it as a percentage). */
  zoom(): number;
  /** Called whenever zoom() changes. Returns an unsubscribe function. */
  onZoomChange(cb: (zoom: number) => void): () => void;
  destroy(): void;
}

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };
/** Konva Transformer bound box: absolute (stage) px, rotation in radians. */
type TBox = { x: number; y: number; width: number; height: number; rotation: number };
/** One local axis of a box being resized (local coords in absolute px, relative to the start box's top-left). */
interface Axis { lo: number; hi: number; size0: number; moving: 'lo' | 'hi' | null; vec: Pt }
/** Active Transformer gesture. `starts` = frames at transformstart (items by id, the canvas frame as ''); `snapGuides` =
 *  the guides of the last boundBoxFunc step, drawn together with the live spacing once the step is baked. */
interface Resize { kind: 'items' | 'frame'; start: TBox | null; exclude: Set<string>; ratio: boolean; starts: Map<string, Box>; snapGuides: Guide[] }
type Edge = 'left' | 'right' | 'top' | 'bottom';
/** A draggable gutter of a layout group (doc units). axis 'x' = vertical line moved along x. */
interface Gutter { groupId: string; axis: 'x' | 'y'; at: number; lo: number; hi: number; pairs: { a: string; b: string; lo: number; hi: number }[] }

const ACCENT = '#2b7cff';
const GUIDE = '#ff00aa';
const MEASURE = '#e5242b';
const MARGIN_GUIDE = 'rgba(0,174,239,0.85)';   // sheet margin guides (cyan, the usual non-printing guide colour)
const DISTANCE = '#5a7896';   // always-on spacing lines (neutral grey-blue)
const DIMS = 'rgba(40,40,46,0.85)'; // live X,Y / W×H label
const FIT_PAD = 48;
const MIN_VIEW = 0.02, MAX_VIEW = 8;
const SNAP_PX = 6;
const DRAG_THRESHOLD_PX = 3;
const MIN_SIZE = 20;
const ROT_SNAPS = Array.from({ length: 24 }, (_, i) => i * 15);
const ANCHORS = ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];
const EMPTY_FIT: Box = { x: 0, y: 0, w: 3000, h: 2250 };
const GHOST_OPACITY = 0.35;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const normRot = (r: number) => { let v = r % 360; if (v < 0) v += 360; if (Math.abs(v - 360) < 1e-9) v = 0; return Math.round(v * 1e6) / 1e6; };
const unionBox = (bs: Box[]): Box | null => {
  if (!bs.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bs) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
function checkerCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = 16;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, 16, 16);
  g.fillStyle = '#cccccc'; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
  return c;
}
const intersects = (a: Box, b: Box) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/** Point in the frame's local (unrotated, 0..w × 0..h) coordinates. */
function toFrameLocal(f: FrameRect, p: Pt): Pt {
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const r = (-f.rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  const dx = p.x - cx, dy = p.y - cy;
  return { x: dx * c - dy * s + f.w / 2, y: dx * s + dy * c + f.h / 2 };
}
function insideItem(it: Item, p: Pt): boolean {
  const f = it.frame;
  const l = toFrameLocal(f, p);
  return l.x >= 0 && l.x <= f.w && l.y >= 0 && l.y <= f.h;
}
const selectable = (it: Item | undefined): it is Item => !!it && !it.hidden && !it.locked;
const movable = (it: Item | undefined): it is Item => selectable(it);

type ClientRectCfg = Parameters<Konva.Group['getClientRect']>[0];
/**
 * The Transformer measures nodes with getClientRect, which for a Group is the union of its children — a covering
 * photo overflows its clip and text may be shorter/taller than its box. Report the frame (0..w × 0..h, recovered
 * from the render convention offset = w/2,h/2) instead so the transformer box is exactly the item frame.
 */
function frameClientRect(g: Konva.Group) {
  const node = g as unknown as { _transformedRect(r: object, t: Konva.Transform): { x: number; y: number; width: number; height: number } };
  g.getClientRect = (cfg?: ClientRectCfg) => {
    const rect = { x: 0, y: 0, width: g.offsetX() * 2, height: g.offsetY() * 2 };
    if (cfg?.skipTransform) return rect;
    return node._transformedRect(rect, g.getAbsoluteTransform(cfg?.relativeTo as Konva.Container | undefined));
  };
}

/**
 * Move gesture on an item. `click` = what a click without movement does on release (deferred toggle);
 * `special` = what the drag turns into once it starts (Ctrl-drag photo swap / Alt-drag duplicate).
 */
interface MoveDrag {
  mode: 'move'; pointerId: number; s0: Pt; p0: Pt; started: boolean; frames: { id: string; frame: FrameRect }[]; bounds: Box | null; key: string;
  hit: string; click: 'toggle' | null; special: 'swap' | 'dup' | null;
  swapTarget: string | null; dup: { from: string[]; to: string[] } | null;
}
interface GutterDrag { mode: 'gutter'; pointerId: number; s0: Pt; p0: Pt; started: boolean; g: Gutter; ids: string[] | undefined; applied: number; key: string }
type Drag =
  | MoveDrag
  | GutterDrag
  | { mode: 'marquee'; pointerId: number; s0: Pt; started: boolean; base: string[]; additive: boolean }
  | { mode: 'crop'; pointerId: number; id: string; p0: Pt; ox: number; oy: number; key: string }
  | { mode: 'frame'; pointerId: number; s0: Pt; p0: Pt; started: boolean; f0: CanvasFrame; key: string }
  | { mode: 'view'; pointerId: number; sx: number; sy: number; vx: number; vy: number };

interface Editor { id: string; ta: HTMLTextAreaElement }

/** What the shell hands the canvas besides the render context. */
export interface CanvasHost {
  requestImage(assetId: string): void;
  /** Extra context-menu entries from the shell (replace, export…) for the selected ids; `at` = click point (doc). */
  menuExtras?(ids: string[], at: { x: number; y: number }): MenuEntry[];
}

const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

export function createCanvas(container: HTMLElement, ctx: RenderCtx & CanvasHost): CanvasApi {
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.style.touchAction = 'none';
  container.style.userSelect = 'none';
  container.style.overflow = 'hidden';
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)');
  const pasteColor = () => (dark?.matches ? '#2a2a2d' : '#d4d4d8');
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;inset:0;';
  container.appendChild(host);

  const stage = new Konva.Stage({
    container: host as HTMLDivElement,
    width: Math.max(1, container.clientWidth),
    height: Math.max(1, container.clientHeight),
  });
  const docLayer = new Konva.Layer({ listening: false });
  const uiLayer = new Konva.Layer();
  stage.add(docLayer, uiLayer);

  // --- doc layer (view-transformed): optional frame bg, items, dim overlay around the frame, frame border, crop ghost.
  // Unconstrained: no canvas rect at all — the pasteboard is infinite (host background).
  const docRoot = new Konva.Group({ listening: false });
  const checker = checkerCanvas();
  const frameBg = new Konva.Rect({ x: 0, y: 0, listening: false, visible: false });
  // v8 stationery: the printable sheets, drawn behind every item (background + hairline border + name)
  const sheetsGroup = new Konva.Group({ listening: false });
  const itemsGroup = new Konva.Group({ listening: false });
  const frameBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  const dim = new Konva.Shape({
    listening: false,
    visible: false,
    sceneFunc: (c) => {
      const g = c._context;
      const B = Math.max(1e6, Math.abs(frameBox.x) + Math.abs(frameBox.y) + frameBox.w + frameBox.h + 1e6);
      g.save();
      g.beginPath();
      g.rect(-B, -B, 2 * B, 2 * B);
      g.rect(frameBox.x, frameBox.y, frameBox.w, frameBox.h);
      g.fillStyle = pasteColor();
      g.globalAlpha = 0.72;
      g.fill('evenodd');
      g.restore();
    },
  });
  const frameBorder = new Konva.Rect({ x: 0, y: 0, stroke: 'rgba(0,0,0,0.3)', strokeWidth: 1, strokeScaleEnabled: false, listening: false, visible: false });
  // crop mode: dim layer covering the whole viewport with a hole over the photo being cropped (its real frame,
  // rotation included), so everything else reads dimmed while that photo stays clear. Above every item, below the
  // crop ghost (v6 "crop dim").
  const cropBox = { x: 0, y: 0, w: 1, h: 1, rotation: 0 };
  const cropDim = new Konva.Shape({
    listening: false,
    visible: false,
    sceneFunc: (c) => {
      const g = c._context;
      const B = 1e7;
      g.save();
      g.beginPath();
      g.rect(-B, -B, 2 * B, 2 * B);
      g.translate(cropBox.x + cropBox.w / 2, cropBox.y + cropBox.h / 2);
      g.rotate((cropBox.rotation * Math.PI) / 180);
      g.rect(-cropBox.w / 2, -cropBox.h / 2, cropBox.w, cropBox.h);
      g.fillStyle = '#000000';
      g.globalAlpha = 0.55;
      g.fill('evenodd');
      g.restore();
    },
  });
  // crop mode: the whole photo ghosted OUTSIDE its frame (evenodd clip = everything except the frame rect)
  const ghostSize = { w: 1, h: 1 };
  const cropGhost = new Konva.Group({
    listening: false, visible: false,
    clipFunc: (c) => {
      const g = (c as unknown as { _context: CanvasRenderingContext2D })._context;
      const B = 1e7;
      g.rect(-B, -B, 2 * B, 2 * B);
      g.rect(0, 0, ghostSize.w, ghostSize.h);
      return ['evenodd'] as unknown as [Path2D, CanvasFillRule];
    },
  });
  const ghostImg = new Konva.Image({ image: undefined, opacity: GHOST_OPACITY, listening: false });
  cropGhost.add(ghostImg);
  docRoot.add(frameBg, sheetsGroup, itemsGroup, dim, frameBorder, cropDim, cropGhost);
  docLayer.add(docRoot);

  // --- ui layer: doc-space overlays (guides, outlines, gutters) + screen-space ones (transformer, marquee)
  const uiDoc = new Konva.Group({ listening: false });
  const guides = new Konva.Group({ listening: false });
  const gutters = new Konva.Group({ listening: false });
  const cropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 2, strokeScaleEnabled: false, listening: false, visible: false });
  const dropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 3, strokeScaleEnabled: false, listening: false, visible: false });
  const hoverOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 2, strokeScaleEnabled: false, listening: false, visible: false });
  // frame proxy: the node the frame Transformer edits (doc units, inside the view-transformed uiDoc)
  const frameProxy = new Konva.Rect({ x: 0, y: 0, width: 1, height: 1, listening: false, visible: false });
  // v8: non-printing margin guides inside every sheet / free area (snap targets, see snapTargets)
  const marginGuides = new Konva.Group({ listening: false });
  uiDoc.add(frameProxy, marginGuides, hoverOutline, gutters, cropOutline, dropOutline);
  // snap / measure guides draw above the transformer handles (same view transform as uiDoc)
  const uiTop = new Konva.Group({ listening: false });
  uiTop.add(guides);
  // implied export region when unconstrained: thin dashed outline in screen space (constant dash length)
  const regionOutline = new Konva.Rect({ stroke: 'rgba(0,0,0,0.55)', strokeWidth: 1, dash: [6, 4], listening: false, visible: false });
  const marquee = new Konva.Rect({ stroke: ACCENT, strokeWidth: 1, dash: [4, 3], fill: 'rgba(43,124,255,0.08)', listening: false, visible: false });
  const emptyText = new Konva.Text({
    text: 'Drop photos here, or use Add photos', fontSize: 16, fontFamily: 'system-ui, sans-serif',
    fill: '#333', opacity: 0.7, align: 'center', verticalAlign: 'middle', listening: false, visible: false,
  });
  const view = { scale: 1, x: 0, y: 0, userZoomed: false };
  // Ratio lock and snapping are done entirely in boundBoxFunc (resizeBox): Konva's keepRatio only covers corners
  // and reads Shift, so it is off and Konva just proposes the free box that follows the pointer.
  const tr: Konva.Transformer = new Konva.Transformer({
    rotateEnabled: true,
    enabledAnchors: ANCHORS,
    keepRatio: false,
    shiftBehavior: 'none',      // Shift must not force ratio / 15° steps; we clear rotationSnaps on Shift instead
    rotationSnaps: ROT_SNAPS,
    rotationSnapTolerance: 5,
    flipEnabled: false,
    ignoreStroke: true,
    anchorSize: 9,
    anchorStroke: ACCENT,
    anchorFill: '#ffffff',
    borderStroke: ACCENT,
    rotateAnchorOffset: 24,
    boundBoxFunc: (oldBox, newBox): TBox => resizeBox(tr, oldBox, newBox),
  });
  const frameTr: Konva.Transformer = new Konva.Transformer({
    rotateEnabled: false,
    enabledAnchors: ANCHORS,
    keepRatio: false,
    shiftBehavior: 'none',
    flipEnabled: false,
    ignoreStroke: true,
    anchorSize: 10,
    anchorStroke: '#222222',
    anchorFill: '#ffffff',
    borderStroke: '#222222',
    borderDash: [5, 3],
    visible: false,
    boundBoxFunc: (oldBox, newBox): TBox => resizeBox(frameTr, oldBox, newBox),
  });
  uiLayer.add(uiDoc, regionOutline, tr, frameTr, uiTop, marquee, emptyText);

  const nodes = new Map<string, Konva.Group>();
  const nodeKeys = new Map<string, string>();
  const requested = new Set<string>();
  const waiting = new WeakSet<HTMLImageElement>();

  let drag: Drag | null = null;
  let editor: Editor | null = null;
  let opening: string | null = null;
  let drop: { x: number; y: number } | null = null;
  let spaceDown = false, altDown = false, shiftDown = false, ctrlDown = false;
  let rs: Resize | null = null;
  let lastMouse: { x: number; y: number } | null = null;
  let hoverDoc: Pt | null = null;        // pointer over the canvas (doc units), null when outside
  let hoverId: string | null = null;     // layers-panel / context-menu hover highlight
  let hoverGutter: Gutter | null = null;
  let measuring = false;
  let fitKey = '';
  let sheetsKey = '';
  let marginKey = '';
  let suppress = 0, pendingRender = false;
  let gesture = 0;
  let trKey = '';
  let raf = 0, overlayRaf = 0;
  let guttersKey = '';
  let drawnProject: unknown = null, drawnDocState = '', docDirty = true;
  let reconciledItems: readonly Item[] | null = null, reconciledState = '', imagesDirty = true;
  let drawnGutters: Gutter[] | null = null;
  let gutterCache: { project: unknown; groupId: string; list: Gutter[] } | null = null;
  let destroyed = false;
  let trIds = '';
  let menu: OpenMenu | null = null;
  let offscreen = false;
  const offscreenCbs = new Set<(v: boolean) => void>();
  let reportedZoom = NaN;
  const zoomCbs = new Set<(v: number) => void>();

  /** A pointer gesture (move / resize / rotate / frame edit / crop / gutter) is in progress. */
  const gestureActive = () => !!rs || (!!drag && drag.mode !== 'view');
  /** Space held during a gesture bypasses all snapping. */
  const snapOff = () => spaceDown;

  // ---------------- view ----------------
  function fitBounds(): Box {
    const p = getProject();
    const parts: Box[] = [];
    const cb = contentBounds(p.items);
    if (cb) parts.push(cb);
    if (p.canvas.frame) parts.push(p.canvas.frame);
    for (const s of p.sheets) parts.push({ x: s.x, y: s.y, w: s.w, h: s.h });
    return unionBox(parts) ?? EMPTY_FIT;
  }
  /** Auto-fit (while the user hasn't zoomed/panned) only when items are added/removed or the frame toggles. */
  const currentFitKey = () => {
    const p = getProject();
    return p.items.map(it => it.id).join(',') + '|' + (p.canvas.frame ? 1 : 0) + '|' + p.sheets.map(s => s.id).join(',');
  };
  function fitTo(b: Box) {
    const cw = stage.width(), ch = stage.height();
    const W = Math.max(1, b.w), H = Math.max(1, b.h);
    const s = clamp(Math.min((cw - 2 * FIT_PAD) / W, (ch - 2 * FIT_PAD) / H), MIN_VIEW, MAX_VIEW);
    view.scale = s > 0 ? s : MIN_VIEW;
    view.x = cw / 2 - (b.x + W / 2) * view.scale;
    view.y = ch / 2 - (b.y + H / 2) * view.scale;
  }
  function computeFit() { fitTo(fitBounds()); fitKey = currentFitKey(); }
  function fitView() { view.userZoomed = false; computeFit(); render(); }
  function fitSelection() {
    const b = unionBox(getUI().selection.map(id => getItem(id)).filter((it): it is Item => !!it && !it.hidden).map(it => rotatedBounds(it.frame)));
    if (!b) { fitView(); return; }
    fitTo(b);
    view.userZoomed = true;
    render();
  }
  function zoomAbout(f: number, px: number, py: number) {
    const ns = clamp(view.scale * f, MIN_VIEW, MAX_VIEW);
    const k = ns / view.scale;
    view.x = px - (px - view.x) * k;
    view.y = py - (py - view.y) * k;
    view.scale = ns;
    view.userZoomed = true;
    render();
  }
  const zoomBy = (f: number) => zoomAbout(f, stage.width() / 2, stage.height() / 2);
  const zoomTo100 = () => zoomAbout(1 / view.scale, stage.width() / 2, stage.height() / 2);
  function viewportDoc(): Box {
    const tl = localToDoc({ x: 0, y: 0 });
    return { x: tl.x, y: tl.y, w: stage.width() / view.scale, h: stage.height() / view.scale };
  }
  function computeOffscreen(): boolean {
    const p = getProject();
    const parts: Box[] = [];
    const cb = contentBounds(p.items);
    if (cb) parts.push(cb);
    if (p.canvas.frame) parts.push(p.canvas.frame);
    for (const s of p.sheets) parts.push({ x: s.x, y: s.y, w: s.w, h: s.h });
    if (!parts.length) return false;
    const vp = viewportDoc();
    return !parts.some(b => intersects(b, vp));
  }

  // ---------------- coordinates / hit testing ----------------
  function toLocal(clientX: number, clientY: number): Pt {
    const r = container.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }
  const localToDoc = (p: Pt): Pt => ({ x: (p.x - view.x) / view.scale, y: (p.y - view.y) / view.scale });
  const clientToDoc = (cx: number, cy: number) => localToDoc(toLocal(cx, cy));
  const viewCenter = () => localToDoc({ x: stage.width() / 2, y: stage.height() / 2 });
  function itemAtDoc(p: Pt, filter: (it: Item) => boolean = selectable): Item | null {
    const items = getProject().items;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (filter(it) && insideItem(it, p)) return it;
    }
    return null;
  }
  /** Every item under p, top → bottom. */
  function itemsAtDoc(p: Pt, filter: (it: Item) => boolean): Item[] {
    return getProject().items.filter(it => filter(it) && insideItem(it, p)).reverse();
  }
  const hitTest = (cx: number, cy: number) => itemAtDoc(clientToDoc(cx, cy))?.id ?? null;
  /** The transformer part under a stage point (anchor name like 'top-left' / 'rotater', or 'body'), else null. */
  function transformerPart(local: Pt, t: Konva.Transformer): string | null {
    if (!t.visible() || !t.nodes().length) return null;
    let n: Konva.Node | null = stage.getIntersection(local);
    let name = '';
    while (n) {
      if (n === t) return name ? name.split(' ')[0] : 'body';
      if (!name && n.name().includes('_anchor')) name = n.name();
      n = n.getParent();
    }
    return null;
  }
  const onTransformer = (local: Pt, t: Konva.Transformer) => transformerPart(local, t) !== null;
  const insideBox = (b: Box, p: Pt) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

  // ---------------- drawing ----------------
  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }
  /**
   * Hover-only changes (which group's gutters show, which gutter is lit, the Alt distance lines) touch nothing but
   * the ui layer, so they redraw just that - never the document layer with every photo on it. Skipped when the
   * overlay would come out identical, and when a full render is already queued (it draws the overlay too).
   */
  function scheduleOverlay() {
    if (overlayRaf || raf || destroyed) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = 0;
      if (destroyed) return;
      const measured = measuring;
      const changed = drawGutters();
      if (!gestureActive()) drawMeasure();
      if (changed || measuring || measured) uiLayer.batchDraw();
    });
  }
  function onStore() {
    if (suppress) { pendingRender = true; return; }
    render();
  }
  function batch(fn: () => void) {
    suppress++;
    try { fn(); } finally { suppress--; }
    if (!suppress && pendingRender) { pendingRender = false; render(); }
  }

  function imageState(it: Item): string {
    if (it.kind !== 'photo' || !it.assetId) return '';
    const asset = ctx.getAsset(it.assetId);
    if (!asset || asset.missing) return 'm';
    const img = ctx.getImage(it.assetId);
    if (!img) {
      if (!requested.has(it.assetId)) { requested.add(it.assetId); ctx.requestImage(it.assetId); }
      return 'n';
    }
    requested.delete(it.assetId);
    if (img.complete && img.naturalWidth > 0) return 'r:' + img.src.length;
    if (!waiting.has(img)) { waiting.add(img); img.addEventListener('load', () => { imagesDirty = true; schedule(); }, { once: true }); }
    return 'l';
  }

  const swappingId = () => (drag?.mode === 'move' && drag.special === 'swap' && drag.started ? drag.hit : null);
  /**
   * ids of the item(s) currently being drag-moved (plain move, or the copies of an Alt-drag duplicate) once the
   * drag has actually started: drawn above every other item while dragging (v6 "drag on top"). Ctrl-drag swap is
   * handled separately by swappingId()/moveToTop below — only the single dragged node needs to float there.
   */
  function draggedTopIds(): string[] {
    if (!drag || drag.mode !== 'move' || !drag.started || drag.special === 'swap') return [];
    if (drag.special === 'dup') return drag.dup ? drag.dup.to : [];
    return drag.frames.map(f => f.id);
  }

  /**
   * Bring the item nodes in line with the project. Skipped when nothing it depends on changed since the last run:
   * the items array (the store replaces it on every commit and keeps it for selection / view changes), the item
   * being edited, the drag state that reorders nodes, and the preview images (imagesDirty). Panning, zooming,
   * selecting and hovering therefore no longer rebuild a key for every item.
   */
  function reconcile(items: readonly Item[], editingId: string | null): boolean {
    const state = `${editingId}|${swappingId()}|${draggedTopIds().join(',')}`;
    if (items === reconciledItems && state === reconciledState && !imagesDirty) return false;
    reconciledItems = items; reconciledState = state; imagesDirty = false;
    const seen = new Set<string>();
    for (const it of items) seen.add(it.id);
    for (const [id, g] of nodes) if (!seen.has(id)) { g.destroy(); nodes.delete(id); nodeKeys.delete(id); }
    const swapping = swappingId();
    items.forEach((it, i) => {
      const key = JSON.stringify(it) + '|' + imageState(it);
      let g = nodes.get(it.id);
      if (!g) {
        g = buildItemNode(it, ctx);
        frameClientRect(g);
        itemsGroup.add(g);
        nodes.set(it.id, g);
      } else if (nodeKeys.get(it.id) !== key && it.id !== swapping) {
        updateItemNode(g, it, ctx);
      }
      g.listening(false);
      if (it.id !== swapping) {
        nodeKeys.set(it.id, key);
        if (g.zIndex() !== i) g.zIndex(i);
      }
      const show = !it.hidden && it.id !== editingId;
      if (g.visible() !== show) g.visible(show);
    });
    if (swapping) nodes.get(swapping)?.moveToTop();
    const topIds = draggedTopIds();
    if (topIds.length) {
      // keep their relative (real) order: walk items in that order, moving each dragged one to the top in turn
      const top = new Set(topIds);
      for (const it of items) if (top.has(it.id)) nodes.get(it.id)?.moveToTop();
    }
    return true;
  }

  function syncTransformer(items: readonly Item[]) {
    const ui = getUI();
    const byId = new Map(items.map(it => [it.id, it]));
    const ids = (ui.cropItem || ui.editingText || ui.editingFrame) ? [] : ui.selection.filter(id => selectable(byId.get(id)) && nodes.has(id));
    const k = ids.join(',');
    if (k !== trIds) { trIds = k; tr.nodes(ids.map(id => nodes.get(id)!)); }
    if (ids.length && !swappingId()) {
      tr.visible(true);
      tr.forceUpdate();
    } else tr.visible(false);
  }

  function placeOutline(r: Konva.Rect, f: FrameRect, dash: boolean) {
    r.setAttrs({
      x: f.x + f.w / 2, y: f.y + f.h / 2, width: f.w, height: f.h, offsetX: f.w / 2, offsetY: f.h / 2,
      rotation: f.rotation, dash: dash ? [6, 4] : [], visible: true,
    });
  }

  function syncCropGhost(crop: Item | undefined) {
    const img = crop?.assetId ? ctx.getImage(crop.assetId) : undefined;
    const a = crop?.assetId ? ctx.getAsset(crop.assetId) : undefined;
    if (!crop || crop.hidden || !img || !(img.complete && img.naturalWidth > 0) || !a || a.missing) { cropGhost.visible(false); return; }
    const f = crop.frame, w = Math.max(1e-3, f.w), h = Math.max(1e-3, f.h);
    ghostSize.w = w; ghostSize.h = h;
    const srcW = a.width > 0 ? a.width : img.naturalWidth, srcH = a.height > 0 ? a.height : img.naturalHeight;
    cropGhost.setAttrs({ x: f.x + w / 2, y: f.y + h / 2, offsetX: w / 2, offsetY: h / 2, rotation: f.rotation || 0, visible: true });
    ghostImg.setAttrs({
      image: img,
      ...localImageAttrs(w, h, srcW, srcH, img.naturalWidth, img.naturalHeight, crop.crop ?? { zoom: 1, offsetX: 0.5, offsetY: 0.5 },
        !!crop.adjust?.flipX, !!crop.adjust?.flipY, crop.fit ?? 'cover'),
    });
  }

  /**
   * v8 stationery: draw the printable sheets behind everything — background colour (or the transparency checker),
   * a hairline border and the sheet name above it at a screen-constant size. Nodes are rebuilt only when the sheet
   * list changes; panning / zooming just rescales the labels.
   */
  function syncSheets() {
    const p = getProject();
    const key = p.sheets.map(s => `${s.id}:${s.x},${s.y},${s.w},${s.h},${s.label}`).join('|') + `|${p.canvas.background ?? 'none'}`;
    if (key !== sheetsKey) {
      sheetsKey = key;
      sheetsGroup.destroyChildren();
      for (const s of p.sheets) {
        const bg = new Konva.Rect({ name: 'sheet-bg', x: s.x, y: s.y, width: s.w, height: s.h, listening: false });
        if (p.canvas.background) bg.setAttrs({ fill: p.canvas.background, fillPriority: 'color' });
        else bg.setAttrs({ fillPriority: 'pattern', fillPatternImage: checker as unknown as HTMLImageElement, fillPatternRepeat: 'repeat' });
        sheetsGroup.add(bg);
        sheetsGroup.add(new Konva.Rect({
          name: 'sheet-border', x: s.x, y: s.y, width: s.w, height: s.h,
          stroke: 'rgba(0,0,0,0.35)', strokeWidth: 1, strokeScaleEnabled: false, listening: false,
        }));
        sheetsGroup.add(new Konva.Text({
          name: 'sheet-label', text: s.label, x: s.x, y: s.y, fontSize: 12, fontFamily: 'system-ui, sans-serif', listening: false,
        }));
      }
    }
    // labels and the checker scale stay screen-constant
    const k = 1 / view.scale;
    for (const n of sheetsGroup.getChildren()) {
      if (n.name() === 'sheet-label') {
        const t = n as Konva.Text;
        t.scale({ x: k, y: k });
        t.offsetY(t.height() + 6);   // node units × k = doc units → a constant 6 px gap on screen
        t.fill(dark?.matches ? '#e8e8e8' : '#333333');
      } else if (n.name() === 'sheet-bg' && !p.canvas.background) {
        (n as Konva.Rect).setAttrs({ fillPatternScaleX: k, fillPatternScaleY: k });
      }
    }
    sheetsGroup.visible(p.sheets.length > 0);

    // margin guides: thin cyan rectangles above the items (never exported), rebuilt only when they change
    const boxes = sheetGuideBoxes(p);
    const mKey = boxes.map(b => `${b.x},${b.y},${b.w},${b.h}`).join('|');
    if (mKey !== marginKey) {
      marginKey = mKey;
      marginGuides.destroyChildren();
      for (const b of boxes) {
        marginGuides.add(new Konva.Rect({
          x: b.x, y: b.y, width: b.w, height: b.h, stroke: MARGIN_GUIDE, strokeWidth: 1, strokeScaleEnabled: false,
          fillEnabled: false, listening: false,
        }));
      }
    }
    marginGuides.visible(boxes.length > 0 && !getUI().cropItem);
  }

  function render() {
    if (destroyed) return;
    const project = getProject();
    const ui = getUI();
    if (!view.userZoomed && !drag && !rs && fitKey !== currentFitKey()) computeFit();
    host.style.background = pasteColor();
    docRoot.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });
    uiDoc.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });
    uiTop.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });

    const frame = project.canvas.frame;
    if (frame) {
      Object.assign(frameBox, { x: frame.x, y: frame.y, w: frame.w, h: frame.h });
      const bg = project.canvas.background;
      frameBg.setAttrs({ x: frame.x, y: frame.y, width: frame.w, height: frame.h, visible: true });
      if (bg) frameBg.setAttrs({ fill: bg, fillPriority: 'color' });
      else {
        frameBg.setAttrs({
          fillPriority: 'pattern', fillPatternImage: checker as unknown as HTMLImageElement, fillPatternRepeat: 'repeat',
          fillPatternScaleX: 1 / view.scale, fillPatternScaleY: 1 / view.scale,
        });
      }
      frameBorder.setAttrs({ x: frame.x, y: frame.y, width: frame.w, height: frame.h, visible: true });
      dim.visible(true);
      regionOutline.visible(false);
    } else {
      frameBg.visible(false); frameBorder.visible(false); dim.visible(false);
      // The dashed outline marks what "Export…" would write when there is no frame. With stationery sheets the
      // sheets themselves are the export boundaries, so the outline would only be an unexplained extra line.
      const reg = project.sheets.length ? null : exportRegion(project);
      if (reg) {
        regionOutline.setAttrs({
          x: Math.round(view.x + reg.x * view.scale) + 0.5, y: Math.round(view.y + reg.y * view.scale) + 0.5,
          width: Math.round(reg.w * view.scale), height: Math.round(reg.h * view.scale), visible: true,
          stroke: dark?.matches ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.55)',
        });
      } else regionOutline.visible(false);
    }

    // frame editing: transformer on the proxy rect
    if (ui.editingFrame && frame) {
      frameProxy.setAttrs({ x: frame.x, y: frame.y, width: frame.w, height: frame.h, scaleX: 1, scaleY: 1, rotation: 0 });
      if (frameTr.nodes()[0] !== frameProxy) frameTr.nodes([frameProxy]);
      frameTr.visible(true);
      frameTr.forceUpdate();
    } else if (frameTr.visible() || frameTr.nodes().length) {
      frameTr.nodes([]);
      frameTr.visible(false);
    }

    syncSheets();
    const reconciled = reconcile(project.items, editor?.id ?? ui.editingText ?? null);
    syncTransformer(project.items);

    const crop = ui.cropItem ? getItem(ui.cropItem) : undefined;
    // crop outline hidden while dragging the crop
    if (crop && drag?.mode !== 'crop') placeOutline(cropOutline, crop.frame, true); else cropOutline.visible(false);
    syncCropGhost(crop);
    if (crop && !crop.hidden) {
      Object.assign(cropBox, { x: crop.frame.x, y: crop.frame.y, w: Math.max(1e-3, crop.frame.w), h: Math.max(1e-3, crop.frame.h), rotation: crop.frame.rotation || 0 });
      cropDim.visible(true);
    } else cropDim.visible(false);

    // Ctrl-drag swap: dashed outline of the target photo; external drop: (Alt) the photo under the pointer, else the
    // frame, else the visible workspace
    if (swappingId() && drag?.mode === 'move') {
      const t = drag.swapTarget ? getItem(drag.swapTarget) : undefined;
      if (t) placeOutline(dropOutline, t.frame, true); else dropOutline.visible(false);
    } else if (drop) {
      const target = altDown ? itemAtDoc(drop, it => !it.hidden && !it.locked && it.kind === 'photo') : null;
      if (target) placeOutline(dropOutline, target.frame, false);
      else if (frame) placeOutline(dropOutline, { ...frame, rotation: 0 }, true);
      else {
        const i = 6 / view.scale, tl = localToDoc({ x: 0, y: 0 });
        placeOutline(dropOutline, { x: tl.x + i, y: tl.y + i, w: stage.width() / view.scale - 2 * i, h: stage.height() / view.scale - 2 * i, rotation: 0 }, true);
      }
    } else dropOutline.visible(false);

    const hov = hoverId ? getItem(hoverId) : undefined;
    if (hov && !hov.hidden) placeOutline(hoverOutline, hov.frame, false); else hoverOutline.visible(false);

    drawGutters();
    if (!gestureActive()) drawMeasure();

    const empty = project.items.length === 0;
    emptyText.visible(empty);
    if (empty) {
      emptyText.setAttrs({ x: 0, y: 0, width: stage.width(), height: stage.height(), fill: dark?.matches ? '#e8e8e8' : '#333333' });
    }

    syncEditor();
    // The document layer (every photo, shadow and date grid) is repainted only when something on it changed: the
    // project, the item nodes, the view, the crop / swap state, the theme or the stage size. A selection change, a
    // hover outline, the marquee or a guide repaints the ui layer alone. (Konva also redraws a layer by itself when a
    // node attribute changes; this explicit draw covers what lives outside attributes - custom scene / clip funcs.)
    const docState = `${view.x},${view.y},${view.scale}|${stage.width()}x${stage.height()}|${dark?.matches}|${ui.cropItem}|${drag?.mode === 'crop'}|${swappingId()}`;
    if (reconciled || docDirty || project !== drawnProject || docState !== drawnDocState) {
      drawnProject = project; drawnDocState = docState; docDirty = false;
      docLayer.batchDraw();
    }
    uiLayer.batchDraw();

    const off = computeOffscreen();
    if (off !== offscreen) {
      offscreen = off;
      for (const cb of [...offscreenCbs]) { try { cb(off); } catch (err) { console.error(err); } }
    }
    if (view.scale !== reportedZoom) {
      reportedZoom = view.scale;
      for (const cb of [...zoomCbs]) { try { cb(reportedZoom); } catch (err) { console.error(err); } }
    }
  }

  // ---------------- snapping (engine: src/snapping.ts) ----------------
  /** Snap targets (doc units): visible items inside the viewport that are not moving, + the frame. */
  function snapTargets(exclude: Set<string>, withFrame: boolean): { others: Box[]; frame: Box | null } {
    const p = getProject();
    const vp = viewportDoc();
    const others: Box[] = [];
    for (const it of p.items) {
      if (it.hidden || exclude.has(it.id) || it.frame.w <= 0 || it.frame.h <= 0) continue;
      const b = rotatedBounds(it.frame);
      if (intersects(b, vp)) others.push(b);
    }
    // sheets snap like items, so photos line up with the printable edges; so do the margin guides inside them
    for (const s of p.sheets) {
      const b = { x: s.x, y: s.y, w: s.w, h: s.h };
      if (intersects(b, vp)) others.push(b);
    }
    for (const b of sheetGuideBoxes(p)) if (intersects(b, vp)) others.push(b);
    let f: Box | null = withFrame ? p.canvas.frame : null;
    // Without a canvas frame, the sheet under the moving items stands in for it: the always-on distance markers
    // then measure to that sheet's edges (spacing() only measures to a frame the box lies inside).
    if (withFrame && !f && p.sheets.length && exclude.size) {
      const moving = unionBox(p.items.filter(it => exclude.has(it.id) && !it.hidden).map(it => rotatedBounds(it.frame)));
      const s = moving ? sheetAt(p, moving.x + moving.w / 2, moving.y + moving.h / 2) : null;
      if (s) f = s;
    }
    return { others, frame: f ? { x: f.x, y: f.y, w: f.w, h: f.h } : null };
  }
  const snapThreshold = () => SNAP_PX / view.scale;

  /** Small label (screen-constant size) centred on a doc point. */
  function label(x: number, y: number, text: string, color: string, opts: { pill?: boolean; topLeft?: boolean; name?: string } = {}) {
    const k = 1 / view.scale;
    const t = new Konva.Text({ text, fontSize: 11, fontFamily: 'system-ui, sans-serif', fill: '#ffffff', padding: opts.pill ? 3 : 2, listening: false });
    const w = t.width() + (opts.pill ? 4 : 0), h = t.height();
    const ox = opts.topLeft ? 0 : -w / 2, oy = opts.topLeft ? 0 : -h / 2;
    const g = new Konva.Group({ name: opts.name ?? 'guide-label', x, y, scaleX: k, scaleY: k, listening: false });
    g.add(new Konva.Rect({
      x: ox, y: oy, width: w, height: h, fill: color, cornerRadius: opts.pill ? h / 2 : 2, listening: false,
      ...(opts.pill ? { stroke: 'rgba(255,255,255,0.7)', strokeWidth: 1 } : {}), // legible on the dark pasteboard too
    }));
    t.setAttrs({ x: ox + (opts.pill ? 2 : 0), y: oy });
    g.add(t);
    guides.add(g);
  }
  function line(points: number[], color: string, name = 'guide', dash?: number[]) {
    guides.add(new Konva.Line({ name, points, stroke: color, strokeWidth: 1, strokeScaleEnabled: false, dash, listening: false }));
  }
  /** Draw engine guides: lines thin magenta, gap bars magenta + label, size markers '=' label, measure lines red + px. */
  function drawGuides(gs: readonly Guide[]) {
    guides.destroyChildren();
    for (const g of gs) drawGuide(g);
    uiLayer.batchDraw();
  }
  function drawGuide(g: Guide) {
    const k = 1 / view.scale, tick = 4 * k;
    const horiz = Math.abs(g.y2 - g.y1) <= Math.abs(g.x2 - g.x1);
    const mxp = (g.x1 + g.x2) / 2, myp = (g.y1 + g.y2) / 2;
    // perpendicular end ticks of a bar
    const ticks = (color: string, name: string) => {
      if (horiz) { line([g.x1, g.y1 - tick, g.x1, g.y1 + tick], color, name); line([g.x2, g.y2 - tick, g.x2, g.y2 + tick], color, name); }
      else { line([g.x1 - tick, g.y1, g.x1 + tick, g.y1], color, name); line([g.x2 - tick, g.y2, g.x2 + tick, g.y2], color, name); }
    };
    switch (g.kind) {
      case 'line':
        line([g.x1, g.y1, g.x2, g.y2], GUIDE);
        break;
      case 'gap':
        line([g.x1, g.y1, g.x2, g.y2], GUIDE, 'guide-gap');
        ticks(GUIDE, 'guide-gap');
        label(mxp + (horiz ? 0 : 14 * k), myp + (horiz ? -12 * k : 0), g.label, GUIDE);
        break;
      case 'size': {
        // equal width/height marker: '=' badge on the matched edge (offset outward from the box)
        line([g.x1, g.y1, g.x2, g.y2], GUIDE, 'guide-size', [3, 2]);
        const txt = g.label.startsWith('=') ? g.label : `= ${g.label}`;
        label(mxp + (horiz ? 0 : 18 * k), myp + (horiz ? 12 * k : 0), txt, GUIDE); // just inside the box, clear of handles
        break;
      }
      case 'measure':
        line([g.x1, g.y1, g.x2, g.y2], MEASURE, 'guide-measure');
        ticks(MEASURE, 'guide-measure');
        label(mxp, myp, g.label, MEASURE);
        break;
      case 'distance':
        line([g.x1, g.y1, g.x2, g.y2], DISTANCE, 'guide-distance');
        ticks(DISTANCE, 'guide-distance');
        label(mxp, myp, g.label, DISTANCE, { pill: true, name: 'guide-distance-label' });
        break;
    }
  }
  /**
   * Live overlay of a move / resize / frame-edit step, redrawn on every pointer step whether or not anything snapped:
   * the snap guides, the always-on distances from `box` (final, whole-pixel bounds) to its nearest neighbours / frame
   * edges — skipped where a magenta matched-gap bar already covers the same segment — and a small X,Y or W×H label
   * just outside the box's bottom-right corner.
   */
  function drawLive(snapGs: readonly Guide[], box: Box | null, t: SnapTargets, text: string) {
    guides.destroyChildren();
    if (box) {
      const gaps = snapGs.filter(g => g.kind === 'gap');
      const same = (a: Guide, b: Guide) => Math.abs(a.x1 - b.x1) < 1e-6 && Math.abs(a.y1 - b.y1) < 1e-6 && Math.abs(a.x2 - b.x2) < 1e-6 && Math.abs(a.y2 - b.y2) < 1e-6;
      for (const g of spacing(box, t)) if (!gaps.some(q => same(q, g))) drawGuide(g);
    }
    for (const g of snapGs) drawGuide(g);
    if (box && text) {
      const k = 1 / view.scale;
      label(box.x + box.w + 8 * k, box.y + box.h + 8 * k, text, DIMS, { pill: true, topLeft: true, name: 'guide-dims' });
    }
    uiLayer.batchDraw();
  }
  const fmt = (v: number) => String(Math.round(v * 10) / 10);

  /** Alt held + one item selected + hovering another item (not dragging) → red distance lines (Figma). */
  function drawMeasure() {
    const sel = getUI().selection;
    const a = sel.length === 1 ? getItem(sel[0]) : undefined;
    const b = altDown && hoverDoc && a && !a.hidden && !drag ? itemAtDoc(hoverDoc, it => !it.hidden && it.id !== a.id) : null;
    if (!a || !b) {
      if (measuring) { measuring = false; guides.destroyChildren(); }
      return;
    }
    measuring = true;
    drawGuides(measure(rotatedBounds(a.frame), rotatedBounds(b.frame)));
  }

  // ---------------- resize: ratio lock + snapping (boundBoxFunc) ----------------
  /**
   * Recomputes the box from the gesture's start box: the dragged edge(s) follow Konva's free proposal, the opposite
   * edges stay fixed (Alt: centred). Ratio lock (Ctrl/Cmd or Shift on any anchor; item corners always) scales from
   * the dominant axis. Snapping (not while Space is held; rotation ≡ 0 mod 90) goes through snapResize: edges,
   * centres, equal gaps and equal sizes of the visible items within SNAP_PX screen px.
   */
  function resizeBox(t: Konva.Transformer, oldBox: TBox, newBox: TBox): TBox {
    const anchor = t.getActiveAnchor() ?? '';
    const m = MIN_SIZE * view.scale;
    if (!rs || !anchor || anchor.startsWith('rotater')) {
      if (rs) rs.snapGuides = [];
      return Math.abs(newBox.width) < m || Math.abs(newBox.height) < m ? oldBox : newBox;
    }
    if (!rs.start) rs.start = { ...oldBox };
    const s = rs.start;
    const r = s.rotation, co = Math.cos(r), si = Math.sin(r);
    const u = { x: co, y: si }, v = { x: -si, y: co };
    const W0 = s.width, H0 = s.height;
    const px = newBox.x - s.x, py = newBox.y - s.y;
    const nl = px * u.x + py * u.y, nt = px * v.x + py * v.y;
    const mx = anchor.includes('left') ? 'lo' : anchor.includes('right') ? 'hi' : null;
    const my = anchor.includes('top') ? 'lo' : anchor.includes('bottom') ? 'hi' : null;
    const corner = !!(mx && my);
    const centered = altDown;
    const ratio = ctrlDown || shiftDown || (rs.kind === 'items' && corner);
    rs.ratio = ratio;
    const X: Axis = { lo: 0, hi: W0, size0: W0, moving: mx, vec: u };
    const Y: Axis = { lo: 0, hi: H0, size0: H0, moving: my, vec: v };
    if (mx === 'lo') X.lo = nl; else if (mx === 'hi') X.hi = nl + newBox.width;
    if (my === 'lo') Y.lo = nt; else if (my === 'hi') Y.hi = nt + newBox.height;
    if (centered) for (const ax of [X, Y]) {
      if (ax.moving === 'lo') ax.hi = ax.size0 - ax.lo; else if (ax.moving === 'hi') ax.lo = ax.size0 - ax.hi;
    }
    const setSize = (ax: Axis, size: number) => {
      if (centered || !ax.moving) { ax.lo = (ax.size0 - size) / 2; ax.hi = ax.lo + size; }
      else if (ax.moving === 'lo') ax.lo = ax.hi - size;
      else ax.hi = ax.lo + size;
    };
    // unsnapped proposal (ratio lock + min size)
    if (!ratio) {
      for (const ax of [X, Y]) if (ax.moving && ax.hi - ax.lo < m) setSize(ax, m);
    } else {
      let drv: Axis, oth: Axis;
      if (corner) {
        const sx = (X.hi - X.lo) / W0, sy = (Y.hi - Y.lo) / H0;
        [drv, oth] = Math.abs(sx - 1) >= Math.abs(sy - 1) ? [X, Y] : [Y, X];
      } else [drv, oth] = mx ? [X, Y] : [Y, X];
      let k = (drv.hi - drv.lo) / drv.size0;
      const kmin = Math.max(m / W0, m / H0);
      if (!(k >= kmin)) k = kmin;
      setSize(drv, k * drv.size0);
      setSize(oth, k * oth.size0);
    }
    let gs: readonly Guide[] = [];
    const snapOn = !snapOff() && Math.abs(Math.sin(2 * r)) < 1e-3;
    if (snapOn) {
      // local (abs px, relative to the start box) ↔ doc box; a 0/90/180/270° box's local axes are doc axes
      const absOf = (lx: number, ly: number) => ({ x: s.x + lx * u.x + ly * v.x, y: s.y + lx * u.y + ly * v.y });
      const toDoc = (lx0: number, ly0: number, lx1: number, ly1: number): Box => {
        const a = localToDoc(absOf(lx0, ly0)), b = localToDoc(absOf(lx1, ly1));
        return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
      };
      const edgeOf = (vec: Pt, side: 'lo' | 'hi'): Edge => {
        const e: Edge = Math.abs(vec.x) > 0.5 ? (vec.x > 0 ? 'left' : 'right') : (vec.y > 0 ? 'top' : 'bottom');
        if (side === 'lo') return e;
        return e === 'left' ? 'right' : e === 'right' ? 'left' : e === 'top' ? 'bottom' : 'top';
      };
      const edges: Partial<Record<Edge, boolean>> = {};
      if (mx) edges[edgeOf(u, mx)] = true;
      if (my) edges[edgeOf(v, my)] = true;
      const start = toDoc(0, 0, W0, H0), prop = toDoc(X.lo, Y.lo, X.hi, Y.hi);
      const res = snapResize(start, prop, snapTargets(rs.exclude, rs.kind === 'items'), snapThreshold(), { edges, keepRatio: ratio, centered });
      const b = res.box;
      const q0 = { x: b.x * view.scale + view.x, y: b.y * view.scale + view.y };
      const q1 = { x: (b.x + b.w) * view.scale + view.x, y: (b.y + b.h) * view.scale + view.y };
      const loc = (q: Pt) => ({ x: (q.x - s.x) * u.x + (q.y - s.y) * u.y, y: (q.x - s.x) * v.x + (q.y - s.y) * v.y });
      const l0 = loc(q0), l1 = loc(q1);
      const nx0 = Math.min(l0.x, l1.x), nx1 = Math.max(l0.x, l1.x), ny0 = Math.min(l0.y, l1.y), ny1 = Math.max(l0.y, l1.y);
      if (nx1 - nx0 >= m - 1e-6 && ny1 - ny0 >= m - 1e-6) {
        X.lo = nx0; X.hi = nx1; Y.lo = ny0; Y.hi = ny1;
        gs = res.guides;
      }
    }
    rs.snapGuides = [...gs]; // drawn with the live spacing after the step is baked to whole pixels (transform handler)
    return {
      x: s.x + X.lo * u.x + Y.lo * v.x, y: s.y + X.lo * u.y + Y.lo * v.y,
      width: X.hi - X.lo, height: Y.hi - Y.lo, rotation: r,
    };
  }
  /** Re-run the active gesture with the current modifier state (Ctrl/Shift/Alt/Space pressed mid-drag). */
  function refreshTransform() {
    if (!lastMouse) return;
    if (rs) {
      const init = (dx: number): MouseEventInit => ({
        clientX: lastMouse!.x + dx, clientY: lastMouse!.y, bubbles: true,
        ctrlKey: ctrlDown, metaKey: false, shiftKey: shiftDown, altKey: altDown,
      });
      window.dispatchEvent(new MouseEvent('mousemove', init(1)));
      window.dispatchEvent(new MouseEvent('mousemove', init(0)));
    } else if (drag && (drag.mode === 'move' || drag.mode === 'frame') && drag.started) {
      moveTo(drag, toLocal(lastMouse.x, lastMouse.y));
    }
  }

  // ---------------- transformer → frames ----------------
  tr.on('transformstart', () => {
    trKey = `transform:${++gesture}`;
    tr.centeredScaling(altDown);
    const starts = new Map<string, Box>();
    for (const n of tr.nodes()) { const it = getItem(n.id()); if (it) starts.set(it.id, { x: it.frame.x, y: it.frame.y, w: it.frame.w, h: it.frame.h }); }
    rs = { kind: 'items', start: null, exclude: new Set(tr.nodes().map(n => n.id())), ratio: false, starts, snapGuides: [] };
  });
  tr.on('transform', (e) => {
    const ns = tr.nodes();
    if (e.target !== ns[ns.length - 1]) return; // Konva fires once per node; bake once per step
    const rotating = (tr.getActiveAnchor() ?? '').startsWith('rotater');
    const ratio = !!rs?.ratio && !rotating;
    const updates: { id: string; frame: FrameRect }[] = [];
    const fonts: { id: string; fontSize: number }[] = [];
    for (const n of ns) {
      const it = getItem(n.id());
      if (!it) continue;
      const f = it.frame;
      const sx = Math.abs(n.scaleX()), sy = Math.abs(n.scaleY());
      const w = Math.max(MIN_SIZE, f.w * sx), h = Math.max(MIN_SIZE, f.h * sy);
      const cx = n.x(), cy = n.y();
      // whole pixels (x, y, w, h of the unrotated frame; rotation 0.1° unless on a 15° snap). The node is put on
      // exactly the committed values, so what is seen while dragging is what is committed (no jump on release).
      const raw = { x: cx - w / 2, y: cy - h / 2, w, h };
      const b = roundResize(raw, rs?.starts.get(it.id) ?? { x: f.x, y: f.y, w: f.w, h: f.h }, ratio);
      const rot = rotating ? normRot(roundRotation(n.rotation())) : f.rotation;
      n.setAttrs({ x: b.x + b.w / 2, y: b.y + b.h / 2, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0, offsetX: b.w / 2, offsetY: b.h / 2, rotation: rot });
      updates.push({ id: it.id, frame: { x: b.x, y: b.y, w: b.w, h: b.h, rotation: rot } });
      const fy = b.h / f.h;
      if (it.kind === 'text' && it.text && ratio && Math.abs(fy - 1) > 1e-9) fonts.push({ id: it.id, fontSize: Math.max(1, it.text.fontSize * fy) });
    }
    batch(() => {
      for (const f of fonts) actions.updateItem(f.id, { text: { fontSize: f.fontSize } }, trKey || true);
      if (updates.length) actions.setFrames(updates, trKey || true);
    });
    if (!rs) return;
    const frames = updates.map(u => getItem(u.id)?.frame).filter((f): f is FrameRect => !!f);
    const box = unionBox(frames.map(f => rotatedBounds(f)));
    const one = frames.length === 1 ? frames[0] : null;
    const text = rotating ? (one ? `${fmt(one.rotation)}°` : '')
      : one ? `${fmt(one.w)} × ${fmt(one.h)}` : box ? `${fmt(box.w)} × ${fmt(box.h)}` : '';
    if (!rotating) { drawLive(rs.snapGuides, box, snapTargets(rs.exclude, true), text); return; }
    guides.destroyChildren(); // rotating: just the angle label
    if (box && text) label(box.x + box.w + 8 / view.scale, box.y + box.h + 8 / view.scale, text, DIMS, { pill: true, topLeft: true, name: 'guide-dims' });
    uiLayer.batchDraw();
  });
  tr.on('transformend', () => { trKey = ''; rs = null; guides.destroyChildren(); render(); });

  // frame editing transformer → actions.setFrame
  let frameKey = '';
  frameTr.on('transformstart', () => {
    frameKey = `frame:${++gesture}`;
    frameTr.centeredScaling(altDown);
    const f = getProject().canvas.frame;
    const starts = new Map<string, Box>(f ? [['', { x: f.x, y: f.y, w: f.w, h: f.h }]] : []);
    rs = { kind: 'frame', start: null, exclude: new Set(), ratio: false, starts, snapGuides: [] };
  });
  frameProxy.on('transform', () => {
    const w = Math.max(MIN_SIZE, frameProxy.width() * Math.abs(frameProxy.scaleX()));
    const h = Math.max(MIN_SIZE, frameProxy.height() * Math.abs(frameProxy.scaleY()));
    const raw = { x: frameProxy.x(), y: frameProxy.y(), w, h };
    const b = roundResize(raw, rs?.starts.get('') ?? raw, !!rs?.ratio);
    frameProxy.setAttrs({ x: b.x, y: b.y, scaleX: 1, scaleY: 1, width: b.w, height: b.h, rotation: 0 });
    actions.setFrame(b, frameKey || true);
    if (rs) drawLive(rs.snapGuides, b, snapTargets(new Set(), false), `${b.w} × ${b.h}`);
  });
  frameTr.on('transformend', () => { frameKey = ''; rs = null; guides.destroyChildren(); render(); });

  // ---------------- layout-group gutters ----------------
  function groupById(id: string): LayoutGroup | null {
    return (getProject().groups ?? []).find(g => g.id === id) ?? null;
  }
  function groupOf(id: string | null | undefined): LayoutGroup | null {
    const it = id ? getItem(id) : undefined;
    return it?.groupId ? groupById(it.groupId) : null;
  }
  /** Gaps between adjacent members of a group (member right/bottom edge + gap ≈ neighbour left/top edge). */
  function groupGutters(g: LayoutGroup): Gutter[] {
    const project = getProject();
    if (gutterCache && gutterCache.project === project && gutterCache.groupId === g.id) return gutterCache.list;
    const list = computeGutters(g);
    gutterCache = { project, groupId: g.id, list };
    return list;
  }
  function computeGutters(g: LayoutGroup): Gutter[] {
    const ms = g.itemIds.map(id => getItem(id)).filter((it): it is Item => !!it && !it.hidden && it.groupId === g.id);
    const tol = Math.max(1, g.gap * 0.25 + 0.5);
    const out: Gutter[] = [];
    const add = (axis: 'x' | 'y', at: number, a: string, b: string, lo: number, hi: number) => {
      for (const gu of out) {
        if (gu.axis !== axis || Math.abs(gu.at - at) > 0.75) continue;
        if (lo <= gu.hi + g.gap + tol && hi >= gu.lo - g.gap - tol) {
          gu.lo = Math.min(gu.lo, lo); gu.hi = Math.max(gu.hi, hi); gu.pairs.push({ a, b, lo, hi });
          return;
        }
      }
      out.push({ groupId: g.id, axis, at, lo, hi, pairs: [{ a, b, lo, hi }] });
    };
    for (const A of ms) for (const B of ms) {
      if (A === B) continue;
      const a = A.frame, b = B.frame;
      if (Math.abs(b.x - (a.x + a.w) - g.gap) <= tol) {
        const lo = Math.max(a.y, b.y), hi = Math.min(a.y + a.h, b.y + b.h);
        if (hi - lo > 1) add('x', (a.x + a.w + b.x) / 2, A.id, B.id, lo, hi);
      }
      if (Math.abs(b.y - (a.y + a.h) - g.gap) <= tol) {
        const lo = Math.max(a.x, b.x), hi = Math.min(a.x + a.w, b.x + b.w);
        if (hi - lo > 1) add('y', (a.y + a.h + b.y) / 2, A.id, B.id, lo, hi);
      }
    }
    return out;
  }
  /** Group whose gutters are shown: the selection's (single group), else the hovered item's. */
  function activeGutters(): Gutter[] {
    const ui = getUI();
    if (ui.cropItem || ui.editingText || ui.editingFrame) return [];
    if (drag?.mode === 'gutter') { const g = groupById(drag.g.groupId); return g ? groupGutters(g) : []; }
    if (drag) return [];
    const groups = new Set(ui.selection.map(id => groupOf(id)).filter((g): g is LayoutGroup => !!g));
    let g: LayoutGroup | null = groups.size === 1 ? [...groups][0] : null;
    if (!g && hoverDoc) g = groupOf(itemAtDoc(hoverDoc)?.id);
    return g ? groupGutters(g) : [];
  }
  function gutterAt(p: Pt): Gutter | null {
    for (const gu of activeGutters()) {
      const hw = Math.max(4 / view.scale, (groupById(gu.groupId)?.gap ?? 0) / 2);
      const along = gu.axis === 'x' ? p.y : p.x, across = gu.axis === 'x' ? p.x : p.y;
      if (Math.abs(across - gu.at) <= hw && along >= gu.lo && along <= gu.hi) return gu;
    }
    return null;
  }
  /** Rebuilds the gutter bars when they differ from what is drawn. Returns whether anything changed. */
  function drawGutters(): boolean {
    const k = 1 / view.scale;
    const active = drag?.mode === 'gutter' ? { axis: drag.g.axis, at: drag.g.at + drag.applied } : hoverGutter;
    const list = activeGutters();
    // the list is memoised per project + group, so its identity stands for its content
    const key = list.length ? `${gutterCache?.groupId}|${view.scale}|${active ? `${active.axis}${active.at}` : ''}` : '';
    if (key === guttersKey && (list === drawnGutters || (!list.length && !drawnGutters?.length))) return false;
    guttersKey = key; drawnGutters = list;
    gutters.destroyChildren();
    for (const gu of list) {
      const on = !!active && active.axis === gu.axis && Math.abs(active.at - gu.at) < 0.75;
      const t = (on ? 4 : 3) * k;
      const r = gu.axis === 'x'
        ? { x: gu.at - t / 2, y: gu.lo, width: t, height: gu.hi - gu.lo }
        : { x: gu.lo, y: gu.at - t / 2, width: gu.hi - gu.lo, height: t };
      gutters.add(new Konva.Rect({ name: 'gutter', ...r, fill: ACCENT, opacity: on ? 0.95 : 0.55, listening: false }));
    }
    return true;
  }
  /** Drive store.moveGutter to a total displacement of `total` doc units from the gesture start. */
  function applyGutter(d: GutterDrag, total: number) {
    const want = total - d.applied;
    if (Math.abs(want) < 1e-9) return;
    const got = actions.moveGutter(d.g.groupId, { axis: d.g.axis, at: d.g.at + d.applied, ids: d.ids }, want, { onlyNeighbours: !!d.ids }, true);
    if (typeof got === 'number' && Number.isFinite(got)) d.applied += got;
  }

  // ---------------- context menu (src/ctxmenu.ts: roles + keyboard) ----------------
  function closeMenu() { menu?.close(); }
  function kindName(it: Item) {
    if (it.kind === 'photo') return ctx.getAsset(it.assetId ?? '')?.name ?? 'Photo';
    if (it.kind === 'text') return 'Text: ' + (it.text?.content.split('\n')[0] ?? '').slice(0, 24);
    return 'Calendar';
  }
  function openMenu(clientX: number, clientY: number) {
    closeMenu();
    const p = clientToDoc(clientX, clientY);
    const under = itemsAtDoc(p, it => !it.hidden);
    const top = under.find(selectable);
    if (top && !getUI().selection.includes(top.id)) actions.select([top.id]);
    const sel = getUI().selection.filter(id => getItem(id));
    const has = sel.length > 0;
    const one = sel.length === 1 ? getItem(sel[0]) : undefined;
    const entries: MenuEntry[] = [];
    if (under.length > 1 || (under.length === 1 && !has)) {
      entries.push({
        label: 'Select layer', sub: under.map(it => ({
          label: kindName(it) + (it.locked ? ' (locked)' : ''), id: it.id, checked: getUI().selection.includes(it.id),
          action: () => actions.select([it.id]),
          onActive: (on: boolean) => { hoverId = on ? it.id : hoverId === it.id ? null : hoverId; schedule(); },
        })),
      }, 'sep');
    }
    if (has) {
      entries.push(
        { label: 'Copy', hint: MOD + 'C', action: () => actions.copy(sel) },
        { label: 'Paste', hint: MOD + 'V', action: () => { actions.paste(); } },
        { label: 'Duplicate', hint: MOD + 'D', action: () => { actions.duplicate(sel); } },
        { label: 'Delete', hint: 'Del', action: () => actions.remove(sel) },
        'sep',
      );
      if (one?.kind === 'photo' && !one.locked) entries.push({ label: 'Crop', hint: 'Double-click', action: () => actions.setCropItem(one.id) });
      if (one?.kind === 'text' && !one.locked) entries.push({ label: 'Edit text', hint: 'Double-click', action: () => actions.setEditingText(one.id) });
      entries.push(...(ctx.menuExtras?.(sel, p) ?? []), 'sep',
        { label: 'Bring to front', hint: MOD + 'Shift+]', action: () => actions.reorder(sel, 'front') },
        { label: 'Bring forward', hint: MOD + ']', action: () => actions.reorder(sel, 'forward') },
        { label: 'Send backward', hint: MOD + '[', action: () => actions.reorder(sel, 'backward') },
        { label: 'Send to back', hint: MOD + 'Shift+[', action: () => actions.reorder(sel, 'back') },
        'sep',
      );
      const allLocked = sel.every(id => getItem(id)?.locked);
      entries.push(
        { label: 'Lock', checked: allLocked, action: () => batch(() => { for (const id of sel) actions.updateItem(id, { locked: !allLocked }); }) },
        { label: 'Hide', action: () => batch(() => { for (const id of sel) actions.updateItem(id, { hidden: true }); }) },
      );
    } else {
      entries.push(
        { label: 'Paste', hint: MOD + 'V', action: () => { actions.paste(); } },
        { label: 'Select all', hint: MOD + 'A', action: () => actions.selectAll() },
        'sep',
        ...(ctx.menuExtras?.(sel, p) ?? []),
        { label: 'Fit view', hint: MOD + '0', action: fitView },
      );
    }
    const m = openContextMenu(clientX, clientY, entries, () => {
      if (menu === m) menu = null;
      if (hoverId) { hoverId = null; schedule(); }
    });
    menu = m;
  }
  function onContextMenu(e: MouseEvent) {
    if (onOverlay(e)) return;
    e.preventDefault();
    if (getUI().editingFrame || editor || drag) return;
    openMenu(e.clientX, e.clientY);
  }

  // ---------------- text editor overlay ----------------
  function finishEdit(commit: boolean) {
    const ed = editor;
    if (!ed) return;
    editor = null;
    const value = ed.ta.value;
    ed.ta.remove();
    batch(() => {
      const it = getItem(ed.id);
      if (commit && it?.text && value !== it.text.content) actions.updateItem(ed.id, { text: { content: value } });
      if (getUI().editingText === ed.id) actions.setEditingText(null);
    });
    render();
  }
  function openEditor(id: string) {
    const it = getItem(id);
    if (!it?.text) return;
    const ta = document.createElement('textarea');
    ta.value = it.text.content;
    ta.spellcheck = false;
    ta.setAttribute('data-tych-text-editor', id);
    container.appendChild(ta);
    editor = { id, ta };
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(false); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishEdit(true); }
    });
    ta.addEventListener('keyup', e => e.stopPropagation());
    ta.addEventListener('pointerdown', e => e.stopPropagation());
    ta.addEventListener('wheel', e => e.stopPropagation());
    ta.addEventListener('dblclick', e => e.stopPropagation());
    ta.addEventListener('contextmenu', e => e.stopPropagation());
    ta.addEventListener('input', () => positionEditor());
    ta.addEventListener('blur', () => { if (editor?.ta === ta) finishEdit(true); });
    positionEditor();
    ta.focus();
    ta.select();
  }
  function positionEditor() {
    if (!editor) return;
    const it = getItem(editor.id);
    if (!it?.text) return;
    const t = it.text, f = it.frame, s = view.scale, ta = editor.ta;
    const w = f.w * s, h = f.h * s;
    Object.assign(ta.style, {
      position: 'absolute', left: `${view.x + f.x * s}px`, top: `${view.y + f.y * s}px`, width: `${w}px`,
      minHeight: `${h}px`, margin: '0', padding: '0', border: 'none', outline: `1px dashed ${ACCENT}`,
      background: 'transparent', resize: 'none', overflow: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
      fontFamily: t.fontFamily, fontSize: `${t.fontSize * s}px`, fontWeight: t.bold ? 'bold' : 'normal',
      fontStyle: t.italic ? 'italic' : 'normal', color: t.color, textAlign: t.align, lineHeight: String(t.lineHeight),
      transformOrigin: `${w / 2}px ${h / 2}px`, transform: `rotate(${f.rotation}deg)`, zIndex: '10', boxSizing: 'content-box',
      opacity: String(it.style.opacity), userSelect: 'text',
    } as Partial<CSSStyleDeclaration>);
    ta.style.height = '0px';
    ta.style.height = `${Math.max(h, ta.scrollHeight)}px`;
  }
  function syncEditor() {
    const want = getUI().editingText;
    const ok = want && getItem(want)?.kind === 'text' ? want : null;
    if (editor && editor.id !== ok) { const ed = editor; editor = null; ed.ta.remove(); } // cleared/changed externally
    if (ok && !editor) {
      if (opening === ok) return;
      opening = ok;
      // open after the current store dispatch finishes
      queueMicrotask(() => {
        opening = null;
        if (!editor && !destroyed && getUI().editingText === ok) { openEditor(ok); render(); }
      });
    } else positionEditor();
  }

  // ---------------- pointer interaction ----------------
  function setCursor(c: string) { if (container.style.cursor !== c) container.style.cursor = c; }
  function capture(id: number) { try { container.setPointerCapture(id); } catch { /* synthetic */ } }
  const gutterCursor = (g: Gutter) => (g.axis === 'x' ? 'col-resize' : 'row-resize');

  /** Buttons and bars laid over the stage (Recenter, recovery bar) handle their own pointer events. */
  const onOverlay = (e: Event) => e.target instanceof Node && !stage.content.contains(e.target);

  function onPointerDown(e: PointerEvent) {
    if (drag || onOverlay(e)) return;
    closeMenu();
    altDown = e.altKey; shiftDown = e.shiftKey;
    const local = toLocal(e.clientX, e.clientY);
    if (editor) finishEdit(true);
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      e.preventDefault();
      drag = { mode: 'view', pointerId: e.pointerId, sx: local.x, sy: local.y, vx: view.x, vy: view.y };
      capture(e.pointerId);
      setCursor('grabbing');
      return;
    }
    if (e.button !== 0) return;
    const p = localToDoc(local);
    const ui = getUI();
    if (ui.editingFrame) {
      // items are not interactive while editing the frame; drag inside the frame moves it
      if (onTransformer(local, frameTr)) return;
      const f = getProject().canvas.frame;
      if (f && insideBox(f, p)) {
        drag = { mode: 'frame', pointerId: e.pointerId, s0: local, p0: p, started: false, f0: { ...f }, key: `framemove:${++gesture}` };
        capture(e.pointerId);
      }
      return;
    }
    const part = transformerPart(local, tr);
    if (part && part !== 'body') return; // anchor / rotater: Konva handles it
    if (ui.cropItem) {
      const ci = getItem(ui.cropItem);
      if (ci && !ci.hidden && ci.crop && insideItem(ci, p)) {
        drag = { mode: 'crop', pointerId: e.pointerId, id: ci.id, p0: p, ox: ci.crop.offsetX, oy: ci.crop.offsetY, key: `crop:${++gesture}` };
        capture(e.pointerId);
        setCursor('move');
        render();
        return;
      }
      actions.setCropItem(null); // click outside applies the crop
    }
    const gu = gutterAt(p);
    if (gu) {
      const along = gu.axis === 'x' ? p.y : p.x;
      const pair = gu.pairs.find(q => along >= q.lo && along <= q.hi) ?? gu.pairs[0];
      drag = {
        mode: 'gutter', pointerId: e.pointerId, s0: local, p0: p, started: false, g: gu,
        ids: e.shiftKey ? [pair.a, pair.b] : undefined, applied: 0, key: `gutter:${++gesture}`,
      };
      capture(e.pointerId);
      setCursor(gutterCursor(gu));
      return;
    }
    const hit = itemAtDoc(p);
    const mod = e.ctrlKey || e.metaKey;
    if (hit) {
      let click: MoveDrag['click'] = null, special: MoveDrag['special'] = null;
      if (e.altKey && !mod && !e.shiftKey) {
        // Alt-drag duplicates the selection (or the hit item); a plain Alt+click just selects
        special = 'dup';
        if (!getUI().selection.includes(hit.id)) actions.select([hit.id]);
      } else if (mod && !e.shiftKey && hit.kind === 'photo') {
        // Ctrl/Cmd+click toggles (on release), Ctrl/Cmd-drag onto another photo swaps the photos
        click = 'toggle'; special = 'swap';
      } else if (e.shiftKey || mod) {
        actions.toggleSelect(hit.id);
        if (!getUI().selection.includes(hit.id)) return; // toggled off: no drag
      } else if (!getUI().selection.includes(hit.id)) actions.select([hit.id]);
      const sel = getUI().selection.includes(hit.id) ? getUI().selection : [hit.id];
      const frames = sel.map(id => getItem(id)).filter(movable).map(it => ({ id: it.id, frame: { ...it.frame } }));
      const bounds = unionBox(frames.map(f => rotatedBounds(f.frame)));
      drag = {
        mode: 'move', pointerId: e.pointerId, s0: local, p0: p, started: false, frames, bounds, key: `move:${++gesture}`,
        hit: hit.id, click, special, swapTarget: null, dup: null,
      };
    } else {
      const additive = e.shiftKey || mod;
      drag = { mode: 'marquee', pointerId: e.pointerId, s0: local, started: false, base: additive ? [...getUI().selection] : [], additive };
    }
    capture(e.pointerId);
  }

  /** Apply a started move / frame-move drag for a pointer at `local` (also re-run when Space toggles mid-drag). */
  function moveTo(d: Drag, local: Pt) {
    const p = localToDoc(local);
    if (d.mode === 'frame') {
      setCursor('move');
      let dx = p.x - d.p0.x, dy = p.y - d.p0.y;
      const t = snapTargets(new Set(), false);
      let gs: Guide[] = [];
      if (!snapOff()) {
        const sn = snapMove({ x: d.f0.x + dx, y: d.f0.y + dy, w: d.f0.w, h: d.f0.h }, t, snapThreshold());
        dx += sn.dx; dy += sn.dy;
        gs = sn.guides;
      }
      const nf = { ...d.f0, x: Math.round(d.f0.x + dx), y: Math.round(d.f0.y + dy) }; // whole pixels, after snapping
      actions.setFrame(nf, d.key);
      drawLive(gs, nf, t, `${fmt(nf.x)}, ${fmt(nf.y)}`);
      return;
    }
    if (d.mode !== 'move') return;
    if (d.special === 'swap') {
      // the photo follows the pointer visually only; drop target = photo under the pointer
      setCursor('grabbing');
      const it = getItem(d.hit), g = nodes.get(d.hit);
      if (!it || !g) return;
      const f = it.frame;
      g.setAttrs({ x: f.x + f.w / 2 + p.x - d.p0.x, y: f.y + f.h / 2 + p.y - d.p0.y, opacity: it.style.opacity * 0.7 });
      const t = itemAtDoc(p, x => selectable(x) && x.kind === 'photo' && x.id !== d.hit);
      d.swapTarget = t?.id ?? null;
      docDirty = true;
      render();
      return;
    }
    if (!d.bounds) return;
    setCursor(d.dup ? 'copy' : 'move');
    let dx = p.x - d.p0.x, dy = p.y - d.p0.y;
    const ids = d.dup ? d.dup.to : d.frames.map(f => f.id);
    const excl = new Set([...ids, ...d.frames.map(f => f.id)]);
    if (d.dup) for (const id of d.dup.from) excl.delete(id); // Alt-drag: the originals stay put and are targets
    const t = snapTargets(excl, true);
    let gs: Guide[] = [];
    if (!snapOff()) {
      const sn = snapMove({ ...d.bounds, x: d.bounds.x + dx, y: d.bounds.y + dy }, t, snapThreshold());
      dx += sn.dx; dy += sn.dy;
      gs = sn.guides;
    }
    // whole pixels after snapping: one integer delta for the whole selection, chosen so the (snapped) bounds land on
    // the rounded position — integer snapped edges are kept exactly; every frame ends on integer x,y
    const ix = Math.round(d.bounds.x + dx) - Math.round(d.bounds.x), iy = Math.round(d.bounds.y + dy) - Math.round(d.bounds.y);
    const next = d.frames.map((f, i) => ({ id: ids[i], frame: { x: Math.round(f.frame.x) + ix, y: Math.round(f.frame.y) + iy } }));
    actions.setFrames(next, d.key);
    const finals = d.frames.map((f, i) => ({ ...f.frame, ...next[i].frame }));
    const box = unionBox(finals.map(f => rotatedBounds(f)));
    const pos = finals.length === 1 ? finals[0] : box;
    drawLive(gs, box, t, pos ? `${fmt(pos.x)}, ${fmt(pos.y)}` : '');
  }

  function onPointerMove(e: PointerEvent) {
    altDown = e.altKey;
    const local = toLocal(e.clientX, e.clientY);
    if (!drag) {
      hoverDoc = localToDoc(local);
      if (spaceDown) { setCursor('grab'); return; }
      const ui = getUI();
      const p = hoverDoc;
      if (ui.editingFrame) {
        const f = getProject().canvas.frame;
        setCursor(f && insideBox(f, p) && !onTransformer(local, frameTr) ? 'move' : '');
        return;
      }
      const part = transformerPart(local, tr);
      const gu = part && part !== 'body' ? null : gutterAt(p);
      hoverGutter = gu;
      const ci = ui.cropItem ? getItem(ui.cropItem) : undefined;
      if (gu) setCursor(gutterCursor(gu));
      else setCursor((ci && insideItem(ci, p)) || itemAtDoc(p) ? 'move' : '');
      // hover-dependent overlays: gutters of the hovered group, Alt distance labels
      if (altDown || measuring || (getProject().groups?.length ?? 0) > 0) scheduleOverlay();
      return;
    }
    if (e.pointerId !== drag.pointerId) return;
    const d = drag;
    if (d.mode === 'view') {
      view.x = d.vx + (local.x - d.sx);
      view.y = d.vy + (local.y - d.sy);
      view.userZoomed = true;
      schedule();
      return;
    }
    if (d.mode === 'crop') {
      const it = getItem(d.id);
      if (!it?.crop || !it.assetId) return;
      const a = ctx.getAsset(it.assetId);
      const img = ctx.getImage(it.assetId);
      const iw = a && a.width > 0 ? a.width : img?.naturalWidth || 4;
      const ih = a && a.height > 0 ? a.height : img?.naturalHeight || 3;
      const f = it.frame;
      const pl = photoPlacement(f, iw, ih, it.crop, it.fit ?? 'cover');
      const ex = pl.w - f.w, ey = pl.h - f.h;
      const p = localToDoc(local);
      const dx = p.x - d.p0.x, dy = p.y - d.p0.y;
      const r = (f.rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      const lx = dx * c + dy * s, ly = -dx * s + dy * c; // pointer delta in the frame's local axes
      const offsetX = Math.abs(ex) > 1e-6 ? clamp(d.ox - lx / ex, 0, 1) : it.crop.offsetX;
      const offsetY = Math.abs(ey) > 1e-6 ? clamp(d.oy - ly / ey, 0, 1) : it.crop.offsetY;
      if (offsetX !== it.crop.offsetX || offsetY !== it.crop.offsetY) actions.updateItem(d.id, { crop: { offsetX, offsetY } }, d.key);
      return;
    }
    if (!d.started) {
      if (Math.hypot(local.x - d.s0.x, local.y - d.s0.y) < DRAG_THRESHOLD_PX) return;
      d.started = true;
      if (d.mode === 'move') {
        d.click = null;
        if (d.special === 'dup') {
          // Alt-drag: duplicate (the selection if the hit item is selected, else the hit item); copies follow the pointer
          const src = d.frames.map(f => f.id);
          let to: string[] = [];
          if (src.length) batch(() => { to = actions.duplicate(src); });
          if (src.length && to.length === src.length) d.dup = { from: src, to };
          else d.special = null;
        }
        if (d.special === 'swap') render();
      }
    }
    if (d.mode === 'marquee') {
      const x0 = Math.min(d.s0.x, local.x), y0 = Math.min(d.s0.y, local.y);
      const sw = Math.abs(local.x - d.s0.x), sh = Math.abs(local.y - d.s0.y);
      marquee.setAttrs({ x: x0, y: y0, width: sw, height: sh, visible: true });
      const a = localToDoc({ x: x0, y: y0 });
      const box = { x: a.x, y: a.y, w: sw / view.scale, h: sh / view.scale };
      const hits = getProject().items.filter(it => selectable(it) && intersects(box, rotatedBounds(it.frame))).map(it => it.id);
      const next = [...d.base, ...hits.filter(id => !d.base.includes(id))];
      const cur = getUI().selection;
      if (next.length !== cur.length || next.some((id, i) => id !== cur[i])) actions.select(next);
      else uiLayer.batchDraw();
      return;
    }
    if (d.mode === 'gutter') {
      const p = localToDoc(local);
      applyGutter(d, d.g.axis === 'x' ? p.x - d.p0.x : p.y - d.p0.y);
      render();
      return;
    }
    moveTo(d, local);
  }

  function endDrag(e: PointerEvent, cancelled: boolean) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    try { container.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    setCursor(spaceDown ? 'grab' : '');
    guides.destroyChildren();
    marquee.visible(false);
    if (!cancelled && d.mode === 'marquee' && !d.started && !d.additive && getUI().selection.length) actions.select([]);
    if (d.mode === 'move') {
      if (d.special === 'swap' && d.started) {
        nodeKeys.delete(d.hit); // the dragged photo returns to its own frame
        imagesDirty = true;     // (forces the next reconcile even if the swap is cancelled and nothing else changed)
        if (!cancelled && d.swapTarget) actions.swapPhotos(d.hit, d.swapTarget);
      }
      if (!cancelled && d.dup && d.started) actions.recordDuplicateDelta(d.dup.from, d.dup.to);
      if (!cancelled && !d.started && d.click === 'toggle') actions.toggleSelect(d.hit);
    }
    render();
  }

  function onDblClick(e: MouseEvent) {
    if (onOverlay(e)) return;
    const local = toLocal(e.clientX, e.clientY);
    if (getUI().editingFrame) {
      // double-click a frame anchor: corner = fit both axes to content, side = that axis
      const part = transformerPart(local, frameTr);
      if (!part || part === 'body') return;
      const axis = part === 'middle-left' || part === 'middle-right' ? 'x' : part === 'top-center' || part === 'bottom-center' ? 'y' : 'both';
      actions.fitFrameAxis(axis);
      return;
    }
    const part = transformerPart(local, tr);
    if (part?.startsWith('rotater')) {
      // double-click the rotation anchor = reset rotation (about the centre: frame x/y is the unrotated rect)
      const ups = tr.nodes().map(n => getItem(n.id())).filter(movable).filter(it => it.frame.rotation !== 0)
        .map(it => ({ id: it.id, frame: { rotation: 0 } }));
      if (ups.length) actions.setFrames(ups);
      return;
    }
    if (part && part !== 'body') return;
    const hit = itemAtDoc(clientToDoc(e.clientX, e.clientY));
    if (!hit) return;
    if (hit.kind === 'photo') { actions.select([hit.id]); actions.setCropItem(hit.id); }
    else if (hit.kind === 'text') { actions.select([hit.id]); actions.setEditingText(hit.id); }
  }

  function onWheel(e: WheelEvent) {
    e.preventDefault();
    closeMenu();
    const local = toLocal(e.clientX, e.clientY);
    if (e.ctrlKey || e.metaKey) {
      zoomAbout(Math.pow(1.1, clamp(-e.deltaY / 100, -5, 5)), local.x, local.y);
      return;
    }
    const ui = getUI();
    if (ui.cropItem) {
      const ci = getItem(ui.cropItem);
      if (ci?.crop && insideItem(ci, localToDoc(local))) {
        if (e.deltaY === 0) return;
        const zoom = clamp(ci.crop.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), 1, 8);
        if (zoom !== ci.crop.zoom) actions.updateItem(ci.id, { crop: { zoom } }, `cropzoom:${ci.id}`);
        return;
      }
    }
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.height() : 1;
    if (e.shiftKey) view.x -= (e.deltaX || e.deltaY) * unit;
    else { view.y -= e.deltaY * unit; view.x -= e.deltaX * unit; }
    view.userZoomed = true;
    schedule();
  }

  const isTyping = () => {
    const el = document.activeElement as HTMLElement | null;
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
  };
  /** Focus is on a control that Space / Enter activates (keyboard users): the canvas must not swallow the key. */
  const onWidget = () => {
    const el = document.activeElement as HTMLElement | null;
    return !!el && el !== document.body && (el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'SUMMARY' || el.hasAttribute('role') || !!el.closest('dialog'));
  };
  function setShift(v: boolean) { if (v !== shiftDown) { shiftDown = v; tr.rotationSnaps(v ? [] : ROT_SNAPS); } }
  function setAlt(v: boolean) {
    if (v === altDown) return;
    altDown = v;
    // Alt = resize from centre, toggled live during a transform
    tr.centeredScaling(v); frameTr.centeredScaling(v);
    if (drop || hoverDoc || measuring) schedule();
  }
  const isMod = (k: string) => k === 'Control' || k === 'Meta' || k === 'Shift' || k === 'Alt';
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Alt') { setAlt(true); if (gestureActive()) e.preventDefault(); }
    if (e.key === 'Shift') setShift(true);
    if (e.key === 'Control' || e.key === 'Meta') ctrlDown = true;
    if (isMod(e.key) && !e.repeat) refreshTransform();
    if (e.code === 'Space' && !isTyping() && !onWidget()) {
      e.preventDefault();
      if (!spaceDown) {
        spaceDown = true;
        if (gestureActive()) refreshTransform(); // Space during a gesture = bypass snapping (no pan)
        else if (!drag) setCursor('grab');
      }
    }
    if (e.key === 'Enter' && !isTyping() && !onWidget() && getUI().cropItem && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      actions.setCropItem(null); // Enter applies the crop
    }
  }
  function onKeyUp(e: KeyboardEvent) {
    if (e.key === 'Alt') { setAlt(false); e.preventDefault(); }
    if (e.key === 'Shift') setShift(false);
    if (e.key === 'Control' || e.key === 'Meta') ctrlDown = e.ctrlKey || e.metaKey;
    if (isMod(e.key)) refreshTransform();
    if (e.code === 'Space' && spaceDown) {
      if (!isTyping()) e.preventDefault();
      spaceDown = false;
      if (gestureActive()) refreshTransform();
      else if (!drag) setCursor('');
    }
  }
  // Konva reads rotationSnaps on every anchor move; keep them in sync with the live Shift state of the pointer.
  // Also the live Ctrl/Cmd/Alt state: pointermove precedes the mousemove Konva's transformer listens to.
  const onWinPointer = (e: PointerEvent) => {
    setShift(e.shiftKey); setAlt(e.altKey); ctrlDown = e.ctrlKey || e.metaKey;
    lastMouse = { x: e.clientX, y: e.clientY };
  };
  const onBlur = () => { spaceDown = false; setAlt(false); ctrlDown = false; setShift(false); closeMenu(); };
  const onPointerUp = (e: PointerEvent) => endDrag(e, false);
  const onPointerCancel = (e: PointerEvent) => endDrag(e, true);
  const onAux = (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); };
  const onLeave = () => { hoverDoc = null; hoverGutter = null; if (!drag) schedule(); };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerCancel);
  container.addEventListener('pointerleave', onLeave);
  container.addEventListener('dblclick', onDblClick);
  container.addEventListener('contextmenu', onContextMenu);
  container.addEventListener('wheel', onWheel, { passive: false });
  container.addEventListener('mousedown', onAux);
  window.addEventListener('pointermove', onWinPointer, true);
  window.addEventListener('pointerdown', onWinPointer, true);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  dark?.addEventListener?.('change', schedule);

  const ro = new ResizeObserver(() => {
    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight);
    const dpr = window.devicePixelRatio || 1;
    if (Konva.pixelRatio !== dpr) {
      Konva.pixelRatio = dpr;
      for (const l of [docLayer, uiLayer]) l.getCanvas().setPixelRatio(dpr);
    }
    if (w !== stage.width() || h !== stage.height()) {
      if (view.userZoomed) { view.x += (w - stage.width()) / 2; view.y += (h - stage.height()) / 2; }
      stage.size({ width: w, height: h });
      if (!view.userZoomed) fitKey = ''; // keep fit until the user zooms
    }
    render();
  });
  ro.observe(container);

  const unsubscribe = subscribe(onStore);
  render();

  return {
    // the shell calls this when a preview became available (and for anything else outside the store)
    refresh() { imagesDirty = true; docDirty = true; render(); },
    fitView,
    fitAll: fitView,
    fitSelection,
    zoomBy,
    zoomTo100,
    viewCenter,
    clientToDoc,
    hitTest,
    setDropHighlight(clientX: number | null, clientY?: number) {
      drop = clientX === null || clientY === undefined ? null : clientToDoc(clientX, clientY);
      schedule();
    },
    setHoverHighlight(id: string | null) {
      if (id === hoverId) return;
      hoverId = id;
      schedule();
    },
    isContentOffscreen: () => computeOffscreen(),
    onOffscreenChange(cb: (v: boolean) => void) {
      offscreenCbs.add(cb);
      return () => { offscreenCbs.delete(cb); };
    },
    zoom: () => view.scale,
    onZoomChange(cb: (v: number) => void) {
      zoomCbs.add(cb);
      return () => { zoomCbs.delete(cb); };
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      if (overlayRaf) cancelAnimationFrame(overlayRaf);
      if (editor) { editor.ta.remove(); editor = null; }
      closeMenu();
      offscreenCbs.clear();
      zoomCbs.clear();
      unsubscribe();
      ro.disconnect();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerCancel);
      container.removeEventListener('pointerleave', onLeave);
      container.removeEventListener('dblclick', onDblClick);
      container.removeEventListener('contextmenu', onContextMenu);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('mousedown', onAux);
      window.removeEventListener('pointermove', onWinPointer, true);
      window.removeEventListener('pointerdown', onWinPointer, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      dark?.removeEventListener?.('change', schedule);
      stage.destroy();
      host.remove();
      nodes.clear();
    },
  };
}
