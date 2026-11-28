// Right-hand inspector. Context-dependent sections:
//   nothing selected → Sheet (the optional export area, background, padding), Stationery, Arrange, Export
// v11: every section collapses (click its title; remembered per machine), X/Y/W/H share two rows, and the export
// is two sliders, Quality and Scale (v12). In the UI the export area is called a SHEET — the same word and the same
// meaning as a stationery sheet: an area that is exported. "Frame" is kept for the box a photo sits in. The model
// and store keep their names (canvas.frame, setFrame…).
//   selection        → Position, Style, (Photo | Text when every selected item is that kind), Group, Align
// Controls are built once; render() only updates values and never touches the control that has focus,
// so typing / dragging is not interrupted by store updates. Live edits are coalesced into one undo step.
import {
  actions, getItem, getProject, getStationeryOptions, getUI, type ArrangeOrder, type GroupPatch,
} from './store';
import { getStationery, listStationery, type AnyStationeryDef } from './stationery';
import { MONTH_NAMES } from './stationery/calendar';
import {
  contentBounds, defaultCrop, rotatedBounds,
  type AlignOp, type ExportFormat, type FitMode, type Item, type ItemPatch, type LayoutGroup, type PhotoFit, type Template, type ZOp,
} from './model';
import { TEMPLATES } from './toolbar';
import { getSizeSpec, outputSize, saveExportDefaults, setSizeSpec, sheetOutputSize } from './exporter';
import {
  FRAME_PRESETS, matchPreset, parseSizeSpec, presetRatio, reshapeKeepArea, resolveSizeSpec,
  type FramePreset, type Orientation,
} from './exportsize';
import * as api from './api';
import { setText, subscribeFrame } from './dom';
import { FONTS } from './mock';

export interface InspectorHandlers {
  arrange(): void;
  replacePhoto(itemId: string): void;
  exportImage(): void;
  exportSelection(): void;
  /** Stationery: write one file per sheet. */
  exportSheets(): void;
}


