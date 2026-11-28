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
import * as menu from './menu';
import { toggleHelp } from './help';
import { createSplitter } from './splitter';
import type { MenuEntry } from './ctxmenu';
import {
  buildExportRequest, buildSheetRequest, loadExportDefaults, outputSize, setSizeSpec, sheetFileName, sheetOutputSize,
  type ExportScope,
} from './exporter';
import { getStationery } from './stationery';
import { contentBounds, exportRegion, type Asset, type Project } from './model';
import {
  isTauri, exportExt, pickImages, pickProjectOpen, pickProjectSave, pickExportPath, confirmDiscard, confirmAction,
  askSaveChanges, installCloseGuard, onFileDrop, onExportProgress, requestWindowClose, setWindowTitle,
} from './platform';
import * as mockModule from './mock';
import { setText } from './dom';
import { markMissingAssets, registerFiles } from './mock';

const $ = (id: string) => document.getElementById(id)!;
const stageEl = $('stage');
const statusText = $('status-text');
const statusMsg = $('status-msg');

// ---------- feedback (v11) ----------
// Results and progress text go to the status bar (a polite live region) and fade after a few seconds. Anything
// that went wrong becomes a toast over the canvas edge that stays until it is dismissed, so it cannot be missed
// by looking away for ten seconds. At most MAX_TOASTS are kept; a repeated error is shown once.
const toastsEl = $('toasts');
const MAX_TOASTS = 3;
function toast(text: string) {
  for (const t of [...toastsEl.children]) if ((t as HTMLElement).dataset.text === text) t.remove();
  while (toastsEl.children.length >= MAX_TOASTS) toastsEl.firstElementChild!.remove();
  const t = document.createElement('div');
  t.className = 'toast';
  t.dataset.text = text;
  const span = document.createElement('span');
  span.textContent = text;
  const x = document.createElement('button');
  x.type = 'button';
  x.textContent = 'Dismiss';
  x.addEventListener('click', () => t.remove());
  t.append(span, x);
  toastsEl.appendChild(t);
}
let msgTimer = 0;
function message(text: string, opts: { error?: boolean; sticky?: boolean } = {}) {
  clearTimeout(msgTimer);
  if (opts.error) { statusMsg.textContent = ''; statusMsg.title = ''; if (text) toast(text); return; }
  statusMsg.textContent = text;
  statusMsg.title = text;
  if (!opts.sticky && text) msgTimer = window.setTimeout(() => { statusMsg.textContent = ''; }, 6000);
}

// Export progress: a bar and the Cancel button in the status bar, shown only while an export / copy runs. Cancel
// is NOT where Export is, so a second click on Export can never cancel the run it just started.
const busyEl = $('status-busy');
const progressEl = $('status-progress') as HTMLProgressElement;
const cancelBtn = $('status-cancel') as HTMLButtonElement;
/** done/total, or no arguments for "working, amount unknown". */
function setProgress(done?: number, total?: number) {
  if (done === undefined || !total) { progressEl.removeAttribute('value'); return; }
  progressEl.max = total;
  progressEl.value = Math.min(done, total);
}
const MOD_LABEL = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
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
  if (uses && !(await confirmAction(`${a.name} is used ${uses === 1 ? 'once' : `${uses} times`} in the collage. Remove it from the Photos panel and the collage?`, 'Remove'))) return;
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

// ---------- recent projects ----------
const RECENT_KEY = 'tych:recent';
const RECENT_MAX = 8;
function getRecent(): string[] {
  try { const r = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]'); return Array.isArray(r) ? r.filter(x => typeof x === 'string') : []; }
  catch { return []; }
}
function setRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* storage full / disabled */ }
  void menu.updateRecentMenu(list);
}
function addRecent(path: string) { setRecent([path, ...getRecent().filter(p => p !== path)].slice(0, RECENT_MAX)); }
function removeRecent(path: string) { setRecent(getRecent().filter(p => p !== path)); }
function clearRecent() { setRecent([]); }

