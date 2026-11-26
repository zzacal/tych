// Konva-based editor canvas: draws the collage from the store and handles
// select / swap / crop-pan / crop-zoom / view-zoom interactions.
// Owner: canvas worker. See CONTRACT.md § Canvas.
import Konva from 'konva';
import { photoPlacement } from './model';
import type { Asset, Cell, Crop, LayoutResult } from './model';
import { actions, getLayout, getProject, getUI, subscribe } from './store';

export interface CanvasOptions {
  getImage: (assetId: string) => HTMLImageElement | undefined;
  requestImage: (assetId: string) => void;
}

export interface CanvasApi {
  refresh(): void;
  fitView(): void;
  zoomBy(f: number): void;
  hitTest(clientX: number, clientY: number): number;
  setDropHighlight(clientX: number | null, clientY?: number): void;
  destroy(): void;
}

const ACCENT = '#2b7cff';
const MISSING = '#e5484d';
const PASTEBOARD = '#d4d4d8';
const EMPTY_CELL = 'rgba(136,136,136,0.13)';
const PLACEHOLDER = '#c8c8cc';
const FIT_PAD = 48;
const OUTLINE_PX = 2;
const DASH_PX: [number, number] = [8, 5];
const MIN_VIEW = 0.01, MAX_VIEW = 8;

type Drag =
  | { mode: 'swap'; from: number; over: number; pointerId: number }
  | { mode: 'pan'; index: number; cell: Cell; p0: { x: number; y: number }; ox: number; oy: number; pointerId: number }
  | { mode: 'view'; sx: number; sy: number; vx: number; vy: number; pointerId: number };

interface CellNodes { group: Konva.Group; image: Konva.Image; placeholder: Konva.Rect }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Oriented aspect source for an asset: prefer asset dims (what export uses), else the preview image. */
function imgSize(asset: Asset | undefined, img: HTMLImageElement | undefined): [number, number] {
  if (asset && asset.width > 0 && asset.height > 0) return [asset.width, asset.height];
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) return [img.naturalWidth, img.naturalHeight];
  return [4, 3];
}

