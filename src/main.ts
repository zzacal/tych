// App shell: wires store, canvas, tray, layers, inspector, toolbar, dialogs, export and keyboard shortcuts.
import * as store from './store';
import { actions, getAsset, getItem, getProject, getUI, subscribe, undo, redo, canUndo, canRedo } from './store';
import * as api from './api';
import { createCanvas, type CanvasApi } from './canvas';
import type { RenderCtx } from './render';
import { createTray } from './tray';
import { createLayers } from './layers';
import { createInspector } from './inspector';
import { createToolbar, TEMPLATES } from './toolbar';
import { buildExportRequest, outputSize } from './exporter';
import { contentBounds, type Asset } from './model';
import {
  isTauri, pickImages, pickProjectOpen, pickProjectSave, pickExportPath, confirmDiscard, confirmAction,
  askSaveChanges, installCloseGuard, onFileDrop, onExportProgress, setWindowTitle,
} from './platform';
import { registerFiles } from './mock';

const $ = (id: string) => document.getElementById(id)!;
const stageEl = $('stage');
const statusText = $('status-text');
const statusMsg = $('status-msg');

// ---------- transient status message ----------
let msgTimer = 0;
function message(text: string, opts: { error?: boolean; sticky?: boolean } = {}) {
  clearTimeout(msgTimer);
  statusMsg.textContent = text;
  statusMsg.classList.toggle('error', !!opts.error);
  statusMsg.title = text;
  if (!opts.sticky && text) msgTimer = window.setTimeout(() => { statusMsg.textContent = ''; }, opts.error ? 10000 : 6000);
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- preview loading ----------
// Items appear instantly as grey placeholders; previews stream in through a small priority queue with bounded
// concurrency: tray thumbnails (256 px, tiny) first, then canvas previews (2048 px). Every canvas preview is
// decoded off the main thread (img.decode()) before it is swapped in, so the UI never blocks on a big decode.
const CONCURRENCY = Math.max(1, Math.min(6, navigator.hardwareConcurrency || 4));
const PRIO_THUMB = 0, PRIO_CANVAS = 1;
const jobQueues: (() => Promise<void>)[][] = [[], []];
let activeJobs = 0;
const cancelled = () => new DOMException('Preview no longer needed', 'AbortError');
const isCancel = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

function enqueue<T>(prio: number, run: () => Promise<T>, wanted: () => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    jobQueues[prio].push(async () => {
      if (!wanted()) { reject(cancelled()); return; }
      try { resolve(await run()); } catch (e) { reject(e); }
    });
    pumpJobs();
  });
}
function pumpJobs() {
  while (activeJobs < CONCURRENCY) {
    const job = jobQueues[PRIO_THUMB].shift() ?? jobQueues[PRIO_CANVAS].shift();
    if (!job) return;
    activeJobs++;
    void job().finally(() => { activeJobs--; pumpJobs(); });
  }
}

/** Tray thumbnail (256 px) → object URL, high priority. */
function loadThumb(path: string): Promise<string> {
  return enqueue(PRIO_THUMB, () => api.previewUrl(path, 256), () => getProject().assets.some(a => a.path === path && !a.missing));
}

interface Preview { img: HTMLImageElement; url?: string; path: string; ready: boolean }
const previews = new Map<string, Preview>();
let canvas: CanvasApi | null = null;

let refreshQueued = false;
function scheduleRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => { refreshQueued = false; canvas?.refresh(); updateChrome(); });
}

