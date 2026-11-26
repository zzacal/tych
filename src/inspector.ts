// Right-hand inspector. Context-dependent sections:
//   nothing selected → Canvas (optional frame, background, padding), Arrange, Export
//   selection        → Position, Style, (Photo | Text | Shape when every selected item is that kind), Layout
// Controls are built once; render() only updates values and never touches the control that has focus,
// so typing / dragging is not interrupted by store updates. Live edits are coalesced into one undo step.
import { actions, getItem, getProject, getUI, subscribe } from './store';
import {
  contentBounds, defaultCrop, exportRegion, rotatedBounds,
  type AlignOp, type BackgroundImage, type ExportFormat, type FitMode, type Item, type ItemPatch, type LayoutGroup, type PhotoFit, type Template, type ZOp,
} from './model';
import { TEMPLATES } from './toolbar';
import { getSizeSpec, outputSize, setSizeSpec } from './exporter';
import {
  FRAME_PRESETS, describeSize, matchPreset, parseSizeSpec, presetRatio, presetSizeSpec, reshapeKeepArea, resolveSizeSpec,
  type FramePreset, type Orientation,
} from './exportsize';
import { act, arrangeWith, has, normalize, straighten, type ArrangeOrder, type V4Actions } from './v4';

export interface InspectorHandlers {
  arrange(): void;
  replacePhoto(itemId: string): void;
  exportImage(): void;
  exportSelection(): void;
  copyPng(): void;
}

const NEEDS = 'Not available in this build yet';

/** Crop aspect presets for a photo frame (follow the frame's orientation; Circle = 1:1 + radius 50%). */
const CROP_ASPECTS: [string, number, string][] = [
  ['free', 0, 'Free'], ['1:1', 1, '1:1'], ['4:5', 4 / 5, '4:5'], ['3:2', 3 / 2, '3:2'], ['4:3', 4 / 3, '4:3'], ['16:9', 16 / 9, '16:9'], ['circle', 1, 'Circle'],
];
const SIZE_SUGGESTIONS = ['1080', '2048', '3000', '4800', '6000', '1x', '2x', '1080w', '1920w', '1080h', '10in@300', '8x10in@300', '25cm@300'];

export const FONTS = [
  'Arial', 'Helvetica', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Tahoma', 'Trebuchet MS',
  'Palatino', 'Garamond', 'Futura', 'Gill Sans', 'Impact', 'serif', 'sans-serif', 'monospace',
];

type Ctl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}
const fmt = (v: number, digits = 2) => String(Math.round(v * 10 ** digits) / 10 ** digits);

/** Write a value into a control unless the user is editing it right now. */
function setVal(ctl: Ctl, v: string) {
  if (document.activeElement === ctl && !(ctl instanceof HTMLSelectElement)) return;
  if (ctl.value !== v) ctl.value = v;
}

function selected(): Readonly<Item>[] {
  return getUI().selection.map(id => getItem(id)).filter((x): x is Readonly<Item> => !!x);
}

let onceSeq = 0;
/**
 * Patch every selected item that passes `filter`. Live edits (typing, slider drags) coalesce into one
 * undo step; discrete edits (checkbox, button) are one undo step even across several items.
 */
function patchAll(key: string, live: boolean, fn: (it: Readonly<Item>) => ItemPatch | null, filter: (it: Readonly<Item>) => boolean = () => true) {
  const items = selected().filter(filter);
  if (!items.length) return;
  const ids = items.map(i => i.id).join(',');
  const coalesce: boolean | string = items.length === 1
    ? live
    : live ? `inspector:${key}:${ids}` : `inspector-once:${key}:${++onceSeq}`;
  for (const it of items) {
    const p = fn(it);
    if (p) actions.updateItem(it.id, p, coalesce);
  }
}

