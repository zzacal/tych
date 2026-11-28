// Toolbar buttons. Pure view: handlers are supplied by main.ts.
import { setAttr, setText, setTitle } from './dom';
import type { Template } from './model';

export const TEMPLATES: [Template, string][] = [
  ['auto-rows', 'Auto rows'], ['grid-auto', 'Grid (auto)'],
];

export interface ToolbarHandlers {
  newProject(): void; addPhotos(): void; addText(): void;
  open(): void; save(): void; exportImage(): void;
  undo(): void; redo(): void;
  arrange(): void; setTemplate(t: Template): void;
  toggleFrame(): void;
  fitView(): void; zoom100(): void; zoomOut(): void; zoomIn(): void;
  help(): void;
}

export interface ToolbarState {
  canUndo: boolean; canRedo: boolean; hasPhotos: boolean; exporting: boolean;
  template: Template; arrangeLabel: string;
  hasFrame: boolean; editingFrame: boolean; canExport: boolean;
  /** What the Export button writes right now, e.g. "Export 12 sheets" (tooltip). */
  exportLabel: string;
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

// v11 order, left to right: file, add, history, layout, sheet — then (right-aligned) view, help and the one
// primary action, Export. Focus is NOT taken off a button here: main.ts drops it after a pointer click only, so
// keyboard users keep their place.
export function createToolbar(el: HTMLElement, h: ToolbarHandlers) {
  el.textContent = '';
  el.setAttribute('role', 'toolbar');
  el.setAttribute('aria-label', 'Main');
  const btn = (label: string, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', () => fn());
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
    btn('Open', `Open project (${mod}O)`, h.open),
    btn('Save', `Save project (${mod}S, Save as: ${mod}Shift+S)`, h.save),
  );
  sep();
  group(
    btn('Add photos', `Add photos (${mod}I)`, h.addPhotos),
    btn('Add text', 'Add text (T)', h.addText),
  );
  sep();
  const undo = btn('Undo', `Undo (${mod}Z)`, h.undo);
  const redo = btn('Redo', `Redo (${mod}Shift+Z)`, h.redo);
  group(undo, redo);
  sep();
  const arrange = btn('Arrange', `Arrange photos with the chosen template (${mod}G)`, h.arrange);
  const tpl = document.createElement('select');
  tpl.title = 'Arrange template — choosing one arranges immediately';
  tpl.setAttribute('aria-label', 'Arrange template');
  for (const [v, t] of TEMPLATES) {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    tpl.appendChild(o);
  }
  // Picked with the mouse: hand the keyboard back to the canvas. Changed with the arrow keys: stay on the control.
  let tplByPointer = false;
  tpl.addEventListener('pointerdown', () => { tplByPointer = true; });
  tpl.addEventListener('keydown', () => { tplByPointer = false; });
  tpl.addEventListener('change', () => { h.setTemplate(tpl.value as Template); h.arrange(); if (tplByPointer) tpl.blur(); });
  group(arrange, tpl);
  sep();
  const frame = btn('Sheet', '', h.toggleFrame);
  group(frame);

  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  el.appendChild(spacer);

  const zoom = btn('100%', '', h.zoom100);
  zoom.className = 'zoom';
  const zoomOut = btn('−', 'Zoom out (−)', h.zoomOut);
  zoomOut.setAttribute('aria-label', 'Zoom out');
  const zoomIn = btn('+', 'Zoom in (+)', h.zoomIn);
  zoomIn.setAttribute('aria-label', 'Zoom in');
  group(zoomOut, zoom, zoomIn, btn('Fit', `Fit everything in the window (${mod}0)`, h.fitView));
  const help = btn('?', 'Keyboard shortcuts and mouse gestures (?)', h.help);
  help.setAttribute('aria-label', 'Keyboard shortcuts');
  group(help);
  const exp = btn('Export', `Export image (${mod}E)`, h.exportImage);
  exp.className = 'primary';
  group(exp);

  return {
    update(s: ToolbarState) {
      undo.disabled = !s.canUndo;
      redo.disabled = !s.canRedo;
      exp.disabled = s.exporting || !s.canExport;
      frame.classList.toggle('on', s.editingFrame);
      setAttr(frame, 'aria-pressed', String(s.editingFrame));
      setTitle(frame, s.editingFrame ? 'Stop editing the sheet (Esc)'
        : s.hasFrame ? 'Edit the sheet: drag to move, handles to resize'
          : 'Add a sheet around the content: only what is on it is exported');
      setText(exp, s.exporting ? 'Exporting…' : 'Export');
      setTitle(exp, s.exporting ? 'Export in progress — Cancel is in the status bar' : `${s.exportLabel} (${mod}E)`);
      arrange.disabled = !s.hasPhotos;
      setTitle(arrange, `${s.arrangeLabel} (${mod}G)`);
      if (document.activeElement !== tpl && tpl.value !== s.template) tpl.value = s.template;
    },
    /** Current view scale (1 = 100%). The readout doubles as the "actual size" button. */
    setZoom(z: number) {
      const pct = z * 100;
      setText(zoom, `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`);
      setTitle(zoom, `Zoom ${Math.round(pct)}% — click for actual size, 100% (${mod}1)`);
    },
  };
}
