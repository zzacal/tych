// Right-hand inspector: 1 Arrange · 2 Frame (optional) · 3 Output (at export) · Selection.
import { actions, getLayout, getProject, getUI, subscribe } from './store';
import type { ExportFormat, FitMode, Template } from './model';

const LAYOUTS: [string, string][] = [
  ['auto', 'Auto rows'], ['2x2', 'Grid 2 × 2'], ['1x2', 'Grid 1 × 2'], ['1x3', 'Strip 1 × 3'],
  ['2x3', 'Grid 2 × 3'], ['3x3', 'Grid 3 × 3'], ['big', '1 big + 2'],
];
const SHAPES: [number | 'free', string][] = [
  ['free', 'Free — fit the photos'], [1, 'Square 1:1'], [4 / 3, '4:3'], [3 / 4, '3:4'],
  [3 / 2, '3:2 (4×6 print)'], [2 / 3, '2:3'], [16 / 9, '16:9'], [9 / 16, '9:16'],
  [Math.SQRT2, 'A4 landscape'], [Math.SQRT1_2, 'A4 portrait'],
];
const LONG_EDGES: [number, string][] = [
  [1080, '1080 px · social'], [2048, '2048 px · screen'], [3000, '3000 px · 10 in'],
  [3600, '3600 px · 12 in'], [6000, '6000 px · 20 in'],
];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}
function select(id: string, opts: [string, string][]) {
  return h('select', { id }, ...opts.map(([v, t]) => h('option', { value: v, textContent: t })));
}
const row = (text: string, control: HTMLElement) => h('label', { htmlFor: control.id }, h('span', { textContent: text }), control);

/** Output pixel size for the current layout (same formula as Rust export). */
export function outputSize(longEdge: number) {
  const L = getLayout();
  const k = longEdge / Math.max(L.width, L.height || 1);
  return { w: Math.round(L.width * k), h: Math.round((L.height || 0) * k) };
}