/** Crop aspect presets for a photo frame (follow the frame's orientation; Circle = 1:1 + radius 50%). */
const CROP_ASPECTS: [string, number, string][] = [
  ['free', 0, 'Free'], ['1:1', 1, '1:1'], ['4:5', 4 / 5, '4:5'], ['3:2', 3 / 2, '3:2'], ['4:3', 4 / 3, '4:3'], ['16:9', 16 / 9, '16:9'], ['circle', 1, 'Circle'],
];
const COLLAPSE_KEY = 'tych:inspector:sections';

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
  // Collapsible sections: the title is a button. What the user opened / closed is remembered (localStorage);
  // a section never touched uses its default, which may depend on the project (Stationery opens once one exists).
  let userCollapsed: Record<string, boolean> = {};
  try { const r = JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '{}'); if (r && typeof r === 'object') userCollapsed = r; } catch { /* default */ }
  const section = (title: string, defaultCollapsed: () => boolean = () => false) => {
    const toggle = h('button', { type: 'button', className: 'sec-toggle', textContent: title });
    const fs = h('fieldset', {}, h('legend', {}, toggle));
    const isCollapsed = () => userCollapsed[title] ?? defaultCollapsed();
    const show = () => {
      const c = isCollapsed();
      fs.classList.toggle('collapsed', c);
      toggle.setAttribute('aria-expanded', String(!c));
    };
    toggle.addEventListener('click', () => {
      userCollapsed[title] = !isCollapsed();
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(userCollapsed)); } catch { /* not remembered */ }
      show();
    });
    syncs.push(show);
    el.appendChild(fs);
    return fs;
  };
  /** Two labelled controls on one line (X | Y, W | H). */
  const pair = (parent: HTMLElement, a: [string, HTMLElement], b: [string, HTMLElement]) => {
    const cell = ([text, ctl]: [string, HTMLElement]) => h('label', { className: 'cell' }, h('span', { className: 'lbl', textContent: text }), ctl);
    const r = h('div', { className: 'row2' }, cell(a), cell(b));
    parent.appendChild(r);
    return r;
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

  /**
   * Font dropdown listing every installed family (api.listFonts; the built-in FONTS list until that answers or
   * when it fails) followed by the generic families. A real <select>, not an <input list>: a datalist only
   * offers the entries matching the text already in the field, so a field holding "Georgia" showed one font.
   * A font in use that is not installed here stays selectable at the top; get() → null (mixed) shows blank.
   */
  let fontNames: string[] = [...FONTS];
  const GENERIC_FONTS = ['serif', 'sans-serif', 'monospace'];
  const fontPicker = (get: () => string | null, apply: (v: string) => void) => {
    const s = h('select', {});
    let filled = '';
    s.addEventListener('change', () => { if (s.value) apply(s.value); });
    syncs.push(() => {
      const cur = get();
      const all = [...new Set([...fontNames, ...GENERIC_FONTS])];
      const names = [...(cur == null ? [''] : all.includes(cur) ? [] : [cur]), ...all];
      const key = names.join('\n');
      if (key !== filled) {
        filled = key;
        s.textContent = '';
        s.append(...names.map(f => h('option', { value: f, textContent: f })));
      }
      setVal(s, cur ?? '');
    });
    return s;
  };
  void api.listFonts().then(list => { if (list?.length) { fontNames = list; render(); } })
    .catch(() => { /* keep the fallback FONTS list */ });

  const first = () => selected()[0];
  const header = h('div', { className: 'sel-head' });
  el.appendChild(header);

  // ===================== nothing selected =====================
  // ----- Sheet (the optional export area; model: canvas.frame) -----
  const secCanvas = section('Sheet');
  const p0 = () => getProject();
  const fr = () => p0().canvas.frame;
  const status = h('div', { className: 'hint status' });
  secCanvas.appendChild(status);
  const btnAddFrame = button('Add sheet', () => {
    if (contentBounds(p0().items)) actions.frameToContent(); else actions.setFrameAspect(4 / 3);
    actions.setEditingFrame(true);
  }, 'Add a sheet around the current content: only what is on it is exported');
  const btnEditFrame = button('Edit sheet', () => actions.setEditingFrame(!getUI().editingFrame), 'Move / resize the sheet on the canvas (Esc when done)');
  const btnToContent = button('Fit to content', () => actions.frameToContent(), 'Fit the sheet around all visible items plus the padding');
  const btnRemoveFrame = button('Remove', () => { actions.setEditingFrame(false); actions.setFrame(null); }, 'No sheet: everything is exported');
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
    actions.setFrameAspect(presetRatio(p, orient));   // shape only: the output size is the Scale slider's job
  };
  preset.addEventListener('change', () => {
    const p = FRAME_PRESETS.find(x => x.id === preset.value);
    if (p) applyPreset(p);
  });
  const presetRow = row(secCanvas, 'Ratio', preset);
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
  row(secCanvas, 'Custom ratio', rw, h('span', { textContent: ':' }), rh);
  syncs.push(() => {
    const f = fr();
    const cur = f ? f.w / f.h : null;
    if (f && Math.abs(f.w - f.h) > 0.5) orient = f.w > f.h ? 'landscape' : 'portrait';
    const last = FRAME_PRESETS.find(x => x.id === lastPreset);
    const m = f ? (last && Math.abs(presetRatio(last, orient) - cur!) / cur! < 0.003 ? last : matchPreset(f.w, f.h)) : undefined;
    setVal(preset, m ? m.id : 'custom');
    (preset.options[0] as HTMLOptionElement).textContent = f ? 'Custom' : 'Choose…';
    presetRow.title = f ? '' : 'Choosing a ratio adds a sheet around the content';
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
  pair(frameBox, ['X', fX], ['Y', fY]);
  // W ⇄ H: portrait <-> landscape in one click (about the centre)
  const swapWH = button('⇄', () => {
    const f = fr();
    if (f) actions.setFrame({ x: Math.round(f.x + f.w / 2 - f.h / 2), y: Math.round(f.y + f.h / 2 - f.w / 2), w: f.h, h: f.w });
  }, 'Swap width and height');
  swapWH.className = 'swap';
  swapWH.setAttribute('aria-label', 'Swap width and height');
  const whCell = (text: string, ctl: HTMLElement) => h('label', { className: 'cell' }, h('span', { className: 'lbl', textContent: text }), ctl);
  frameBox.appendChild(h('div', { className: 'row2 with-swap' }, whCell('W', fW), swapWH, whCell('H', fH)));

  // Background: a row of swatches — transparent (the checkerboard), white, black — plus a picker for any colour.
  const BG_SWATCHES: [string | null, string][] = [[null, 'Transparent'], ['#ffffff', 'White'], ['#000000', 'Black']];
  const bgButtons = BG_SWATCHES.map(([v, label]) => {
    const b = h('button', { type: 'button', className: 'swatch' + (v === null ? ' checker' : ''), title: label });
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', label);
    if (v) b.style.background = v;
    b.addEventListener('click', () => actions.setCanvas({ background: v }));
    return b;
  });
  const bgColor = color(() => p0().canvas.background, v => actions.setCanvas({ background: v }, true));
  bgColor.title = 'Another colour';
  bgColor.setAttribute('aria-label', 'Another background colour');
  const bgGroup = h('span', { className: 'ctl swatches' }, ...bgButtons, bgColor);
  bgGroup.setAttribute('role', 'radiogroup');
  bgGroup.setAttribute('aria-label', 'Background');
  secCanvas.appendChild(h('div', { className: 'row' }, h('span', { className: 'lbl', textContent: 'Background' }), bgGroup));
  const padNum = num({ min: 0, max: 5000, digits: 0 }, () => p0().canvas.padding, v => actions.setCanvas({ padding: Math.round(v) }, true));
  const padRow = row(secCanvas, 'Padding px', padNum);
  syncs.push(() => {
    const p = p0(), f = p.canvas.frame;
    const bg = p.canvas.background;
    BG_SWATCHES.forEach(([v], i) => bgButtons[i].setAttribute('aria-checked', String(v === bg)));
    bgColor.classList.toggle('on', bg !== null && !BG_SWATCHES.some(([v]) => v === bg));
    // one short line, and only when there is something to say (the W / H fields already show a sheet's size)
    setText(status, f ? '' : p.sheets.length ? '' : 'No sheet: everything is exported.');
    status.hidden = !!f || p.sheets.length > 0;
    const hasContent = !!contentBounds(p.items);
    const editing = getUI().editingFrame;
    btnAddFrame.hidden = !!f;
    btnEditFrame.hidden = !f;
    setText(btnEditFrame, editing ? 'Done' : 'Edit sheet');
    btnEditFrame.classList.toggle('on', editing);
    btnToContent.disabled = !hasContent;
    btnRemoveFrame.disabled = !f;
    frameBox.hidden = !f;
    padNum.disabled = !!f;
    padRow.classList.toggle('disabled', !!f);
    padRow.title = f ? 'Padding applies only without a sheet' : 'Space around the content in the export';
  });

  // ----- Stationery (v8): printed products — the panel is built from the plugin's own field list -----
  const secSt = section('Stationery', () => !getProject().stationery && !getProject().sheets.length);
  const stDefs = listStationery();
  const stKind = () => p0().stationery?.kind ?? '';
  const stDef = () => getStationery(stKind());
  const stOpt = (key: string) => getStationeryOptions()?.[key];
  const stInfo = h('div', { className: 'hint' });
  const stTypeSel = choice(
    [['none', 'None'], ...stDefs.map((d: AnyStationeryDef) => [d.id, d.label] as [string, string])],
    () => stKind() || 'none',
    v => { if (v === 'none') actions.removeStationery(); else actions.applyStationery(v); },
  );
  const stTypeRow = row(secSt, 'Type', stTypeSel);
  stTypeRow.title = 'A ready-made printed layout, e.g. a calendar: one sheet per month with the dates filled in';
  secSt.appendChild(stInfo);
  /** Select values arrive as strings; a numeric-looking one is handed back to the plugin as a number. */
  const unstring = (v: string): string | number => (v !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
  const stRows: { def: AnyStationeryDef; el: HTMLElement }[] = [];
  for (const def of stDefs) {
    for (const f of def.fields) {
      const live = f.kind === 'number' || f.kind === 'color' || f.kind === 'font';
      const get = () => (stKind() === def.id ? stOpt(f.key) : undefined);
      const set = (v: unknown) => actions.setStationeryOptions({ [f.key]: v }, live ? `inspector:stationery:${f.key}` : false);
      let el: HTMLElement;
      if (f.kind === 'checkbox') {
        el = check(f.label, () => !!get(), v => set(v));
        secSt.appendChild(el);
      } else {
        let ctl: HTMLElement;
        if (f.kind === 'number') {
          ctl = num({ min: f.min, max: f.max, step: f.step, digits: 2 },
            () => (typeof get() === 'number' ? get() as number : null), v => set(v));
        } else if (f.kind === 'select') {
          ctl = choice(f.options ?? [], () => String(get() ?? ''), v => set(unstring(v)));
        } else if (f.kind === 'color') {
          ctl = color(() => (typeof get() === 'string' ? get() as string : null), v => set(v));
        } else {
          ctl = fontPicker(() => (typeof get() === 'string' ? get() as string : null), v => set(v));
        }
        el = row(secSt, f.label, ctl);
      }
      if (f.title) el.title = f.title;
      stRows.push({ def, el });
    }
  }
  const marginNum = num({ min: 0, max: 1500, step: 10, digits: 0 }, () => p0().sheetMargin,
    v => actions.setSheetMargin(Math.round(v), 'inspector:sheetMargin'));
  const marginRow = row(secSt, 'Margin guide px', marginNum);
  marginRow.title = 'Thin guide lines this far inside every sheet and photo area. Photos snap to them when moved or resized; '
    + 'they are not printed. 0 = off. A sheet\u2019s long edge is 3000 px.';
  const btnStRebuild = button('Rebuild sheets', () => { const k = stKind(); if (k) actions.applyStationery(k); },
    'Put the fixed parts back on their half of every sheet (your photos are not touched)');
  buttons(secSt, btnStRebuild);
  syncs.push(() => {
    const def = stDef(), p = p0();
    const o = getStationeryOptions();
    for (const r of stRows) r.el.hidden = !def || r.def.id !== def.id;
    if (def && o) setText(stInfo, def.describe(o));
    else if (p.stationery) setText(stInfo, `“${p.stationery.kind}” is not available in this version.`);
    else setText(stInfo, '');
    stInfo.hidden = !stInfo.textContent;
    btnStRebuild.hidden = !def;
    marginRow.hidden = !p.sheets.length;
  });

  // ----- Arrange -----
  const secArrange = section('Arrange');
  row(secArrange, 'Template', choice(TEMPLATES, () => p0().arrange.template, v => actions.setArrange({ template: v as Template })));
  row(secArrange, 'Gap px', num({ min: 0, max: 1000, digits: 0 }, () => p0().arrange.gap, v => actions.setArrange({ gap: Math.round(v) })));
  row(secArrange, 'Margin px', num({ min: 0, max: 1000, digits: 0 }, () => p0().arrange.margin, v => actions.setArrange({ margin: Math.round(v) })));
  const fitSel = choice([['fill', 'Fill (crop photos)'], ['pad', 'Pad (keep shape)']], () => p0().arrange.fit, v => actions.setArrange({ fit: v as FitMode }));
  const fitRow = row(secArrange, 'Fit', fitSel);
  const resizeChk = check('Resize sheet to fit', () => p0().arrange.resizeFrame, v => actions.setArrange({ resizeFrame: v }));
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
  // v12: two sliders. Scale 1 = one pixel per document unit, i.e. the sheet at the size shown in its W / H fields;
  // the shape always follows the sheet. Internally the scale is the size spec "<n>x" (exporter.ts).
  const sizeOut = h('div', { className: 'hint size-out' });
  const scopeNow = () => (getUI().selection.length ? { ids: getUI().selection.slice() } : undefined);
  const scaleNow = (): number | null => {
    const spec = parseSizeSpec(getSizeSpec(p0()));
    if (!('error' in spec) && spec.kind === 'scale') return spec.factor;
    const o = outputSize(p0());
    return o ? Math.max(o.w, o.h) / Math.max(o.region.w, o.region.h) : 1;
  };
  const saveDefaults = () => saveExportDefaults({ sizeSpec: getSizeSpec(p0()), longEdge: p0().export.longEdge, format: p0().export.format, quality: p0().export.quality });
  function setScale(v: number) {
    const raw = `${Math.round(v * 100) / 100}x`;
    setSizeSpec(raw);
    const spec = parseSizeSpec(raw);
    const o = outputSize(p0());
    const r = 'error' in spec ? spec : resolveSizeSpec(spec, o?.region ?? { w: 3000, h: 2250 });
    if (!('error' in r) && r.longEdge !== p0().export.longEdge) actions.setExport({ longEdge: r.longEdge }); else render();
    saveDefaults();
  }
  const [scR, scN] = slider({ min: 0.25, max: 4, step: 0.25, digits: 2 }, scaleNow, setScale);
  const scaleRow = row(secExport, 'Scale', scR, scN);
  scaleRow.title = 'Output size as a multiple of the sheet: 1 = the sheet’s own size, 2 = twice as many pixels each way';
  const [quR, quN] = slider({ min: 1, max: 100 }, () => p0().export.quality, v => { actions.setExport({ quality: Math.round(v) }); saveDefaults(); });
  const qRow = row(secExport, 'Quality', quR, quN);
  row(secExport, 'Format', choice([['jpeg', 'JPEG'], ['png', 'PNG']], () => p0().export.format, v => {
    actions.setExport({ format: v as ExportFormat });
    saveDefaults();
  }));
  secExport.appendChild(sizeOut);
  syncs.push(() => {
    const p = p0();
    const scope = scopeNow();
    const spec = parseSizeSpec(getSizeSpec(p));
    const line = (o: ReturnType<typeof outputSize>, label: string) => {
      if ('error' in spec) return spec.error;
      if (!o) return '';
      const r = resolveSizeSpec(spec, o.region);
      return 'error' in r ? r.error : `${label}: ${r.w} × ${r.h} px`;
    };
    const lines: string[] = [];
    if (p.sheets.length) {
      const o = sheetOutputSize(p, p.sheets[0]);
      lines.push(`Each sheet: ${o.w} × ${o.h} px`);
    }
    if (p.canvas.frame || !p.sheets.length) lines.push(line(outputSize(p), p.canvas.frame ? 'Sheet' : 'Everything'));
    if (scope) lines.push(line(outputSize(p, scope), 'Selection'));
    setText(sizeOut, lines.filter(Boolean).join('\n'));
    sizeOut.classList.toggle('missing', 'error' in spec || /Too large|at least/.test(sizeOut.textContent));
    const png = p.export.format === 'png';
    quR.disabled = quN.disabled = png;
    qRow.classList.toggle('disabled', png);
    qRow.title = png ? 'PNG is lossless: quality does not apply' : 'JPEG quality: 100 = best, larger file';
  });
  const btnExport = button('Export…', () => handlers.exportImage(), 'Export the sheet (or everything when there is none) — Ctrl+E');
  const btnExportSel = button('Export selection', () => handlers.exportSelection(), 'Export only the selected items, cropped to their bounds — Ctrl+Shift+E');
  const btnSheets = button('Export sheets…', () => handlers.exportSheets(),
    'One file per sheet, named -01, -02, …');
  buttons(secExport, btnExport);
  buttons(secExport, btnExportSel);
  buttons(secExport, btnSheets);
  syncs.push(() => {
    const p = p0();
    btnExport.disabled = !outputSize(p);
    btnExportSel.disabled = !getUI().selection.length || !outputSize(p, { ids: getUI().selection.slice() });
    btnSheets.hidden = !p.sheets.length;
    setText(btnSheets, `Export ${p.sheets.length} sheets…`);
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
  pair(secPos, ['X', posX], ['Y', posY]);
  pair(secPos, ['W', posW], ['H', posH]);
  row(secPos, 'Rotation °', posR);
  const allSel = (f: (i: Readonly<Item>) => boolean) => selected().length > 0 && selected().every(f);
  secPos.appendChild(h('div', { className: 'checks' },
    check('Locked', () => allSel(i => i.locked), v => patchAll('locked', false, () => ({ locked: v })))));
  syncs.push(() => {
    posW.disabled = posH.disabled = posR.disabled = multi();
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
    num({ min: 0, max: 5000, digits: 0 }, () => st()?.radius ?? null, v => patchAll('radius', true, () => ({ style: { radius: v } }), it => it.kind === 'photo')));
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
    bwRow.hidden = !s.some(i => i.kind === 'photo');     // border / radius are drawn for photos only
    radRow.hidden = !s.some(i => i.kind === 'photo');
    shBox.hidden = !sh()?.enabled;
  });

  // ----- Photo -----
  const secPhoto = section('Photo');
  const isPhoto = (it: Readonly<Item>) => it.kind === 'photo';
  const photoName = h('div', { className: 'hint file' });
  secPhoto.appendChild(photoName);
  row(secPhoto, 'Fit', choice([['cover', 'Cover (fill frame)'], ['contain', 'Contain (whole photo)']], () => first()?.fit ?? 'cover',
    v => patchAll('fit', false, () => ({ fit: v as PhotoFit }), isPhoto)));
  const freeToReshape = (it: Readonly<Item>) => isPhoto(it);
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
    for (const it of selected().filter(freeToReshape)) actions.sizeFrameToPhoto(it.id);
  }, 'Give the frame the photo’s own aspect ratio (keeps the centre and the long side)');
  buttons(secPhoto, btnSizeToPhoto);
  const [czR, czN] = slider({ min: 1, max: 8, step: 0.01, digits: 2 }, () => first()?.crop?.zoom ?? null,
    v => patchAll('cz', true, () => ({ crop: { zoom: v } }), isPhoto));
  row(secPhoto, 'Crop zoom', czR, czN);
  const btnCrop = button('Adjust crop', () => {
    const it = first();
    if (!it) return;
    actions.setCropItem(getUI().cropItem === it.id ? null : it.id);
  }, 'Drag the photo inside its frame; wheel zooms. Enter or Esc when done. Double-clicking the photo does the same.');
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
  const btnBg = button('Fill sheet', () => { const it = first(); if (it) actions.fillFrame(it.id); }, 'Make this photo cover the whole sheet and send it to the back');
  buttons(secPhoto, btnReplace, btnBg);
  syncs.push(() => {
    const single = selected().length === 1;
    const it = first();
    const a = it?.assetId ? getProject().assets.find(x => x.id === it.assetId) : undefined;
    setText(photoName, single && a ? `${a.name}${a.missing ? ' (file not found)' : ''} · ${a.width}×${a.height}` : '');
    photoName.classList.toggle('missing', !!a?.missing);
    photoName.title = a?.path ?? '';
    btnCrop.disabled = btnReplace.disabled = !single;
    btnBg.disabled = !single || !getProject().canvas.frame;
    btnBg.title = getProject().canvas.frame ? 'Make this photo cover the whole sheet and send it to the back' : 'Add a sheet first';
    setText(btnCrop, it && getUI().cropItem === it.id ? 'Done cropping' : 'Adjust crop');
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
  // null (blank) when the selected texts use different fonts
  const textFont = () => { const fs = new Set(selected().filter(isText).map(i => i.text!.fontFamily)); return fs.size === 1 ? [...fs][0] : null; };
  row(secText, 'Font', fontPicker(textFont, v => patchAll('font', false, () => ({ text: { fontFamily: v } }), isText)));
  row(secText, 'Size px', num({ min: 1, max: 5000, digits: 0 }, () => tx()?.fontSize ?? null, v => patchAll('fs', true, () => ({ text: { fontSize: v } }), isText)));
  row(secText, 'Colour', color(() => tx()?.color ?? null, v => patchAll('tc', true, () => ({ text: { color: v } }), isText)));
  secText.appendChild(h('div', { className: 'checks' },
    check('Bold', () => !!tx()?.bold, v => patchAll('bold', false, () => ({ text: { bold: v } }), isText)),
    check('Italic', () => !!tx()?.italic, v => patchAll('italic', false, () => ({ text: { italic: v } }), isText))));
  row(secText, 'Align', choice([['left', 'Left'], ['center', 'Centre'], ['right', 'Right']], () => tx()?.align ?? 'center',
    v => patchAll('align', false, () => ({ text: { align: v as 'left' | 'center' | 'right' } }), isText)));
  row(secText, 'Line height', num({ min: 0.5, max: 5, step: 0.05, digits: 2 }, () => tx()?.lineHeight ?? null, v => patchAll('lh', true, () => ({ text: { lineHeight: v } }), isText)));
  syncs.push(() => { contentRow.hidden = selected().length !== 1; });

  // ----- Calendar (stationery item; its dates are generated and immutable) -----
  const secCal = section('Calendar');
  const isCal = (it: Readonly<Item>) => it.kind === 'calendar';
  const cal = () => first()?.calendar;
  const calInfo = h('div', { className: 'hint' });
  secCal.appendChild(calInfo);
  /**
   * Presentation edits go through the stationery when there is one, so ONE font / colour / heading setting applies
   * to the whole calendar (the user's requirement); a stray grid from an older file is patched on its own.
   */
  const calSet = (patch: Record<string, unknown>, key: string, live: boolean) => {
    if (p0().stationery) { actions.setStationeryOptions(patch, live ? `inspector:cal:${key}` : false); return; }
    patchAll(key, live, () => ({ calendar: patch as ItemPatch['calendar'] }), isCal);
  };
  const calFontRow = row(secCal, 'Font', fontPicker(() => cal()?.fontFamily ?? null, v => calSet({ fontFamily: v }, 'font', false)));
  calFontRow.title = 'One font for the whole calendar';
  row(secCal, 'Colour', color(() => cal()?.color ?? null, v => calSet({ color: v }, 'color', true)));
  secCal.appendChild(check('Month heading', () => !!cal()?.showTitle, v => calSet({ showTitle: v }, 'title', false)));
  row(secCal, 'Week starts', choice([['1', 'Monday'], ['0', 'Sunday']], () => String(cal()?.weekStart ?? 1),
    v => calSet({ weekStart: Number(v) }, 'weekstart', false)));
  syncs.push(() => {
    const s = selected().filter(isCal);
    const c = cal();
    const whole = !!p0().stationery;
    setText(calInfo, s.length === 1 && c
      ? `${MONTH_NAMES[c.month - 1]} ${c.year}${whole ? ' · changes apply to every month' : ''}`
      : `${s.length} months${whole ? ' · changes apply to every month' : ''}`);
  });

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
  const setGroup = (patch: GroupPatch, key: string | false) => {
    const g = group();
    if (g) actions.setGroup(g.id, patch, key ? `inspector:group:${g.id}:${key}` : false);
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
    const id = actions.arrange(g.itemIds.slice(), { order });   // no template → the store keeps the group's own settings
    if (typeof id === 'string') actions.select((getProject().groups ?? []).find(x => x.id === id)?.itemIds.slice() ?? getUI().selection.slice());
  };
  const gByName = button('By name', () => reorderGroup('name'), 'Re-run the layout ordered by file name');
  const gByDate = button('By date', () => reorderGroup('date'), 'Re-run the layout ordered by date taken');
  const gShuffle = button('Shuffle', () => reorderGroup('shuffle'), 'Re-run the layout in a random order (undoable)');
  buttons(secGroup, gByName, gByDate, gShuffle);
  const gSelectAll = button('Select group', () => { const g = group(); if (g) actions.select(g.itemIds.slice()); });
  const gUngroup = button('Ungroup', () => { const g = group(); if (g) actions.ungroup(g.id); }, 'Keep the frames, stop treating these photos as one layout');
  buttons(secGroup, gSelectAll, gUngroup);
  syncs.push(() => {
    const g = group();
    if (!g) return;
    setText(groupInfo, `${g.itemIds.length} photos · ${TEMPLATES.find(t => t[0] === g.template)?.[1] ?? g.template}`);
    gSelectAll.disabled = getUI().selection.length === g.itemIds.length;
  });

  // ----- Align (& Make the same, Order, z-order; Make the same shown with 2+ items) -----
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
  // Make the same (moved from the old Tidy section): shown only with 2+ items selected.
  const sameBox = h('div', {});
  secLayout.appendChild(sameBox);
  let normFrom: 'first' | 'average' = 'first';
  const fromSel = choice([['first', 'First selected'], ['average', 'Average']], () => normFrom, v => { normFrom = v as 'first' | 'average'; });
  row(sameBox, 'Match from', fromSel);
  const norm = (dim: 'height' | 'width' | 'area') => actions.normalize(ids(), dim, normFrom);
  sameBox.appendChild(h('div', { className: 'sub', textContent: 'Make the same' }));
  sameBox.appendChild(h('div', { className: 'grid3' },
    button('Height', () => norm('height'), 'Same height: give every selected item the same height (keeps centre and shape)'),
    button('Width', () => norm('width'), 'Same width: give every selected item the same width (keeps centre and shape)'),
    button('Size', () => norm('area'), 'Same size: give every selected item the same area (keeps centre and shape)')));
  buttons(sameBox, button('Straighten', () => actions.straighten(ids()), 'Set rotation to 0'));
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
    setText(alignHint, !single ? 'Aligns to the selection bounds.' : hasFrame ? 'Aligns to the sheet.' : 'Add a sheet to align a single item to it.');
    for (const b of alignBtns) b.disabled = single && !hasFrame;
    sameBox.hidden = getUI().selection.length < 2;
  });

  el.appendChild(secExport);   // export last, in every state

  // ===================== render =====================
  function render() {
    const s = selected();
    const none = s.length === 0;
    secCanvas.hidden = secArrange.hidden = secSt.hidden = !none;
    secPos.hidden = secStyle.hidden = secLayout.hidden = none;
    secGroup.hidden = !group();
    secPhoto.hidden = none || !s.every(isPhoto);
    secText.hidden = none || !s.every(isText);
    secCal.hidden = none || !s.every(isCal);
    if (none) setText(header, 'Nothing selected');
    else if (s.length === 1) {
      const it = s[0];
      const kind = it.kind === 'photo' ? 'Photo' : it.kind === 'text' ? 'Text' : 'Calendar';
      setText(header, `${kind}${it.locked ? ' (locked)' : ''}${it.hidden ? ' (hidden)' : ''}`);
    } else setText(header, `${s.length} items selected`);
    for (const f of syncs) f();
  }
  subscribeFrame(render);
  render();
  return { render };
}
