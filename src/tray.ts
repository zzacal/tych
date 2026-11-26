// Left photo tray: every imported asset. Click toggles include; pointer-drag onto the canvas inserts.
// Uses pointer events, NOT HTML5 drag-and-drop (Tauri's native file-drop handler disables it on Windows).
import { actions, getProject, subscribe } from './store';
import { previewUrl } from './api';
import type { Asset } from './model';

export interface TrayDropTarget {
  hitTest(clientX: number, clientY: number): number;
  setDropHighlight(clientX: number | null, clientY?: number): void;
}

const DRAG_THRESHOLD = 4;

export function createTray(el: HTMLElement, opts: { stage: HTMLElement; canvas: () => TrayDropTarget | null }) {
  el.textContent = '';
  const title = document.createElement('h2');
  const list = document.createElement('div');
  list.className = 'thumbs';
  const hint = document.createElement('div');
  hint.className = 'hint';
  el.append(title, list, hint);

  const thumbs = new Map<string, { el: HTMLDivElement; img: HTMLImageElement; url?: string; path: string }>();

  function overStage(x: number, y: number) {
    const r = opts.stage.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function drop(assetId: string, x: number, y: number) {
    const cv = opts.canvas();
    if (!cv || !overStage(x, y)) return;
    const p = getProject();
    const hit = cv.hitTest(x, y);
    const included = p.items.some(it => it.assetId === assetId);
    let index: number;
    if (hit >= 0) index = hit;
    else if (hit <= -2) index = -(hit + 2);
    else index = included ? p.items.length - 1 : p.items.length; // over canvas, not on a cell: append
    actions.insertAt(assetId, index);
  }

  function attachPointer(div: HTMLDivElement, assetId: string, img: HTMLImageElement) {
    div.addEventListener('pointerdown', down => {
      if (down.button !== 0) return;
      down.preventDefault();
      div.setPointerCapture(down.pointerId);
      let ghost: HTMLImageElement | HTMLDivElement | null = null;
      const move = (e: PointerEvent) => {
        if (!ghost) {
          if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_THRESHOLD) return;
          if (img.src) { const g = document.createElement('img'); g.src = img.src; ghost = g; }
          else ghost = document.createElement('div');
          ghost.className = 'ghost';
          document.body.appendChild(ghost);
          document.body.classList.add('tray-dragging');
        }
        ghost.style.left = e.clientX + 'px';
        ghost.style.top = e.clientY + 'px';
        const cv = opts.canvas();
        if (cv) cv.setDropHighlight(overStage(e.clientX, e.clientY) ? e.clientX : null, e.clientY);
      };
      const end = (e: PointerEvent, cancelled: boolean) => {
        div.removeEventListener('pointermove', move);
        div.removeEventListener('pointerup', up);
        div.removeEventListener('pointercancel', cancel);
        if (div.hasPointerCapture(e.pointerId)) div.releasePointerCapture(e.pointerId);
        if (ghost) {
          ghost.remove();
          document.body.classList.remove('tray-dragging');
          opts.canvas()?.setDropHighlight(null);
          if (!cancelled) drop(assetId, e.clientX, e.clientY);
        } else if (!cancelled) {
          actions.toggleInclude(assetId); // plain click
        }
      };
      const up = (e: PointerEvent) => end(e, false);
      const cancel = (e: PointerEvent) => end(e, true);
      div.addEventListener('pointermove', move);
      div.addEventListener('pointerup', up);
      div.addEventListener('pointercancel', cancel);
    });
  }

  function makeThumb(a: Asset) {
    const div = document.createElement('div');
    div.className = 'thumb';
    div.dataset.assetId = a.id;
    const img = document.createElement('img');
    img.alt = a.name;
    img.draggable = false;
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = a.name;
    div.append(img, name);
    const t = { el: div, img, path: a.path } as { el: HTMLDivElement; img: HTMLImageElement; url?: string; path: string };
    if (!a.missing) {
      previewUrl(a.path, 256).then(url => {
        if (thumbs.get(a.id) !== t) { URL.revokeObjectURL(url); return; }
        t.url = url;
        img.src = url;
      }).catch(() => { div.classList.add('missing'); });
    }
    attachPointer(div, a.id, img);
    return t;
  }

  function render() {
    const p = getProject();
    const used = new Set(p.items.map(it => it.assetId));
    const ids = new Set(p.assets.map(a => a.id));
    for (const [id, t] of thumbs) {
      const a = p.assets.find(x => x.id === id);
      if (!ids.has(id) || !a || a.path !== t.path) {
        if (t.url) URL.revokeObjectURL(t.url);
        t.el.remove();
        thumbs.delete(id);
      }
    }
    p.assets.forEach((a, i) => {
      let t = thumbs.get(a.id);
      if (!t) { t = makeThumb(a); thumbs.set(a.id, t); }
      if (list.children[i] !== t.el) list.insertBefore(t.el, list.children[i] ?? null);
      t.el.classList.toggle('used', used.has(a.id));
      t.el.classList.toggle('missing', !!a.missing);
      t.el.title = `${a.name}${a.missing ? ' — file not found' : ''}\n${a.width}×${a.height} · click to ${used.has(a.id) ? 'leave out' : 'include'}, drag onto the canvas to place`;
    });
    title.textContent = p.assets.length ? `Photos (${used.size}/${p.assets.length})` : 'Photos';
    hint.textContent = p.assets.length ? 'Click = include / exclude · drag onto the collage to place'
      : 'Add photos or drop files anywhere on the window.';
  }
  subscribe(render);
  render();
  return { render };
}
