// Toolbar buttons. Pure view: handlers are supplied by main.ts.
import type { Template } from './model';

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
  group(arrange, tpl);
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
      arrange.title = `${s.arrangeLabel} (${mod}G)`;
      if (document.activeElement !== tpl && tpl.value !== s.template) tpl.value = s.template;
    },
  };
}
