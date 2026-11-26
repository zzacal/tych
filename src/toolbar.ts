// Toolbar buttons. Pure view: handlers are supplied by main.ts.
import type { Template } from './model';
import type { ArrangeOrder } from './store';

export type TidyOp = 'pack' | 'pile' | 'straighten' | 'spreadEvenly';

export const TEMPLATES: [Template, string][] = [
  ['auto-rows', 'Auto rows'], ['grid-auto', 'Grid (auto)'],
  ['1x2', 'Grid 1 × 2'], ['2x1', 'Grid 2 × 1'], ['1x3', 'Grid 1 × 3'], ['3x1', 'Grid 3 × 1'],
  ['2x2', 'Grid 2 × 2'], ['2x3', 'Grid 2 × 3'], ['3x2', 'Grid 3 × 2'], ['3x3', 'Grid 3 × 3'],
  ['big-left', 'Big left + 2'], ['big-top', 'Big top + 2'],
];

export interface ToolbarHandlers {
  newProject(): void; addPhotos(): void; addText(): void; addRect(): void; addEllipse(): void;
  open(): void; save(): void; exportImage(): void;
  undo(): void; redo(): void;
  arrange(): void; setTemplate(t: Template): void;
  /** Arrange ▾ menu: one-shot layouts on the selection (>= 2) or everything. */
  tidy(op: TidyOp): void; arrangeOrdered(order: ArrangeOrder): void;
  canTidy(op: TidyOp): boolean; canOrder(): boolean;
  toggleFrame(): void;
  fitView(): void; zoom100(): void; zoomOut(): void; zoomIn(): void;
}

export interface ToolbarState {
  canUndo: boolean; canRedo: boolean; hasItems: boolean; hasPhotos: boolean; exporting: boolean;
  template: Template; arrangeLabel: string;
  hasFrame: boolean; editingFrame: boolean; canExport: boolean;
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

export function createToolbar(el: HTMLElement, h: ToolbarHandlers) {
  el.textContent = '';
  const btn = (label: string, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', () => { fn(); b.blur(); });
    return b;
  };
  const group = (...nodes: Node[]) => {
    const g = document.createElement('div');
    g.className = 'group';
    g.append(...nodes);
    el.appendChild(g);
    return g;
  };
  const sep = () => { const s = document.createElement('div'); s.className = 'sep'; el.appendChild(s); };

  group(
    btn('New', `New project (${mod}N)`, h.newProject),
    btn('Add photos', `Add photos (${mod}I)`, h.addPhotos),
    btn('Add text', 'Add text (T)', h.addText),
    btn('Rectangle', 'Add a rectangle', h.addRect),
    btn('Ellipse', 'Add an ellipse', h.addEllipse),
  );
  const frame = btn('Frame', 'Edit the export frame (adds one around the content if there is none). Esc when done.', h.toggleFrame);
  group(frame);
  sep();
  const exp = btn('Export', `Export image (${mod}E)`, h.exportImage);
  group(
    btn('Open', `Open project (${mod}O)`, h.open),
    btn('Save', `Save project (${mod}S, Save as: ${mod}Shift+S)`, h.save),
    exp,
  );
  sep();
  const undo = btn('Undo', `Undo (${mod}Z)`, h.undo);
  const redo = btn('Redo', `Redo (${mod}Shift+Z)`, h.redo);
  group(undo, redo);
  sep();
  const arrange = btn('Arrange', `Arrange photos with the chosen template (${mod}G)`, h.arrange);
  const tpl = document.createElement('select');
  tpl.title = 'Arrange template — choosing one arranges immediately';
  for (const [v, t] of TEMPLATES) {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    tpl.appendChild(o);
  }
  tpl.addEventListener('change', () => { h.setTemplate(tpl.value as Template); h.arrange(); tpl.blur(); });
  // Arrange ▾ : a small menu of plain text items
  const more = btn('More ▾', 'More arrange actions', () => toggleMenu());
  more.setAttribute('aria-haspopup', 'menu');
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const entries: { b: HTMLButtonElement; enabled: () => boolean }[] = [];
  const item = (label: string, title: string, run: () => void, enabled: () => boolean) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = title;
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', () => { closeMenu(); run(); });
    menu.appendChild(b);
    entries.push({ b, enabled });
  };
  const line = () => { const hr = document.createElement('hr'); menu.appendChild(hr); };
  const tidy = (op: TidyOp, label: string, title: string) => item(label, title, () => h.tidy(op), () => h.canTidy(op));
  tidy('pack', 'Pack', 'Pack tightly around the current centre (selection, or everything)');
  tidy('pile', 'Pile', 'Scatter into an overlapping pile with small random rotations');
  tidy('straighten', 'Straighten', 'Set every rotation to 0');
  tidy('spreadEvenly', 'Spread evenly', 'Remove overlaps, moving items as little as possible');
  line();
  item('Order by name', 'Arrange with the current template, ordered by file name (again = reverse)', () => h.arrangeOrdered('name'), h.canOrder);
  item('Order by date', 'Arrange with the current template, ordered by date taken (again = reverse)', () => h.arrangeOrdered('date'), h.canOrder);
  item('Shuffle', 'Arrange with the current template in a random order', () => h.arrangeOrdered('shuffle'), h.canOrder);
  const wrap = document.createElement('div');
  wrap.className = 'menu-wrap';
  wrap.append(more, menu);
  const onDoc = (e: Event) => { if (!wrap.contains(e.target as Node)) closeMenu(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); } };
  function closeMenu() {
    if (menu.hidden) return;
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDoc, true);
    window.removeEventListener('keydown', onKey, true);
  }
  function toggleMenu() {
    if (!menu.hidden) { closeMenu(); return; }
    for (const e of entries) e.b.disabled = !hasPhotosNow || !e.enabled();
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDoc, true);
    window.addEventListener('keydown', onKey, true);
  }
  let hasPhotosNow = false;
  group(arrange, tpl, wrap);
  sep();
  group(
    btn('Fit', `Fit view (${mod}0)`, h.fitView),
    btn('100%', `Actual size (${mod}1)`, h.zoom100),
    btn('−', 'Zoom out (−)', h.zoomOut),
    btn('+', 'Zoom in (+)', h.zoomIn),
  );

  return {
    update(s: ToolbarState) {
      undo.disabled = !s.canUndo;
      redo.disabled = !s.canRedo;
      exp.disabled = !s.canExport || s.exporting;
      frame.classList.toggle('on', s.editingFrame);
      frame.setAttribute('aria-pressed', String(s.editingFrame));
      frame.title = s.editingFrame ? 'Stop editing the frame (Esc)'
        : s.hasFrame ? 'Edit the export frame: drag to move, handles to resize' : 'Add an export frame around the content and edit it';
      exp.textContent = s.exporting ? 'Exporting…' : 'Export';
      arrange.disabled = !s.hasPhotos;
      hasPhotosNow = s.hasItems;
      more.disabled = !s.hasItems;
      arrange.title = `${s.arrangeLabel} (${mod}G)`;
      if (document.activeElement !== tpl && tpl.value !== s.template) tpl.value = s.template;
    },
  };
}
