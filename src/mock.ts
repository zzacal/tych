// Browser-mode stand-in for the Rust commands (used when not running inside Tauri).
// Files chosen via <input type=file> or dropped onto the window are registered here and
// addressed by fake paths of the form "mock://<n>/<name>".
import type { ExportPhoto, ExportRaster, ExportRequest, ExportResult, ImportResult } from './api';
import { applyAdjustPixel, isNeutralAdjust, photoPlacement, type Project } from './model';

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

const decode = (f: Blob) => createImageBitmap(f, { imageOrientation: 'from-image' });

export async function importImages(paths: string[]): Promise<ImportResult[]> {
  return Promise.all(paths.map(async (path): Promise<ImportResult> => {
    try {
      const f = fileFor(path);
      const bmp = await decode(f);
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
  const bmp = await decode(f);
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

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rr <= 0) { ctx.rect(x, y, w, h); return; }
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Render one photo item into a w×h tile (output px): crop + flip + adjust, rounded clip, inner border. */
function photoTile(bmp: ImageBitmap, L: ExportPhoto, k: number): HTMLCanvasElement {
  const fw = Math.max(1, Math.round(L.frame.w * k)), fh = Math.max(1, Math.round(L.frame.h * k));
  const c = document.createElement('canvas');
  c.width = fw; c.height = fh;
  const t = c.getContext('2d')!;
  t.imageSmoothingQuality = 'high';
  const p = photoPlacement({ x: 0, y: 0, w: fw, h: fh }, bmp.width, bmp.height, L.crop);
  t.save();
  t.translate(p.x + p.w / 2, p.y + p.h / 2);
  t.scale(L.adjust.flipX ? -1 : 1, L.adjust.flipY ? -1 : 1);
  t.drawImage(bmp, -p.w / 2, -p.h / 2, p.w, p.h);
  t.restore();
  const a = L.adjust;
  if (!isNeutralAdjust({ ...a, flipX: false, flipY: false })) {
    const img = t.getImageData(0, 0, fw, fh), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const [r, g, b] = applyAdjustPixel(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255, a);
      d[i] = Math.round(r * 255); d[i + 1] = Math.round(g * 255); d[i + 2] = Math.round(b * 255);
    }
    t.putImageData(img, 0, 0);
  }
  const r = L.style.radius * k, bw = L.style.borderWidth * k;
  if (bw > 0) {
    t.save();
    roundRectPath(t, 0, 0, fw, fh, r);
    t.clip();
    t.strokeStyle = L.style.borderColor;
    t.lineWidth = bw;
    roundRectPath(t, bw / 2, bw / 2, fw - bw, fh - bw, Math.max(0, r - bw / 2));
    t.stroke();
    t.restore();
  }
  if (r > 0) {
    t.globalCompositeOperation = 'destination-in';
    roundRectPath(t, 0, 0, fw, fh, r);
    t.fill();
    t.globalCompositeOperation = 'source-over';
  }
  return c;
}

async function decodeBase64Png(b64: string): Promise<ImageBitmap> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
}

/** Last export blob (browser mode), for tests and for re-download. */
export let lastExport: { blob: Blob; width: number; height: number; name: string } | null = null;

export async function exportCollage(req: ExportRequest): Promise<ExportResult> {
  const k = req.longEdge / Math.max(req.docWidth, req.docHeight);
  const W = Math.round(req.docWidth * k), H = Math.round(req.docHeight * k);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = req.background;
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = 'high';
  const total = req.layers.length;
  const emit = (done: number) => progressListeners.forEach(cb => cb(done, total));
  emit(0);
  const bitmaps = new Map<string, ImageBitmap>();
  try {
    for (let i = 0; i < total; i++) {
      const L = req.layers[i];
      if (L.kind === 'photo') {
        let bmp = bitmaps.get(L.path);
        if (!bmp) { bmp = await decode(fileFor(L.path)); bitmaps.set(L.path, bmp); }
        drawPhoto(ctx, bmp, L, k);
      } else {
        drawRaster(ctx, await decodeBase64Png(L.pngBase64), L, k);
      }
      emit(i + 1);
    }
  } finally {
    bitmaps.forEach(b => b.close());
  }
  const type = req.format === 'png' ? 'image/png' : req.format === 'webp' ? 'image/webp' : 'image/jpeg';
  const blob = await new Promise<Blob | null>(res => c.toBlob(res, type, req.quality / 100));
  if (!blob) throw new Error('Image encoding failed');
  lastExport = { blob, width: W, height: H, name: baseName(req.outPath) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = baseName(req.outPath);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return { path: req.outPath, width: W, height: H };
}

function drawPhoto(ctx: CanvasRenderingContext2D, bmp: ImageBitmap, L: ExportPhoto, k: number) {
  const tile = photoTile(bmp, L, k);
  const f = L.frame, s = L.style;
  ctx.save();
  ctx.translate((f.x + f.w / 2) * k, (f.y + f.h / 2) * k);
  ctx.rotate((f.rotation * Math.PI) / 180);
  ctx.globalAlpha = Math.max(0, Math.min(1, s.opacity));
  if (s.shadow.enabled) {
    // Canvas shadow offsets are screen-space (not rotated), like the Rust export; shadowBlur ≈ 2σ = blur.
    ctx.shadowColor = hexToRgba(s.shadow.color, s.shadow.opacity);
    ctx.shadowBlur = s.shadow.blur * k;
    ctx.shadowOffsetX = s.shadow.offsetX * k;
    ctx.shadowOffsetY = s.shadow.offsetY * k;
  }
  ctx.drawImage(tile, -f.w * k / 2, -f.h * k / 2, f.w * k, f.h * k);
  ctx.restore();
}

function drawRaster(ctx: CanvasRenderingContext2D, bmp: ImageBitmap, L: ExportRaster, k: number) {
  ctx.drawImage(bmp, L.x * k, L.y * k, L.w * k, L.h * k);
  bmp.close();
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
  for (const a of p.assets ?? []) {
    if (files.has(a.path)) delete a.missing;
    else a.missing = true; // File objects don't survive a reload
  }
  return p;
}
