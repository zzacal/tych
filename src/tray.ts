// Left photo tray: every imported asset. Click adds one more instance of the photo at the view centre;
// pointer-drag onto the canvas places it at the drop point; Alt+drop onto a photo replaces that photo.
// Uses pointer events, NOT HTML5 drag-and-drop (Tauri's native file-drop handler disables it on Windows).
import { actions, getItem, getProject } from './store';
import { setHidden, setText, setTitle, subscribeFrame } from './dom';
import type { Asset } from './model';

export interface TrayDropTarget {
  clientToDoc(clientX: number, clientY: number): { x: number; y: number };
  hitTest(clientX: number, clientY: number): string | null;
  setDropHighlight(clientX: number | null, clientY?: number): void;
  viewCenter(): { x: number; y: number };
}

export interface TrayOptions {
  stage: HTMLElement;
  canvas: () => TrayDropTarget | null;
  relink(assetId: string): void;
  remove(assetId: string): void;
  /** Queued (bounded-concurrency, high-priority) 256 px thumbnail → object URL. */
  loadThumb(path: string): Promise<string>;
}

const DRAG_THRESHOLD = 4;

interface Thumb { el: HTMLDivElement; img: HTMLImageElement; badge: HTMLSpanElement; name: HTMLDivElement; url?: string; path: string; missing: boolean }

export function createTray(el: HTMLElement, opts: TrayOptions) {
  el.textContent = '';
  const title = document.createElement('h2');
  const list = document.createElement('div');
  list.className = 'thumbs';
  const hint = document.createElement('div');
  hint.className = 'hint';
  el.append(title, list, hint);

  const thumbs = new Map<string, Thumb>();

  function overStage(x: number, y: number) {
    const r = opts.stage.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function drop(assetId: string, x: number, y: number, alt: boolean) {
    const cv = opts.canvas();
    if (!cv || !overStage(x, y)) return;
    if (alt) {
      const hit = cv.hitTest(x, y);
      const it = hit ? getItem(hit) : undefined;
      if (it && it.kind === 'photo') { actions.replacePhoto(it.id, assetId); actions.select([it.id]); return; }
    }
    const p = cv.clientToDoc(x, y);
    actions.placeAsset(assetId, p.x, p.y);
  }

  function attachPointer(t: Thumb, assetId: string) {
    const div = t.el;
    div.addEventListener('pointerdown', down => {
      if (down.button !== 0) return;
      if ((down.target as HTMLElement).closest('.remove')) return;
      down.preventDefault();
      div.setPointerCapture(down.pointerId);
      let ghost: HTMLImageElement | HTMLDivElement | null = null;
      const move = (e: PointerEvent) => {
        if (!ghost) {
          if (t.missing) return;
          if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_THRESHOLD) return;
          if (t.img.src) { const g = document.createElement('img'); g.src = t.img.src; ghost = g; }
          else ghost = document.createElement('div');
          ghost.className = 'ghost';
          document.body.appendChild(ghost);
          document.body.classList.add('tray-dragging');
        }
        ghost.style.left = e.clientX + 'px';
        ghost.style.top = e.clientY + 'px';
        ghost.classList.toggle('replace', e.altKey);
        opts.canvas()?.setDropHighlight(overStage(e.clientX, e.clientY) ? e.clientX : null, e.clientY);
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
          if (!cancelled) drop(assetId, e.clientX, e.clientY, e.altKey);
        } else if (!cancelled) {
          if (t.missing) opts.relink(assetId);
          else {
            const c = opts.canvas()?.viewCenter() ?? { x: 0, y: 0 };
            actions.placeAsset(assetId, c.x, c.y);
          }
        }
      };
      const up = (e: PointerEvent) => end(e, false);
      const cancel = (e: PointerEvent) => end(e, true);
      div.addEventListener('pointermove', move);
      div.addEventListener('pointerup', up);
      div.addEventListener('pointercancel', cancel);
    });
    div.addEventListener('contextmenu', e => { e.preventDefault(); opts.remove(assetId); });
  }

  function loadThumb(t: Thumb, a: Asset) {
    t.path = a.path;
    if (a.missing) return;
    opts.loadThumb(a.path).then(url => {
      if (thumbs.get(a.id) !== t || t.path !== a.path) { URL.revokeObjectURL(url); return; }
      if (t.url) URL.revokeObjectURL(t.url);
      t.url = url;
      t.img.src = url;
    }).catch(e => { if (!(e instanceof Error && e.name === 'AbortError')) t.el.classList.add('missing'); });
  }

  function makeThumb(a: Asset): Thumb {
    const div = document.createElement('div');
    div.className = 'thumb';
    div.dataset.assetId = a.id;
    const img = document.createElement('img');
    img.alt = a.name;
    img.draggable = false;
    const name = document.createElement('div');
    name.className = 'name';
    const badge = document.createElement('span');
    badge.className = 'badge';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'remove';
    rm.textContent = '×';
    rm.title = 'Remove from tray';
    rm.addEventListener('click', e => { e.stopPropagation(); opts.remove(a.id); });
    div.append(img, name, badge, rm);
    const t: Thumb = { el: div, img, badge, name, path: a.path, missing: !!a.missing };
    attachPointer(t, a.id);
    loadThumb(t, a);
    return t;
  }

  function render() {
    const p = getProject();
    const uses = new Map<string, number>();
    for (const it of p.items) if (it.assetId) uses.set(it.assetId, (uses.get(it.assetId) ?? 0) + 1);
    const ids = new Set(p.assets.map(a => a.id));
    for (const [id, t] of thumbs) {
      if (!ids.has(id)) {
        if (t.url) URL.revokeObjectURL(t.url);
        t.el.remove();
        thumbs.delete(id);
      }
    }
    p.assets.forEach((a, i) => {
      let t = thumbs.get(a.id);
      if (!t) { t = makeThumb(a); thumbs.set(a.id, t); }
      else if (t.path !== a.path || t.missing !== !!a.missing) {
        t.missing = !!a.missing;
        if (a.missing) { t.img.removeAttribute('src'); }
        loadThumb(t, a);
      }
      t.missing = !!a.missing;
      if (list.children[i] !== t.el) list.insertBefore(t.el, list.children[i] ?? null);
      const n = uses.get(a.id) ?? 0;
      setText(t.badge, n ? String(n) : '');
      setHidden(t.badge, n === 0);
      t.el.classList.toggle('used', n > 0);
      t.el.classList.toggle('missing', !!a.missing);
      setText(t.name, a.missing ? `Relink… ${a.name}` : a.name);
      setTitle(t.el, a.missing
        ? `${a.name} — file not found. Click to relink.\n${a.path}`
        : `${a.name} · ${a.width}×${a.height}\nUsed ${n}×. Click to add to the canvas, drag to place, Alt+drop onto a photo to replace it. Right-click to remove.`);
    });
    setText(title, p.assets.length ? `Photos (${p.assets.length})` : 'Photos');
    setText(hint, p.assets.length ? 'Click adds · drag places · Alt+drop replaces'
      : 'Add photos or drop files anywhere on the window.');
  }
  subscribeFrame(render);
  render();
  return { render };
}
