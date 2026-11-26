// Layers list: one row per item, top of the stack first. Click selects (Shift = range, Ctrl/Cmd = toggle),
// pointer-drag reorders (mapped onto store reorder ops), text buttons toggle hidden / locked.
import { actions, getProject, getUI, subscribe } from './store';
import type { Item } from './model';

const DRAG_THRESHOLD = 4;

const KIND_LABEL: Record<Item['kind'], string> = { photo: 'Photo', text: 'Text', shape: 'Shape' };

export function itemName(it: Readonly<Item>): string {
  if (it.kind === 'photo') {
    const a = getProject().assets.find(x => x.id === it.assetId);
    return a ? a.name : 'Photo';
  }
  if (it.kind === 'text') {
    const line = (it.text?.content ?? '').split('\n').map(s => s.trim()).find(s => s) ?? '';
    return line ? (line.length > 40 ? line.slice(0, 40) + '…' : line) : '(empty text)';
  }
  return it.shape?.type === 'ellipse' ? 'Ellipse' : 'Rectangle';
}

interface Row { el: HTMLDivElement; kind: HTMLSpanElement; name: HTMLSpanElement; eye: HTMLButtonElement; lock: HTMLButtonElement }

/** Move one item to z-index `to` (0 = bottom) using only reorder ops. */
function moveToIndex(id: string, to: number) {
  const items = getProject().items;
  const from = items.findIndex(it => it.id === id);
  if (from < 0 || from === to) return;
  if (to >= items.length - 1) { actions.reorder([id], 'front'); return; }
  if (to <= 0) { actions.reorder([id], 'back'); return; }
  const op = to > from ? 'forward' : 'backward';
  for (let i = 0; i < Math.abs(to - from); i++) actions.reorder([id], op);
}

export function createLayers(el: HTMLElement) {
  el.textContent = '';
  const title = document.createElement('h2');
  title.textContent = 'Layers';
  const list = document.createElement('div');
  list.className = 'layer-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-multiselectable', 'true');
  const empty = document.createElement('div');
  empty.className = 'hint';
  empty.textContent = 'No items yet.';
  el.append(title, list, empty);

  const rows = new Map<string, Row>();
  let anchor: string | null = null;
  let order: string[] = [];          // ids in list order (top first)

  function onRowClick(id: string, e: MouseEvent) {
    if (e.shiftKey && anchor && order.includes(anchor)) {
      const a = order.indexOf(anchor), b = order.indexOf(id);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      actions.select(order.slice(lo, hi + 1));
      return;
    }
    if (e.ctrlKey || e.metaKey) { actions.toggleSelect(id); anchor = id; return; }
    actions.select([id]);
    anchor = id;
  }

  function attachDrag(row: Row, id: string) {
    row.el.addEventListener('pointerdown', down => {
      if (down.button !== 0 || (down.target as HTMLElement).closest('button')) return;
      down.preventDefault();
      row.el.setPointerCapture(down.pointerId);
      let dragging = false;
      let slot = -1;
      const clearMarks = () => list.querySelectorAll('.drop-before, .drop-after').forEach(n => n.classList.remove('drop-before', 'drop-after'));
      const move = (e: PointerEvent) => {
        if (!dragging) {
          if (Math.abs(e.clientY - down.clientY) < DRAG_THRESHOLD) return;
          dragging = true;
          row.el.classList.add('dragging');
        }
        // insertion slot: before row k (0..n)
        const els = order.map(i => rows.get(i)!.el);
        slot = els.length;
        for (let k = 0; k < els.length; k++) {
          const r = els[k].getBoundingClientRect();
          if (e.clientY < r.top + r.height / 2) { slot = k; break; }
        }
        clearMarks();
        if (slot < els.length) els[slot].classList.add('drop-before');
        else if (els.length) els[els.length - 1].classList.add('drop-after');
      };
      const end = (e: PointerEvent, cancelled: boolean) => {
        row.el.removeEventListener('pointermove', move);
        row.el.removeEventListener('pointerup', up);
        row.el.removeEventListener('pointercancel', cancel);
        if (row.el.hasPointerCapture(e.pointerId)) row.el.releasePointerCapture(e.pointerId);
        row.el.classList.remove('dragging');
        clearMarks();
        if (cancelled) return;
        if (!dragging) { onRowClick(id, e); return; }
        const from = order.indexOf(id);
        if (from < 0 || slot < 0) return;
        const newList = slot > from ? slot - 1 : slot;
        if (newList === from) return;
        const n = order.length;
        moveToIndex(id, n - 1 - newList);
        if (!getUI().selection.includes(id)) actions.select([id]);
      };
      const up = (e: PointerEvent) => end(e, false);
      const cancel = (e: PointerEvent) => end(e, true);
      row.el.addEventListener('pointermove', move);
      row.el.addEventListener('pointerup', up);
      row.el.addEventListener('pointercancel', cancel);
    });
  }

  function makeRow(id: string): Row {
    const el = document.createElement('div');
    el.className = 'layer';
    el.setAttribute('role', 'option');
    el.dataset.itemId = id;
    const kind = document.createElement('span');
    kind.className = 'kind';
    const name = document.createElement('span');
    name.className = 'lname';
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'eye';
    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'lock';
    eye.addEventListener('click', () => {
      const it = getProject().items.find(x => x.id === id);
      if (it) actions.updateItem(id, { hidden: !it.hidden });
    });
    lock.addEventListener('click', () => {
      const it = getProject().items.find(x => x.id === id);
      if (it) actions.updateItem(id, { locked: !it.locked });
    });
    el.append(kind, name, eye, lock);
    const row: Row = { el, kind, name, eye, lock };
    attachDrag(row, id);
    return row;
  }

  function render() {
    const p = getProject();
    const sel = new Set(getUI().selection);
    order = p.items.map(it => it.id).reverse();
    const live = new Set(order);
    for (const [id, r] of rows) if (!live.has(id)) { r.el.remove(); rows.delete(id); }
    order.forEach((id, i) => {
      const it = p.items[p.items.length - 1 - i];
      let r = rows.get(id);
      if (!r) { r = makeRow(id); rows.set(id, r); }
      if (list.children[i] !== r.el) list.insertBefore(r.el, list.children[i] ?? null);
      r.kind.textContent = KIND_LABEL[it.kind];
      const nm = itemName(it);
      if (r.name.textContent !== nm) r.name.textContent = nm;
      r.name.title = nm;
      r.eye.textContent = it.hidden ? 'Show' : 'Hide';
      r.eye.title = it.hidden ? 'Hidden — click to show' : 'Click to hide';
      r.lock.textContent = it.locked ? 'Unlock' : 'Lock';
      r.lock.title = it.locked ? 'Locked — click to unlock' : 'Click to lock (cannot be moved on the canvas)';
      r.el.classList.toggle('selected', sel.has(id));
      r.el.classList.toggle('is-hidden', it.hidden);
      r.el.classList.toggle('is-locked', it.locked);
      r.el.setAttribute('aria-selected', String(sel.has(id)));
    });
    empty.hidden = order.length > 0;
    title.textContent = order.length ? `Layers (${order.length})` : 'Layers';
  }
  subscribe(render);
  render();
  return { render };
}
