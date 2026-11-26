// App shell: wires store, canvas, tray, inspector, toolbar, dialogs and keyboard shortcuts.
import * as store from './store';
import { actions, getLayout, getProject, getUI, subscribe, undo, redo, canUndo, canRedo } from './store';
import * as api from './api';
import type { ExportCell } from './api';
import { createCanvas } from './canvas';
import type { CanvasApi } from './canvas';
import { createTray } from './tray';
import { createInspector, outputSize } from './inspector';
import { createToolbar } from './toolbar';
import {
  isTauri, pickImages, pickProjectOpen, pickProjectSave, pickExportPath, confirmDiscard,
  onFileDrop, onExportProgress, setWindowTitle,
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

// ---------- preview cache (≤2048 px, one per asset) ----------
const previews = new Map<string, { img: HTMLImageElement; url?: string; path: string; ready: boolean }>();
let canvas: CanvasApi | null = null;

function requestImage(assetId: string) {
  if (previews.has(assetId)) return;
  const asset = getProject().assets.find(a => a.id === assetId);
  if (!asset || asset.missing) return;
  const entry = { img: new Image(), path: asset.path, ready: false } as { img: HTMLImageElement; url?: string; path: string; ready: boolean };
  previews.set(assetId, entry);
  entry.img.decoding = 'async';
  entry.img.onload = () => { entry.ready = true; canvas?.refresh(); };
  entry.img.onerror = () => { previews.delete(assetId); };
  api.previewUrl(asset.path, 2048).then(url => {
    if (previews.get(assetId) !== entry) { URL.revokeObjectURL(url); return; }
    entry.url = url;
    entry.img.src = url;
  }).catch(e => {
    previews.delete(assetId);
    message(`Preview failed for ${asset.name}: ${errText(e)}`, { error: true });
  });
}
function getImage(assetId: string) {
  const e = previews.get(assetId);
  return e && e.ready ? e.img : undefined;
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

// ---------- import ----------
async function importPaths(paths: string[]) {
  if (!paths.length) return;
  message(`Importing ${paths.length} file${paths.length === 1 ? '' : 's'}…`, { sticky: true });
  try {
    const results = await api.importImages(paths);
    const ok = results.filter(r => r.asset).map(r => r.asset!);
    const bad = results.filter(r => !r.asset);
    if (ok.length) actions.addAssets(ok);
    if (bad.length) {
      message(`${bad.length} file${bad.length === 1 ? '' : 's'} skipped: ${bad.map(b => b.error ?? b.path).join('; ')}`, { error: true });
    } else message(`Added ${ok.length} photo${ok.length === 1 ? '' : 's'}`);
  } catch (e) {
    message(`Import failed: ${errText(e)}`, { error: true });
  }
}
async function addPhotos() {
  try { await importPaths(await pickImages()); } catch (e) { message(`Add photos failed: ${errText(e)}`, { error: true }); }
}

// ---------- project io ----------
async function save(saveAs = false) {
  try {
    let path = saveAs ? null : getUI().projectPath;
    if (!path) path = await pickProjectSave();
    if (!path) return;
    await api.saveProject(path, getProject());
    actions.markSaved(path);
    message(`Saved ${path}`);
  } catch (e) {
    message(`Save failed: ${errText(e)}`, { error: true });
  }
}
async function openProject() {
  try {
    if (getUI().dirty && !(await confirmDiscard('The current collage has unsaved changes. Discard them and open another project?'))) return;
    const path = await pickProjectOpen();
    if (!path) return;
    const p = await api.loadProject(path);
    actions.loadProject(p, path);
    const missing = p.assets.filter(a => a.missing).length;
    if (missing) message(`Opened ${path} — ${missing} photo${missing === 1 ? '' : 's'} not found (red outline)`, { error: true });
    else message(`Opened ${path}`);
    canvas?.fitView();
  } catch (e) {
    message(`Open failed: ${errText(e)}`, { error: true });
  }
}

async function newProject() {
  try {
    if (getUI().dirty && !(await confirmDiscard('The current collage has unsaved changes. Discard them and start a new project?'))) return;
    actions.newProject();   // emits -> subscriber prunes previews of the now-gone assets
    prunePreviews();        // (explicit, in case nothing was subscribed yet)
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
  const p = getProject(), L = getLayout();
  const byId = new Map(p.assets.map(a => [a.id, a]));
  const cells: ExportCell[] = [];
  for (const c of L.cells) {
    if (c.itemIndex < 0) continue;
    const it = p.items[c.itemIndex];
    const a = it && byId.get(it.assetId);
    if (!a || a.missing) continue;
    cells.push({ x: c.x, y: c.y, w: c.w, h: c.h, path: a.path, crop: { ...it.crop } });
  }
  if (!cells.length) { message('Nothing to export — add some photos first', { error: true }); return; }
  try {
    const outPath = await pickExportPath(p.export.format);
    if (!outPath) return;
    exporting = true; updateChrome();
    message(`Exporting… 0/${cells.length}`, { sticky: true });
    const r = await api.exportCollage({
      docWidth: L.width, docHeight: L.height, background: p.arrange.background,
      longEdge: p.export.longEdge, format: p.export.format, quality: p.export.quality,
      outPath, cells,
    });
    message(`Exported ${r.width}×${r.height} px → ${r.path}`);
  } catch (e) {
    message(`Export failed: ${errText(e)}`, { error: true });
  } finally {
    exporting = false; updateChrome();
  }
}
onExportProgress((done, total) => { if (exporting) message(`Exporting… ${done}/${total}`, { sticky: true }); });

// ---------- chrome ----------
const toolbar = createToolbar($('toolbar'), {
  newProject: () => void newProject(),
  addPhotos: () => void addPhotos(),
  shuffle: () => actions.shuffle(),
  open: () => void openProject(),
  save: () => void save(false),
  exportImage: () => void exportImage(),
  undo, redo,
  fitView: () => canvas?.fitView(),
  zoomOut: () => canvas?.zoomBy(1 / 1.25),
  zoomIn: () => canvas?.zoomBy(1.25),
});

const baseName = (path: string) => (path.split(/[\\/]/).pop() || path).replace(/\.tych\.json$|\.json$/i, '');

function statusLine() {
  const p = getProject(), ui = getUI(), L = getLayout();
  const shown = L.cells.filter(c => c.itemIndex >= 0).length;
  const o = outputSize(p.export.longEdge);
  const parts = [
    `${shown} of ${p.assets.length} photos in collage`,
    `shape ${(L.width / (L.height || 1)).toFixed(2)}:1${p.frame.shape === 'free' ? ' (free)' : ''}`,
    `output ${o.w}×${o.h} px`,
  ];
  if (L.overflow > 0) parts.push(L.overflow === 1 ? `1 photo doesn't fit this grid` : `${L.overflow} photos don't fit this grid`);
  const missing = p.assets.filter(a => a.missing).length;
  if (missing) parts.push(`${missing} missing`);
  parts.push(ui.dirty ? 'Unsaved' : ui.projectPath ? 'Saved' : 'Not saved yet');
  return parts.join(' · ');
}

function updateChrome() {
  const ui = getUI();
  statusText.textContent = statusLine();
  toolbar.update({ canUndo: canUndo(), canRedo: canRedo(), hasItems: getProject().items.length > 0, exporting });
  const name = ui.projectPath ? baseName(ui.projectPath) : 'Untitled';
  setWindowTitle(`${name}${ui.dirty ? ' •' : ''} — tych`);
}

createInspector($('inspector'));
createTray($('tray'), { stage: stageEl, canvas: () => canvas });
canvas = createCanvas(stageEl, { getImage, requestImage });

let lastAssetCount = 0;
subscribe(() => {
  prunePreviews();
  updateChrome();
  const n = getProject().assets.length;
  if (lastAssetCount === 0 && n > 0) requestAnimationFrame(() => canvas?.fitView());
  lastAssetCount = n;
});
updateChrome();

onFileDrop(paths => void importPaths(paths));

window.addEventListener('beforeunload', e => {
  if (!isTauri && getUI().dirty) { e.preventDefault(); }
});

// ---------- keyboard ----------
function isTyping(t: EventTarget | null) {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'color', 'range', 'file'].includes(type);
}

window.addEventListener('keydown', e => {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  const typing = isTyping(e.target);
  if (mod && !e.altKey) {
    let handled = true;
    if (k === 'n' && !e.shiftKey) void newProject();
    else if (k === 'i') void addPhotos();
    else if (k === 'o') void openProject();
    else if (k === 's') void save(e.shiftKey);
    else if (k === 'e') void exportImage();
    else if (typing) handled = false;                        // leave text-editing undo etc. to the input
    else if (k === 'z' && e.shiftKey) redo();
    else if (k === 'z') undo();
    else if (k === 'y') redo();
    else if (k === 'r') actions.shuffle();
    else if (k === '0') canvas?.fitView();
    else if (k === '=' || k === '+') canvas?.zoomBy(1.25);
    else if (k === '-') canvas?.zoomBy(1 / 1.25);
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }
  if (typing) return;
  const ui = getUI(), n = getProject().items.length;
  if (e.key === 'Escape') {
    if (ui.cropMode) actions.setCropMode(false);
    else if (ui.selected >= 0) actions.select(-1);
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && ui.selected >= 0) {
    e.preventDefault();
    actions.removeItem(ui.selected);
    return;
  }
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && ui.selected >= 0) {
    e.preventDefault();
    const j = ui.selected + (e.key === 'ArrowLeft' ? -1 : 1);
    if (j >= 0 && j < n) actions.swap(ui.selected, j);
    return;
  }
  const onPage = e.target === document.body || e.target === document.documentElement || stageEl.contains(e.target as Node);
  if (e.key === 'Tab' && onPage && n > 0 && !e.altKey) {
    e.preventDefault();
    const s = ui.selected;
    actions.select(e.shiftKey ? (s <= 0 ? n - 1 : s - 1) : (s + 1) % n);
    return;
  }
  if (!e.altKey && (e.key === '+' || e.key === '=')) canvas?.zoomBy(1.25);
  else if (!e.altKey && e.key === '-') canvas?.zoomBy(1 / 1.25);
});

// ---------- browser-mode test hook ----------
declare global {
  interface Window { __tych?: { store: typeof store; actions: typeof actions; addFiles(files: File[]): Promise<void> } }
}
if (!isTauri) {
  window.__tych = { store, actions, addFiles: (files: File[]) => importPaths(registerFiles(files)) };
} else if (import.meta.env.DEV) {
  // Dev-only hook for automated testing inside the real Tauri webview (stripped from release builds).
  (window as unknown as { __tychDev: unknown }).__tychDev = { store, actions, importPaths, api };
}
