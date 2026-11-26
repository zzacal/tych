// Hides the difference between running inside Tauri and in a plain browser (mock mode).
import { open, save, ask } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { registerFiles, onMockExportProgress, savedProjectNames } from './mock';

export const isTauri: boolean = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
const PROJECT_FILTER = [{ name: 'tych project', extensions: ['tych.json', 'json'] }];

/** Browser: open a hidden <input type=file>, register chosen Files with the mock. */
function browserPickFiles(): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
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

export async function pickImages(): Promise<string[]> {
  if (isTauri) {
    const r = await open({ multiple: true, directory: false, filters: [{ name: 'Images', extensions: IMAGE_EXTS }] });
    if (r == null) return [];
    return Array.isArray(r) ? r : [r];
  }
  return registerFiles(await browserPickFiles());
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
    const r = await save({ defaultPath: 'collage.tych.json', filters: PROJECT_FILTER });
    if (!r) return null;
    return /\.json$/i.test(r) ? r : r + '.tych.json';
  }
  const r = prompt('Save project as', 'collage.tych.json');
  if (!r || !r.trim()) return null;
  const n = r.trim();
  return /\.json$/i.test(n) ? n : n + '.tych.json';
}

export async function pickExportPath(format: 'png' | 'jpeg'): Promise<string | null> {
  const ext = format === 'png' ? 'png' : 'jpg';
  if (isTauri) {
    const r = await save({
      defaultPath: `collage.${ext}`,
      filters: [format === 'png' ? { name: 'PNG image', extensions: ['png'] } : { name: 'JPEG image', extensions: ['jpg', 'jpeg'] }],
    });
    if (!r) return null;
    return /\.(png|jpe?g)$/i.test(r) ? r : `${r}.${ext}`;
  }
  return `collage.${ext}`; // browser: downloaded under this name
}

/** Ask before throwing away unsaved changes. */
export async function confirmDiscard(message = 'Discard unsaved changes?'): Promise<boolean> {
  if (isTauri) return ask(message, { title: 'tych', kind: 'warning', okLabel: 'Discard', cancelLabel: 'Cancel' });
  return confirm(message);
}

export function onFileDrop(cb: (paths: string[]) => void): void {
  if (isTauri) {
    void getCurrentWebview().onDragDropEvent(e => {
      if (e.payload.type === 'drop' && e.payload.paths.length) cb(e.payload.paths);
    });
    return;
  }
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('drop', e => {
    e.preventDefault();
    const fl = e.dataTransfer?.files;
    if (!fl || !fl.length) return;
    const paths = registerFiles([...fl]);
    if (paths.length) cb(paths);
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
export function setWindowTitle(title: string): void {
  document.title = title;
  if (isTauri && titlePermitted) {
    getCurrentWindow().setTitle(title).catch(() => { titlePermitted = false; });
  }
}