export function createInspector(el: HTMLElement, handlers: InspectorHandlers) {
  el.textContent = '';
  const syncs: (() => void)[] = [];

  // ----- builders -----
  const section = (title: string) => {
    const fs = h('fieldset', {}, h('legend', { textContent: title }));
    el.appendChild(fs);
    return fs;
  };
  const row = (parent: HTMLElement, text: string, ...controls: HTMLElement[]) => {
    const r = h('label', { className: 'row' }, h('span', { className: 'lbl', textContent: text }), h('span', { className: 'ctl' }, ...controls));
    parent.appendChild(r);
    return r;
  };
  const buttons = (parent: HTMLElement, ...bs: HTMLButtonElement[]) => {
    const d = h('div', { className: 'buttons' }, ...bs);
    parent.appendChild(d);
    return d;
  };
  const button = (text: string, fn: () => void, title = '') => {
    const b = h('button', { type: 'button', textContent: text, title });
    b.addEventListener('click', fn);
    return b;
  };
  /** Number input. get() → null shows empty (mixed / not applicable). */
  const num = (o: { min?: number; max?: number; step?: number; digits?: number }, get: () => number | null, apply: (v: number) => void) => {
    const inp = h('input', { type: 'number', step: String(o.step ?? 1) });
    if (o.min != null) inp.min = String(o.min);
    if (o.max != null) inp.max = String(o.max);
    inp.addEventListener('input', () => {
      let v = inp.valueAsNumber;
      if (!Number.isFinite(v)) return;
      if (o.min != null) v = Math.max(o.min, v);
      if (o.max != null) v = Math.min(o.max, v);
      apply(v);
    });
    inp.addEventListener('change', () => {         // on commit, show the clamped / stored value
      const v = get();
      if (v != null) inp.value = fmt(v, o.digits ?? 1);
    });
    syncs.push(() => { const v = get(); setVal(inp, v == null ? '' : fmt(v, o.digits ?? 1)); });
    return inp;
  };
  /** Range slider + number box showing the same value (display units). */
  const slider = (o: { min: number; max: number; step?: number; digits?: number }, get: () => number | null, apply: (v: number) => void) => {
    const rng = h('input', { type: 'range', min: String(o.min), max: String(o.max), step: String(o.step ?? 1) });
    const box = num({ min: o.min, max: o.max, step: o.step, digits: o.digits ?? 0 }, get, apply);
    box.classList.add('small');
    rng.addEventListener('input', () => { const v = rng.valueAsNumber; if (Number.isFinite(v)) { apply(v); box.value = fmt(v, o.digits ?? 0); } });
    syncs.push(() => { const v = get(); setVal(rng, String(v ?? o.min)); });
    return [rng, box] as const;
  };
  const color = (get: () => string | null, apply: (v: string) => void) => {
    const inp = h('input', { type: 'color' });
    const fire = () => { if (inp.value !== get()) apply(inp.value); };
    inp.addEventListener('input', fire);
    inp.addEventListener('change', fire);
    syncs.push(() => setVal(inp, get() ?? '#000000'));
    return inp;
  };
  const check = (text: string, get: () => boolean, apply: (v: boolean) => void) => {
    const inp = h('input', { type: 'checkbox' });
    inp.addEventListener('change', () => apply(inp.checked));
    syncs.push(() => { inp.checked = get(); });
    const lab = h('label', { className: 'check' }, inp, ' ' + text);
    return lab;
  };
  const choice = (opts: [string, string][], get: () => string, apply: (v: string) => void) => {
    const s = h('select', {}, ...opts.map(([v, t]) => h('option', { value: v, textContent: t })));
    s.addEventListener('change', () => apply(s.value));
    syncs.push(() => setVal(s, get()));
    return s;
  };

  const first = () => selected()[0];
  const header = h('div', { className: 'sel-head' });
  el.appendChild(header);

  // ===================== nothing selected =====================
  // ----- Canvas (optional export frame) -----
  const secCanvas = section('Canvas');
  const p0 = () => getProject();
  const fr = () => p0().canvas.frame;
  const status = h('div', { className: 'hint status' });
  secCanvas.appendChild(status);
  const btnAddFrame = button('Add frame', () => {
    if (contentBounds(p0().items)) actions.frameToContent(); else actions.setFrameAspect(4 / 3);
    actions.setEditingFrame(true);
  }, 'Constrain the export to a frame around the current content; then drag it or its handles');
  const btnEditFrame = button('Edit frame', () => actions.setEditingFrame(!getUI().editingFrame), 'Move / resize the frame on the canvas (Esc when done)');
  const btnToContent = button('Frame to content', () => actions.frameToContent(), 'Fit the frame around all visible items plus the padding');
  const btnRemoveFrame = button('Remove frame', () => { actions.setEditingFrame(false); actions.setFrame(null); }, 'No frame: export everything (content bounds + padding)');
  buttons(secCanvas, btnAddFrame, btnEditFrame, btnRemoveFrame);
  buttons(secCanvas, btnToContent);

  // Size presets: ratios, print sizes (physical → also set the export size to long side @300 ppi), paper, panorama, social.
  let lastPreset: string | null = null;
  let orient: Orientation = 'portrait';
  const groups = [...new Set(FRAME_PRESETS.map(p => p.group))];
  const preset = h('select', {},
    h('option', { value: 'custom', textContent: 'Custom' }),
    ...groups.map(g => {
      const og = h('optgroup', { label: g });
      og.append(...FRAME_PRESETS.filter(p => p.group === g).map(p => h('option', { value: p.id, textContent: p.label })));
      return og;
    }));
  const applyPreset = (p: FramePreset) => {
    lastPreset = p.id;
    actions.setFrameAspect(presetRatio(p, orient));
    const spec = presetSizeSpec(p);
    if (spec) setExportSpec(spec);
  };
  preset.addEventListener('change', () => {
    const p = FRAME_PRESETS.find(x => x.id === preset.value);
    if (p) applyPreset(p);
  });
  const presetRow = row(secCanvas, 'Size', preset);
  const orientSel = h('select', {}, h('option', { value: 'portrait', textContent: 'Portrait' }), h('option', { value: 'landscape', textContent: 'Landscape' }));
  orientSel.addEventListener('change', () => {
    orient = orientSel.value as Orientation;
    const f = fr();
    if (f && Math.abs(f.w - f.h) > 0.5 && (f.w > f.h) !== (orient === 'landscape')) actions.setFrameAspect(f.h / f.w);
    else if (!f) { const p = FRAME_PRESETS.find(x => x.id === lastPreset); if (p) applyPreset(p); }
  });
  const orientRow = row(secCanvas, 'Orientation', orientSel);
  orientRow.title = 'Flip the frame between portrait and landscape (keeps centre and area)';
  const rw = h('input', { type: 'number', min: '0.01', step: 'any', className: 'small' });
  const rh = h('input', { type: 'number', min: '0.01', step: 'any', className: 'small' });
  const applyRatio = () => {
    const a = rw.valueAsNumber, b = rh.valueAsNumber;
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) { lastPreset = null; actions.setFrameAspect(a / b); }
  };
  rw.addEventListener('change', applyRatio);
  rh.addEventListener('change', applyRatio);
  rw.addEventListener('keydown', e => { if (e.key === 'Enter') applyRatio(); });
  rh.addEventListener('keydown', e => { if (e.key === 'Enter') applyRatio(); });
  row(secCanvas, 'Custom W : H', rw, h('span', { textContent: ':' }), rh);
  syncs.push(() => {
    const f = fr();
    const cur = f ? f.w / f.h : null;
    if (f && Math.abs(f.w - f.h) > 0.5) orient = f.w > f.h ? 'landscape' : 'portrait';
    setVal(orientSel, orient);
    const last = FRAME_PRESETS.find(x => x.id === lastPreset);
    const m = f ? (last && Math.abs(presetRatio(last, orient) - cur!) / cur! < 0.003 ? last : matchPreset(f.w, f.h)) : undefined;
    setVal(preset, m ? m.id : 'custom');
    (preset.options[0] as HTMLOptionElement).textContent = f ? 'Custom' : 'Choose…';
    presetRow.title = f ? '' : 'Choosing a size adds a frame around the content';
    if (document.activeElement === rw || document.activeElement === rh) return;
    const a = rw.valueAsNumber, b = rh.valueAsNumber;
    const shown = Number.isFinite(a) && Number.isFinite(b) && b > 0 ? a / b : NaN;
    if (cur == null) { if (rw.value || rh.value) { rw.value = ''; rh.value = ''; } }
    else if (!(Math.abs(shown - cur) / cur < 0.003)) { rw.value = fmt(cur, 3); rh.value = '1'; }
  });
  const setFrameKey = (key: 'x' | 'y' | 'w' | 'h', v: number) => {
    const f = fr();
    if (f) actions.setFrame({ ...f, [key]: v }, 'inspector:frame:' + key);
  };
  const fX = num({ step: 1, digits: 0 }, () => fr()?.x ?? null, v => setFrameKey('x', Math.round(v)));
  const fY = num({ step: 1, digits: 0 }, () => fr()?.y ?? null, v => setFrameKey('y', Math.round(v)));
  const fW = num({ min: 20, step: 1, digits: 0 }, () => fr()?.w ?? null, v => setFrameKey('w', Math.round(v)));
  const fH = num({ min: 20, step: 1, digits: 0 }, () => fr()?.h ?? null, v => setFrameKey('h', Math.round(v)));
  const frameBox = h('div', { className: 'indent' });
  secCanvas.appendChild(frameBox);
  row(frameBox, 'X px', fX); row(frameBox, 'Y px', fY);
  row(frameBox, 'W px', fW); row(frameBox, 'H px', fH);

  let lastBg = '#ffffff';
  const bgColor = color(() => p0().canvas.background ?? lastBg, v => { lastBg = v; actions.setCanvas({ background: v }, true); });
  const bgTransparent = check('Transparent', () => p0().canvas.background === null,
    v => actions.setCanvas({ background: v ? null : lastBg }));
  // A div (not a <label>) so clicking the row text doesn't toggle the nested checkbox.
  secCanvas.appendChild(h('div', { className: 'row' }, h('span', { className: 'lbl', textContent: 'Background' }),
    h('span', { className: 'ctl' }, bgTransparent, bgColor)));
  const padNum = num({ min: 0, max: 5000, digits: 0 }, () => p0().canvas.padding, v => actions.setCanvas({ padding: Math.round(v) }, true));
  const padRow = row(secCanvas, 'Padding px', padNum);
  syncs.push(() => {
    const p = p0(), f = p.canvas.frame;
    if (p.canvas.background) lastBg = p.canvas.background;
    if (f) status.textContent = `Frame: ${Math.round(f.w)}×${Math.round(f.h)}`;
    else {
      const r = exportRegion(p);
      status.textContent = r ? `Frame: none — exporting everything (${Math.round(r.w)}×${Math.round(r.h)})` : 'Frame: none — nothing to export yet';
    }
    const hasContent = !!contentBounds(p.items);
    const editing = getUI().editingFrame;
    btnAddFrame.hidden = !!f;
    btnEditFrame.hidden = !f;
    btnEditFrame.textContent = editing ? 'Done editing' : 'Edit frame';
    btnEditFrame.classList.toggle('on', editing);
    btnToContent.disabled = !hasContent;
    btnRemoveFrame.disabled = !f;
    frameBox.hidden = !f;
    bgColor.disabled = p.canvas.background === null;
    padNum.disabled = !!f;
    padRow.classList.toggle('disabled', !!f);
    padRow.title = f ? 'Padding applies only without a frame' : 'Space around the content in the export';
  });

  // ----- Frame background photo (drawn inside the frame only) -----
  const bgBox = h('div', { className: 'indent' });
  const bgImg = () => p0().canvas.backgroundImage;
  const setBgImg = (patch: Partial<BackgroundImage> | null, coalesce: boolean | string = false) => {
    const cur = bgImg();
    if (patch === null) { if (cur) actions.setCanvas({ backgroundImage: null }); return; }
    const next: BackgroundImage = { assetId: '', mode: 'cover', blur: 0, tileSize: 600, ...(cur ?? {}), ...patch };
    if (!next.assetId) return;
    actions.setCanvas({ backgroundImage: next }, coalesce);
  };
  const bgPhoto = h('select', {});
  bgPhoto.addEventListener('change', () => { if (bgPhoto.value) setBgImg({ assetId: bgPhoto.value }); else setBgImg(null); });
  const bgPhotoRow = row(secCanvas, 'Photo bg', bgPhoto);
  bgPhotoRow.title = 'Use a photo from the tray as the frame background';
  secCanvas.appendChild(bgBox);
  row(bgBox, 'Mode', choice([['cover', 'Cover'], ['tile', 'Tile']], () => bgImg()?.mode ?? 'cover', v => setBgImg({ mode: v as 'cover' | 'tile' })));
  const [blR, blN] = slider({ min: 0, max: 200 }, () => bgImg()?.blur ?? 0, v => setBgImg({ blur: v }, 'inspector:bg-blur'));
  row(bgBox, 'Blur px', blR, blN);
  const tileRow = row(bgBox, 'Tile px', num({ min: 20, max: 20000, digits: 0 }, () => bgImg()?.tileSize ?? 600, v => setBgImg({ tileSize: Math.round(v) }, 'inspector:bg-tile')));
  buttons(bgBox, button('Remove photo background', () => setBgImg(null)));
  syncs.push(() => {
    const p = p0(), bg = p.canvas.backgroundImage;
    const want = ['', ...p.assets.map(a => a.id)].join('|');
    if (bgPhoto.dataset.opts !== want + p.assets.map(a => a.name).join('|')) {
      bgPhoto.dataset.opts = want + p.assets.map(a => a.name).join('|');
      bgPhoto.replaceChildren(h('option', { value: '', textContent: 'None' }), ...p.assets.map(a => h('option', { value: a.id, textContent: a.name })));
    }
    setVal(bgPhoto, bg?.assetId ?? '');
    bgPhoto.disabled = !p.assets.length;
    bgPhotoRow.hidden = !p.canvas.frame;
    bgBox.hidden = !p.canvas.frame || !bg;
    tileRow.hidden = bg?.mode !== 'tile';
  });

  // ----- Arrange -----
  const secArrange = section('Arrange');
  row(secArrange, 'Template', choice(TEMPLATES, () => p0().arrange.template, v => actions.setArrange({ template: v as Template })));
  row(secArrange, 'Gap px', num({ min: 0, max: 1000, digits: 0 }, () => p0().arrange.gap, v => actions.setArrange({ gap: Math.round(v) })));
  row(secArrange, 'Margin px', num({ min: 0, max: 1000, digits: 0 }, () => p0().arrange.margin, v => actions.setArrange({ margin: Math.round(v) })));
  const fitSel = choice([['fill', 'Fill (crop photos)'], ['pad', 'Pad (keep shape)']], () => p0().arrange.fit, v => actions.setArrange({ fit: v as FitMode }));
  const fitRow = row(secArrange, 'Fit', fitSel);
  const resizeChk = check('Resize frame to fit', () => p0().arrange.resizeFrame, v => actions.setArrange({ resizeFrame: v }));
  secArrange.appendChild(resizeChk);
  syncs.push(() => {
    const hasFrame = !!fr();
    resizeChk.hidden = fitRow.hidden = !hasFrame;
    fitSel.disabled = p0().arrange.resizeFrame;
    fitRow.classList.toggle('disabled', fitSel.disabled);
  });
  buttons(secArrange, button('Arrange', () => handlers.arrange(), 'Arrange all visible, unlocked photos (or the selected photos)'));

  // ----- Export (always shown: Export selection needs a selection) -----
  const secExport = section('Export');
  const sizeInp = h('input', { type: 'text', spellcheck: false, placeholder: '3000, 2x, 4000w, 10in@300' });
  sizeInp.setAttribute('list', 'size-list');
  sizeInp.title = 'Output size: 3000 (long edge px), 2x (document size × 2), 4000w / 3000h (width / height px), 10in@300 or 25cm@300 (long side at ppi), 8x10in@300';
  const sizeList = h('datalist', { id: 'size-list' }, ...SIZE_SUGGESTIONS.map(v => h('option', { value: v })));
  const sizeOut = h('div', { className: 'hint size-out' });
  row(secExport, 'Size', sizeInp, sizeList);
  secExport.appendChild(sizeOut);
  const scopeNow = () => (getUI().selection.length ? { ids: getUI().selection.slice() } : undefined);
  /** Accept a size spec: remember the text and mirror the resolved long edge into project.export. */
  function setExportSpec(raw: string) {
    setSizeSpec(raw);
    const spec = parseSizeSpec(raw);
    const o = outputSize(p0());
    if ('error' in spec) { render(); return; }
    const r = resolveSizeSpec(spec, o?.region ?? { w: 3000, h: 2250 });
    if ('error' in r) { render(); return; }
    if (r.longEdge !== p0().export.longEdge) actions.setExport({ longEdge: r.longEdge }); else render();
    if (document.activeElement !== sizeInp) sizeInp.value = raw;
  }
  sizeInp.addEventListener('input', () => setExportSpec(sizeInp.value));
  sizeInp.addEventListener('keydown', e => { if (e.key === 'Enter') { setExportSpec(sizeInp.value); sizeInp.blur(); } });
  syncs.push(() => {
    const p = p0();
    const raw = document.activeElement === sizeInp ? sizeInp.value : getSizeSpec(p);
    setVal(sizeInp, raw);
    const spec = parseSizeSpec(raw);
    const scope = scopeNow();
    const line = (o: ReturnType<typeof outputSize>, label: string) => {
      if ('error' in spec) return spec.error;
      if (!o) return `${label}: nothing to export yet`;
      const r = resolveSizeSpec(spec, o.region);
      return 'error' in r ? r.error : `${label} ${describeSize(r)}`;
    };
    const full = line(outputSize(p), p.canvas.frame ? 'Frame' : 'All');
    sizeOut.textContent = scope ? `${full}\n${line(outputSize(p, scope), 'Selection')}` : full;
    sizeOut.classList.toggle('missing', 'error' in spec || /Too large|at least/.test(sizeOut.textContent));
  });
  row(secExport, 'Format', choice([['jpeg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP (lossless)']], () => p0().export.format, v => actions.setExport({ format: v as ExportFormat })));
  const qRow = row(secExport, 'Quality', num({ min: 1, max: 100, digits: 0 }, () => p0().export.quality, v => actions.setExport({ quality: Math.round(v) })));
  const btnExport = button('Export…', () => handlers.exportImage(), 'Export the frame (or everything when there is no frame) — Ctrl+E');
  const btnExportSel = button('Export selection', () => handlers.exportSelection(), 'Export only the selected items, cropped to their bounds (frame ignored) — Ctrl+Shift+E');
  const btnCopy = button('Copy as PNG', () => handlers.copyPng(), 'Copy the export (or the selection) to the clipboard as PNG — Ctrl+Shift+C');
  buttons(secExport, btnExport);
  buttons(secExport, btnExportSel);
  buttons(secExport, btnCopy);
  syncs.push(() => {
    const p = p0();
    qRow.hidden = p.export.format !== 'jpeg';
    btnExport.disabled = !outputSize(p);
    btnExportSel.disabled = !getUI().selection.length || !outputSize(p, { ids: getUI().selection.slice() });
    btnCopy.disabled = !outputSize(p, scopeNow());
    btnCopy.textContent = scopeNow() ? 'Copy selection as PNG' : 'Copy as PNG';
  });

  // ===================== selection =====================
  // ----- Position -----
  const secPos = section('Position');
  const bounds = () => {
    const s = selected();
    if (!s.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of s) {
      const b = rotatedBounds(it.frame);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  const multi = () => getUI().selection.length > 1;
  const moveSel = (axis: 'x' | 'y', v: number) => {
    const s = selected();
    if (s.length === 1) { actions.setFrames([{ id: s[0].id, frame: { [axis]: v } }], true); return; }
    const b = bounds();
    if (!b) return;
    const d = v - b[axis];
    actions.setFrames(s.filter(it => !it.locked).map(it => ({ id: it.id, frame: { [axis]: it.frame[axis] + d } })), true);
  };
  const posX = num({ step: 1, digits: 0 }, () => multi() ? bounds()?.x ?? null : first()?.frame.x ?? null, v => moveSel('x', v));
  const posY = num({ step: 1, digits: 0 }, () => multi() ? bounds()?.y ?? null : first()?.frame.y ?? null, v => moveSel('y', v));
  const posW = num({ min: 20, step: 1, digits: 0 }, () => multi() ? bounds()?.w ?? null : first()?.frame.w ?? null,
    v => { const it = first(); if (it && !multi()) actions.setFrames([{ id: it.id, frame: { w: v } }], true); });
  const posH = num({ min: 20, step: 1, digits: 0 }, () => multi() ? bounds()?.h ?? null : first()?.frame.h ?? null,
    v => { const it = first(); if (it && !multi()) actions.setFrames([{ id: it.id, frame: { h: v } }], true); });
  const posR = num({ min: -360, max: 360, step: 1, digits: 1 }, () => multi() ? null : first()?.frame.rotation ?? null,
    v => { const it = first(); if (it && !multi()) actions.setFrames([{ id: it.id, frame: { rotation: v } }], true); });
  row(secPos, 'X px', posX); row(secPos, 'Y px', posY);
  row(secPos, 'W px', posW); row(secPos, 'H px', posH);
  row(secPos, 'Rotation °', posR);
  const allSel = (f: (i: Readonly<Item>) => boolean) => selected().length > 0 && selected().every(f);
  secPos.appendChild(h('div', { className: 'checks' },
    check('Locked', () => allSel(i => i.locked), v => patchAll('locked', false, () => ({ locked: v }))),
    check('Lock position', () => allSel(i => !!i.lockPosition), v => patchAll('lockPosition', false, () => ({ lockPosition: v })))));
  syncs.push(() => {
    const pinned = selected().some(i => i.lockPosition);
    posW.disabled = posH.disabled = posR.disabled = multi() || pinned;
    posX.disabled = posY.disabled = selected().every(i => i.lockPosition);
  });

  // ----- Style -----
  const secStyle = section('Style');
  const st = () => first()?.style;
  const notText = (it: Readonly<Item>) => it.kind !== 'text';
  const [opR, opN] = slider({ min: 0, max: 100 }, () => st() ? Math.round(st()!.opacity * 100) : null,
    v => patchAll('opacity', true, () => ({ style: { opacity: v / 100 } })));
  row(secStyle, 'Opacity %', opR, opN);
  const bwRow = row(secStyle, 'Border px',
    num({ min: 0, max: 2000, digits: 0 }, () => st()?.borderWidth ?? null, v => patchAll('bw', true, () => ({ style: { borderWidth: v } }), notText)),
    color(() => st()?.borderColor ?? null, v => patchAll('bc', true, () => ({ style: { borderColor: v } }), notText)));
  const radRow = row(secStyle, 'Radius px',
    num({ min: 0, max: 5000, digits: 0 }, () => st()?.radius ?? null, v => patchAll('radius', true, () => ({ style: { radius: v } }), it => it.kind === 'photo' || (it.kind === 'shape' && it.shape?.type !== 'ellipse'))));
  secStyle.appendChild(check('Shadow', () => !!st()?.shadow.enabled, v => patchAll('shadow-on', false, () => ({ style: { shadow: { enabled: v } } }))));
  const shBox = h('div', { className: 'indent' });
  secStyle.appendChild(shBox);
  const sh = () => st()?.shadow;
  row(shBox, 'Colour', color(() => sh()?.color ?? null, v => patchAll('sc', true, () => ({ style: { shadow: { color: v } } }))));
  const [soR, soN] = slider({ min: 0, max: 100 }, () => sh() ? Math.round(sh()!.opacity * 100) : null,
    v => patchAll('so', true, () => ({ style: { shadow: { opacity: v / 100 } } })));
  row(shBox, 'Opacity %', soR, soN);
  row(shBox, 'Blur px', num({ min: 0, max: 1000, digits: 0 }, () => sh()?.blur ?? null, v => patchAll('sb', true, () => ({ style: { shadow: { blur: v } } }))));
  row(shBox, 'Offset X px', num({ min: -2000, max: 2000, digits: 0 }, () => sh()?.offsetX ?? null, v => patchAll('sx', true, () => ({ style: { shadow: { offsetX: v } } }))));
  row(shBox, 'Offset Y px', num({ min: -2000, max: 2000, digits: 0 }, () => sh()?.offsetY ?? null, v => patchAll('sy', true, () => ({ style: { shadow: { offsetY: v } } }))));
  syncs.push(() => {
    const s = selected();
    bwRow.hidden = s.every(i => i.kind === 'text');
    radRow.hidden = s.every(i => i.kind === 'text' || (i.kind === 'shape' && i.shape?.type === 'ellipse'));
    shBox.hidden = !sh()?.enabled;
  });

  // ----- Photo -----
  const secPhoto = section('Photo');
  const isPhoto = (it: Readonly<Item>) => it.kind === 'photo';
  const photoName = h('div', { className: 'hint file' });
  secPhoto.appendChild(photoName);
  row(secPhoto, 'Fit', choice([['cover', 'Cover (fill frame)'], ['contain', 'Contain (whole photo)']], () => first()?.fit ?? 'cover',
    v => patchAll('fit', false, () => ({ fit: v as PhotoFit }), isPhoto)));
  const freeToReshape = (it: Readonly<Item>) => isPhoto(it) && !it.lockPosition;
  const aspectSel = choice(CROP_ASPECTS.map(([v, , t]) => [v, t] as [string, string]), () => {
    const it = first();
    if (!it) return 'free';
    const { w, h } = it.frame, r = w / h;
    if (Math.abs(r - 1) < 0.003 && it.style.radius >= Math.min(w, h) / 2 - 0.5) return 'circle';
    const m = CROP_ASPECTS.find(([v, a]) => v !== 'free' && v !== 'circle' && (Math.abs(a - r) / r < 0.003 || Math.abs(1 / a - r) / r < 0.003));
    return m ? m[0] : 'free';
  }, v => {
    const a = CROP_ASPECTS.find(x => x[0] === v);
    if (!a || v === 'free') return;
    patchAll('aspect', false, it => {
      const f = it.frame;
      let r = a[1];
      if ((f.w < f.h && r > 1) || (f.w > f.h && r < 1)) r = 1 / r;      // follow the frame's orientation
      const n = reshapeKeepArea(f, r);
      const wasCircle = Math.abs(f.w / f.h - 1) < 0.003 && it.style.radius >= Math.min(f.w, f.h) / 2 - 0.5;
      const radius = v === 'circle' ? Math.min(n.w, n.h) / 2 : wasCircle ? 0 : it.style.radius;
      return { frame: n, style: { radius } };
    }, freeToReshape);
  });
  const aspectRow = row(secPhoto, 'Aspect', aspectSel);
  aspectRow.title = 'Reshape the frame (keeps centre and area; follows the frame orientation). Circle = 1:1 with 50% radius.';
  const btnSizeToPhoto = button('Size frame to photo', () => {
    const f = act('sizeFrameToPhoto');
    const key = `inspector-once:size2photo:${++onceSeq}`;
    for (const it of selected().filter(freeToReshape)) {
      if (f) { f(it.id); continue; }
      const a = getProject().assets.find(x => x.id === it.assetId);
      if (!a) continue;
      const fr0 = it.frame, long = Math.max(fr0.w, fr0.h), ar = a.width / a.height;
      const w = ar >= 1 ? long : long * ar, hh = ar >= 1 ? long / ar : long;
      actions.updateItem(it.id, { frame: { x: fr0.x + fr0.w / 2 - w / 2, y: fr0.y + fr0.h / 2 - hh / 2, w, h: hh }, crop: defaultCrop() }, key);
    }
  }, 'Give the frame the photo’s own aspect ratio (keeps the centre and the long side)');
  buttons(secPhoto, btnSizeToPhoto);
  const [czR, czN] = slider({ min: 1, max: 8, step: 0.01, digits: 2 }, () => first()?.crop?.zoom ?? null,
    v => patchAll('cz', true, () => ({ crop: { zoom: v } }), isPhoto));
  row(secPhoto, 'Crop zoom', czR, czN);
  const btnCrop = button('Adjust crop', () => {
    const it = first();
    if (!it) return;
    actions.setCropItem(getUI().cropItem === it.id ? null : it.id);
  }, 'Drag the photo inside its frame; wheel zooms. Esc when done.');
  const btnResetCrop = button('Reset crop', () => patchAll('crop-reset', false, () => ({ crop: defaultCrop() }), isPhoto));
  buttons(secPhoto, btnCrop, btnResetCrop);
  const flips = h('div', { className: 'checks' },
    check('Flip horizontal', () => !!first()?.adjust?.flipX, v => patchAll('fx', false, () => ({ adjust: { flipX: v } }), isPhoto)),
    check('Flip vertical', () => !!first()?.adjust?.flipY, v => patchAll('fy', false, () => ({ adjust: { flipY: v } }), isPhoto)));
  secPhoto.appendChild(flips);
  const adj = () => first()?.adjust;
  const tone = (key: 'brightness' | 'contrast' | 'saturation', label: string) => {
    const [r, n] = slider({ min: -100, max: 100 }, () => adj() ? Math.round(adj()![key] * 100) : null,
      v => patchAll(key, true, () => ({ adjust: { [key]: v / 100 } }), isPhoto));
    row(secPhoto, label, r, n);
  };
  tone('brightness', 'Brightness');
  tone('contrast', 'Contrast');
  tone('saturation', 'Saturation');
  secPhoto.appendChild(check('Black & white', () => !!adj()?.grayscale, v => patchAll('bw-gray', false, () => ({ adjust: { grayscale: v } }), isPhoto)));
  const btnResetAdj = button('Reset adjustments', () => patchAll('adj-reset', false,
    () => ({ adjust: { brightness: 0, contrast: 0, saturation: 0, grayscale: false } }), isPhoto));
  buttons(secPhoto, btnResetAdj);
  const btnReplace = button('Replace…', () => { const it = first(); if (it) handlers.replacePhoto(it.id); }, 'Pick another file for this frame (keeps size and style)');
  const btnBg = button('Fill frame', () => { const it = first(); if (it) actions.fillFrame(it.id); }, 'Make this photo cover the whole frame and send it to the back');
  buttons(secPhoto, btnReplace, btnBg);
  syncs.push(() => {
    const single = selected().length === 1;
    const it = first();
    const a = it?.assetId ? getProject().assets.find(x => x.id === it.assetId) : undefined;
    photoName.textContent = single && a ? `${a.name}${a.missing ? ' (file not found)' : ''} · ${a.width}×${a.height}` : '';
    photoName.classList.toggle('missing', !!a?.missing);
    photoName.title = a?.path ?? '';
    btnCrop.disabled = btnReplace.disabled = !single;
    btnBg.disabled = !single || !getProject().canvas.frame;
    btnBg.title = getProject().canvas.frame ? 'Make this photo cover the whole frame and send it to the back' : 'Add a frame first (Canvas section)';
    btnCrop.textContent = it && getUI().cropItem === it.id ? 'Done cropping' : 'Adjust crop';
  });

  // ----- Text -----
  const secText = section('Text');
  const isText = (it: Readonly<Item>) => it.kind === 'text';
  const tx = () => first()?.text;
  const content = h('textarea', { rows: 3, spellcheck: true });
  content.addEventListener('input', () => { const it = first(); if (it && isText(it)) actions.updateItem(it.id, { text: { content: content.value } }, true); });
  syncs.push(() => setVal(content, tx()?.content ?? ''));
  const contentRow = h('div', { className: 'textrow' }, content);
  secText.appendChild(contentRow);
  const listId = 'font-list';
  const fontInp = h('input', { type: 'text', spellcheck: false });
  fontInp.setAttribute('list', listId);
  const dl = h('datalist', { id: listId }, ...FONTS.map(f => h('option', { value: f })));
  fontInp.addEventListener('input', () => { const v = fontInp.value.trim(); if (v) patchAll('font', true, () => ({ text: { fontFamily: v } }), isText); });
  syncs.push(() => setVal(fontInp, tx()?.fontFamily ?? ''));
  row(secText, 'Font', fontInp, dl);
  row(secText, 'Size px', num({ min: 1, max: 5000, digits: 0 }, () => tx()?.fontSize ?? null, v => patchAll('fs', true, () => ({ text: { fontSize: v } }), isText)));
  row(secText, 'Colour', color(() => tx()?.color ?? null, v => patchAll('tc', true, () => ({ text: { color: v } }), isText)));
  secText.appendChild(h('div', { className: 'checks' },
    check('Bold', () => !!tx()?.bold, v => patchAll('bold', false, () => ({ text: { bold: v } }), isText)),
    check('Italic', () => !!tx()?.italic, v => patchAll('italic', false, () => ({ text: { italic: v } }), isText))));
  row(secText, 'Align', choice([['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], () => tx()?.align ?? 'center',
    v => patchAll('align', false, () => ({ text: { align: v as 'left' | 'center' | 'right' } }), isText)));
  row(secText, 'Line height', num({ min: 0.5, max: 5, step: 0.05, digits: 2 }, () => tx()?.lineHeight ?? null, v => patchAll('lh', true, () => ({ text: { lineHeight: v } }), isText)));
  syncs.push(() => { contentRow.hidden = selected().length !== 1; });

  // ----- Shape -----
  const secShape = section('Shape');
  const isShape = (it: Readonly<Item>) => it.kind === 'shape';
  row(secShape, 'Type', choice([['rect', 'Rectangle'], ['ellipse', 'Ellipse']], () => first()?.shape?.type ?? 'rect',
    v => patchAll('stype', false, () => ({ shape: { type: v as 'rect' | 'ellipse' } }), isShape)));
  row(secShape, 'Fill', color(() => first()?.shape?.fill ?? null, v => patchAll('fill', true, () => ({ shape: { fill: v } }), isShape)));

  // ----- Group (selection belongs to one LayoutGroup) -----
  const secGroup = section('Group');
  const group = (): Readonly<LayoutGroup> | null => {
    const s = selected();
    const gid = s[0]?.groupId;
    if (!gid || !s.every(i => i.groupId === gid)) return null;
    return (getProject().groups ?? []).find(g => g.id === gid) ?? null;
  };
  const groupInfo = h('div', { className: 'hint' });
  secGroup.appendChild(groupInfo);
  const setGroup = (patch: Parameters<V4Actions['setGroup']>[1], key: string | false) => {
    const g = group(), f = act('setGroup');
    if (g && f) f(g.id, patch, key ? `inspector:group:${g.id}:${key}` : false);
  };
  const gTpl = choice(TEMPLATES, () => group()?.template ?? 'auto-rows', v => setGroup({ template: v as Template }, false));
  row(secGroup, 'Template', gTpl);
  const [ggR, ggN] = slider({ min: 0, max: 400 }, () => group()?.gap ?? null, v => setGroup({ gap: Math.round(v) }, 'gap'));
  row(secGroup, 'Gap px', ggR, ggN);
  const [gmR, gmN] = slider({ min: 0, max: 400 }, () => group()?.margin ?? null, v => setGroup({ margin: Math.round(v) }, 'margin'));
  row(secGroup, 'Margin px', gmR, gmN);
  const [grR, grN] = slider({ min: 0, max: 500 }, () => group()?.radius ?? null, v => setGroup({ radius: Math.round(v) }, 'radius'));
  row(secGroup, 'Radius px', grR, grN);
  const gFit = choice([['fill', 'Fill (crop photos)'], ['pad', 'Pad (keep shape)']], () => group()?.fit ?? 'fill', v => setGroup({ fit: v as FitMode }, false));
  row(secGroup, 'Fit', gFit);
  const reorderGroup = (order: ArrangeOrder) => {
    const g = group();
    if (!g) return;
    const id = arrangeWith(g.itemIds.slice(), { order });   // no template → the store keeps the group's own settings
    if (typeof id === 'string') actions.select((getProject().groups ?? []).find(x => x.id === id)?.itemIds.slice() ?? getUI().selection.slice());
  };
  const gByName = button('By name', () => reorderGroup('name'), 'Re-run the layout ordered by file name (again = reverse)');
  const gByDate = button('By date', () => reorderGroup('date'), 'Re-run the layout ordered by date taken (again = reverse)');
  const gShuffle = button('Shuffle', () => reorderGroup('shuffle'), 'Re-run the layout in a random order (undoable)');
  buttons(secGroup, gByName, gByDate, gShuffle);
  const gSelectAll = button('Select group', () => { const g = group(); if (g) actions.select(g.itemIds.slice()); });
  const gUngroup = button('Ungroup', () => { const g = group(), f = act('ungroup'); if (g && f) f(g.id); }, 'Keep the frames, stop treating these photos as one layout');
  buttons(secGroup, gSelectAll, gUngroup);
  syncs.push(() => {
    const g = group();
    if (!g) return;
    groupInfo.textContent = `${g.itemIds.length} photos · ${TEMPLATES.find(t => t[0] === g.template)?.[1] ?? g.template}`;
    const live = has('setGroup');
    for (const c of [gTpl, ggR, ggN, gmR, gmN, grR, grN, gFit]) { c.disabled = !live; c.title = live ? '' : NEEDS; }
    gUngroup.disabled = !has('ungroup');
    gSelectAll.disabled = getUI().selection.length === g.itemIds.length;
  });

  // ----- Tidy (several items) -----
  const secTidy = section('Tidy');
  const tidyIds = () => getUI().selection.slice();
  let normFrom: 'first' | 'average' = 'first';
  const fromSel = choice([['first', 'First selected'], ['average', 'Average']], () => normFrom, v => { normFrom = v as 'first' | 'average'; });
  row(secTidy, 'Match from', fromSel);
  const norm = (dim: 'height' | 'width' | 'area') => normalize(tidyIds(), dim, normFrom);
  secTidy.appendChild(h('div', { className: 'sub', textContent: 'Make the same' }));
  secTidy.appendChild(h('div', { className: 'grid3' },
    button('Height', () => norm('height'), 'Same height: give every selected item the same height (keeps centre and shape)'),
    button('Width', () => norm('width'), 'Same width: give every selected item the same width (keeps centre and shape)'),
    button('Size', () => norm('area'), 'Same size: give every selected item the same area (keeps centre and shape)')));
  const tPile = button('Pile', () => act('pile')?.(tidyIds()), 'Scatter into an overlapping pile with small random rotations');
  const tStraight = button('Straighten', () => straighten(tidyIds()), 'Set rotation to 0');
  const tSpread = button('Spread evenly', () => act('spreadEvenly')?.(tidyIds()), 'Remove overlaps, moving items as little as possible');
  const tPack = button('Pack', () => act('pack')?.(tidyIds()), 'Pack tightly around the current centre, using the arrange gap');
  secTidy.appendChild(h('div', { className: 'grid2 tidy' }, tPile, tStraight, tSpread, tPack));
  syncs.push(() => {
    for (const [b, n] of [[tPile, 'pile'], [tSpread, 'spreadEvenly'], [tPack, 'pack']] as const) {
      b.disabled = !has(n);
      if (!has(n)) b.title = NEEDS;
    }
  });

  // ----- Layout: align / distribute / order -----
  const secLayout = section('Align');
  const ids = () => getUI().selection.slice();
  const alignHint = h('div', { className: 'hint' });
  secLayout.appendChild(alignHint);
  const alignBtns: HTMLButtonElement[] = [];
  const al = (op: AlignOp, t: string, title: string) => { const b = button(t, () => actions.align(ids(), op), title); alignBtns.push(b); return b; };
  const grid = (...bs: HTMLButtonElement[]) => { const d = h('div', { className: 'grid3' }, ...bs); secLayout.appendChild(d); return d; };
  grid(al('left', 'Left', 'Align left edges'), al('hcenter', 'Centre', 'Align horizontal centres'), al('right', 'Right', 'Align right edges'));
  grid(al('top', 'Top', 'Align top edges'), al('vcenter', 'Middle', 'Align vertical centres'), al('bottom', 'Bottom', 'Align bottom edges'));
  const distH = button('Distribute H', () => actions.distribute(ids(), 'h'), 'Equal horizontal gaps (3 or more items)');
  const distV = button('Distribute V', () => actions.distribute(ids(), 'v'), 'Equal vertical gaps (3 or more items)');
  buttons(secLayout, distH, distV);
  const z = (op: ZOp, t: string, title: string) => button(t, () => actions.reorder(ids(), op), title);
  const orderLbl = h('div', { className: 'sub', textContent: 'Order' });
  secLayout.appendChild(orderLbl);
  const zb = h('div', { className: 'grid2' },
    z('front', 'To front', 'Bring to front (Ctrl+Shift+])'), z('forward', 'Forward', 'Bring forward (Ctrl+])'),
    z('backward', 'Backward', 'Send backward (Ctrl+[)'), z('back', 'To back', 'Send to back (Ctrl+Shift+[)'));
  secLayout.appendChild(zb);
  buttons(secLayout,
    button('Duplicate', () => actions.duplicate(ids()), 'Duplicate (Ctrl+D)'),
    button('Delete', () => actions.remove(ids()), 'Delete (Del)'));
  syncs.push(() => {
    const n = selected().filter(i => !i.locked && !i.hidden).length;
    distH.disabled = distV.disabled = n < 3;
    const single = getUI().selection.length <= 1, hasFrame = !!getProject().canvas.frame;
    alignHint.textContent = !single ? 'Aligns to the selection bounds.' : hasFrame ? 'Aligns to the frame.' : 'One item aligns to the frame — add a frame first.';
    for (const b of alignBtns) b.disabled = single && !hasFrame;
  });

  el.appendChild(secExport);   // export last, in every state

  // ===================== render =====================
  function render() {
    const s = selected();
    const none = s.length === 0;
    secCanvas.hidden = secArrange.hidden = !none;
    secPos.hidden = secStyle.hidden = secLayout.hidden = none;
    secGroup.hidden = !group();
    secTidy.hidden = s.length < 2;
    secPhoto.hidden = none || !s.every(isPhoto);
    secText.hidden = none || !s.every(isText);
    secShape.hidden = none || !s.every(isShape);
    if (none) header.textContent = 'Nothing selected';
    else if (s.length === 1) {
      const it = s[0];
      const kind = it.kind === 'photo' ? 'Photo' : it.kind === 'text' ? 'Text' : it.shape?.type === 'ellipse' ? 'Ellipse' : 'Rectangle';
      header.textContent = `${kind}${it.locked ? ' (locked)' : ''}${it.hidden ? ' (hidden)' : ''}`;
    } else header.textContent = `${s.length} items selected`;
    for (const f of syncs) f();
  }
  subscribe(render);
  render();
  return { render };
}
