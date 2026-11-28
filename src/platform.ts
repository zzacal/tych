// Hides the difference between running inside Tauri and in a plain browser (mock mode).
import { open, save, ask, message } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { registerFiles, onMockExportProgress, savedProjectNames } from './mock';
import type { ExportFormat } from './model';

export const isTauri: boolean = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
const PROJECT_FILTER = [{ name: 'tych project', extensions: ['tych', 'json'] }];

/** Browser: open a hidden <input type=file>, register chosen Files with the mock. */
function browserPickFiles(multiple: boolean): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    input.accept = 'image/*,' + IMAGE_EXTS.map(e => '.' + e).join(',');
    input.hidden = true;
    let done = false;
    const finish = (f: File[]) => { if (!done) { done = true; input.remove(); resolve(f); } };
    input.addEventListener('change', () => finish([...(input.files ?? [])]));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** Pick image files; returns paths (browser: mock paths). `multiple=false` for relink / replace. */
export async function pickImages(multiple = true): Promise<string[]> {
  if (isTauri) {
    const r = await open({ multiple, directory: false, filters: [{ name: 'Images', extensions: IMAGE_EXTS }] });
    if (r == null) return [];
    return Array.isArray(r) ? r : [r];
  }
  return registerFiles(await browserPickFiles(multiple));
}

export async function pickProjectOpen(): Promise<string | null> {
  if (isTauri) {
    const r = await open({ multiple: false, directory: false, filters: PROJECT_FILTER });
    return typeof r === 'string' ? r : null;
  }
  const names = savedProjectNames();
  if (!names.length) { alert('No projects saved in this browser yet.'); return null; }
  const r = prompt(`Open which project?\n${names.join('\n')}`, names[0]);
  return r && r.trim() ? r.trim() : null;
}

export async function pickProjectSave(): Promise<string | null> {
  if (isTauri) {
    const r = await save({ defaultPath: 'collage.tych', filters: PROJECT_FILTER });
    if (!r) return null;
    return /\.(tych|json)$/i.test(r) ? r : r + '.tych';
  }
  const r = prompt('Save project as', 'collage.tych');
  if (!r || !r.trim()) return null;
  const n = r.trim();
  return /\.(tych|json)$/i.test(n) ? n : n + '.tych';
}

const FORMAT_EXT: Record<ExportFormat, { ext: string; name: string; exts: string[] }> = {
  png: { ext: 'png', name: 'PNG image', exts: ['png'] },
  jpeg: { ext: 'jpg', name: 'JPEG image', exts: ['jpg', 'jpeg'] },
};

/** `defaultName` (without a path) overrides the suggested file name, e.g. "calendar-2026.jpg" for sheet exports. */
export async function pickExportPath(format: ExportFormat, defaultName?: string): Promise<string | null> {
  const f = FORMAT_EXT[format];
  const suggested = defaultName || `collage.${f.ext}`;
  if (isTauri) {
    const r = await save({ defaultPath: suggested, filters: [{ name: f.name, extensions: f.exts }] });
    if (!r) return null;
    const hasExt = f.exts.some(e => r.toLowerCase().endsWith('.' + e));
    return hasExt ? r : `${r}.${f.ext}`;
  }
  return suggested; // browser: downloaded under this name
}

/** File extension used for an export format ('jpg' / 'png') — sheet exports build their own file names. */
export const exportExt = (format: ExportFormat): string => FORMAT_EXT[format].ext;

/** Ask before throwing away unsaved changes. */
export async function confirmDiscard(msg = 'Discard unsaved changes?'): Promise<boolean> {
  if (isTauri) return ask(msg, { title: 'tych', kind: 'warning', okLabel: 'Discard', cancelLabel: 'Cancel' });
  return confirm(msg);
}

/** Yes/No confirmation (e.g. removing a photo that is in use). */
export async function confirmAction(msg: string, okLabel: string): Promise<boolean> {
  if (isTauri) return ask(msg, { title: 'tych', kind: 'warning', okLabel, cancelLabel: 'Cancel' });
  return confirm(msg);
}

/** Three-way "Save changes before closing?" → save / discard / cancel. */
export async function askSaveChanges(): Promise<'save' | 'discard' | 'cancel'> {
  const SAVE = 'Save', DISCARD = "Don't save", CANCEL = 'Cancel';
  const r = await message('Save changes before closing?', {
    title: 'tych', kind: 'warning', buttons: { yes: SAVE, no: DISCARD, cancel: CANCEL },
  });
  // Custom-button dialogs resolve to the label; older builds resolve to Yes/No/Cancel.
  if (r === SAVE || r === 'Yes') return 'save';
  if (r === DISCARD || r === 'No') return 'discard';
  return 'cancel';
}

/**
 * Tauri: intercept the window close; `decide` resolves true to let the window close (then destroy()).
 * Browser: the native beforeunload prompt is used while `isDirty()`.
 */
export function installCloseGuard(isDirty: () => boolean, decide: () => Promise<boolean>): void {
  if (isTauri) {
    const win = getCurrentWindow();
    let busy = false;
    void win.onCloseRequested(async e => {
      if (!isDirty()) return;          // not prevented → Tauri destroys the window
      e.preventDefault();
      if (busy) return;
      busy = true;
      try {
        if (await decide()) await win.destroy();
      } finally { busy = false; }
    });
    return;
  }
  window.addEventListener('beforeunload', e => {
    if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });
}

/** Menu "Exit": request the window close exactly like clicking the OS close button (same guard via onCloseRequested). */
export function requestWindowClose(): void {
  if (isTauri) void getCurrentWindow().close();
}

/** Files dropped from the OS. `at` is the drop point in client (CSS) pixels when known. */
export function onFileDrop(cb: (paths: string[], at: { x: number; y: number } | null) => void): void {
  if (isTauri) {
    void getCurrentWebview().onDragDropEvent(e => {
      if (e.payload.type === 'drop' && e.payload.paths.length) {
        const dpr = window.devicePixelRatio || 1;
        const pos = e.payload.position;
        cb(e.payload.paths, pos ? { x: pos.x / dpr, y: pos.y / dpr } : null);
      }
    });
    return;
  }
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('drop', e => {
    e.preventDefault();
    const fl = e.dataTransfer?.files;
    if (!fl || !fl.length) return;
    const paths = registerFiles([...fl]);
    if (paths.length) cb(paths, { x: e.clientX, y: e.clientY });
  });
}

export function onExportProgress(cb: (done: number, total: number) => void): void {
  if (isTauri) {
    void listen<{ done: number; total: number }>('export-progress', e => cb(e.payload.done, e.payload.total));
    return;
  }
  onMockExportProgress(cb);
}

/** document.title always; native window title too when Tauri permits it. */
let titlePermitted = true;
let lastTitle: string | null = null;
export function setWindowTitle(title: string): void {
  // called on every store change; the title itself changes a few times per session (and is an IPC call in Tauri)
  if (title === lastTitle) return;
  lastTitle = title;
  document.title = title;
  if (isTauri && titlePermitted) {
    getCurrentWindow().setTitle(title).catch(() => { titlePermitted = false; });
  }
}
