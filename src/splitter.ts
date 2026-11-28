// Draggable panel dividers (v11): the two side panels and the Photos / Layers split can be resized. Each divider
// is a focusable role=separator: drag it, or focus it and use the arrow keys (Home = smallest, End = largest);
// double-click or Enter puts the default back. Sizes are remembered per machine (localStorage), not per project.

export interface SplitterOptions {
  el: HTMLElement;
  /** 'x' = a vertical bar dragged left / right; 'y' = a horizontal bar dragged up / down. */
  axis: 'x' | 'y';
  /** +1 when dragging right / down makes the panel larger, -1 when it makes it smaller (a right-hand panel). */
  sign: 1 | -1;
  /** Current size of the panel in CSS px. */
  size(): number;
  /** Set the size; null = back to the stylesheet default. */
  apply(px: number | null): void;
  min: number;
  max(): number;
  /** Storage key suffix, e.g. "left". */
  key: string;
  label: string;
}

const KEY = 'tych:panel:';
const STEP = 16;

export function createSplitter(o: SplitterOptions): void {
  const { el } = o;
  el.classList.add('splitter', o.axis === 'x' ? 'splitter-x' : 'splitter-y');
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', o.axis === 'x' ? 'vertical' : 'horizontal');
  el.setAttribute('aria-label', o.label);
  el.title = `${o.label}: drag to resize, double-click to reset`;
  el.tabIndex = 0;

  const clamp = (v: number) => Math.round(Math.max(o.min, Math.min(Math.max(o.min, o.max()), v)));
  const announce = () => {
    el.setAttribute('aria-valuemin', String(o.min));
    el.setAttribute('aria-valuemax', String(Math.round(Math.max(o.min, o.max()))));
    el.setAttribute('aria-valuenow', String(Math.round(o.size())));
  };
  const set = (px: number | null, store = true) => {
    const v = px === null ? null : clamp(px);
    o.apply(v);
    if (store) {
      try { if (v === null) localStorage.removeItem(KEY + o.key); else localStorage.setItem(KEY + o.key, String(v)); }
      catch { /* storage full / disabled: the size just is not remembered */ }
    }
    announce();
  };

  try {
    const saved = Number(localStorage.getItem(KEY + o.key));
    if (Number.isFinite(saved) && saved > 0) set(saved, false);
  } catch { /* ignore */ }
  announce();

  el.addEventListener('pointerdown', down => {
    if (down.button !== 0) return;
    down.preventDefault();
    el.setPointerCapture(down.pointerId);
    const start = o.size();
    const pos = (e: PointerEvent) => (o.axis === 'x' ? e.clientX : e.clientY);
    const p0 = pos(down);
    el.classList.add('dragging');
    document.body.classList.add(o.axis === 'x' ? 'resizing-x' : 'resizing-y');
    const move = (e: PointerEvent) => set(start + o.sign * (pos(e) - p0), false);
    const end = (e: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      el.classList.remove('dragging');
      document.body.classList.remove('resizing-x', 'resizing-y');
      if (Math.abs(pos(e) - p0) >= 1) set(o.size());       // persist where it ended; a plain click changes nothing
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  });
  el.addEventListener('dblclick', () => set(null));
  el.addEventListener('keydown', e => {
    const grow = o.axis === 'x' ? (o.sign === 1 ? 'ArrowRight' : 'ArrowLeft') : (o.sign === 1 ? 'ArrowDown' : 'ArrowUp');
    const shrink = o.axis === 'x' ? (o.sign === 1 ? 'ArrowLeft' : 'ArrowRight') : (o.sign === 1 ? 'ArrowUp' : 'ArrowDown');
    if (e.key === grow) set(o.size() + STEP);
    else if (e.key === shrink) set(o.size() - STEP);
    else if (e.key === 'Home') set(o.min);
    else if (e.key === 'End') set(o.max());
    else if (e.key === 'Enter') set(null);
    else return;
    e.preventDefault();
    e.stopPropagation();      // arrows here resize the panel; they do not nudge the selection
  });
  // a smaller window can leave a stored size too large
  window.addEventListener('resize', () => { if (o.size() > o.max()) set(o.max(), false); else announce(); });
}
