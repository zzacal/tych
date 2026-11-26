// Browser-mode stand-in for the Rust commands (used when not running inside Tauri).
// Files chosen via <input type=file> or dropped onto the window are registered here and
// addressed by fake paths of the form "mock://<n>/<name>".
import type { ExportRequest, ExportResult, ImportResult } from './api';
import { photoPlacement, type Project } from './model';

const files = new Map<string, File>();
let counter = 0;
const progressListeners = new Set<(done: number, total: number) => void>();

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|tiff?)$/i;
export const isImageFile = (f: File) => f.type.startsWith('image/') || IMAGE_EXT.test(f.name);

/** Register File objects and return their mock paths. Non-images are skipped. */
export function registerFiles(list: Iterable<File>): string[] {
  const out: string[] = [];
  for (const f of list) {
    if (!isImageFile(f)) continue;
    const path = `mock://${++counter}/${f.name}`;
    files.set(path, f);
    out.push(path);
  }
  return out;
}

export function onMockExportProgress(cb: (done: number, total: number) => void) {
  progressListeners.add(cb);
}

const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

function fileFor(path: string): File {
  const f = files.get(path);
  if (!f) throw new Error(`File not found: ${path}`);
  return f;
}

export async function importImages(paths: string[]): Promise<ImportResult[]> {
  return Promise.all(paths.map(async (path): Promise<ImportResult> => {
    try {
      const f = fileFor(path);
      const bmp = await createImageBitmap(f);
      const r: ImportResult = { path, asset: { path, name: f.name, width: bmp.width, height: bmp.height } };
      bmp.close();
      return r;
    } catch (e) {
      return { path, error: `Not a readable image: ${baseName(path)} (${e instanceof Error ? e.message : String(e)})` };
    }
  }));
}

/** Object URL of a downscaled JPEG (long edge <= maxEdge), like the Rust preview. */
export async function previewUrl(path: string, maxEdge: number): Promise<string> {
  const f = fileFor(path);
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  if (k >= 1) { bmp.close(); return URL.createObjectURL(f); }
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const blob = await new Promise<Blob | null>(res => c.toBlob(res, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Preview encoding failed');
  return URL.createObjectURL(blob);
}

export async function exportCollage(req: ExportRequest): Promise<ExportResult> {
  const k = req.longEdge / Math.max(req.docWidth, req.docHeight);
  const W = Math.round(req.docWidth * k), H = Math.round(req.docHeight * k);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = req.background;
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = 'high';
  const total = req.cells.length;
  const emit = (done: number) => progressListeners.forEach(cb => cb(done, total));
  emit(0);
  for (let i = 0; i < total; i++) {
    const cell = req.cells[i];
    const bmp = await createImageBitmap(fileFor(cell.path));
    const p = photoPlacement(cell, bmp.width, bmp.height, cell.crop);
    ctx.save();
    ctx.beginPath();
    ctx.rect(cell.x * k, cell.y * k, cell.w * k, cell.h * k);
    ctx.clip();
    ctx.drawImage(bmp, p.x * k, p.y * k, p.w * k, p.h * k);
    ctx.restore();
    bmp.close();
    emit(i + 1);
  }
  const type = req.format === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise<Blob | null>(res => c.toBlob(res, type, req.quality / 100));
  if (!blob) throw new Error('Image encoding failed');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = baseName(req.outPath);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return { path: req.outPath, width: W, height: H };
}

const KEY = 'tych:project:';
export const savedProjectNames = () =>
  Object.keys(localStorage).filter(k => k.startsWith(KEY)).map(k => k.slice(KEY.length));

export async function saveProject(path: string, project: Project): Promise<void> {
  const copy = structuredClone(project);
  for (const a of copy.assets) { a.rel = baseName(a.path); delete a.missing; }
  localStorage.setItem(KEY + path, JSON.stringify(copy, null, 2));
}

export async function loadProject(path: string): Promise<Project> {
  const raw = localStorage.getItem(KEY + path);
  if (raw == null) throw new Error(`No saved project named "${path}"`);
  const p = JSON.parse(raw) as Project;
  for (const a of p.assets) {
    if (files.has(a.path)) delete a.missing;
    else a.missing = true; // File objects don't survive a reload
  }
  return p;
}