function requestImage(assetId: string) {
  if (previews.has(assetId)) return;
  const asset = getAsset(assetId);
  if (!asset || asset.missing) return;
  const entry: Preview = { img: new Image(), path: asset.path, ready: false };
  previews.set(assetId, entry);
  entry.img.decoding = 'async';
  const live = () => previews.get(assetId) === entry;
  enqueue(PRIO_CANVAS, async () => {
    const url = await api.previewUrl(asset.path, 2048);
    if (!live()) { URL.revokeObjectURL(url); return; }
    entry.url = url;
    entry.img.src = url;
    await entry.img.decode();
    if (!live()) return;
    entry.ready = true;
    scheduleRefresh();
  }, live).catch(e => {
    if (live()) previews.delete(assetId);
    if (!isCancel(e) && getAsset(assetId)) message(`Preview failed for ${asset.name}: ${errText(e)}`, { error: true });
  });
}
function getImage(assetId: string) {
  const e = previews.get(assetId);
  return e && e.ready ? e.img : undefined;
}
function previewStats() {
  let ready = 0, pending = 0;
  for (const e of previews.values()) { if (e.ready) ready++; else pending++; }
  return { ready, pending, active: activeJobs, queued: jobQueues[0].length + jobQueues[1].length };
}
function prunePreviews() {
  const assets = new Map(getProject().assets.map(a => [a.id, a]));
  for (const [id, e] of previews) {
    const a = assets.get(id);
    if (!a || a.path !== e.path || a.missing) {
      if (e.url) URL.revokeObjectURL(e.url);
      previews.delete(id);
    }
  }
}
const renderCtx: RenderCtx = { getImage, getAsset: (id: string) => getAsset(id) as Asset | undefined };

// ---------- import ----------
const viewCenter = () => canvas?.viewCenter();

/** Drop point in doc coords when over the canvas, else the view centre. */
function docPointFor(at: { x: number; y: number } | null): { x: number; y: number } | undefined {
  if (!at || !canvas) return viewCenter();
  const r = stageEl.getBoundingClientRect();
  if (at.x < r.left || at.x > r.right || at.y < r.top || at.y > r.bottom) return viewCenter();
  return canvas.clientToDoc(at.x, at.y);
}

async function importPaths(paths: string[], at?: { x: number; y: number }) {
  if (!paths.length) return;
  message(`Importing ${plural(paths.length, 'file')}…`, { sticky: true });
  try {
    const results = await api.importImages(paths);
    const ok = results.filter(r => r.asset).map(r => r.asset!);
    const bad = results.filter(r => !r.asset);
    if (ok.length) actions.addAssets(ok, at ?? viewCenter());
    if (bad.length) message(`${plural(bad.length, 'file')} skipped: ${bad.map(b => b.error ?? b.path).join('; ')}`, { error: true });
    else message(`Added ${plural(ok.length, 'photo')}`);
  } catch (e) {
    message(`Import failed: ${errText(e)}`, { error: true });
  }
}
async function addPhotos() {
  try { await importPaths(await pickImages(true)); } catch (e) { message(`Add photos failed: ${errText(e)}`, { error: true }); }
}

/** Pick one image file and probe it. */
async function pickOne(): Promise<Omit<Asset, 'id'> | null> {
  const paths = await pickImages(false);
  if (!paths.length) return null;
  const [r] = await api.importImages(paths.slice(0, 1));
  if (!r?.asset) throw new Error(r?.error ?? 'Not a readable image');
  return r.asset;
}

async function relink(assetId: string) {
  const a = getAsset(assetId);
  if (!a) return;
  try {
    const info = await pickOne();
    if (!info) return;
    actions.relinkAsset(assetId, info);
    message(`Relinked ${a.name} → ${info.name}`);
  } catch (e) { message(`Relink failed: ${errText(e)}`, { error: true }); }
}

async function removeAsset(assetId: string) {
  const a = getAsset(assetId);
  if (!a) return;
  const uses = getProject().items.filter(it => it.assetId === assetId).length;
  if (uses && !(await confirmAction(`${a.name} is used ${uses === 1 ? 'once' : `${uses} times`} in the collage. Remove it from the tray and the collage?`, 'Remove'))) return;
  actions.removeAsset(assetId);
  message(`Removed ${a.name}`);
}

