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

// ---------- header-only probing (like the Rust import: no full decode) ----------
const u16 = (d: DataView, o: number, le: boolean) => d.getUint16(o, le);
const u32 = (d: DataView, o: number, le: boolean) => d.getUint32(o, le);

/** EXIF orientation from a TIFF block starting at `t` (1 when absent). */
function exifOrientation(d: DataView, t: number): number {
  const le = u16(d, t, false) === 0x4949;
  const ifd = t + u32(d, t + 4, le);
  const n = u16(d, ifd, le);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (u16(d, e, le) === 0x0112) return u16(d, e + 8, le);
  }
  return 1;
}

/** Pixel size (after EXIF orientation) from the file header, or null when the format isn't recognised. */
export function probeHeader(buf: ArrayBuffer): { width: number; height: number } | null {
  const d = new DataView(buf);
  try {
    if (d.byteLength > 24 && u32(d, 0, false) === 0x89504e47) return { width: u32(d, 16, false), height: u32(d, 20, false) };
    if (d.byteLength > 4 && u16(d, 0, false) === 0xffd8) {
      let o = 2, orient = 1;
      while (o + 9 < d.byteLength) {
        if (d.getUint8(o) !== 0xff) return null;
        const m = d.getUint8(o + 1);
        if (m === 0xff) { o++; continue; }
        const len = u16(d, o + 2, false);
        if (m === 0xe1 && u32(d, o + 4, false) === 0x45786966) orient = exifOrientation(d, o + 10);   // "Exif"
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          const h = u16(d, o + 5, false), w = u16(d, o + 7, false);
          return orient >= 5 && orient <= 8 ? { width: h, height: w } : { width: w, height: h };
        }
        o += 2 + len;
      }
    }
  } catch { /* truncated / odd header → fall back to decoding */ }
  return null;
}

export async function importImages(paths: string[]): Promise<ImportResult[]> {
  return Promise.all(paths.map(async (path): Promise<ImportResult> => {
    try {
      const f = fileFor(path);
      let dims = probeHeader(await f.slice(0, 512 * 1024).arrayBuffer());
      if (!dims) {
        const bmp = await decode(f);
        dims = { width: bmp.width, height: bmp.height };
        bmp.close();
      }
      return { path, asset: { path, name: f.name, width: dims.width, height: dims.height } };
    } catch (e) {
      return { path, error: `Not a readable image: ${baseName(path)} (${e instanceof Error ? e.message : String(e)})` };
    }
  }));
}

// ---------- previews: one decode per file produces both standard sizes (like the Rust cache) ----------
// Decode + downscale + JPEG encode run in a small worker pool so the UI thread never blocks
// (createImageBitmap with resize options and canvas encoding both block the main thread in Chromium).
const STD_SIZES = [256, 2048];
const previewCache = new Map<string, Promise<Map<number, Blob>>>();

const WORKER_SRC = `
self.onmessage = async (e) => {
  const { id, file, sizes } = e.data;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const out = {};
    let src = bmp;
    for (const s of [...sizes].sort((a, b) => b - a)) {
      const k = Math.min(1, s / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
      const c = new OffscreenCanvas(w, h);
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(src, 0, 0, w, h);
      out[s] = await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      src = c;
    }
    bmp.close();
    self.postMessage({ id, out });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};`;

let workers: Worker[] | null = null;
let workerSeq = 0;
const pendingJobs = new Map<number, { resolve(m: Map<number, Blob>): void; reject(e: Error): void }>();

function pool(): Worker[] {
  if (!workers) {
    const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
    const n = Math.max(1, Math.min(6, navigator.hardwareConcurrency || 4));
    workers = Array.from({ length: n }, () => {
      const w = new Worker(url);
      w.onmessage = (e: MessageEvent<{ id: number; out?: Record<number, Blob>; error?: string }>) => {
        const job = pendingJobs.get(e.data.id);
        if (!job) return;
        pendingJobs.delete(e.data.id);
        if (e.data.error || !e.data.out) job.reject(new Error(e.data.error ?? 'Preview failed'));
        else job.resolve(new Map(Object.entries(e.data.out).map(([k, v]) => [Number(k), v])));
      };
      return w;
    });
  }
  return workers;
}

function previewSet(path: string, sizes: number[]): Promise<Map<number, Blob>> {
  const key = path + '|' + sizes.join(',');
  let p = previewCache.get(key);
  if (!p) {
    p = new Promise<Map<number, Blob>>((resolve, reject) => {
      const file = fileFor(path);
      const id = ++workerSeq;
      pendingJobs.set(id, { resolve, reject });
      const ws = pool();
      ws[id % ws.length].postMessage({ id, file, sizes });
    });
    p.catch(() => previewCache.delete(key));
    previewCache.set(key, p);
  }
  return p;
}

