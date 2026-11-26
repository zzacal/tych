// Konva-based freeform editor canvas (v3: infinite workspace, optional frame). Draws the project via render.ts
// (nodes reused by item id) and handles selection / marquee / move + resize snapping / Transformer resize+rotate
// (Ctrl/Cmd = keep ratio on every anchor) / frame editing / crop mode / in-place text editing / view zoom+pan.
// Owner: canvas worker. See CONTRACT.md § Canvas and § v3 Canvas.
import Konva from 'konva';
import { contentBounds, exportRegion, photoPlacement, rotatedBounds } from './model';
import type { CanvasFrame, FrameRect, Item } from './model';
import { actions, getItem, getProject, getUI, subscribe } from './store';
import { buildItemNode, updateItemNode, type RenderCtx } from './render';

export interface CanvasApi {
  refresh(): void;
  fitView(): void;
  zoomBy(f: number): void;
  zoomTo100(): void;
  /** Document coordinates of the viewport centre. */
  viewCenter(): { x: number; y: number };
  clientToDoc(clientX: number, clientY: number): { x: number; y: number };
  hitTest(clientX: number, clientY: number): string | null;
  setDropHighlight(clientX: number | null, clientY?: number): void;
  destroy(): void;
}

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };
/** Konva Transformer bound box: absolute (stage) px, rotation in radians. */
type TBox = { x: number; y: number; width: number; height: number; rotation: number };
/** One local axis of a box being resized (local coords in absolute px, relative to the start box's top-left). */
interface Axis { lo: number; hi: number; size0: number; moving: 'lo' | 'hi' | null; vec: Pt }
interface Resize { kind: 'items' | 'frame'; start: TBox | null; exclude: Set<string>; ratio: boolean }

const ACCENT = '#2b7cff';
const GUIDE = '#ff00aa';
const FIT_PAD = 48;
const MIN_VIEW = 0.02, MAX_VIEW = 8;
const SNAP_PX = 6;
const DRAG_THRESHOLD_PX = 3;
const MIN_SIZE = 20;
const ROT_SNAPS = Array.from({ length: 24 }, (_, i) => i * 15);
const ANCHORS = ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];
const EMPTY_FIT: Box = { x: 0, y: 0, w: 3000, h: 2250 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const normRot = (r: number) => { let v = r % 360; if (v < 0) v += 360; if (Math.abs(v - 360) < 1e-9) v = 0; return Math.round(v * 1e6) / 1e6; };
/** Drop float noise from baked transforms (snapped values stay exact). */
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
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
  if (it.kind === 'shape' && it.shape?.type === 'ellipse') {
    const nx = (l.x - f.w / 2) / (f.w / 2), ny = (l.y - f.h / 2) / (f.h / 2);
    return nx * nx + ny * ny <= 1;
  }
  return l.x >= 0 && l.x <= f.w && l.y >= 0 && l.y <= f.h;
}
const selectable = (it: Item | undefined): it is Item => !!it && !it.hidden && !it.locked;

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

type Drag =
  | { mode: 'move'; pointerId: number; s0: Pt; p0: Pt; started: boolean; frames: { id: string; frame: FrameRect }[]; bounds: Box; key: string }
  | { mode: 'marquee'; pointerId: number; s0: Pt; started: boolean; base: string[]; additive: boolean }
  | { mode: 'crop'; pointerId: number; id: string; p0: Pt; ox: number; oy: number; key: string }
  | { mode: 'frame'; pointerId: number; s0: Pt; p0: Pt; started: boolean; f0: CanvasFrame; key: string }
  | { mode: 'view'; pointerId: number; sx: number; sy: number; vx: number; vy: number };

interface Editor { id: string; ta: HTMLTextAreaElement }