// ---------- export defaults ----------
/** Apply the remembered export defaults (startup / New project only — never when opening or recovering). */
function applyExportDefaults() {
  const d = loadExportDefaults();
  // v12: the export size is always a scale. Defaults remembered by an older version (a pixel or inch size, and
  // the quality that went with it) are dropped in favour of scale 1 / the project default quality.
  if (d && SCALE_SPEC.test(d.sizeSpec)) { actions.setExport({ format: d.format, quality: d.quality, longEdge: d.longEdge }); setSizeSpec(d.sizeSpec); }
  else setSizeSpec('1x');
}
const SCALE_SPEC = /^\d*\.?\d+x$/;
/** A project file stores a long edge in px, not a scale: recover the scale it amounts to for this project. */
function scaleSpecFor(p: Readonly<Project>): string {
  const r = p.sheets.length && !p.canvas.frame ? p.sheets[0] : exportRegion(p as Project);
  if (!r) return '1x';
  const k = p.export.longEdge / Math.max(r.w, r.h, 1);
  return `${Math.min(8, Math.max(0.05, Math.round(k * 100) / 100))}x`;
}
/** Before saving: store the long edge the current scale gives, so the scale survives a later resize of the sheet. */
function syncLongEdge() {
  const p = getProject();
  const o = p.sheets.length && !p.canvas.frame ? sheetOutputSize(p, p.sheets[0]) : outputSize(p);
  const long = o ? Math.max(o.w, o.h) : 0;
  if (long && long !== p.export.longEdge) actions.setExport({ longEdge: long });
}

// ---------- project io ----------
async function save(saveAs = false): Promise<boolean> {
  try {
    let path = saveAs ? null : getUI().projectPath;
    if (!path) path = await pickProjectSave();
    if (!path) return false;
    syncLongEdge();
    await api.saveProject(path, getProject());
    actions.markSaved(path);
    afterSaveOrDiscard();
    addRecent(path);
    message(`Saved ${path}`);
    return true;
  } catch (e) {
    message(`Save failed: ${errText(e)}`, { error: true });
    return false;
  }
}
/** Shared by Open…, Open Recent and the launch-file path at startup. */
async function loadProjectFile(path: string, opts: { discardPrompt: boolean }): Promise<void> {
  try {
    if (opts.discardPrompt && isDirty() && !(await confirmDiscard('The current collage has unsaved changes. Discard them and open another project?'))) return;
    const p = await api.loadProject(path);
    actions.loadProject(p, path);
    setSizeSpec(scaleSpecFor(getProject()));
    afterSaveOrDiscard();
    prunePreviews();
    addRecent(path);
    const missing = getProject().assets.filter(a => a.missing).length;
    if (missing) message(`Opened ${path} — ${plural(missing, 'photo')} not found (red outline; click in the Photos panel to relink)`, { error: true });
    else message(`Opened ${path}`);
    requestAnimationFrame(() => canvas?.fitView());
  } catch (e) {
    const msg = errText(e);
    if (/not found|no such file|cannot find|os error 2\b/i.test(msg)) removeRecent(path);
    message(`Open failed: ${msg}`, { error: true });
  }
}
async function openProject() {
  if (isDirty() && !(await confirmDiscard('The current collage has unsaved changes. Discard them and open another project?'))) return;
  const path = await pickProjectOpen();
  if (!path) return;
  await loadProjectFile(path, { discardPrompt: false }); // already confirmed above
}
function openRecentProject(path: string) { void loadProjectFile(path, { discardPrompt: true }); }
async function newProject() {
  try {
    if (isDirty() && !(await confirmDiscard('The current collage has unsaved changes. Discard them and start a new project?'))) return;
    actions.newProject();
    applyExportDefaults();
    afterSaveOrDiscard();
    prunePreviews();
    message('New project');
    canvas?.fitView();
  } catch (e) {
    message(`New project failed: ${errText(e)}`, { error: true });
  }
}