export function createCanvas(container: HTMLElement, opts: CanvasOptions): CanvasApi {
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.style.touchAction = 'none';
  container.style.userSelect = 'none';
  container.style.overflow = 'hidden';
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;inset:0;';
  container.appendChild(host);

  const stage = new Konva.Stage({
    container: host as HTMLDivElement,
    width: Math.max(1, container.clientWidth),
    height: Math.max(1, container.clientHeight),
    listening: false,
  });
  const baseLayer = new Konva.Layer({ listening: false });
  const overlayLayer = new Konva.Layer({ listening: false });
  stage.add(baseLayer, overlayLayer);

  const pasteboard = new Konva.Rect({ x: 0, y: 0, fill: PASTEBOARD, listening: false });
  const doc = new Konva.Group({ listening: false });
  const docShadow = new Konva.Rect({ fill: '#000', opacity: 1, shadowColor: '#000', shadowBlur: 12, shadowOpacity: 0.25, shadowForStrokeEnabled: false, listening: false });
  const docBg = new Konva.Rect({ listening: false });
  const cellsGroup = new Konva.Group({ listening: false });
  doc.add(docShadow, docBg, cellsGroup);
  baseLayer.add(pasteboard, doc);

  const overlayDoc = new Konva.Group({ listening: false });
  const emptyText = new Konva.Text({ text: 'Drop photos anywhere to start', fontSize: 16, fontFamily: 'system-ui, sans-serif', fill: '#333', opacity: 0.6, align: 'center', verticalAlign: 'middle', listening: false });
  overlayLayer.add(overlayDoc, emptyText);

  // Pool of per-item nodes keyed by item id so images aren't recreated on every refresh.
  const nodes = new Map<string, CellNodes>();
  const requested = new Set<string>();
  const waiting = new WeakSet<HTMLImageElement>();

  const view = { scale: 1, x: 0, y: 0, userZoomed: false };
  let layout: LayoutResult = getLayout();
  let drag: Drag | null = null;
  let dropCell = -1;
  let spaceDown = false;
  let raf = 0;
  let destroyed = false;

  // ---------- view ----------
  function computeFit() {
    const cw = stage.width(), ch = stage.height();
    const W = layout.width, H = Math.max(1, layout.height);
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
  function zoomBy(f: number) { zoomAbout(f, stage.width() / 2, stage.height() / 2); }

  // ---------- coordinates / hit testing ----------
  function toLocal(clientX: number, clientY: number) {
    const r = container.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }
  function toDoc(clientX: number, clientY: number) {
    const p = toLocal(clientX, clientY);
    return { x: (p.x - view.x) / view.scale, y: (p.y - view.y) / view.scale };
  }
  function cellAt(clientX: number, clientY: number): number {
    const p = toDoc(clientX, clientY);
    const cells = layout.cells;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) return i;
    }
    return -1;
  }
  function hitTest(clientX: number, clientY: number): number {
    const ci = cellAt(clientX, clientY);
    if (ci < 0) return -1;
    const c = layout.cells[ci];
    return c.itemIndex >= 0 ? c.itemIndex : -(ci + 2);
  }
  function cellOfItem(i: number): Cell | undefined { return layout.cells.find(c => c.itemIndex === i); }

  // ---------- drawing ----------
  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }

  function outline(c: Cell, color: string, dashed: boolean) {
    const sw = OUTLINE_PX / view.scale;
    overlayDoc.add(new Konva.Rect({
      x: c.x, y: c.y, width: c.w, height: c.h, stroke: color, strokeWidth: sw,
      dash: dashed ? [DASH_PX[0] / view.scale, DASH_PX[1] / view.scale] : undefined,
      listening: false, perfectDrawEnabled: false,
    }));
  }

  function render() {
    if (destroyed) return;
    const project = getProject();
    const ui = getUI();
    layout = getLayout();
    if (!view.userZoomed) computeFit();

    const W = layout.width, H = layout.height;
    pasteboard.size({ width: stage.width(), height: stage.height() });
    doc.position({ x: view.x, y: view.y });
    doc.scale({ x: view.scale, y: view.scale });
    overlayDoc.position({ x: view.x, y: view.y });
    overlayDoc.scale({ x: view.scale, y: view.scale });
    docShadow.size({ width: W, height: H });
    docShadow.shadowBlur(12); // screen-space blur (Konva shadows aren't scaled by default)
    docBg.size({ width: W, height: H });
    docBg.fill(project.arrange.background || '#ffffff');

    const assetById = new Map(project.assets.map(a => [a.id, a]));
    const used = new Set<string>();
    const emptyCells: Konva.Rect[] = [];
    // Remove previously-created empty-cell rects (they are not pooled).
    cellsGroup.getChildren(n => n.name() === 'empty').forEach(n => n.destroy());

    for (const cell of layout.cells) {
      if (cell.itemIndex < 0) {
        emptyCells.push(new Konva.Rect({ name: 'empty', x: cell.x, y: cell.y, width: cell.w, height: cell.h, fill: EMPTY_CELL, listening: false, perfectDrawEnabled: false }));
        continue;
      }
      const item = project.items[cell.itemIndex];
      if (!item) continue;
      used.add(item.id);
      let n = nodes.get(item.id);
      if (!n) {
        const group = new Konva.Group({ listening: false });
        const placeholder = new Konva.Rect({ fill: PLACEHOLDER, listening: false, perfectDrawEnabled: false });
        const image = new Konva.Image({ image: undefined, listening: false, perfectDrawEnabled: false });
        group.add(placeholder, image);
        cellsGroup.add(group);
        n = { group, image, placeholder };
        nodes.set(item.id, n);
      }
      n.group.clip({ x: cell.x, y: cell.y, width: cell.w, height: cell.h });
      n.placeholder.setAttrs({ x: cell.x, y: cell.y, width: cell.w, height: cell.h });
      const asset = assetById.get(item.assetId);
      const missing = !asset || !!asset.missing;
      let img: HTMLImageElement | undefined;
      if (!missing) {
        img = opts.getImage(item.assetId);
        if (!img) {
          if (!requested.has(item.assetId)) { requested.add(item.assetId); opts.requestImage(item.assetId); }
        } else {
          requested.delete(item.assetId);
          if (!(img.complete && img.naturalWidth > 0) && !waiting.has(img)) {
            waiting.add(img);
            img.addEventListener('load', schedule, { once: true });
          }
        }
      }
      const ready = !!img && img.complete && img.naturalWidth > 0;
      if (ready && img) {
        const [iw, ih] = imgSize(asset, img);
        const pl = photoPlacement(cell, iw, ih, item.crop);
        if (n.image.image() !== img) n.image.image(img);
        n.image.position({ x: pl.x, y: pl.y });
        n.image.size({ width: pl.w, height: pl.h });
        n.image.visible(true);
        n.placeholder.visible(false);
      } else {
        n.image.visible(false);
        n.placeholder.setAttrs({
          visible: true,
          fill: missing ? '#e8d6d6' : PLACEHOLDER,
          stroke: missing ? MISSING : undefined,
          strokeWidth: missing ? (OUTLINE_PX * 2) / view.scale : 0,
          strokeEnabled: missing,
        });
      }
    }
    // Drop nodes of items no longer present.
    for (const [id, n] of nodes) if (!used.has(id)) { n.group.destroy(); nodes.delete(id); }
    // Keep draw order = layout order.
    let z = 0;
    for (const cell of layout.cells) {
      const item = cell.itemIndex >= 0 ? project.items[cell.itemIndex] : undefined;
      const n = item && nodes.get(item.id);
      if (n) n.group.zIndex(z++);
    }
    emptyCells.forEach(r => cellsGroup.add(r));

    // Overlay: selection, swap target, drop highlight.
    overlayDoc.destroyChildren();
    const sel = ui.selected;
    const selCell = sel >= 0 ? cellOfItem(sel) : undefined;
    if (selCell) outline(selCell, ACCENT, ui.cropMode);
    if (drag && drag.mode === 'swap' && drag.over >= 0 && drag.over !== drag.from) {
      const c = cellOfItem(drag.over);
      if (c) outline(c, ACCENT, true);
    }
    if (dropCell >= 0 && layout.cells[dropCell]) outline(layout.cells[dropCell], ACCENT, true);

    const noItems = project.items.length === 0;
    emptyText.visible(noItems);
    if (noItems) {
      emptyText.text(project.assets.length ? 'Click a photo in the tray to add it to the collage' : 'Drop photos anywhere to start');
      emptyText.setAttrs({ x: 0, y: 0, width: stage.width(), height: stage.height() });
    }

    // Cursor
    if (!drag) container.style.cursor = spaceDown ? 'grab' : '';
    stage.batchDraw();
  }

  // ---------- pointer interaction ----------
  function onPointerDown(e: PointerEvent) {
    if (drag) return;
    const local = toLocal(e.clientX, e.clientY);
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      e.preventDefault();
      drag = { mode: 'view', sx: local.x, sy: local.y, vx: view.x, vy: view.y, pointerId: e.pointerId };
      container.setPointerCapture?.(e.pointerId);
      container.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;
    const hit = hitTest(e.clientX, e.clientY);
    const ui = getUI();
    if (hit < 0) {
      if (ui.cropMode) actions.setCropMode(false);
      if (ui.selected !== -1) actions.select(-1);
      return;
    }
    const project = getProject();
    const item = project.items[hit];
    const cell = cellOfItem(hit);
    if (ui.cropMode && ui.selected === hit && item && cell) {
      drag = { mode: 'pan', index: hit, cell: { ...cell }, p0: toDoc(e.clientX, e.clientY), ox: item.crop.offsetX, oy: item.crop.offsetY, pointerId: e.pointerId };
      container.style.cursor = 'move';
    } else {
      if (ui.cropMode && ui.selected !== hit) actions.setCropMode(false);
      if (ui.selected !== hit) actions.select(hit);
      drag = { mode: 'swap', from: hit, over: hit, pointerId: e.pointerId };
    }
    try { container.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
  }

  function onPointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.mode === 'view') {
      const local = toLocal(e.clientX, e.clientY);
      view.x = drag.vx + (local.x - drag.sx);
      view.y = drag.vy + (local.y - drag.sy);
      view.userZoomed = true;
      schedule();
      return;
    }
    if (drag.mode === 'swap') {
      const h = hitTest(e.clientX, e.clientY);
      const over = h >= 0 ? h : -1;
      if (over !== drag.over) {
        drag.over = over;
        container.style.cursor = over >= 0 && over !== drag.from ? 'grabbing' : '';
        schedule();
      }
      return;
    }
    // crop pan
    const project = getProject();
    const item = project.items[drag.index];
    if (!item) return;
    const asset = project.assets.find(a => a.id === item.assetId);
    const [iw, ih] = imgSize(asset, opts.getImage(item.assetId));
    const pl = photoPlacement(drag.cell, iw, ih, item.crop);
    const ex = pl.w - drag.cell.w, ey = pl.h - drag.cell.h;
    const p = toDoc(e.clientX, e.clientY);
    const patch: Partial<Crop> = {
      offsetX: ex > 0 ? clamp(drag.ox - (p.x - drag.p0.x) / ex, 0, 1) : 0.5,
      offsetY: ey > 0 ? clamp(drag.oy - (p.y - drag.p0.y) / ey, 0, 1) : 0.5,
    };
    if (patch.offsetX !== item.crop.offsetX || patch.offsetY !== item.crop.offsetY) actions.setCrop(drag.index, patch);
  }

  function endDrag(e: PointerEvent, cancelled: boolean) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    try { container.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    container.style.cursor = '';
    if (!cancelled && d.mode === 'swap') {
      const h = hitTest(e.clientX, e.clientY);
      if (h >= 0 && h !== d.from) { actions.swap(d.from, h); return; }
    }
    schedule();
  }

  function onDblClick(e: MouseEvent) {
    const hit = hitTest(e.clientX, e.clientY);
    if (hit < 0) return;
    if (getUI().selected !== hit) actions.select(hit);
    actions.setCropMode(true);
  }

  function onWheel(e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const local = toLocal(e.clientX, e.clientY);
      const f = Math.pow(1.1, clamp(-e.deltaY / 100, -5, 5));
      zoomAbout(f, local.x, local.y);
      return;
    }
    const hit = hitTest(e.clientX, e.clientY);
    if (hit < 0) return;
    e.preventDefault();
    if (e.deltaY === 0) return;
    const item = getProject().items[hit];
    if (!item) return;
    const ui = getUI();
    if (ui.selected !== hit) actions.select(hit);
    const zoom = clamp(item.crop.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), 1, 8);
    if (zoom !== item.crop.zoom) actions.setCrop(hit, { zoom });
  }

  const isTyping = () => {
    const el = document.activeElement as HTMLElement | null;
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
  };
  function onKeyDown(e: KeyboardEvent) {
    if (e.code === 'Space' && !isTyping() && !spaceDown) {
      spaceDown = true;
      if (!drag) container.style.cursor = 'grab';
      if (container.matches(':hover')) e.preventDefault();
    }
  }
  function onKeyUp(e: KeyboardEvent) {
    if (e.code === 'Space' && spaceDown) { spaceDown = false; if (!drag) container.style.cursor = ''; }
  }
  const onBlur = () => { spaceDown = false; };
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
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);

  const ro = new ResizeObserver(() => {
    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight);
    if (w === stage.width() && h === stage.height()) return;
    if (view.userZoomed) { // keep the view centre stable
      view.x += (w - stage.width()) / 2;
      view.y += (h - stage.height()) / 2;
    }
    stage.size({ width: w, height: h });
    render();
  });
  ro.observe(container);

  const unsubscribe = subscribe(schedule);
  render();

  return {
    refresh: render,
    fitView,
    zoomBy,
    hitTest,
    setDropHighlight(clientX: number | null, clientY?: number) {
      const ci = clientX === null || clientY === undefined ? -1 : cellAt(clientX, clientY);
      if (ci !== dropCell) { dropCell = ci; schedule(); }
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      unsubscribe();
      ro.disconnect();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerCancel);
      container.removeEventListener('dblclick', onDblClick);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('mousedown', onAux);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      stage.destroy();
      host.remove();
      nodes.clear();
    },
  };
}