export function createCanvas(container: HTMLElement, ctx: RenderCtx & { requestImage(assetId: string): void }): CanvasApi {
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

  // --- doc layer (view-transformed): optional frame bg, items, dim overlay around the frame, frame border.
  // Unconstrained: no canvas rect at all — the pasteboard is infinite (host background).
  const docRoot = new Konva.Group({ listening: false });
  const checker = checkerCanvas();
  const frameBg = new Konva.Rect({ x: 0, y: 0, listening: false, visible: false });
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
  docRoot.add(frameBg, itemsGroup, dim, frameBorder);
  docLayer.add(docRoot);

  // --- ui layer: doc-space overlays (guides, crop outline, drop highlight) + screen-space ones (transformer, marquee)
  const uiDoc = new Konva.Group({ listening: false });
  const guides = new Konva.Group({ listening: false });
  const cropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 2, strokeScaleEnabled: false, listening: false, visible: false });
  const dropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 3, strokeScaleEnabled: false, listening: false, visible: false });
  // frame proxy: the node the frame Transformer edits (doc units, inside the view-transformed uiDoc)
  const frameProxy = new Konva.Rect({ x: 0, y: 0, width: 1, height: 1, listening: false, visible: false });
  uiDoc.add(frameProxy, guides, cropOutline, dropOutline);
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
  uiLayer.add(uiDoc, regionOutline, tr, frameTr, marquee, emptyText);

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
  let fitKey = '';
  let suppress = 0, pendingRender = false;
  let gesture = 0;
  let trKey = '';
  let raf = 0;
  let destroyed = false;
  let trIds = '';

  // ---------------- view ----------------
  function fitBounds(): Box {
    const p = getProject();
    const parts: Box[] = [];
    const cb = contentBounds(p.items);
    if (cb) parts.push(cb);
    if (p.canvas.frame) parts.push(p.canvas.frame);
    return unionBox(parts) ?? EMPTY_FIT;
  }
  /** Auto-fit (while the user hasn't zoomed/panned) only when items are added/removed or the frame toggles. */
  const currentFitKey = () => { const p = getProject(); return p.items.map(it => it.id).join(',') + '|' + (p.canvas.frame ? 1 : 0); };
  function computeFit() {
    const cw = stage.width(), ch = stage.height();
    const b = fitBounds();
    const W = Math.max(1, b.w), H = Math.max(1, b.h);
    const s = clamp(Math.min((cw - 2 * FIT_PAD) / W, (ch - 2 * FIT_PAD) / H), MIN_VIEW, MAX_VIEW);
    view.scale = s > 0 ? s : MIN_VIEW;
    view.x = cw / 2 - (b.x + W / 2) * view.scale;
    view.y = ch / 2 - (b.y + H / 2) * view.scale;
    fitKey = currentFitKey();
  }
  function fitView() { view.userZoomed = false; computeFit(); render(); }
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
  const hitTest = (cx: number, cy: number) => itemAtDoc(clientToDoc(cx, cy))?.id ?? null;
  function onTransformer(local: Pt, t: Konva.Transformer): boolean {
    if (!t.visible() || !t.nodes().length) return false;
    let n: Konva.Node | null = stage.getIntersection(local);
    while (n) { if (n === t) return true; n = n.getParent(); }
    return false;
  }
  const insideBox = (b: Box, p: Pt) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

  // ---------------- drawing ----------------
  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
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
    if (!waiting.has(img)) { waiting.add(img); img.addEventListener('load', schedule, { once: true }); }
    return 'l';
  }

  function reconcile(items: readonly Item[], editingId: string | null) {
    const seen = new Set<string>();
    for (const it of items) seen.add(it.id);
    for (const [id, g] of nodes) if (!seen.has(id)) { g.destroy(); nodes.delete(id); nodeKeys.delete(id); }
    items.forEach((it, i) => {
      const key = JSON.stringify(it) + '|' + imageState(it);
      let g = nodes.get(it.id);
      if (!g) {
        g = buildItemNode(it, ctx);
        frameClientRect(g);
        itemsGroup.add(g);
        nodes.set(it.id, g);
      } else if (nodeKeys.get(it.id) !== key) {
        updateItemNode(g, it, ctx);
      }
      g.listening(false);
      nodeKeys.set(it.id, key);
      if (g.zIndex() !== i) g.zIndex(i);
      const show = !it.hidden && it.id !== editingId;
      if (g.visible() !== show) g.visible(show);
    });
  }

  function syncTransformer(items: readonly Item[]) {
    const ui = getUI();
    const byId = new Map(items.map(it => [it.id, it]));
    const ids = (ui.cropItem || ui.editingText || ui.editingFrame) ? [] : ui.selection.filter(id => selectable(byId.get(id)) && nodes.has(id));
    const k = ids.join(',');
    if (k !== trIds) { trIds = k; tr.nodes(ids.map(id => nodes.get(id)!)); }
    if (ids.length) {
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

  function render() {
    if (destroyed) return;
    const project = getProject();
    const ui = getUI();
    if (!view.userZoomed && !drag && !rs && fitKey !== currentFitKey()) computeFit();
    host.style.background = pasteColor();
    docRoot.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });
    uiDoc.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });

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
      const reg = exportRegion(project);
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

    reconcile(project.items, editor?.id ?? ui.editingText ?? null);
    syncTransformer(project.items);

    const crop = ui.cropItem ? getItem(ui.cropItem) : undefined;
    if (crop) placeOutline(cropOutline, crop.frame, true); else cropOutline.visible(false);

    // drop highlight: (Alt) the photo under the pointer, else the frame, else the visible workspace
    if (drop) {
      const target = altDown ? itemAtDoc(drop, it => !it.hidden && !it.locked && it.kind === 'photo') : null;
      if (target) placeOutline(dropOutline, target.frame, false);
      else if (frame) placeOutline(dropOutline, { ...frame, rotation: 0 }, true);
      else {
        const i = 6 / view.scale, tl = localToDoc({ x: 0, y: 0 });
        placeOutline(dropOutline, { x: tl.x + i, y: tl.y + i, w: stage.width() / view.scale - 2 * i, h: stage.height() / view.scale - 2 * i, rotation: 0 }, true);
      }
    } else dropOutline.visible(false);

    const empty = project.items.length === 0;
    emptyText.visible(empty);
    if (empty) {
      emptyText.setAttrs({ x: 0, y: 0, width: stage.width(), height: stage.height(), fill: dark?.matches ? '#e8e8e8' : '#333333' });
    }

    syncEditor();
    docLayer.batchDraw();
    uiLayer.batchDraw();
  }

  // ---------------- snapping ----------------
  /** Snap lines (doc units): other visible items' rotatedBounds edges/centres (+ the frame's edges/centre). */
  function snapLines(exclude: Set<string>, withFrame: boolean): { xs: number[]; ys: number[] } {
    const xs: number[] = [], ys: number[] = [];
    const p = getProject();
    const f = p.canvas.frame;
    if (withFrame && f) { xs.push(f.x, f.x + f.w / 2, f.x + f.w); ys.push(f.y, f.y + f.h / 2, f.y + f.h); }
    for (const it of p.items) {
      if (it.hidden || exclude.has(it.id) || it.frame.w <= 0 || it.frame.h <= 0) continue;
      const r = rotatedBounds(it.frame);
      xs.push(r.x, r.x + r.w / 2, r.x + r.w);
      ys.push(r.y, r.y + r.h / 2, r.y + r.h);
    }
    return { xs, ys };
  }
  function snapMove(b: Box, dx: number, dy: number, exclude: Set<string>, withFrame = true): { dx: number; dy: number; gx: number[]; gy: number[] } {
    const thr = SNAP_PX / view.scale;
    const { xs, ys } = snapLines(exclude, withFrame);
    const axis = (cands: number[], edges: number[], d: number) => {
      let best = Infinity;
      for (const e of edges) for (const c of cands) {
        const dist = c - (e + d);
        if (Math.abs(dist) < Math.abs(best)) best = dist;
      }
      if (!(Math.abs(best) <= thr)) return { d, lines: [] as number[] };
      const nd = d + best;
      const lines = [...new Set(cands.filter(c => edges.some(e => Math.abs(c - (e + nd)) < 0.5)))];
      return { d: nd, lines };
    };
    const ax = axis(xs, [b.x, b.x + b.w / 2, b.x + b.w], dx);
    const ay = axis(ys, [b.y, b.y + b.h / 2, b.y + b.h], dy);
    return { dx: ax.d, dy: ay.d, gx: ax.lines, gy: ay.lines };
  }
  function drawGuides(gx: number[], gy: number[]) {
    guides.destroyChildren();
    const tl = localToDoc({ x: 0, y: 0 }), br = localToDoc({ x: stage.width(), y: stage.height() });
    for (const x of gx) guides.add(new Konva.Line({ name: 'guide', points: [x, tl.y, x, br.y], stroke: GUIDE, strokeWidth: 1, strokeScaleEnabled: false, listening: false }));
    for (const y of gy) guides.add(new Konva.Line({ name: 'guide', points: [tl.x, y, br.x, y], stroke: GUIDE, strokeWidth: 1, strokeScaleEnabled: false, listening: false }));
    uiLayer.batchDraw();
  }

  // ---------------- resize: ratio lock + snapping (boundBoxFunc) ----------------
  /**
   * Recomputes the box from the gesture's start box: the dragged edge(s) follow Konva's free proposal, the opposite
   * edges stay fixed (Alt: centred). Ratio lock (Ctrl/Cmd on any anchor; item corners always; frame: Shift too)
   * scales from the dominant axis. Snapping (not with Alt, rotation ≡ 0 mod 90) moves the dragged edge onto snap
   * lines within SNAP_PX screen px; with ratio lock the snapped axis drives the other.
   */
  function resizeBox(t: Konva.Transformer, oldBox: TBox, newBox: TBox): TBox {
    const anchor = t.getActiveAnchor() ?? '';
    const m = MIN_SIZE * view.scale;
    if (!rs || !anchor || anchor === 'rotater') {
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
    const ratio = ctrlDown || (rs.kind === 'items' ? corner : shiftDown);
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
    const snapOn = !altDown && Math.abs(Math.sin(2 * r)) < 1e-3;
    const gx: number[] = [], gy: number[] = [];
    let lines: { xs: number[]; ys: number[] } | null = null;
    const snapAx = (ax: Axis): boolean => {
      if (!snapOn || !ax.moving) return false;
      lines ??= snapLines(rs!.exclude, rs!.kind === 'items');
      // a local axis of a 0/90/180/270° box is parallel to doc x or doc y
      const isX = Math.abs(ax.vec.x) > 0.5;
      const sign = Math.sign(isX ? ax.vec.x : ax.vec.y);
      const origin = isX ? s.x : s.y, vo = isX ? view.x : view.y;
      const val = ax[ax.moving];
      let best: { local: number; doc: number } | null = null;
      for (const d of isX ? lines.xs : lines.ys) {
        const local = (d * view.scale + vo - origin) * sign;
        const dist = Math.abs(local - val);
        if (dist <= SNAP_PX && (!best || dist < Math.abs(best.local - val))) best = { local, doc: d };
      }
      if (!best) return false;
      ax[ax.moving] = best.local;
      (isX ? gx : gy).push(best.doc);
      return true;
    };
    if (!ratio) {
      for (const ax of [X, Y]) {
        if (!ax.moving) continue;
        const snapped = snapAx(ax);
        if (ax.hi - ax.lo < m) {
          setSize(ax, m);
          if (snapped) (Math.abs(ax.vec.x) > 0.5 ? gx : gy).pop();
        }
      }
    } else {
      let drv: Axis, oth: Axis;
      if (corner) {
        const sx = (X.hi - X.lo) / W0, sy = (Y.hi - Y.lo) / H0;
        [drv, oth] = Math.abs(sx - 1) >= Math.abs(sy - 1) ? [X, Y] : [Y, X];
      } else [drv, oth] = mx ? [X, Y] : [Y, X];
      if (!snapAx(drv) && corner && snapAx(oth)) [drv, oth] = [oth, drv];
      let k = (drv.hi - drv.lo) / drv.size0;
      const kmin = Math.max(m / W0, m / H0);
      if (!(k >= kmin)) { k = kmin; gx.length = 0; gy.length = 0; }
      setSize(drv, k * drv.size0);
      setSize(oth, k * oth.size0);
    }
    drawGuides(gx, gy);
    return {
      x: s.x + X.lo * u.x + Y.lo * v.x, y: s.y + X.lo * u.y + Y.lo * v.y,
      width: X.hi - X.lo, height: Y.hi - Y.lo, rotation: r,
    };
  }
  /** Re-run the active transform with the current modifier state (Ctrl/Shift/Alt pressed mid-drag). */
  function refreshTransform() {
    if (!rs || !lastMouse) return;
    const init = (dx: number): MouseEventInit => ({
      clientX: lastMouse!.x + dx, clientY: lastMouse!.y, bubbles: true,
      ctrlKey: ctrlDown, metaKey: false, shiftKey: shiftDown, altKey: altDown,
    });
    window.dispatchEvent(new MouseEvent('mousemove', init(1)));
    window.dispatchEvent(new MouseEvent('mousemove', init(0)));
  }

  // ---------------- transformer → frames ----------------
  tr.on('transformstart', () => {
    trKey = `transform:${++gesture}`;
    rs = { kind: 'items', start: null, exclude: new Set(tr.nodes().map(n => n.id())), ratio: false };
  });
  tr.on('transform', (e) => {
    const ns = tr.nodes();
    if (e.target !== ns[ns.length - 1]) return; // Konva fires once per node; bake once per step
    const scaleFont = !!rs?.ratio && tr.getActiveAnchor() !== 'rotater';
    const updates: { id: string; frame: FrameRect }[] = [];
    const fonts: { id: string; fontSize: number }[] = [];
    for (const n of ns) {
      const it = getItem(n.id());
      if (!it) continue;
      const f = it.frame;
      const sx = Math.abs(n.scaleX()), sy = Math.abs(n.scaleY());
      const w = Math.max(MIN_SIZE, f.w * sx), h = Math.max(MIN_SIZE, f.h * sy);
      const cx = n.x(), cy = n.y();
      n.setAttrs({ scaleX: 1, scaleY: 1, skewX: 0, skewY: 0, offsetX: w / 2, offsetY: h / 2 });
      updates.push({ id: it.id, frame: { x: r6(cx - w / 2), y: r6(cy - h / 2), w: r6(w), h: r6(h), rotation: normRot(n.rotation()) } });
      if (it.kind === 'text' && it.text && scaleFont && Math.abs(sy - 1) > 1e-9) fonts.push({ id: it.id, fontSize: Math.max(1, it.text.fontSize * sy) });
    }
    batch(() => {
      for (const f of fonts) actions.updateItem(f.id, { text: { fontSize: f.fontSize } }, trKey || true);
      if (updates.length) actions.setFrames(updates, trKey || true);
    });
  });
  tr.on('transformend', () => { trKey = ''; rs = null; guides.destroyChildren(); render(); });

  // frame editing transformer → actions.setFrame
  let frameKey = '';
  frameTr.on('transformstart', () => {
    frameKey = `frame:${++gesture}`;
    rs = { kind: 'frame', start: null, exclude: new Set(), ratio: false };
  });
  frameProxy.on('transform', () => {
    const w = Math.max(MIN_SIZE, frameProxy.width() * Math.abs(frameProxy.scaleX()));
    const h = Math.max(MIN_SIZE, frameProxy.height() * Math.abs(frameProxy.scaleY()));
    const x = frameProxy.x(), y = frameProxy.y();
    frameProxy.setAttrs({ scaleX: 1, scaleY: 1, width: w, height: h, rotation: 0 });
    actions.setFrame({ x: r6(x), y: r6(y), w: r6(w), h: r6(h) }, frameKey || true);
  });
  frameTr.on('transformend', () => { frameKey = ''; rs = null; guides.destroyChildren(); render(); });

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

  function onPointerDown(e: PointerEvent) {
    if (drag) return;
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
    if (onTransformer(local, tr)) return; // anchor / rotater: Konva handles it
    if (ui.cropItem) {
      const ci = getItem(ui.cropItem);
      if (ci && !ci.hidden && ci.crop && insideItem(ci, p)) {
        drag = { mode: 'crop', pointerId: e.pointerId, id: ci.id, p0: p, ox: ci.crop.offsetX, oy: ci.crop.offsetY, key: `crop:${++gesture}` };
        capture(e.pointerId);
        setCursor('move');
        return;
      }
      actions.setCropItem(null);
    }
    const hit = itemAtDoc(p);
    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    if (hit) {
      if (multi) actions.toggleSelect(hit.id);
      else if (!getUI().selection.includes(hit.id)) actions.select([hit.id]);
      const sel = getUI().selection;
      if (!sel.includes(hit.id)) return; // toggled off: no drag
      const frames = sel.map(id => getItem(id)).filter(selectable).map(it => ({ id: it.id, frame: { ...it.frame } }));
      const bounds = unionBox(frames.map(f => rotatedBounds(f.frame)));
      if (!bounds) return;
      drag = { mode: 'move', pointerId: e.pointerId, s0: local, p0: p, started: false, frames, bounds, key: `move:${++gesture}` };
    } else {
      drag = { mode: 'marquee', pointerId: e.pointerId, s0: local, started: false, base: multi ? [...getUI().selection] : [], additive: multi };
    }
    capture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent) {
    altDown = e.altKey;
    const local = toLocal(e.clientX, e.clientY);
    if (!drag) {
      if (spaceDown) { setCursor('grab'); return; }
      const ui = getUI();
      const p = localToDoc(local);
      if (ui.editingFrame) {
        const f = getProject().canvas.frame;
        setCursor(f && insideBox(f, p) && !onTransformer(local, frameTr) ? 'move' : '');
        return;
      }
      const ci = ui.cropItem ? getItem(ui.cropItem) : undefined;
      setCursor((ci && insideItem(ci, p)) || itemAtDoc(p) ? 'move' : '');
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
      const pl = photoPlacement(f, iw, ih, it.crop);
      const ex = pl.w - f.w, ey = pl.h - f.h;
      const p = localToDoc(local);
      const dx = p.x - d.p0.x, dy = p.y - d.p0.y;
      const r = (f.rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      const lx = dx * c + dy * s, ly = -dx * s + dy * c; // pointer delta in the frame's local axes
      const offsetX = ex > 1e-6 ? clamp(d.ox - lx / ex, 0, 1) : it.crop.offsetX;
      const offsetY = ey > 1e-6 ? clamp(d.oy - ly / ey, 0, 1) : it.crop.offsetY;
      if (offsetX !== it.crop.offsetX || offsetY !== it.crop.offsetY) actions.updateItem(d.id, { crop: { offsetX, offsetY } }, d.key);
      return;
    }
    if (!d.started) {
      if (Math.hypot(local.x - d.s0.x, local.y - d.s0.y) < DRAG_THRESHOLD_PX) return;
      d.started = true;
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
    if (d.mode === 'frame') {
      setCursor('move');
      const p = localToDoc(local);
      let dx = p.x - d.p0.x, dy = p.y - d.p0.y;
      if (!e.altKey) {
        const sn = snapMove(d.f0, dx, dy, new Set(), false);
        dx = sn.dx; dy = sn.dy;
        drawGuides(sn.gx, sn.gy);
      } else drawGuides([], []);
      actions.setFrame({ ...d.f0, x: d.f0.x + dx, y: d.f0.y + dy }, d.key);
      return;
    }
    // move
    setCursor('move');
    const p = localToDoc(local);
    let dx = p.x - d.p0.x, dy = p.y - d.p0.y;
    if (!e.altKey) {
      const sn = snapMove(d.bounds, dx, dy, new Set(d.frames.map(f => f.id)));
      dx = sn.dx; dy = sn.dy;
      drawGuides(sn.gx, sn.gy);
    } else drawGuides([], []);
    actions.setFrames(d.frames.map(f => ({ id: f.id, frame: { x: f.frame.x + dx, y: f.frame.y + dy } })), d.key);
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
    render();
  }

  function onDblClick(e: MouseEvent) {
    if (getUI().editingFrame) return;
    const hit = itemAtDoc(clientToDoc(e.clientX, e.clientY));
    if (!hit) return;
    if (hit.kind === 'photo') { actions.select([hit.id]); actions.setCropItem(hit.id); }
    else if (hit.kind === 'text') { actions.select([hit.id]); actions.setEditingText(hit.id); }
  }

  function onWheel(e: WheelEvent) {
    e.preventDefault();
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
  function setShift(v: boolean) { if (v !== shiftDown) { shiftDown = v; tr.rotationSnaps(v ? [] : ROT_SNAPS); } }
  const isMod = (k: string) => k === 'Control' || k === 'Meta' || k === 'Shift' || k === 'Alt';
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Alt') { altDown = true; if (drop) schedule(); }
    if (e.key === 'Shift') setShift(true);
    if (e.key === 'Control' || e.key === 'Meta') ctrlDown = true;
    if (isMod(e.key) && !e.repeat) refreshTransform();
    if (e.code === 'Space' && !isTyping() && !spaceDown) {
      spaceDown = true;
      if (!drag) setCursor('grab');
      e.preventDefault();
    }
  }
  function onKeyUp(e: KeyboardEvent) {
    if (e.key === 'Alt') { altDown = false; if (drop) schedule(); }
    if (e.key === 'Shift') setShift(false);
    if (e.key === 'Control' || e.key === 'Meta') ctrlDown = e.ctrlKey || e.metaKey;
    if (isMod(e.key)) refreshTransform();
    if (e.code === 'Space' && spaceDown) { spaceDown = false; if (!drag) setCursor(''); }
  }
  // Konva reads rotationSnaps on every anchor move; keep them in sync with the live Shift state of the pointer.
  // Also the live Ctrl/Cmd/Alt state: pointermove precedes the mousemove Konva's transformer listens to.
  const onWinPointer = (e: PointerEvent) => {
    setShift(e.shiftKey); altDown = e.altKey; ctrlDown = e.ctrlKey || e.metaKey;
    lastMouse = { x: e.clientX, y: e.clientY };
  };
  const onBlur = () => { spaceDown = false; altDown = false; ctrlDown = false; setShift(false); };
  const onPointerUp = (e: PointerEvent) => endDrag(e, false);
  const onPointerCancel = (e: PointerEvent) => endDrag(e, true);
  const onAux = (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerCancel);
  container.addEventListener('dblclick', onDblClick);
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
    refresh: render,
    fitView,
    zoomBy,
    zoomTo100,
    viewCenter,
    clientToDoc,
    hitTest,
    setDropHighlight(clientX: number | null, clientY?: number) {
      drop = clientX === null || clientY === undefined ? null : clientToDoc(clientX, clientY);
      schedule();
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      if (editor) { editor.ta.remove(); editor = null; }
      unsubscribe();
      ro.disconnect();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerCancel);
      container.removeEventListener('dblclick', onDblClick);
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