// ---------- export ----------
let exporting = false;
const isCancelMsg = (msg: string) => /Export cancelled/i.test(msg);
function cancelExport() {
  if (!exporting) return;
  cancelBtn.disabled = true;                 // one request is enough; re-enabled when the next export starts
  message('Cancelling…', { sticky: true });
  void api.cancelExport().catch(() => {});
}
cancelBtn.title = 'Cancel the export in progress';
cancelBtn.addEventListener('click', cancelExport);
/** Enter / leave the exporting state: toolbar, progress bar and Cancel follow. */
function setExporting(on: boolean) {
  exporting = on;
  busyEl.hidden = !on;
  cancelBtn.disabled = false;
  setProgress();
  updateChrome();
}
const selectionScope = (): ExportScope | undefined => {
  const ids = getUI().selection.filter(id => { const it = getItem(id); return it && !it.hidden; });
  return ids.length ? { ids } : undefined;
};

/** Export the frame / everything, or (scope) only the given items cropped to their bounds. */
async function exportImage(scope?: ExportScope) {
  if (exporting) return;
  const p = getProject();
  if (!outputSize(p, scope)) {
    message(scope ? 'Select something visible to export' : 'Nothing to export — add photos or text first', { error: true });
    return;
  }
  try {
    const outPath = await pickExportPath(p.export.format);
    if (!outPath) return;
    setExporting(true);
    message('Exporting… preparing layers', { sticky: true });
    const { req, skippedMissing } = await buildExportRequest(getProject(), renderCtx, outPath,
      (d, t) => message(`Exporting… preparing text ${d}/${t}`, { sticky: true }), { scope });
    if (!req.layers.length) { message('Nothing to export — every photo is missing', { error: true }); return; }
    message(`Exporting… 0/${req.layers.length}`, { sticky: true });
    const r = await api.exportCollage(req);
    const skip = skippedMissing ? ` (${plural(skippedMissing, 'missing photo')} left out)` : '';
    message(`Exported ${scope ? 'selection ' : ''}${r.width}×${r.height} px → ${r.path}${skip}`, { error: skippedMissing > 0 });
  } catch (e) {
    const msg = errText(e);
    if (isCancelMsg(msg)) message('Export cancelled');
    else message(`Export failed: ${msg}`, { error: true });
  } finally {
    setExporting(false);
  }
}
const exportSelection = () => {
  const scope = selectionScope();
  if (!scope) { message('Select the items to export first', { error: true }); return; }
  void exportImage(scope);
};

/**
 * Stationery: one file per sheet (v8). The user picks one path, e.g. `…/calendar-2026.jpg`; the sheets are written
 * next to it as `calendar-2026-01.jpg`, `-02`, … in sheet order. Each sheet is rendered on its own (region = the
 * sheet rect, items clipped to it) and the size spec applies PER SHEET, so every file comes out the same size.
 * Cancelling stops the whole run, leaving the files already written.
 */
async function exportSheets() {
  if (exporting) return;
  const p = getProject();
  if (!p.sheets.length) { message('No sheets to export — create one in the Stationery section', { error: true }); return; }
  const def = p.stationery ? getStationery(p.stationery.kind) : undefined;
  const base = def && p.stationery ? def.exportBaseName(def.normalize(p.stationery.options)) : 'sheet';
  const ext = exportExt(p.export.format);
  const chosen = await pickExportPath(p.export.format, `${base}.${ext}`);
  if (!chosen) return;
  const cut = Math.max(chosen.lastIndexOf('/'), chosen.lastIndexOf('\\'));
  const dot = chosen.lastIndexOf('.');
  const stem = dot > cut ? chosen.slice(0, dot) : chosen;
  const total = p.sheets.length;
  setExporting(true);
  sheetRun = true;
  let done = 0, skipped = 0, cancelled = false, failed = '';
  try {
    for (let i = 0; i < total; i++) {
      const sheet = getProject().sheets[i];
      if (!sheet) break;
      const outPath = sheetFileName(stem, i, total, ext);
      message(`Exporting sheet ${i + 1}/${total} (${sheet.label})…`, { sticky: true });
      setProgress(i, total);
      try {
        const { req, skippedMissing } = await buildSheetRequest(getProject(), renderCtx, sheet, outPath);
        skipped += skippedMissing;
        await api.exportCollage(req);
        done++;
      } catch (e) {
        const msg = errText(e);
        if (isCancelMsg(msg)) { cancelled = true; break; }
        failed = `${sheet.label}: ${msg}`;
        break;
      }
    }
  } finally {
    sheetRun = false;
    setExporting(false);
  }
  const skip = skipped ? ` (${plural(skipped, 'missing photo')} left out)` : '';
  if (cancelled) message(`Export cancelled — ${plural(done, 'sheet')} written${skip}`);
  else if (failed) message(`Sheet export failed after ${plural(done, 'sheet')} — ${failed}`, { error: true });
  else message(`Exported ${plural(done, 'sheet')} → ${stem}-01.${ext} …${skip}`, { error: skipped > 0 });
}

