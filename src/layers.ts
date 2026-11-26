// Layers list: one row per item, top of the stack first. Click selects (Shift = range, Ctrl/Cmd = toggle),
// pointer-drag reorders (mapped onto store reorder ops), text buttons toggle hidden / locked / position lock.
// v4: members of a LayoutGroup are listed indented under a "Group (N)" header row (placed at the group's topmost
// member) with an Ungroup button; hovering a row highlights the item on the canvas.
import { actions, getProject, getUI, subscribe } from './store';
import type { Item, LayoutGroup } from './model';
import { act } from './v4';

const DRAG_THRESHOLD = 4;

const KIND_LABEL: Record<Item['kind'], string> = { photo: 'Photo', text: 'Text', shape: 'Shape' };

export interface LayersOptions {
  /** Hovered item id (null when the pointer leaves the row). */
  hover?(id: string | null): void;
}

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

interface Row { el: HTMLDivElement; kind: HTMLSpanElement; name: HTMLSpanElement; eye: HTMLButtonElement; lock: HTMLButtonElement; pin: HTMLButtonElement }
interface GroupRow { el: HTMLDivElement; name: HTMLSpanElement; ungroup: HTMLButtonElement }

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

const zOf = (id: string) => getProject().items.findIndex(it => it.id === id);