/** Object URL of a downscaled JPEG (long edge <= maxEdge), like the Rust preview. */
export async function previewUrl(path: string, maxEdge: number): Promise<string> {
  const sizes = STD_SIZES.includes(maxEdge) ? STD_SIZES : [maxEdge];
  const set = await previewSet(path, sizes);
  return URL.createObjectURL(set.get(maxEdge)!);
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
  const p = photoPlacement({ x: 0, y: 0, w: fw, h: fh }, bmp.width, bmp.height, L.crop, L.fit ?? 'cover');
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

type BitmapSource = (path: string) => Promise<ImageBitmap>;
const mockBitmap: BitmapSource = path => decode(fileFor(path));

/** Frame background photo: cover = scale to cover the region, tile = repeat at tileSize doc units; optional blur. */
function drawBackgroundImage(ctx: CanvasRenderingContext2D, bmp: ImageBitmap, bg: NonNullable<ExportRequest['backgroundImage']>, k: number, W: number, H: number) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.clip();
  const blur = Math.max(0, bg.blur) * k;
  if (blur > 0) ctx.filter = `blur(${blur / 2}px)`;     // blur = 2σ (like the shadow convention)
  if (bg.mode === 'tile') {
    const tw = Math.max(1, bg.tileSize * k), th = tw * bmp.height / bmp.width;
    for (let y = 0; y < H; y += th) for (let x = 0; x < W; x += tw) ctx.drawImage(bmp, x, y, tw, th);
  } else {
    // overscan by the blur radius so edges don't fade in
    const pad = blur * 1.5;
    const s = Math.max((W + 2 * pad) / bmp.width, (H + 2 * pad) / bmp.height);
    const w = bmp.width * s, h = bmp.height * s;
    ctx.drawImage(bmp, (W - w) / 2, (H - h) / 2, w, h);
  }
  ctx.restore();
}

/** Render an export request with the 2D canvas (browser mock; also the Copy-as-PNG fallback in Tauri). */
export async function renderRequest(req: ExportRequest, getBitmap: BitmapSource = mockBitmap, onProgress?: (done: number, total: number) => void): Promise<HTMLCanvasElement> {
  const k = req.longEdge / Math.max(req.docWidth, req.docHeight);
  const W = Math.round(req.docWidth * k), H = Math.round(req.docHeight * k);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  // "transparent" (also "" / "none") keeps alpha for PNG/WebP; JPEG flattens onto white (like Rust).
  const transparent = ['transparent', '', 'none'].includes(req.background.trim().toLowerCase());
  if (!transparent || req.format === 'jpeg') {
    ctx.fillStyle = transparent ? '#ffffff' : req.background;
    ctx.fillRect(0, 0, W, H);
  }
  ctx.imageSmoothingQuality = 'high';
  const total = req.layers.length;
  onProgress?.(0, total);
  const bitmaps = new Map<string, ImageBitmap>();
  const bitmap = async (path: string) => {
    let bmp = bitmaps.get(path);
    if (!bmp) { bmp = await getBitmap(path); bitmaps.set(path, bmp); }
    return bmp;
  };
  try {
    if (req.backgroundImage) drawBackgroundImage(ctx, await bitmap(req.backgroundImage.path), req.backgroundImage, k, W, H);
    for (let i = 0; i < total; i++) {
      const L = req.layers[i];
      if (L.kind === 'photo') drawPhoto(ctx, await bitmap(L.path), L, k);
      else drawRaster(ctx, await decodeBase64Png(L.pngBase64), L, k);
      onProgress?.(i + 1, total);
    }
  } finally {
    bitmaps.forEach(b => b.close());
  }
  return c;
}

export const canvasToBlob = (c: HTMLCanvasElement, type = 'image/png', quality?: number) =>
  new Promise<Blob>((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Image encoding failed'))), type, quality));

/** Put a PNG on the system clipboard via the webview Clipboard API. Accepts a promise so it can be called synchronously from a user gesture. */
export async function writePngToClipboard(png: Blob | Promise<Blob>): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('This browser cannot write images to the clipboard');
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

export async function exportCollage(req: ExportRequest): Promise<ExportResult> {
  const emit = (done: number, total: number) => progressListeners.forEach(cb => cb(done, total));
  if (req.toClipboard) {
    // Start the clipboard write synchronously (keeps the user activation) with a pending blob.
    let size = { w: 0, h: 0 };
    const png = renderRequest({ ...req, format: 'png' }, mockBitmap, emit).then(c => { size = { w: c.width, h: c.height }; return canvasToBlob(c); });
    await writePngToClipboard(png);
    const blob = await png;
    lastExport = { blob, width: size.w, height: size.h, name: 'clipboard.png' };
    if (!req.outPath) return { path: '', width: size.w, height: size.h };
  }
  const c = await renderRequest(req, mockBitmap, emit);
  const W = c.width, H = c.height;
  const type = req.format === 'png' ? 'image/png' : req.format === 'webp' ? 'image/webp' : 'image/jpeg';
  const blob = await canvasToBlob(c, type, req.quality / 100);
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

// ---------- crash-recovery autosave (browser; also the fallback in Tauri until Rust has the commands) ----------
const AUTOSAVE_KEY = 'tych:autosave';
export function autosaveLocal(data: unknown): void { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(data)); }
export function loadAutosaveLocal<T>(): T | null {
  const raw = localStorage.getItem(AUTOSAVE_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}
export function clearAutosaveLocal(): void { localStorage.removeItem(AUTOSAVE_KEY); }
/** Browser: File objects don't survive a reload, so recovered photos are missing until re-added. */
export function markMissingAssets(p: Project): void {
  for (const a of p.assets ?? []) { if (files.has(a.path)) delete a.missing; else a.missing = true; }
}