/** Copy the export (or the selection) to the clipboard as PNG. v12: no longer in the UI; kept for the dev / test hook. */
async function copyPng(scope = selectionScope()) {
  if (exporting) return;
  if (!outputSize(getProject(), scope)) { message('Nothing to copy', { error: true }); return; }
  setExporting(true);
  try {
    message('Copying…', { sticky: true });
    const { req, skippedMissing } = await buildExportRequest(getProject(), renderCtx, '', undefined, { scope, toClipboard: true });
    if (!req.layers.length) { message('Nothing to copy — every photo is missing', { error: true }); return; }
    const r = await api.copyImage(req);
    const skip = skippedMissing ? ` (${plural(skippedMissing, 'missing photo')} left out)` : '';
    message(`Copied ${scope ? 'selection ' : ''}${r.width}×${r.height} px PNG to the clipboard${skip}`, { error: skippedMissing > 0 });
  } catch (e) {
    const msg = errText(e);
    if (isCancelMsg(msg)) message('Export cancelled');
    else message(`Copy failed: ${msg}`, { error: true });
  } finally {
    setExporting(false);
  }
}
let sheetRun = false;      // sheet exports report per sheet (above); the per-layer ticks would make the bar jump back
onExportProgress((done, total) => {
  if (!exporting || sheetRun) return;
  message(`Exporting… ${done}/${total}`, { sticky: true });
  setProgress(done, total);
});
/** What the toolbar Export button and Ctrl+E do: a calendar without a sheet of the user's own exports its sheets. */
const sheetsArePrimary = () => { const p = getProject(); return p.sheets.length > 0 && !p.canvas.frame; };
function exportPrimary() { if (sheetsArePrimary()) void exportSheets(); else void exportImage(); }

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
  toggleFrame,
  open: () => void openProject(),
  save: () => void save(false),
  exportImage: exportPrimary,
  help: toggleHelp,
  undo, redo,
  arrange: arrangeNow,
  setTemplate: t => actions.setArrange({ template: t }),
  fitView: () => canvas?.fitView(),
  zoom100: () => canvas?.zoomTo100(),
  zoomOut: () => canvas?.zoomBy(1 / 1.25),
  zoomIn: () => canvas?.zoomBy(1.25),
});

// ---------- crash recovery ----------
// Every 5 s while there are unsaved changes, the project is mirrored to api.autosave (Rust when available,
// else localStorage). On startup an autosave newer than the last save is offered for recovery.
const LAST_SAVE_KEY = 'tych:lastSave';
const AUTOSAVE_MS = 5000;
let recoveredUnsaved = false;          // recovered work counts as unsaved until saved / discarded
let revision = 0, autosavedRevision = 0;
function isDirty() { return getUI().dirty || recoveredUnsaved; }

