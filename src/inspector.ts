// Right-hand inspector. Context-dependent sections:
//   nothing selected → Canvas (optional frame, background, padding), Arrange, Export
//   selection        → Position, Style, (Photo | Text | Shape when every selected item is that kind), Layout
// Controls are built once; render() only updates values and never touches the control that has focus,
// so typing / dragging is not interrupted by store updates. Live edits are coalesced into one undo step.
import { actions, getItem, getProject, getUI, subscribe } from './store';
import {
  contentBounds, defaultCrop, exportRegion, rotatedBounds,
  type AlignOp, type ExportFormat, type FitMode, type Item, type ItemPatch, type Template, type ZOp,
} from './model';
import { TEMPLATES } from './toolbar';
import { outputSize } from './exporter';

export interface InspectorHandlers {
  arrange(): void;
  replacePhoto(itemId: string): void;
}

export const FONTS = [
  'Arial', 'Helvetica', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Tahoma', 'Trebuchet MS',
  'Palatino', 'Garamond', 'Futura', 'Gill Sans', 'Impact', 'serif', 'sans-serif', 'monospace',
];

const RATIOS: [string, number, string][] = [
  ['1:1', 1, 'Square 1:1'], ['4:5', 4 / 5, '4:5'], ['3:2', 3 / 2, '3:2'], ['2:3', 2 / 3, '2:3'],
  ['4:3', 4 / 3, '4:3'], ['3:4', 3 / 4, '3:4'], ['16:9', 16 / 9, '16:9'], ['9:16', 9 / 16, '9:16'],
  ['a4l', Math.SQRT2, 'A4 landscape'], ['a4p', Math.SQRT1_2, 'A4 portrait'],
  ['ltl', 11 / 8.5, 'Letter landscape'], ['ltp', 8.5 / 11, 'Letter portrait'],
];
const LONG_EDGES: [number, string][] = [
  [1080, '1080 px · social'], [2048, '2048 px · screen'], [3000, '3000 px · 10 in'],
  [3600, '3600 px · 12 in'], [4800, '4800 px · 16 in'], [6000, '6000 px · 20 in'],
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

  const preset = h('select', {},
    h('option', { value: 'custom', textContent: 'Custom' }),
    ...RATIOS.map(([v, , t]) => h('option', { value: v, textContent: t })));
  preset.addEventListener('change', () => {
    const r = RATIOS.find(x => x[0] === preset.value);
    if (r) actions.setFrameAspect(r[1]);
  });
  const presetRow = row(secCanvas, 'Ratio', preset);
  const rw = h('input', { type: 'number', min: '0.01', step: 'any', className: 'small' });
  const rh = h('input', { type: 'number', min: '0.01', step: 'any', className: 'small' });
  const applyRatio = () => {
    const a = rw.valueAsNumber, b = rh.valueAsNumber;
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) actions.setFrameAspect(a / b);
  };
  rw.addEventListener('change', applyRatio);
  rh.addEventListener('change', applyRatio);
  rw.addEventListener('keydown', e => { if (e.key === 'Enter') applyRatio(); });
  rh.addEventListener('keydown', e => { if (e.key === 'Enter') applyRatio(); });
  row(secCanvas, 'Custom W : H', rw, h('span', { textContent: ':' }), rh);
  syncs.push(() => {
    const f = fr();
    const cur = f ? f.w / f.h : null;
    const m = cur ? RATIOS.find(x => Math.abs(x[1] - cur) / x[1] < 0.003) : undefined;
    setVal(preset, m ? m[0] : 'custom');
    presetRow.title = f ? '' : 'Choosing a ratio adds a frame around the content';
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

  // ----- Export -----
  const secExport = section('Export');
  let customLong = false;
  const longSel = h('select', {},
    ...LONG_EDGES.map(([v, t]) => h('option', { value: String(v), textContent: t })),
    h('option', { value: 'custom', textContent: 'Custom…' }));
  longSel.addEventListener('change', () => {
    if (longSel.value === 'custom') { customLong = true; render(); longNum.focus(); return; }
    customLong = false;
    actions.setExport({ longEdge: Number(longSel.value) });
  });
  row(secExport, 'Long edge', longSel);
  const longNum = num({ min: 100, max: 20000, digits: 0 }, () => p0().export.longEdge, v => actions.setExport({ longEdge: Math.round(v) }));
  const longRow = row(secExport, 'Custom px', longNum);
  syncs.push(() => {
    const le = p0().export.longEdge;
    const isPreset = LONG_EDGES.some(([v]) => v === le);
    if (!isPreset) customLong = true;
    setVal(longSel, customLong ? 'custom' : String(le));
    longRow.hidden = !customLong;
  });
  row(secExport, 'Format', choice([['jpeg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP (lossless)']], () => p0().export.format, v => actions.setExport({ format: v as ExportFormat })));
  const qRow = row(secExport, 'Quality', num({ min: 1, max: 100, digits: 0 }, () => p0().export.quality, v => actions.setExport({ quality: Math.round(v) })));
  const outInfo = h('div', { className: 'hint' });
  secExport.appendChild(outInfo);
  syncs.push(() => {
    const p = p0();
    qRow.hidden = p.export.format !== 'jpeg';
    const o = outputSize(p);
    outInfo.textContent = o ? `${o.w} × ${o.h} px = ${(o.w / 300).toFixed(1)} × ${(o.h / 300).toFixed(1)} in @300dpi` : 'Nothing to export yet';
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
  secPos.appendChild(check('Locked', () => selected().every(i => i.locked) && selected().length > 0, v => patchAll('locked', false, () => ({ locked: v }))));
  syncs.push(() => { posW.disabled = posH.disabled = posR.disabled = multi(); });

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

  // ===================== render =====================
  function render() {
    const s = selected();
    const none = s.length === 0;
    secCanvas.hidden = secArrange.hidden = secExport.hidden = !none;
    secPos.hidden = secStyle.hidden = secLayout.hidden = none;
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