async function replacePhoto(itemId: string) {
  try {
    const info = await pickOne();
    if (!info || !getItem(itemId)) return;
    // Bring the file into the tray without leaving an extra item on the canvas.
    let asset = getProject().assets.find(x => x.path === info.path);
    if (!asset) {
      const created = actions.addAssets([info]);
      asset = getProject().assets.find(x => x.path === info.path);
      const extra = created.filter(id => id !== itemId);
      if (extra.length) actions.remove(extra);
    }
    if (!asset) throw new Error('Could not add the photo');
    actions.replacePhoto(itemId, asset.id);
    actions.select([itemId]);
    message(`Replaced with ${asset.name}`);
  } catch (e) { message(`Replace failed: ${errText(e)}`, { error: true }); }
}

// ---------- project io ----------
async function save(saveAs = false): Promise<boolean> {
  try {
    let path = saveAs ? null : getUI().projectPath;
    if (!path) path = await pickProjectSave();
    if (!path) return false;
    await api.saveProject(path, getProject());
    actions.markSaved(path);
    message(`Saved ${path}`);
    return true;
  } catch (e) {
    message(`Save failed: ${errText(e)}`, { error: true });
    return false;
  }
}
async function openProject() {
  try {
    if (getUI().dirty && !(await confirmDiscard('The current collage has unsaved changes. Discard them and open another project?'))) return;
    const path = await pickProjectOpen();
    if (!path) return;
    const p = await api.loadProject(path);
    actions.loadProject(p, path);
    prunePreviews();
    const missing = getProject().assets.filter(a => a.missing).length;
    if (missing) message(`Opened ${path} — ${plural(missing, 'photo')} not found (red outline; click in the tray to relink)`, { error: true });
    else message(`Opened ${path}`);
    requestAnimationFrame(() => canvas?.fitView());
  } catch (e) {
    message(`Open failed: ${errText(e)}`, { error: true });
  }
}
async function newProject() {
  try {
    if (getUI().dirty && !(await confirmDiscard('The current collage has unsaved changes. Discard them and start a new project?'))) return;
    actions.newProject();
    prunePreviews();
    message('New project');
    canvas?.fitView();
  } catch (e) {
    message(`New project failed: ${errText(e)}`, { error: true });
  }
}

// ---------- export ----------
let exporting = false;
async function exportImage() {
  if (exporting) return;
  const p = getProject();
  if (!outputSize(p)) { message('Nothing to export — add photos, text or shapes first', { error: true }); return; }
  try {
    const outPath = await pickExportPath(p.export.format);
    if (!outPath) return;
    exporting = true; updateChrome();
    message('Exporting… preparing layers', { sticky: true });
    const { req, skippedMissing } = await buildExportRequest(getProject(), renderCtx, outPath,
      (d, t) => message(`Exporting… preparing text and shapes ${d}/${t}`, { sticky: true }));
    if (!req.layers.length) { message('Nothing to export — every photo is missing', { error: true }); return; }
    message(`Exporting… 0/${req.layers.length}`, { sticky: true });
    const r = await api.exportCollage(req);
    const skip = skippedMissing ? ` (${plural(skippedMissing, 'missing photo')} left out)` : '';
    message(`Exported ${r.width}×${r.height} px → ${r.path}${skip}`, { error: skippedMissing > 0 });
  } catch (e) {
    message(`Export failed: ${errText(e)}`, { error: true });
  } finally {
    exporting = false; updateChrome();
  }
}
onExportProgress((done, total) => { if (exporting) message(`Exporting… ${done}/${total}`, { sticky: true }); });

// ---------- arrange ----------
function arrangeNow() {
  const sel = getUI().selection.filter(id => getItem(id)?.kind === 'photo');
  actions.arrange(sel.length >= 2 ? sel : null);
}
function arrangeLabel() {
  const n = getUI().selection.filter(id => getItem(id)?.kind === 'photo').length;
  const t = TEMPLATES.find(x => x[0] === getProject().arrange.template)?.[1] ?? '';
  return n >= 2 ? `Arrange ${n} selected photos: ${t}` : `Arrange all photos: ${t}`;
}