function afterSaveOrDiscard() {
  recoveredUnsaved = false;
  autosavedRevision = revision;
  hideRecoverBar();
  try { localStorage.setItem(LAST_SAVE_KEY, String(Date.now())); } catch { /* storage full / disabled */ }
  void api.clearAutosave().catch(() => {});
}
async function autosaveTick() {
  if (!isDirty() || revision === autosavedRevision || recoverBar) return;
  const rev = revision;
  try {
    await api.autosave({ savedAt: Date.now(), projectPath: getUI().projectPath, project: structuredClone(getProject()) as Project });
    autosavedRevision = rev;
  } catch (e) { message(`Autosave failed: ${errText(e)}`, { error: true }); }
}
let recoverBar: HTMLElement | null = null;
function hideRecoverBar() { recoverBar?.remove(); recoverBar = null; }
async function offerRecovery() {
  let data: api.AutosaveData | null = null;
  try { data = await api.loadAutosave(); } catch { return; }
  if (!data?.project) return;
  const lastSave = Number(localStorage.getItem(LAST_SAVE_KEY) ?? 0);
  if (!(data.savedAt > lastSave)) return;
  const when = new Date(data.savedAt).toLocaleString();
  const bar = document.createElement('div');
  bar.className = 'recover-bar';
  bar.setAttribute('role', 'alert');
  const text = document.createElement('span');
  const n = data.project.items?.length ?? 0;
  text.textContent = `Recover unsaved work? ${plural(n, 'item')}${data.projectPath ? ` in ${baseName(data.projectPath)}` : ''}, autosaved ${when}.`;
  const yes = document.createElement('button');
  yes.type = 'button'; yes.textContent = 'Recover';
  const no = document.createElement('button');
  no.type = 'button'; no.textContent = 'Discard';
  const d = data;
  yes.addEventListener('click', () => {
    const p = structuredClone(d.project);
    if (!isTauri) markMissingAssets(p);
    actions.loadProject(p, d.projectPath ?? '');
    setSizeSpec(scaleSpecFor(getProject()));
    prunePreviews();
    hideRecoverBar();
    recoveredUnsaved = true;
    revision++;
    updateChrome();
    const missing = getProject().assets.filter(a => a.missing).length;
    message(missing ? `Recovered — ${plural(missing, 'photo')} need relinking (click them in the tray)` : 'Recovered unsaved work', { error: missing > 0 });
    requestAnimationFrame(() => canvas?.fitView());
  });
  no.addEventListener('click', () => { hideRecoverBar(); void api.clearAutosave().catch(() => {}); });
  bar.append(text, yes, no);
  recoverBar = bar;
  stageEl.appendChild(bar);
}

const baseName = (path: string) => (path.split(/[\\/]/).pop() || path).replace(/\.tych\.json$|\.tych$|\.json$/i, '');

function statusLine() {
  const p = getProject(), ui = getUI();
  const o = outputSize(p);
  const f = p.canvas.frame;
  const parts = [
    plural(p.items.length, 'item'),
    ...(p.sheets.length ? [plural(p.sheets.length, 'sheet')] : []),
    ...(f ? [`${p.sheets.length ? 'custom sheet' : 'sheet'} ${Math.round(f.w)}×${Math.round(f.h)}`] : p.sheets.length ? [] : ['no sheet']),
  ];
  // what Export writes: the sheets of a calendar (unless the user added a sheet of their own), else the sheet / everything
  if (sheetsArePrimary()) { const so = sheetOutputSize(p, p.sheets[0]); parts.push(`exports ${so.w}×${so.h} px per sheet`); }
  else if (o) parts.push(`exports ${f ? '' : 'everything, '}${o.w}×${o.h} px`);
  const ps = previewStats();
  if (ps.pending) parts.push(`loading previews ${ps.ready}/${ps.ready + ps.pending}`);
  if (ui.selection.length) parts.push(`${ui.selection.length} selected`);
  const missing = p.assets.filter(a => a.missing).length;
  if (missing) parts.push(`${missing} missing`);
  parts.push(isDirty() ? 'Unsaved' : ui.projectPath ? 'Saved' : 'Not saved yet');
  return parts.join(' · ');
}

