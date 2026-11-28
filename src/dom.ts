// Small DOM helpers for the panels (tray, layers, inspector, toolbar, status bar).
//
// The panels re-sync from the store on every change, and during a drag that is every frame. Writing a value the
// element already has is not free: assigning textContent replaces the text node and dirties layout for the whole
// panel even when the text is identical. These setters compare first, so a sync that changes nothing touches nothing.
import { subscribe } from './store';

export function setText(el: Node, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}
export function setTitle(el: HTMLElement, title: string): void {
  if (el.title !== title) el.title = title;
}
export function setHidden(el: HTMLElement, hidden: boolean): void {
  if (el.hidden !== hidden) el.hidden = hidden;
}
export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * Subscribe a panel to the store, re-syncing at most once per animation frame. Several store changes in one frame
 * (a resize that also scales the font, a flip of several photos, a fast pointer) then cost one sync instead of one
 * each, and the sync runs in the frame's own style/layout pass instead of inside the input handler.
 * The canvas does NOT use this: it has to follow the pointer in the same frame.
 */
export function subscribeFrame(fn: () => void): () => void {
  let queued = false;
  return subscribe(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(); });
  });
}
