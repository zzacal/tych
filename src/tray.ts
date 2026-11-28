// Left photo tray: every imported asset. Click adds one more instance of the photo at the view centre;
// pointer-drag onto the canvas places it at the drop point; Alt+drop onto a photo replaces that photo.
// Uses pointer events, NOT HTML5 drag-and-drop (Tauri's native file-drop handler disables it on Windows).
// v11: one tab stop for the whole tray (arrow keys move between thumbnails, Enter adds, Delete removes), a real
// context menu instead of "right-click removes", and the thumbnails are shared with the layers panel.
import { actions, getItem, getProject, getUI } from './store';
import { openContextMenu } from './ctxmenu';
import { setAttr, setHidden, setText, setTitle, subscribeFrame } from './dom';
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

// Thumbnail URLs by asset id, shared with the layers panel (one decode per photo, not two).
const thumbUrls = new Map<string, string>();
const thumbListeners = new Set<() => void>();
export const thumbUrlFor = (assetId: string | undefined): string | undefined => (assetId ? thumbUrls.get(assetId) : undefined);
/** Called when a thumbnail became available or went away. Returns an unsubscribe function. */
export function onThumbChange(cb: () => void): () => void { thumbListeners.add(cb); return () => { thumbListeners.delete(cb); }; }
const thumbsChanged = () => { for (const cb of [...thumbListeners]) cb(); };

interface Thumb { el: HTMLDivElement; img: HTMLImageElement; badge: HTMLSpanElement; name: HTMLDivElement; url?: string; path: string; missing: boolean }