function updateChrome() {
  const ui = getUI(), p = getProject();
  setText(statusText, statusLine());
  toolbar.update({
    canUndo: canUndo(), canRedo: canRedo(),
    hasPhotos: p.items.some(it => it.kind === 'photo'), exporting,
    template: p.arrange.template, arrangeLabel: arrangeLabel(),
    hasFrame: !!p.canvas.frame, editingFrame: ui.editingFrame, canExport: !!outputSize(p) || p.sheets.length > 0,
    exportLabel: sheetsArePrimary() ? `Export ${plural(p.sheets.length, 'sheet')}, one file each`
      : p.canvas.frame ? 'Export the sheet' : 'Export everything',
  });
  const name = ui.projectPath ? baseName(ui.projectPath) : 'Untitled';
  setWindowTitle(`${name}${isDirty() ? ' •' : ''} — tych`);
}

createTray($('tray'), { stage: stageEl, canvas: () => canvas, relink: id => void relink(id), remove: id => void removeAsset(id), loadThumb });
createLayers($('layers'), { hover: id => canvas?.setHoverHighlight(id) });
createInspector($('inspector'), {
  arrange: arrangeNow, replacePhoto: id => void replacePhoto(id),
  exportImage: () => void exportImage(), exportSelection, exportSheets: () => void exportSheets(),
});
/** Shell entries of the canvas context menu (the canvas adds select / clipboard / order / lock itself). */
function menuExtras(ids: string[], at: { x: number; y: number }): MenuEntry[] {
  if (!ids.length) {
    return [
      { label: 'Add photos…', hint: MOD_LABEL + 'I', action: () => void addPhotos() },
      { label: 'Add text here', hint: 'T', action: () => { actions.addText(at); } },
      'sep',
    ];
  }
  const one = ids.length === 1 ? getItem(ids[0]) : undefined;
  const out: MenuEntry[] = [];
  if (one?.kind === 'photo') out.push({ label: 'Replace photo…', action: () => void replacePhoto(one.id) });
  out.push({ label: 'Export selection…', hint: MOD_LABEL + 'Shift+E', action: exportSelection });
  return out;
}
canvas = createCanvas(stageEl, { ...renderCtx, requestImage, menuExtras });
toolbar.setZoom(canvas.zoom());
canvas.onZoomChange(z => toolbar.setZoom(z));

// ---------- panel dividers ----------
const mainEl = $('main'), leftEl = $('left'), trayEl = $('tray'), inspectorEl = $('inspector');
const STAGE_MIN = 320;
const rootStyle = document.documentElement.style;   // on the root: the toast stack (outside #main) follows the left panel too
createSplitter({
  el: $('split-left'), axis: 'x', sign: 1, key: 'left', label: 'Photos and Layers panel width', min: 160,
  size: () => leftEl.getBoundingClientRect().width,
  max: () => Math.min(480, mainEl.clientWidth - inspectorEl.getBoundingClientRect().width - STAGE_MIN),
  apply: px => { if (px === null) rootStyle.removeProperty('--left-w'); else rootStyle.setProperty('--left-w', px + 'px'); },
});
createSplitter({
  el: $('split-right'), axis: 'x', sign: -1, key: 'right', label: 'Inspector width', min: 220,
  size: () => inspectorEl.getBoundingClientRect().width,
  max: () => Math.min(520, mainEl.clientWidth - leftEl.getBoundingClientRect().width - STAGE_MIN),
  apply: px => { if (px === null) rootStyle.removeProperty('--right-w'); else rootStyle.setProperty('--right-w', px + 'px'); },
});
createSplitter({
  el: $('split-tray'), axis: 'y', sign: 1, key: 'tray', label: 'Photos panel height', min: 70,
  size: () => trayEl.getBoundingClientRect().height,
  max: () => leftEl.clientHeight - 100,
  apply: px => { if (px === null) leftEl.style.removeProperty('--tray-h'); else leftEl.style.setProperty('--tray-h', px + 'px'); },
});

