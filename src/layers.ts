// Layers list: one row per item, top of the stack first. Click selects (Shift = range, Ctrl/Cmd = toggle),
// pointer-drag reorders (mapped onto store reorder ops), text buttons toggle hidden / locked.
// v4: members of a LayoutGroup are listed indented under a "Group (N)" header row (placed at the group's topmost
// member) with an Ungroup button; hovering a row highlights the item on the canvas.
import { actions, getProject, getUI } from './store';
import { setAttr, setHidden, setText, setTitle, subscribeFrame } from './dom';
import type { Item, LayoutGroup } from './model';
import { MONTH_NAMES } from './stationery/calendar';
import { onThumbChange, thumbUrlFor } from './tray';

const DRAG_THRESHOLD = 4;

const KIND_LABEL: Record<Item['kind'], string> = { photo: 'Photo', text: 'Text', calendar: 'Month' };
/** Shown in the row's thumbnail box when there is no picture (text, calendar, photo still loading). */
const KIND_GLYPH: Record<Item['kind'], string> = { photo: '', text: 'T', calendar: '31' };

export interface LayersOptions {
  /** Hovered item id (null when the pointer leaves the row). */
  hover?(id: string | null): void;
}

export function itemName(it: Readonly<Item>, assetNames?: ReadonlyMap<string, string>): string {
  if (it.kind === 'photo') {
    // a whole list passes a lookup built once, instead of searching the assets for every row
    if (assetNames) return (it.assetId !== undefined ? assetNames.get(it.assetId) : undefined) ?? 'Photo';
    const a = getProject().assets.find(x => x.id === it.assetId);
    return a ? a.name : 'Photo';
  }
  // stationery: a calendar is named by the month it shows (its dates are immutable)
  if (it.kind === 'calendar') {
    const c = it.calendar;
    return c ? `${MONTH_NAMES[c.month - 1]} ${c.year}` : 'Calendar';
  }
  const line = (it.text?.content ?? '').split('\n').map(s => s.trim()).find(s => s) ?? '';
  return line ? (line.length > 40 ? line.slice(0, 40) + '…' : line) : '(empty text)';
}