// ---------- frame ----------
/** Toolbar "Frame": stop editing, or start editing (adding a frame around the content first if there is none). */
function toggleFrame() {
  if (getUI().editingFrame) { actions.setEditingFrame(false); return; }
  if (!getProject().canvas.frame) {
    if (contentBounds(getProject().items)) actions.frameToContent();
    else actions.setFrameAspect(4 / 3);
  }
  actions.setEditingFrame(true);
}

// ---------- chrome ----------
const toolbar = createToolbar($('toolbar'), {
  newProject: () => void newProject(),
  addPhotos: () => void addPhotos(),
  addText: () => { actions.addText(viewCenter()); },
  addRect: () => { actions.addShape('rect', viewCenter()); },
  addEllipse: () => { actions.addShape('ellipse', viewCenter()); },
  toggleFrame,
  open: () => void openProject(),
  save: () => void save(false),
  exportImage: () => void exportImage(),
  undo, redo,
  arrange: arrangeNow,
  setTemplate: t => actions.setArrange({ template: t }),
  fitView: () => canvas?.fitView(),
  zoom100: () => canvas?.zoomTo100(),
  zoomOut: () => canvas?.zoomBy(1 / 1.25),
  zoomIn: () => canvas?.zoomBy(1.25),
});

const baseName = (path: string) => (path.split(/[\\/]/).pop() || path).replace(/\.tych\.json$|\.json$/i, '');

function statusLine() {
  const p = getProject(), ui = getUI();
  const o = outputSize(p);
  const f = p.canvas.frame;
  const parts = [
    plural(p.items.length, 'item'),
    f ? `frame ${Math.round(f.w)}×${Math.round(f.h)}`
      : o ? `no frame (export ${Math.round(o.region.w)}×${Math.round(o.region.h)})` : 'no frame',
  ];
  if (o) parts.push(`output ${o.w}×${o.h} px`);
  const ps = previewStats();
  if (ps.pending) parts.push(`loading previews ${ps.ready}/${ps.ready + ps.pending}`);
  if (ui.selection.length) parts.push(`${ui.selection.length} selected`);
  const missing = p.assets.filter(a => a.missing).length;
  if (missing) parts.push(`${missing} missing`);
  parts.push(ui.dirty ? 'Unsaved' : ui.projectPath ? 'Saved' : 'Not saved yet');
  return parts.join(' · ');
}

function updateChrome() {
  const ui = getUI(), p = getProject();
  statusText.textContent = statusLine();
  toolbar.update({
    canUndo: canUndo(), canRedo: canRedo(), hasItems: p.items.length > 0,
    hasPhotos: p.items.some(it => it.kind === 'photo'), exporting,
    template: p.arrange.template, arrangeLabel: arrangeLabel(),
    hasFrame: !!p.canvas.frame, editingFrame: ui.editingFrame, canExport: !!outputSize(p),
  });
  const name = ui.projectPath ? baseName(ui.projectPath) : 'Untitled';
  setWindowTitle(`${name}${ui.dirty ? ' •' : ''} — tych`);
}

createTray($('tray'), { stage: stageEl, canvas: () => canvas, relink: id => void relink(id), remove: id => void removeAsset(id), loadThumb });
createLayers($('layers'));
createInspector($('inspector'), { arrange: arrangeNow, replacePhoto: id => void replacePhoto(id) });
canvas = createCanvas(stageEl, { ...renderCtx, requestImage });

let lastItemCount = 0;
subscribe(() => {
  prunePreviews();
  updateChrome();
  const ui = getUI();
  if (ui.message) { message(ui.message); actions.clearMessage(); }
  const n = getProject().items.length;
  if (lastItemCount === 0 && n > 0) requestAnimationFrame(() => canvas?.fitView());
  lastItemCount = n;
});
updateChrome();

onFileDrop((paths, at) => void importPaths(paths, docPointFor(at)));