// ---------- Recenter button (content scrolled out of view) ----------
const recenter = document.createElement('button');
recenter.type = 'button';
recenter.className = 'recenter';
recenter.textContent = 'Recenter';
recenter.title = `Bring the collage back into view (${MOD_LABEL}0)`;
recenter.hidden = true;
recenter.addEventListener('click', () => fitAll());
stageEl.appendChild(recenter);
canvas.onOffscreenChange(off => { recenter.hidden = !off; });
function fitAll() { canvas?.fitAll(); }
function fitSelection() { canvas?.fitSelection(); }

let lastItemCount = 0;
// Toolbar, status bar and window title follow the store once per frame (a drag commits every pointer step).
let chromeQueued = false;
function scheduleChrome() {
  if (chromeQueued) return;
  chromeQueued = true;
  requestAnimationFrame(() => { chromeQueued = false; updateChrome(); });
}
subscribe(() => {
  revision++;
  prunePreviews();
  scheduleChrome();
  const ui = getUI();
  if (ui.message) { message(ui.message); actions.clearMessage(); }
  const n = getProject().items.length;
  if (lastItemCount === 0 && n > 0) requestAnimationFrame(() => canvas?.fitView());
  lastItemCount = n;
});
applyExportDefaults();
updateChrome();

onFileDrop((paths, at) => void importPaths(paths, docPointFor(at)));

// ---------- menu actions (same functions the toolbar / shortcuts call) ----------
function copySelection() { const sel = getUI().selection; if (sel.length) actions.copy(sel.slice()); }
function duplicateSelection() {
  const sel = getUI().selection;
  const again = actions.duplicateRepeat();
  if (!again.length && sel.length) actions.duplicate(sel.slice());
}
function deleteSelection() { const sel = getUI().selection; if (sel.length) actions.remove(sel.slice()); }

void menu.createAppMenu({
  newProject: () => void newProject(),
  openProject: () => void openProject(),
  openRecent: openRecentProject,
  clearRecent,
  save: () => void save(false),
  saveAs: () => void save(true),
  addPhotos: () => void addPhotos(),
  exportImage: exportPrimary,
  exportSelection,
  exportSheets: () => void exportSheets(),
  exit: requestWindowClose,
  help: toggleHelp,
  undo, redo,
  copySelection,
  paste: () => actions.paste(),
  duplicate: duplicateSelection,
  deleteSelection,
  selectAll: () => actions.selectAll(),
  fitView: () => canvas?.fitView(),
  zoom100: () => canvas?.zoomTo100(),
  zoomIn: () => canvas?.zoomBy(1.25),
  zoomOut: () => canvas?.zoomBy(1 / 1.25),
  fitSelection,
}, getRecent());

// ---------- close guard ----------
installCloseGuard(isDirty, async () => {
  const r = await askSaveChanges();
  if (r === 'cancel') return false;
  if (r === 'discard') { await api.clearAutosave().catch(() => {}); return true; }
  return save(false);
});
setInterval(() => void autosaveTick(), AUTOSAVE_MS);

// ---------- startup: open a file the OS launched us with (if any), then offer crash recovery ----------
async function startup() {
  try {
    const path = await api.launchFile();
    if (path) await loadProjectFile(path, { discardPrompt: false });
  } catch { /* ignore — nothing was open yet to lose */ }
  void offerRecovery();
}
void startup();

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

function flipSelection(axis: 'flipX' | 'flipY') {
  const photos = getUI().selection.map(id => getItem(id)).filter(it => it && it.kind === 'photo');
  if (!photos.length) return;
  const key = `flip:${axis}:${Date.now()}`;
  for (const it of photos) actions.updateItem(it!.id, { adjust: { [axis]: !it!.adjust?.[axis] } }, key);
}