interface Row { el: HTMLDivElement; kind: HTMLSpanElement; img: HTMLImageElement; name: HTMLSpanElement; eye: HTMLButtonElement; lock: HTMLButtonElement }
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
  list.setAttribute('aria-label', 'Layers, top first');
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

  // Keyboard (v11): the list is one tab stop. Up / Down move through the layers and select (Shift extends from
  // the anchor), Home / End jump, Space toggles the row in the selection. Delete, Ctrl+D, Ctrl+] and the other
  // shortcuts act on the selection as usual, so every item can be reached and edited without a pointer.
  function focusRow(id: string) {
    for (const [rid, r] of rows) r.el.tabIndex = rid === id ? 0 : -1;
    const el = rows.get(id)?.el;
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest' });
  }
  list.addEventListener('keydown', e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.layer[data-item-id]');
    if (!row || e.target !== row || e.ctrlKey || e.metaKey || e.altKey) return;
    const id = row.dataset.itemId!;
    const i = order.indexOf(id);
    let to = -1;
    if (e.key === 'ArrowDown') to = Math.min(order.length - 1, i + 1);
    else if (e.key === 'ArrowUp') to = Math.max(0, i - 1);
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = order.length - 1;
    else if (e.key === ' ' || e.key === 'Enter') { actions.toggleSelect(id); anchor = id; }
    else return;
    e.preventDefault();
    e.stopPropagation();     // arrows here walk the list; they do not nudge the selection
    if (to < 0 || to === i) return;
    const next = order[to];
    if (e.shiftKey && anchor && order.includes(anchor)) {
      const a = order.indexOf(anchor);
      actions.select(order.slice(Math.min(a, to), Math.max(a, to) + 1));
    } else { actions.select([next]); anchor = next; }
    focusRow(next);
  });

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
    el.tabIndex = -1;
    const kind = document.createElement('span');
    kind.className = 'kind';
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.hidden = true;
    const name = document.createElement('span');
    name.className = 'lname';
    const eye = textButton('eye'), lock = textButton('lock');
    const toggle = (key: 'hidden' | 'locked') => {
      const it = getProject().items.find(x => x.id === id);
      if (it) actions.updateItem(id, { [key]: !it[key] });
    };
    eye.addEventListener('click', () => toggle('hidden'));
    lock.addEventListener('click', () => toggle('locked'));
    el.append(kind, name, eye, lock);
    const row: Row = { el, kind, img, name, eye, lock };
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
    ungroup.addEventListener('click', () => actions.ungroup(gid));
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
    const assetNames = new Map(p.assets.map(a => [a.id, a.name]));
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
        setText(r.name, `Group (${e.n})`);
        setTitle(r.name, `Layout group of ${e.n} photos — click to select them all`);
        r.el.classList.toggle('selected', e.g.itemIds.length > 0 && e.g.itemIds.every(id => sel.has(id)));
        node = r.el;
      } else {
        const it = e.it, id = it.id;
        let r = rows.get(id);
        if (!r) { r = makeRow(id); rows.set(id, r); }
        // thumbnail box: the photo itself, or a glyph for text / calendar (and for a photo still loading)
        const url = it.kind === 'photo' ? thumbUrlFor(it.assetId) : undefined;
        if (url) {
          if (r.img.getAttribute('src') !== url) r.img.src = url;
          if (r.img.parentElement !== r.kind) { r.kind.textContent = ''; r.kind.appendChild(r.img); }
          setHidden(r.img, false);
        } else {
          if (r.img.parentElement === r.kind) r.img.remove();
          setText(r.kind, KIND_GLYPH[it.kind]);
        }
        setTitle(r.kind, KIND_LABEL[it.kind]);
        const nm = itemName(it, assetNames);
        setText(r.name, nm);
        setTitle(r.name, nm);
        setAttr(r.el, 'aria-label', `${KIND_LABEL[it.kind]}: ${nm}${it.hidden ? ', hidden' : ''}${it.locked ? ', locked' : ''}`);
        setAttr(r.eye, 'aria-label', `${it.hidden ? 'Show' : 'Hide'} ${nm}`);
        setAttr(r.lock, 'aria-label', `${it.locked ? 'Unlock' : 'Lock'} ${nm}`);
        setText(r.eye, it.hidden ? 'Show' : 'Hide');
        setTitle(r.eye, it.hidden ? 'Hidden — click to show' : 'Click to hide');
        setText(r.lock, it.locked ? 'Unlock' : 'Lock');
        setTitle(r.lock, it.locked ? 'Locked — click to unlock' : 'Click to lock (cannot be selected or moved on the canvas)');
        r.el.classList.toggle('selected', sel.has(id));
        r.el.classList.toggle('is-hidden', it.hidden);
        r.el.classList.toggle('is-locked', it.locked);
        r.el.classList.toggle('in-group', e.inGroup);
        setAttr(r.el, 'aria-selected', String(sel.has(id)));
        node = r.el;
      }
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
    // one tab stop: the focused row if any, else the first selected row, else the top one
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.layer[data-item-id]')?.dataset.itemId;
    const stop = focused && liveItems.has(focused) ? focused : order.find(id => sel.has(id)) ?? order[0];
    for (const [rid, r] of rows) { const t = rid === stop ? 0 : -1; if (r.el.tabIndex !== t) r.el.tabIndex = t; }
    setHidden(empty, order.length > 0);
    setText(title, order.length ? `Layers (${order.length})` : 'Layers');
  }
  subscribeFrame(render);
  let thumbQueued = false;
  onThumbChange(() => {                       // thumbnails stream in after import: one re-sync per frame
    if (thumbQueued) return;
    thumbQueued = true;
    requestAnimationFrame(() => { thumbQueued = false; render(); });
  });
  render();
  return { render };
}