// ---------- close guard ----------
installCloseGuard(() => getUI().dirty, async () => {
  const r = await askSaveChanges();
  if (r === 'cancel') return false;
  if (r === 'discard') return true;
  return save(false);
});

// ---------- keyboard ----------
function isTyping(t: EventTarget | null) {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'color', 'range', 'file'].includes(type);
}

function nudge(dx: number, dy: number) {
  const ids = getUI().selection.filter(id => { const it = getItem(id); return it && !it.locked; });
  if (!ids.length) return;
  actions.setFrames(ids.map(id => { const f = getItem(id)!.frame; return { id, frame: { x: f.x + dx, y: f.y + dy } }; }), 'nudge:' + ids.join(','));
}

window.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  const typing = isTyping(e.target);
  const sel = getUI().selection;
  if (mod && !e.altKey) {
    let handled = true;
    if (k === 'n' && !e.shiftKey) void newProject();
    else if (k === 'i') void addPhotos();
    else if (k === 'o') void openProject();
    else if (k === 's') void save(e.shiftKey);
    else if (k === 'e') void exportImage();
    else if (typing) handled = false;                        // leave text-editing undo / copy / select-all to the field
    else if (k === 'z' && e.shiftKey) redo();
    else if (k === 'z') undo();
    else if (k === 'y') redo();
    else if (k === 'a') actions.selectAll();
    else if (k === 'c') { if (sel.length) actions.copy(sel.slice()); }
    else if (k === 'v') actions.paste();
    else if (k === 'd') { if (sel.length) actions.duplicate(sel.slice()); }
    else if (k === 'g') arrangeNow();
    else if (k === '0') canvas?.fitView();
    else if (k === '1') canvas?.zoomTo100();
    else if (k === '=' || k === '+') canvas?.zoomBy(1.25);
    else if (k === '-') canvas?.zoomBy(1 / 1.25);
    else if (e.code === 'BracketRight') { if (sel.length) actions.reorder(sel.slice(), e.shiftKey ? 'front' : 'forward'); }
    else if (e.code === 'BracketLeft') { if (sel.length) actions.reorder(sel.slice(), e.shiftKey ? 'back' : 'backward'); }
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }
  if (typing) return;
  const ui = getUI();
  if (e.key === 'Escape') {
    if (ui.editingText) actions.setEditingText(null);
    else if (ui.cropItem) actions.setCropItem(null);
    else if (ui.editingFrame) actions.setEditingFrame(false);
    else if (ui.selection.length) actions.select([]);
    return;
  }
  if (e.altKey) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) {
    e.preventDefault();
    actions.remove(sel.slice());
    return;
  }
  const step = e.shiftKey ? 50 : 10;
  const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (arrows[e.key] && sel.length) { e.preventDefault(); nudge(...arrows[e.key]); return; }
  if (k === 't' && !e.shiftKey) { e.preventDefault(); actions.addText(viewCenter()); return; }
  if (e.key === '+' || e.key === '=') canvas?.zoomBy(1.25);
  else if (e.key === '-') canvas?.zoomBy(1 / 1.25);
});

// ---------- test hooks ----------
declare global {
  interface Window {
    __tych?: {
      store: typeof store; actions: typeof actions; addFiles(files: File[]): Promise<void>;
      previewStats: typeof previewStats; readonly canvas: CanvasApi | null; renderCtx: RenderCtx; buildExportRequest: typeof buildExportRequest;
    };
  }
}
if (!isTauri) {
  window.__tych = {
    store, actions, addFiles: (files: File[]) => importPaths(registerFiles(files)), previewStats, renderCtx, buildExportRequest,
    get canvas() { return canvas; },
  };
} else if (import.meta.env.DEV) {
  // Dev-only hook for automated testing inside the real Tauri webview (stripped from release builds).
  (window as unknown as { __tychDev: unknown }).__tychDev = { store, actions, importPaths, api, renderCtx, buildExportRequest, get canvas() { return canvas; } };
}