export function createInspector(el: HTMLElement) {
  el.textContent = '';
  // 1 · Arrange
  const layout = select('layout', LAYOUTS);
  const gap = h('input', { id: 'gap', type: 'number', min: '0', step: '1' });
  const margin = h('input', { id: 'margin', type: 'number', min: '0', step: '1' });
  const bg = h('input', { id: 'bg', type: 'color' });
  el.append(h('fieldset', {}, h('legend', { textContent: '1 · Arrange' }),
    row('Layout', layout), row('Gap', gap), row('Margin', margin), row('Background', bg)));

  // 2 · Frame (optional)
  const shape = select('shape', SHAPES.map(([v, t]) => [String(v), t]));
  const fit = select('fit', [['fill', 'Fill (trim photos)'], ['pad', 'Pad (keep whole)']]);
  const fitHint = h('div', { className: 'hint' });
  el.append(h('fieldset', {}, h('legend', { textContent: '2 · Frame (optional)' }), row('Shape', shape), row('Fit', fit), fitHint));

  // 3 · Output (at export)
  const long = select('long', LONG_EDGES.map(([v, t]) => [String(v), t]));
  const fmt = select('fmt', [['png', 'PNG'], ['jpeg', 'JPEG']]);
  const quality = h('input', { id: 'quality', type: 'number', min: '1', max: '100', step: '1' });
  const qualityRow = row('Quality', quality);
  const outInfo = h('div', { id: 'outinfo', className: 'hint' });
  el.append(h('fieldset', {}, h('legend', { textContent: '3 · Output (at export)' }),
    row('Long edge', long), row('Format', fmt), qualityRow, outInfo));

  // Selection
  const selName = h('div', { id: 'sel-name', className: 'hint', textContent: 'Nothing selected' });
  const zoom = h('input', { id: 'zoom', type: 'number', min: '1', max: '8', step: '0.1' });
  const btnCrop = h('button', { id: 'btnCrop', type: 'button', textContent: 'Adjust crop' });
  const btnRemove = h('button', { id: 'btnRemove', type: 'button', textContent: 'Remove' });
  el.append(h('fieldset', {}, h('legend', { textContent: 'Selection' }),
    selName, row('Crop zoom', zoom), h('div', { className: 'buttons' }, btnCrop, btnRemove)));

  // --- events -> actions
  layout.addEventListener('change', () => {
    const v = layout.value;
    if (v === 'auto') actions.setArrange({ mode: 'auto' });
    else actions.setArrange({ mode: 'grid', template: v as Template });
  });
  const num = (inp: HTMLInputElement, fn: (v: number) => void) =>
    inp.addEventListener('input', () => {
      const v = inp.valueAsNumber;
      if (Number.isFinite(v) && v >= 0) fn(Math.round(v));
    });
  // Live edits pass coalesce=true: consecutive keystrokes / spinner steps / colour drags on the same
  // field within 800 ms merge into one undo entry (store key e.g. 'arrange:gap').
  num(gap, v => { if (v !== getProject().arrange.gap) actions.setArrange({ gap: v }, true); });
  num(margin, v => { if (v !== getProject().arrange.margin) actions.setArrange({ margin: v }, true); });
  const setBg = () => { if (bg.value !== getProject().arrange.background) actions.setArrange({ background: bg.value }, true); };
  bg.addEventListener('input', setBg);   // live preview while the picker is open
  bg.addEventListener('change', setBg);  // final value (no-op if 'input' already applied it)
  shape.addEventListener('change', () => actions.setFrame({ shape: shape.value === 'free' ? 'free' : Number(shape.value) }));
  fit.addEventListener('change', () => actions.setFrame({ fit: fit.value as FitMode }));
  long.addEventListener('change', () => actions.setExport({ longEdge: Number(long.value) }));
  fmt.addEventListener('change', () => actions.setExport({ format: fmt.value as ExportFormat }));
  quality.addEventListener('input', () => {
    const v = quality.valueAsNumber;
    if (Number.isFinite(v) && v >= 1 && v <= 100) actions.setExport({ quality: Math.round(v) });
  });
  zoom.addEventListener('input', () => {
    const sel = getUI().selected, v = zoom.valueAsNumber;
    if (sel >= 0 && Number.isFinite(v)) actions.setCrop(sel, { zoom: Math.min(8, Math.max(1, v)) });
  });
  btnCrop.addEventListener('click', () => actions.setCropMode(!getUI().cropMode));
  btnRemove.addEventListener('click', () => { const s = getUI().selected; if (s >= 0) actions.removeItem(s); });

  // --- store -> view (never overwrite the control the user is editing)
  const set = (ctl: HTMLInputElement | HTMLSelectElement, v: string) => {
    if (document.activeElement === ctl && ctl instanceof HTMLInputElement) return;
    if (ctl.value !== v) ctl.value = v;
  };
  function render() {
    const p = getProject(), ui = getUI();
    set(layout, p.arrange.mode === 'auto' ? 'auto' : p.arrange.template);
    set(gap, String(p.arrange.gap));
    set(margin, String(p.arrange.margin));
    set(bg, p.arrange.background);

    const sh = p.frame.shape;
    let shapeVal = 'free';
    if (sh !== 'free') {
      const m = SHAPES.find(([v]) => v !== 'free' && Math.abs(v - sh) < 1e-3);
      shapeVal = m ? String(m[0]) : String(sh);
      if (!m && ![...shape.options].some(o => o.value === shapeVal)) {
        shape.append(h('option', { value: shapeVal, textContent: `Custom ${sh.toFixed(2)}:1` }));
      }
    }
    set(shape, shapeVal);
    set(fit, p.frame.fit);
    fit.disabled = sh === 'free' || p.arrange.mode === 'grid';
    fitHint.textContent = sh === 'free' ? 'Frame follows the photos.'
      : p.arrange.mode === 'grid' ? 'Grid cells always fill the frame.' : '';

    const le = String(p.export.longEdge);
    if (![...long.options].some(o => o.value === le)) long.append(h('option', { value: le, textContent: `${le} px` }));
    set(long, le);
    set(fmt, p.export.format);
    set(quality, String(p.export.quality));
    qualityRow.style.display = p.export.format === 'jpeg' ? '' : 'none';
    const o = outputSize(p.export.longEdge);
    outInfo.textContent = `${o.w} × ${o.h} px = ${(o.w / 300).toFixed(1)} × ${(o.h / 300).toFixed(1)} in @300dpi`;

    const it = p.items[ui.selected];
    const asset = it && p.assets.find(a => a.id === it.assetId);
    selName.classList.toggle('missing', !!asset?.missing);
    selName.textContent = !it ? 'Nothing selected'
      : `${asset?.name ?? '?'}${asset?.missing ? ' (missing)' : ''}${ui.cropMode ? ' — cropping (Esc when done)' : ''}`;
    selName.title = asset?.path ?? '';
    zoom.disabled = btnCrop.disabled = btnRemove.disabled = !it;
    if (it) set(zoom, it.crop.zoom.toFixed(1));
    else set(zoom, '1.0');
    btnCrop.textContent = ui.cropMode ? 'Done cropping' : 'Adjust crop';
  }
  subscribe(render);
  render();
  return { render };
}