export function createLayers(el: HTMLElement, opts: LayersOptions = {}) {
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
  const groupRows = new Map<string, GroupRow>();
  let anchor: string | null = null;
  let order: string[] = [];          // item ids in list (visual) order, top first
  let hovered: string | null = null;
  const setHover = (id: string | null) => { if (hovered !== id) { hovered = id; opts.hover?.(id); } };
  list.addEventListener('pointerleave', () => setHover(null));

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
    row.el.addEventListener('pointerenter', () => setHover(id));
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
        const from = zOf(id);
        if (from < 0 || slot < 0) return;
        // The list is grouped, so compute the target z from the neighbouring row instead of the list index.
        let to: number;
        if (slot < order.length) {
          const t = order[slot];
          if (t === id) return;
          const zt = zOf(t);
          to = from < zt ? zt : zt + 1;          // directly above the row we dropped before
        } else {
          const last = order[order.length - 1];
          if (last === id) return;
          const zl = zOf(last);
          to = from < zl ? zl - 1 : zl;          // directly below the last row
        }
        moveToIndex(id, Math.max(0, to));
        if (!getUI().selection.includes(id)) actions.select([id]);
      };
      const up = (e: PointerEvent) => end(e, false);
      const cancel = (e: PointerEvent) => end(e, true);
      row.el.addEventListener('pointermove', move);
      row.el.addEventListener('pointerup', up);
      row.el.addEventListener('pointercancel', cancel);
    });
  }

  const textButton = (cls: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    return b;
  };

  function makeRow(id: string): Row {
    const el = document.createElement('div');
    el.className = 'layer';
    el.setAttribute('role', 'option');
    el.dataset.itemId = id;
    const kind = document.createElement('span');
    kind.className = 'kind';
    const name = document.createElement('span');
    name.className = 'lname';
    const eye = textButton('eye'), lock = textButton('lock'), pin = textButton('pin');
    const toggle = (key: 'hidden' | 'locked' | 'lockPosition') => {
      const it = getProject().items.find(x => x.id === id);
      if (it) actions.updateItem(id, { [key]: !it[key] });
    };
    eye.addEventListener('click', () => toggle('hidden'));
    lock.addEventListener('click', () => toggle('locked'));
    pin.addEventListener('click', () => toggle('lockPosition'));
    el.append(kind, name, pin, eye, lock);
    const row: Row = { el, kind, name, eye, lock, pin };
    attachDrag(row, id);
    return row;
  }

  function makeGroupRow(gid: string): GroupRow {
    const el = document.createElement('div');
    el.className = 'layer group-head';
    el.dataset.groupId = gid;
    const name = document.createElement('span');
    name.className = 'lname';
    const ungroup = textButton('ungroup');
    ungroup.textContent = 'Ungroup';
    ungroup.title = 'Keep the frames, stop treating these photos as one layout';
    ungroup.addEventListener('click', () => act('ungroup')?.(gid));
    el.addEventListener('click', e => {
      if ((e.target as HTMLElement).closest('button')) return;
      const g = (getProject().groups ?? []).find(x => x.id === gid);
      if (!g) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey) actions.select([...new Set([...getUI().selection, ...g.itemIds])]);
      else actions.select(g.itemIds.slice());
    });
    el.addEventListener('pointerenter', () => setHover(null));
    el.append(name, ungroup);
    return { el, name, ungroup };
  }

  function render() {
    const p = getProject();
    const sel = new Set(getUI().selection);
    const groups = new Map<string, Readonly<LayoutGroup>>((p.groups ?? []).map(g => [g.id, g]));
    const byZ = p.items.slice().reverse();           // top first
    // Visual order: free items in z order; a group's header appears where its topmost member is, members follow.
    type Entry = { kind: 'item'; it: Readonly<Item>; inGroup: boolean } | { kind: 'group'; g: Readonly<LayoutGroup>; n: number };
    const entries: Entry[] = [];
    const placed = new Set<string>();
    for (const it of byZ) {
      const g = it.groupId ? groups.get(it.groupId) : undefined;
      if (!g) { entries.push({ kind: 'item', it, inGroup: false }); continue; }
      if (placed.has(g.id)) continue;
      placed.add(g.id);
      const members = byZ.filter(x => x.groupId === g.id);
      entries.push({ kind: 'group', g, n: members.length });
      for (const m of members) entries.push({ kind: 'item', it: m, inGroup: true });
    }
    order = entries.flatMap(e => (e.kind === 'item' ? [e.it.id] : []));
    const liveItems = new Set(order);
    for (const [id, r] of rows) if (!liveItems.has(id)) { r.el.remove(); rows.delete(id); }
    for (const [id, r] of groupRows) if (!placed.has(id)) { r.el.remove(); groupRows.delete(id); }
    if (hovered && !liveItems.has(hovered)) setHover(null);
    entries.forEach((e, i) => {
      let node: HTMLElement;
      if (e.kind === 'group') {
        let r = groupRows.get(e.g.id);
        if (!r) { r = makeGroupRow(e.g.id); groupRows.set(e.g.id, r); }
        r.name.textContent = `Group (${e.n})`;
        r.name.title = `Layout group of ${e.n} photos — click to select them all`;
        r.ungroup.disabled = !act('ungroup');
        r.el.classList.toggle('selected', e.g.itemIds.length > 0 && e.g.itemIds.every(id => sel.has(id)));
        node = r.el;
      } else {
        const it = e.it, id = it.id;
        let r = rows.get(id);
        if (!r) { r = makeRow(id); rows.set(id, r); }
        r.kind.textContent = KIND_LABEL[it.kind];
        const nm = itemName(it);
        if (r.name.textContent !== nm) r.name.textContent = nm;
        r.name.title = nm;
        r.eye.textContent = it.hidden ? 'Show' : 'Hide';
        r.eye.title = it.hidden ? 'Hidden — click to show' : 'Click to hide';
        r.lock.textContent = it.locked ? 'Unlock' : 'Lock';
        r.lock.title = it.locked ? 'Locked — click to unlock' : 'Click to lock (cannot be selected or moved on the canvas)';
        r.pin.textContent = it.lockPosition ? 'Unpin' : 'Pin';
        r.pin.title = it.lockPosition ? 'Position locked — click to allow moving / resizing' : 'Lock position only (still selectable and editable)';
        r.el.classList.toggle('selected', sel.has(id));
        r.el.classList.toggle('is-hidden', it.hidden);
        r.el.classList.toggle('is-locked', it.locked);
        r.el.classList.toggle('is-pinned', !!it.lockPosition);
        r.el.classList.toggle('in-group', e.inGroup);
        r.el.setAttribute('aria-selected', String(sel.has(id)));
        node = r.el;
      }
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
    empty.hidden = order.length > 0;
    title.textContent = order.length ? `Layers (${order.length})` : 'Layers';
  }
  subscribe(render);
  render();
  return { render };
}
