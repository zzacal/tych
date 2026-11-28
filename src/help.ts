// Keyboard shortcuts and mouse gestures sheet (v11): the things that used to live only in tooltips and the README.
// Opened with ?, F1, the toolbar "?" button or Help > Keyboard Shortcuts. A native <dialog>: focus is trapped and
// restored by the browser, Esc closes. The lists below must be kept in step with the keydown handler in main.ts
// and the gestures in canvas.ts — they describe, they do not bind anything.

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = mac ? '⌘' : 'Ctrl';
const ALT = mac ? '⌥' : 'Alt';

type Row = [keys: string, what: string];
const SECTIONS: [title: string, rows: Row[]][] = [
  ['File', [
    [`${MOD}+N`, 'New project'],
    [`${MOD}+O`, 'Open project'],
    [`${MOD}+S`, 'Save'],
    [`${MOD}+Shift+S`, 'Save as'],
    [`${MOD}+I`, 'Add photos'],
    [`${MOD}+E`, 'Export (the sheet, or everything without one)'],
    [`${MOD}+Shift+E`, 'Export the selection only'],
  ]],
  ['Edit', [
    [`${MOD}+Z`, 'Undo'],
    [`${MOD}+Shift+Z / ${MOD}+Y`, 'Redo'],
    [`${MOD}+C / ${MOD}+V`, 'Copy / paste items'],
    [`${MOD}+D`, 'Duplicate (after an Alt-drag copy: repeat the same offset)'],
    ['Delete / Backspace', 'Delete the selection'],
    [`${MOD}+A`, 'Select all'],
    ['Esc', 'Leave crop / text / sheet editing, then clear the selection'],
    ['T', 'Add text'],
  ]],
  ['Arrange', [
    [`${MOD}+G`, 'Arrange the selected photos (or all) into a layout group'],
    [`${MOD}+${ALT}+G`, 'Sheet around the selection'],
    ['Arrow keys', 'Nudge 10 px (Shift: 50 px)'],
    [`${MOD}+] / ${MOD}+[`, 'Bring forward / send backward'],
    [`${MOD}+Shift+] / [`, 'Bring to front / send to back'],
    ['Shift+H / Shift+V', 'Flip the selected photos horizontally / vertically'],
  ]],
  ['View', [
    [`${MOD}+0`, 'Fit everything'],
    [`${MOD}+1`, 'Actual size (100%)'],
    ['Shift+2', 'Fit the selection'],
    [`+ / −, ${MOD}+wheel`, 'Zoom in / out'],
    ['Wheel, Shift+wheel', 'Scroll vertically / horizontally'],
    ['Space+drag, middle-button drag', 'Pan'],
    ['? or F1', 'This list'],
  ]],
  ['Mouse: move, resize, rotate', [
    ['Drag', 'Move; snaps to edges, centres, equal gaps and equal sizes'],
    ['Hold Space while dragging', 'No snapping'],
    ['Corner handle', 'Resize keeping the shape'],
    [`Side handle + Shift or ${MOD}`, 'Resize keeping the shape'],
    [`${ALT} while resizing`, 'Resize from the centre'],
    ['Rotation handle', 'Rotate, snapping every 15°; hold Shift to rotate freely; double-click resets'],
    [`${ALT}+hover another item`, 'Show the distances to it'],
    ['Drag on empty space', 'Select everything the rectangle touches (Shift / ' + MOD + '+click adds)'],
    ['Right-click', 'Menu: select a covered layer, crop, replace, order, lock, export…'],
  ]],
  ['Mouse: photos and text', [
    ['Double-click a photo', 'Crop: drag the photo inside its frame, wheel zooms, Enter or Esc when done'],
    ['Double-click text', `Edit it in place (${MOD}+Enter applies, Esc cancels)`],
    [`${MOD}+drag a photo onto another`, 'Swap the two photos'],
    [`${ALT}+drag`, 'Duplicate'],
    ['Drag the gap in a layout group', 'Resize the neighbours (Shift: only the two next to the pointer)'],
    ['Double-click a sheet handle', 'Fit that side of the sheet to the content'],
  ]],
  ['Photos and Layers panels', [
    ['Click a thumbnail', 'Add the photo to the canvas (drag: place it; ' + ALT + '+drop on a photo: replace it)'],
    ['Right-click a thumbnail', 'Replace the selected photo, relink, remove'],
    ['Drag a layer', 'Change the stacking order'],
    ['Tab into a panel, then arrows', 'Walk the thumbnails / layers; Enter adds a photo, Space toggles a layer'],
  ]],
];

let dialog: HTMLDialogElement | null = null;

function build(): HTMLDialogElement {
  const d = document.createElement('dialog');
  d.className = 'help';
  d.setAttribute('aria-labelledby', 'help-title');
  const head = document.createElement('div');
  head.className = 'help-head';
  const h = document.createElement('h1');
  h.id = 'help-title';
  h.textContent = 'Keyboard shortcuts and mouse gestures';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Close';
  close.title = 'Close (Esc)';
  close.addEventListener('click', () => d.close());
  head.append(h, close);
  const body = document.createElement('div');
  body.className = 'help-body';
  for (const [title, rows] of SECTIONS) {
    const sec = document.createElement('section');
    const h2 = document.createElement('h2');
    h2.textContent = title;
    const dl = document.createElement('dl');
    for (const [keys, what] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = keys;
      const dd = document.createElement('dd');
      dd.textContent = what;
      dl.append(dt, dd);
    }
    sec.append(h2, dl);
    body.appendChild(sec);
  }
  d.append(head, body);
  // a click on the backdrop (the dialog element itself, outside its content box) closes
  d.addEventListener('click', e => { if (e.target === d) d.close(); });
  // keys typed in the sheet are not canvas shortcuts
  d.addEventListener('keydown', e => e.stopPropagation());
  document.body.appendChild(d);
  return d;
}

export function helpOpen(): boolean { return !!dialog?.open; }

export function toggleHelp(): void {
  dialog ??= build();
  if (dialog.open) dialog.close();
  else dialog.showModal();
}
