// Konva-based freeform editor canvas (v2). Draws the project via render.ts (nodes reused by item id) and
// handles selection / marquee / move with snapping / Transformer resize+rotate / crop mode / in-place text
// editing / view zoom+pan. Owner: canvas worker. See CONTRACT.md § Canvas.
import Konva from 'konva';
import { DOC_WIDTH, photoPlacement, rotatedBounds } from './model';
import type { FrameRect, Item } from './model';
import { actions, getItem, getProject, getUI, subscribe } from './store';
import { buildItemNode, updateItemNode, type RenderCtx } from './render';

export interface CanvasApi {
  refresh(): void;
  fitView(): void;
  zoomBy(f: number): void;
  zoomTo100(): void;
  clientToDoc(clientX: number, clientY: number): { x: number; y: number };
  hitTest(clientX: number, clientY: number): string | null;
  setDropHighlight(clientX: number | null, clientY?: number): void;
  destroy(): void;
}

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };

const ACCENT = '#2b7cff';
const GUIDE = '#ff00aa';
const FIT_PAD = 48;
const MIN_VIEW = 0.02, MAX_VIEW = 8;
const SNAP_PX = 6;
const DRAG_THRESHOLD_PX = 3;
const MIN_SIZE = 20;
const ROT_SNAPS = Array.from({ length: 24 }, (_, i) => i * 15);
const CORNERS = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right']);

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const normRot = (r: number) => { let v = r % 360; if (v < 0) v += 360; if (Math.abs(v - 360) < 1e-9) v = 0; return Math.round(v * 1e6) / 1e6; };
const unionBox = (bs: Box[]): Box | null => {
  if (!bs.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bs) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
/** Rough luminance test for #rgb / #rrggbb colours (anything else counts as light). */
function isDarkColor(c: string): boolean {
  let h = c.trim().replace('#', '');
  if (h.length === 3) h = h.split('').map(ch => ch + ch).join('');
  if (!/^[0-9a-f]{6}/i.test(h)) return false;
  const n = parseInt(h.slice(0, 6), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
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

  // --- doc layer (view-transformed): canvas bg, items, dim overlay, canvas border
  const docRoot = new Konva.Group({ listening: false });
  const canvasBg = new Konva.Rect({ x: 0, y: 0, listening: false });
  const itemsGroup = new Konva.Group({ listening: false });
  const docSize = { w: DOC_WIDTH, h: 1 };
  const dim = new Konva.Shape({
    listening: false,
    sceneFunc: (c) => {
      const g = c._context, B = 1e6;
      g.save();
      g.beginPath();
      g.rect(-B, -B, 2 * B, 2 * B);
      g.rect(0, 0, docSize.w, docSize.h);
      g.fillStyle = pasteColor();
      g.globalAlpha = 0.72;
      g.fill('evenodd');
      g.restore();
    },
  });
  const canvasBorder = new Konva.Rect({ x: 0, y: 0, stroke: 'rgba(0,0,0,0.25)', strokeWidth: 1, strokeScaleEnabled: false, listening: false });
  docRoot.add(canvasBg, itemsGroup, dim, canvasBorder);
  docLayer.add(docRoot);

  // --- ui layer: doc-space overlays (guides, crop outline, drop highlight) + screen-space ones (transformer, marquee)
  const uiDoc = new Konva.Group({ listening: false });
  const guides = new Konva.Group({ listening: false });
  const cropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 2, strokeScaleEnabled: false, listening: false, visible: false });
  const dropOutline = new Konva.Rect({ stroke: ACCENT, strokeWidth: 3, strokeScaleEnabled: false, listening: false, visible: false });
  uiDoc.add(guides, cropOutline, dropOutline);
  const marquee = new Konva.Rect({ stroke: ACCENT, strokeWidth: 1, dash: [4, 3], fill: 'rgba(43,124,255,0.08)', listening: false, visible: false });
  const emptyText = new Konva.Text({
    text: 'Drop photos here, or use Add photos', fontSize: 16, fontFamily: 'system-ui, sans-serif',
    fill: '#333', opacity: 0.7, align: 'center', verticalAlign: 'middle', listening: false, visible: false,
  });
  const view = { scale: 1, x: 0, y: 0, userZoomed: false };
  const tr = new Konva.Transformer({
    rotateEnabled: true,
    enabledAnchors: ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'],
    keepRatio: true,            // Konva applies keepRatio to corner anchors only; side anchors stay free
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
    boundBoxFunc: (oldBox, newBox) => {
      const m = MIN_SIZE * view.scale;
      if (Math.abs(newBox.width) < m || Math.abs(newBox.height) < m) return oldBox;
      return newBox;
    },
  });
  uiLayer.add(uiDoc, tr, marquee, emptyText);

  const nodes = new Map<string, Konva.Group>();
  const nodeKeys = new Map<string, string>();
  const requested = new Set<string>();
  const waiting = new WeakSet<HTMLImageElement>();

  let drag: Drag | null = null;
  let editor: Editor | null = null;
  let opening: string | null = null;
  let drop: { x: number; y: number } | null = null;
  let spaceDown = false, altDown = false, shiftDown = false;
  let suppress = 0, pendingRender = false;
  let gesture = 0;
  let trKey = '';
  let raf = 0;
  let destroyed = false;
  let trIds = '';

  // ---------------- view ----------------
  function docH() { return Math.max(1, getProject().canvas.height); }
  function computeFit() {
    const cw = stage.width(), ch = stage.height();
    const W = DOC_WIDTH, H = docH();
    const s = clamp(Math.min((cw - FIT_PAD) / W, (ch - FIT_PAD) / H), MIN_VIEW, MAX_VIEW);
    view.scale = s > 0 ? s : MIN_VIEW;
    view.x = (cw - W * view.scale) / 2;
    view.y = (ch - H * view.scale) / 2;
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
  function itemAtDoc(p: Pt, filter: (it: Item) => boolean = selectable): Item | null {
    const items = getProject().items;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (filter(it) && insideItem(it, p)) return it;
    }
    return null;
  }
  const hitTest = (cx: number, cy: number) => itemAtDoc(clientToDoc(cx, cy))?.id ?? null;
  function onTransformer(local: Pt): boolean {
    let n: Konva.Node | null = stage.getIntersection(local);
    while (n) { if (n === tr) return true; n = n.getParent(); }
    return false;
  }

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
    const ids = (ui.cropItem || ui.editingText) ? [] : ui.selection.filter(id => selectable(byId.get(id)) && nodes.has(id));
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
    if (!view.userZoomed) computeFit();
    docSize.h = docH();
    host.style.background = pasteColor();
    docRoot.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });
    uiDoc.setAttrs({ x: view.x, y: view.y, scaleX: view.scale, scaleY: view.scale });
    canvasBg.setAttrs({ width: DOC_WIDTH, height: docSize.h, fill: project.canvas.background || '#ffffff' });
    canvasBorder.setAttrs({ width: DOC_WIDTH, height: docSize.h });

    reconcile(project.items, editor?.id ?? ui.editingText ?? null);
    syncTransformer(project.items);

    const crop = ui.cropItem ? getItem(ui.cropItem) : undefined;
    if (crop) placeOutline(cropOutline, crop.frame, true); else cropOutline.visible(false);

    // drop highlight: canvas, or (Alt) the photo under the pointer
    if (drop) {
      const target = altDown ? itemAtDoc(drop, it => !it.hidden && !it.locked && it.kind === 'photo') : null;
      if (target) placeOutline(dropOutline, target.frame, false);
      else placeOutline(dropOutline, { x: 0, y: 0, w: DOC_WIDTH, h: docSize.h, rotation: 0 }, true);
    } else dropOutline.visible(false);

    const empty = project.items.length === 0;
    emptyText.visible(empty);
    if (empty) {
      emptyText.setAttrs({
        x: view.x, y: view.y, width: DOC_WIDTH * view.scale, height: docSize.h * view.scale,
        fill: isDarkColor(project.canvas.background || '#ffffff') ? '#e8e8e8' : '#333333',
      });
    }

    syncEditor();
    docLayer.batchDraw();
    uiLayer.batchDraw();
  }

  // ---------------- snapping ----------------
  function snapMove(b: Box, dx: number, dy: number, exclude: Set<string>): { dx: number; dy: number; gx: number[]; gy: number[] } {
    const thr = SNAP_PX / view.scale;
    const H = docH();
    const xs = [0, DOC_WIDTH / 2, DOC_WIDTH], ys = [0, H / 2, H];
    for (const it of getProject().items) {
      if (it.hidden || exclude.has(it.id)) continue;
      const r = rotatedBounds(it.frame);
      xs.push(r.x, r.x + r.w / 2, r.x + r.w);
      ys.push(r.y, r.y + r.h / 2, r.y + r.h);
    }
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

  // ---------------- transformer → frames ----------------
  tr.on('transformstart', () => { trKey = `transform:${++gesture}`; });
  tr.on('transform', (e) => {
    const ns = tr.nodes();
    if (e.target !== ns[ns.length - 1]) return; // Konva fires once per node; bake once per step
    const corner = CORNERS.has(tr.getActiveAnchor() ?? '');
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
      updates.push({ id: it.id, frame: { x: cx - w / 2, y: cy - h / 2, w, h, rotation: normRot(n.rotation()) } });
      if (it.kind === 'text' && it.text && corner && Math.abs(sy - 1) > 1e-9) fonts.push({ id: it.id, fontSize: Math.max(1, it.text.fontSize * sy) });
    }
    batch(() => {
      for (const f of fonts) actions.updateItem(f.id, { text: { fontSize: f.fontSize } }, trKey || true);
      if (updates.length) actions.setFrames(updates, trKey || true);
    });
  });
  tr.on('transformend', () => { trKey = ''; render(); });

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
    if (tr.visible() && tr.nodes().length && onTransformer(local)) return; // anchor / rotater: Konva handles it
    const p = localToDoc(local);
    const ui = getUI();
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
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Alt') { altDown = true; if (drop) schedule(); }
    if (e.key === 'Shift') setShift(true);
    if (e.code === 'Space' && !isTyping() && !spaceDown) {
      spaceDown = true;
      if (!drag) setCursor('grab');
      e.preventDefault();
    }
  }
  function onKeyUp(e: KeyboardEvent) {
    if (e.key === 'Alt') { altDown = false; if (drop) schedule(); }
    if (e.key === 'Shift') setShift(false);
    if (e.code === 'Space' && spaceDown) { spaceDown = false; if (!drag) setCursor(''); }
  }
  // Konva reads rotationSnaps on every anchor move; keep them in sync with the live Shift state of the pointer.
  const onWinPointer = (e: PointerEvent) => { setShift(e.shiftKey); altDown = e.altKey; };
  const onBlur = () => { spaceDown = false; altDown = false; setShift(false); };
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