/** Focus is on a control that handles Enter / Space itself (a button, a list row, a menu entry). */
function onWidget(t: EventTarget | null) {
  const el = t as HTMLElement | null;
  return !!el?.tagName && (el.tagName === 'BUTTON' || el.tagName === 'A' || el.hasAttribute('role'));
}
/** Focus is on a control the arrow keys adjust (slider, radio, dropdown): they must not nudge the selection too. */
function arrowsAdjust(t: EventTarget | null) {
  const el = t as HTMLInputElement | null;
  return !!el?.tagName && (el.tagName === 'SELECT' || (el.tagName === 'INPUT' && (el.type === 'range' || el.type === 'radio')));
}

// A button clicked with the mouse gives the keyboard back to the canvas (Space pans, Enter applies a crop, and a
// second Space must not press the button again). Activated from the keyboard (detail 0) it keeps the focus, so
// Tab continues from where the user was. Buttons inside a dialog or menu are left alone.
document.addEventListener('click', e => {
  if (e.detail === 0) return;
  const b = (e.target as HTMLElement | null)?.closest?.('button');
  if (b && !b.closest('dialog, [role=menu]') && document.activeElement === b) b.blur();
});

window.addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;        // a modal sheet owns the keyboard
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  const typing = isTyping(e.target);
  if (!typing && !mod && !e.altKey && (e.key === '?' || e.key === 'F1')) { e.preventDefault(); toggleHelp(); return; }
  const sel = getUI().selection;
  if (mod && e.altKey && !typing && e.code === 'KeyG') {
    e.preventDefault();
    actions.frameSelection(sel.slice());
    return;
  }
  if (mod && !e.altKey) {
    let handled = true;
    if (k === 'n' && !e.shiftKey) void newProject();
    else if (k === 'i') void addPhotos();
    else if (k === 'o') void openProject();
    else if (k === 's') void save(e.shiftKey);
    else if (k === 'e' && e.shiftKey) exportSelection();
    else if (k === 'e') exportPrimary();
    else if (typing) handled = false;                        // leave text-editing undo / copy / select-all to the field
    else if (k === 'z' && e.shiftKey) redo();
    else if (k === 'z') undo();
    else if (k === 'y') redo();
    else if (k === 'a') actions.selectAll();
    else if (k === 'c') copySelection();
    else if (k === 'v') actions.paste();
    else if (k === 'd') duplicateSelection();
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
  if (e.key === 'Enter' && ui.cropItem && !onWidget(e.target)) { e.preventDefault(); actions.setCropItem(null); return; }
  if (e.altKey) return;
  if (e.shiftKey && !mod) {
    if (e.code === 'KeyH') { e.preventDefault(); flipSelection('flipX'); return; }
    if (e.code === 'KeyV') { e.preventDefault(); flipSelection('flipY'); return; }
    if (e.code === 'Digit2') { e.preventDefault(); if (sel.length) fitSelection(); return; }
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) {
    e.preventDefault();
    deleteSelection();
    return;
  }
  const step = e.shiftKey ? 50 : 10;
  const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (arrows[e.key] && sel.length && !arrowsAdjust(e.target)) { e.preventDefault(); nudge(...arrows[e.key]); return; }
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
      exportSelection(): void; exportSheets(): Promise<void>; copyPng(): Promise<void>; autosaveNow(): Promise<void>;
      buildSheetRequest: typeof buildSheetRequest; mock: typeof mockModule;
    };
  }
}
if (!isTauri) {
  window.__tych = {
    store, actions, addFiles: (files: File[]) => importPaths(registerFiles(files)), previewStats, renderCtx, buildExportRequest,
    exportSelection, exportSheets: () => exportSheets(), buildSheetRequest, copyPng: () => copyPng(), autosaveNow: () => { autosavedRevision = -1; return autosaveTick(); }, mock: mockModule,
    get canvas() { return canvas; },
  };
} else if (import.meta.env.DEV) {
  // Dev-only hook for automated testing inside the real Tauri webview (stripped from release builds).
  (window as unknown as { __tychDev: unknown }).__tychDev = {
    store, actions, importPaths, api, renderCtx, buildExportRequest, buildSheetRequest, exportSheets,
    get canvas() { return canvas; },
  };
}
