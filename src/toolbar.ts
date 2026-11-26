// Toolbar buttons. Pure view: handlers are supplied by main.ts.
export interface ToolbarHandlers {
  newProject(): void; addPhotos(): void; shuffle(): void; open(): void; save(): void; exportImage(): void;
  undo(): void; redo(): void; fitView(): void; zoomOut(): void; zoomIn(): void;
}

export interface ToolbarState { canUndo: boolean; canRedo: boolean; hasItems: boolean; exporting: boolean }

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

  const neu = btn('New', `New project (${mod}N)`, h.newProject);
  const add = btn('Add photos', `Add photos (${mod}I)`, h.addPhotos);
  const shuffle = btn('Shuffle', `Shuffle order (${mod}R)`, h.shuffle);
  const open = btn('Open', `Open project (${mod}O)`, h.open);
  const save = btn('Save', `Save project (${mod}S, Save As: ${mod}Shift+S)`, h.save);
  const exp = btn('Export', `Export image (${mod}E)`, h.exportImage);
  group(neu, add, shuffle, open, save, exp);
  sep();
  const undo = btn('Undo', `Undo (${mod}Z)`, h.undo);
  const redo = btn('Redo', `Redo (${mod}Shift+Z)`, h.redo);
  group(undo, redo);
  sep();
  const zl = document.createElement('span');
  zl.className = 'label';
  zl.textContent = 'Zoom';
  group(zl, btn('Fit', `Fit view (${mod}0)`, h.fitView), btn('−', 'Zoom out (−)', h.zoomOut), btn('+', 'Zoom in (+)', h.zoomIn));
  const hint = document.createElement('span');
  hint.className = 'hint';
  hint.textContent = 'Drag a photo onto another to swap · double-click to crop · Del removes · click a tray thumbnail to include/exclude';
  el.appendChild(hint);

  return {
    update(s: ToolbarState) {
      undo.disabled = !s.canUndo;
      redo.disabled = !s.canRedo;
      shuffle.disabled = !s.hasItems;
      exp.disabled = !s.hasItems || s.exporting;
      exp.textContent = s.exporting ? 'Exporting…' : 'Export';
    },
  };
}