export function createTray(el: HTMLElement, opts: TrayOptions) {
  el.textContent = '';
  const title = document.createElement('h2');
  const list = document.createElement('div');
  list.className = 'thumbs';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Imported photos');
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

  function addToCanvas(assetId: string) {
    const c = opts.canvas()?.viewCenter() ?? { x: 0, y: 0 };
    actions.placeAsset(assetId, c.x, c.y);
  }
  function openMenu(t: Thumb, assetId: string, x: number, y: number) {
    const sel = getUI().selection.map(id => getItem(id));
    const target = sel.length === 1 && sel[0]?.kind === 'photo' ? sel[0] : undefined;
    openContextMenu(x, y, [
      { label: 'Add to canvas', hint: 'Click', enabled: !t.missing, action: () => addToCanvas(assetId) },
      {
        label: 'Replace selected photo', hint: 'Alt+drop', enabled: !t.missing && !!target && target.assetId !== assetId,
        action: () => { if (target) { actions.replacePhoto(target.id, assetId); actions.select([target.id]); } },
      },
      'sep',
      { label: t.missing ? 'Relink…' : 'Relink to another file…', action: () => opts.relink(assetId) },
      { label: 'Remove from tray', hint: 'Del', action: () => opts.remove(assetId) },
    ]);
  }
  /** Roving tab stop: exactly one thumbnail is in the tab order; arrows move it. */
  function setTabStop(el: HTMLElement | null) {
    for (const t of thumbs.values()) t.el.tabIndex = t.el === el ? 0 : -1;
  }
  function moveFocus(from: HTMLElement, delta: number) {
    const els = [...list.children] as HTMLElement[];
    const to = els[Math.max(0, Math.min(els.length - 1, els.indexOf(from) + delta))];
    if (to && to !== from) { setTabStop(to); to.focus(); }
  }

  function attachPointer(t: Thumb, assetId: string) {
    const div = t.el;
    div.addEventListener('keydown', e => {
      if (e.target !== div || e.ctrlKey || e.metaKey || e.altKey) return;
      const cols = Math.max(1, Math.round(list.clientWidth / Math.max(1, div.offsetWidth)));
      const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols, Home: -1e6, End: 1e6 };
      if (e.key === 'Enter' || e.key === ' ') { if (t.missing) opts.relink(assetId); else addToCanvas(assetId); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        const next = (div.nextElementSibling ?? div.previousElementSibling) as HTMLElement | null;
        opts.remove(assetId);
        // if it was removed without a confirmation, keep the keyboard in the tray
        requestAnimationFrame(() => { if (!div.isConnected && next?.isConnected) { setTabStop(next); next.focus(); } });
      } else if (step[e.key] !== undefined) moveFocus(div, step[e.key]);
      else return;
      e.preventDefault();
      e.stopPropagation();   // not a canvas shortcut (Delete would remove the selection, arrows would nudge it)
    });
    div.addEventListener('focus', () => setTabStop(div));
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
          else addToCanvas(assetId);
        }
      };
      const up = (e: PointerEvent) => end(e, false);
      const cancel = (e: PointerEvent) => end(e, true);
      div.addEventListener('pointermove', move);
      div.addEventListener('pointerup', up);
      div.addEventListener('pointercancel', cancel);
    });
    div.addEventListener('contextmenu', e => {
      e.preventDefault();
      const r = div.getBoundingClientRect();
      const byKey = e.clientX === 0 && e.clientY === 0;     // Menu key / Shift+F10
      openMenu(t, assetId, byKey ? r.left + r.width / 2 : e.clientX, byKey ? r.top + r.height / 2 : e.clientY);
    });
  }

  function loadThumb(t: Thumb, a: Asset) {
    t.path = a.path;
    if (a.missing) return;
    opts.loadThumb(a.path).then(url => {
      if (thumbs.get(a.id) !== t || t.path !== a.path) { URL.revokeObjectURL(url); return; }
      if (t.url) URL.revokeObjectURL(t.url);
      t.url = url;
      t.img.src = url;
      thumbUrls.set(a.id, url);
      thumbsChanged();
    }).catch(e => { if (!(e instanceof Error && e.name === 'AbortError')) t.el.classList.add('missing'); });
  }

  function makeThumb(a: Asset): Thumb {
    const div = document.createElement('div');
    div.className = 'thumb';
    div.dataset.assetId = a.id;
    div.setAttribute('role', 'button');
    div.tabIndex = -1;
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
    rm.tabIndex = -1;                      // keyboard: Delete on the thumbnail
    rm.setAttribute('aria-label', `Remove ${a.name} from the tray`);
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
    let dropped = false;
    for (const [id, t] of thumbs) {
      if (!ids.has(id)) {
        if (t.url) URL.revokeObjectURL(t.url);
        t.el.remove();
        thumbs.delete(id);
        dropped = thumbUrls.delete(id) || dropped;
      }
    }
    if (dropped) thumbsChanged();
    p.assets.forEach((a, i) => {
      let t = thumbs.get(a.id);
      if (!t) { t = makeThumb(a); thumbs.set(a.id, t); }
      else if (t.path !== a.path || t.missing !== !!a.missing) {
        t.missing = !!a.missing;
        if (a.missing) { t.img.removeAttribute('src'); if (thumbUrls.delete(a.id)) thumbsChanged(); }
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
        : `${a.name} · ${a.width}×${a.height}\nUsed ${n}×. Click to add to the canvas, drag to place, Alt+drop onto a photo to replace it. Right-click for more.`);
      setAttr(t.el, 'aria-label', a.missing ? `${a.name}, file not found. Enter relinks.` : `${a.name}, used ${n} times. Enter adds it to the canvas.`);
    });
    // keep one tab stop: the focused thumbnail, else the first
    const cur = [...thumbs.values()].find(t => t.el.tabIndex === 0);
    if (!cur) setTabStop((list.firstElementChild as HTMLElement | null));
    setText(title, p.assets.length ? `Photos (${p.assets.length})` : 'Photos');
    setText(hint, p.assets.length ? 'Click adds · drag places · right-click for more'
      : 'Add photos or drop files anywhere on the window.');
  }
  subscribeFrame(render);
  render();
  return { render };
}
