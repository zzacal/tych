// Thin typed wrapper over the Rust commands. The only file that calls invoke().
import { invoke } from '@tauri-apps/api/core';
import type { Adjust, Asset, Crop, ExportFormat, FrameRect, PhotoFit, Project, Style } from './model';
import { isTauri } from './platform';
import * as mock from './mock';

/** Result of probing one file on import. `asset` lacks `id` — the store assigns ids. */
export interface ImportResult {
  path: string;
  asset?: Omit<Asset, 'id'>;
  error?: string;
}

/** A photo layer: Rust renders it from the original file (crop, adjust, flip, radius, border, shadow, opacity, rotation). */
export interface ExportPhoto {
  kind: 'photo';
  frame: FrameRect;     // document units
  path: string;         // original file
  crop: Crop;
  fit: PhotoFit;        // 'cover' | 'contain' (photoPlacement)
  adjust: Adjust;
  style: Style;
}

/**
 * A pre-rendered layer (text, shapes): the frontend rasterises the item INCLUDING rotation, shadow and opacity
 * at output scale; Rust alpha-composites the PNG at (x, y) scaled to w×h document units.
 */
export interface ExportRaster {
  kind: 'raster';
  x: number; y: number; w: number; h: number;   // document units, axis-aligned placement
  pngBase64: string;                            // no data: prefix
}

export type ExportLayer = ExportPhoto | ExportRaster;

export interface ExportRequest {
  docWidth: number;     // export region size in doc units; the frontend translates layers so the region starts at 0,0
  docHeight: number;
  background: string;   // "#rrggbb", or "transparent" (PNG keeps alpha; JPEG flattens onto white)
  longEdge: number;     // output pixels of the longer side
  format: ExportFormat;
  quality: number;      // 1..100, jpeg
  /** Resolution tag written into the file (JPEG JFIF density / PNG pHYs). Omitted/null = no density tag. */
  ppi?: number | null;
  outPath: string;
  layers: ExportLayer[]; // bottom to top; hidden items omitted
  /** When true, Rust copies the rendered image to the system clipboard instead of (or in addition to, if outPath is non-empty) writing a file. */
  toClipboard?: boolean;
}

export interface ExportResult { path: string; width: number; height: number }

/** Probe files (dimensions after EXIF orientation). Non-images return an error entry. */
export const importImages = (paths: string[]) =>
  isTauri ? invoke<ImportResult[]>('import_images', { paths }) : mock.importImages(paths);

/** Downscaled, EXIF-rotated JPEG (long edge <= maxEdge) as an object URL. Cached on disk by Rust. */
export async function previewUrl(path: string, maxEdge: number): Promise<string> {
  if (!isTauri) return mock.previewUrl(path, maxEdge);
  const buf = await invoke<ArrayBuffer>('get_preview', { path, maxEdge });
  return URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
}

/** Full-resolution render from originals. Emits "export-progress" events {done,total}. */
export const exportCollage = (req: ExportRequest) =>
  isTauri ? invoke<ExportResult>('export_collage', { req }) : mock.exportCollage(req);

/** Writes JSON; Rust fills assets[].rel relative to the project file. */
export const saveProject = (path: string, project: Project) =>
  isTauri ? invoke<void>('save_project', { path, project }) : mock.saveProject(path, project);

/** Reads JSON; Rust resolves each asset (abs path, else rel), sets missing=true when not found. */
export const loadProject = (path: string) =>
  isTauri ? invoke<Project>('load_project', { path }) : mock.loadProject(path);

// ---------- Copy as PNG ----------
/** Tauri fallback source for the 2D renderer: the 2048 px preview of each original (good enough for the clipboard). */
async function previewBitmap(path: string): Promise<ImageBitmap> {
  const url = await previewUrl(path, 2048);
  try { return await createImageBitmap(await (await fetch(url)).blob()); } finally { URL.revokeObjectURL(url); }
}

/**
 * Render `req` as PNG onto the system clipboard. Tauri: `export_collage` with toClipboard (Rust); if that fails
 * (older backend), fall back to the webview Clipboard API with a PNG from the 2D renderer at the requested size.
 * Browser: the mock renders and writes it. Returns the pixel size.
 */
export async function copyImage(req: ExportRequest): Promise<{ width: number; height: number; via: 'native' | 'webview' }> {
  const r: ExportRequest = { ...req, format: 'png', toClipboard: true, outPath: '' };
  if (!isTauri) { const x = await mock.exportCollage(r); return { width: x.width, height: x.height, via: 'webview' }; }
  try {
    const x = await invoke<ExportResult>('export_collage', { req: r });
    return { width: x.width, height: x.height, via: 'native' };
  } catch (e) {
    if (isCancelledError(e)) throw e;   // a cancellation must not fall back to the webview renderer
    let size = { w: 0, h: 0 };
    const png = mock.renderRequest(r, previewBitmap).then(c => { size = { w: c.width, h: c.height }; return mock.canvasToBlob(c); });
    await mock.writePngToClipboard(png);
    await png;
    return { width: size.w, height: size.h, via: 'webview' };
  }
}

// ---------- crash recovery ----------
/** What autosave stores: the project, where it was last saved (if anywhere) and when this snapshot was taken (ms). */
export interface AutosaveData { savedAt: number; projectPath: string | null; project: Project }

// Rust commands 'autosave' / 'load_autosave' / 'clear_autosave' are feature-detected: the first "unknown command"
// style failure switches to localStorage for the rest of the session.
let nativeAutosave = isTauri;
const isMissingCommand = (e: unknown) => /not found|unknown command|not allowed|denied/i.test(String((e as Error)?.message ?? e));
async function viaNative<T>(cmd: string, args: Record<string, unknown>, fallback: () => T): Promise<T> {
  if (nativeAutosave) {
    try { return await invoke<T>(cmd, args); } catch (e) {
      if (!isMissingCommand(e)) throw e;
      nativeAutosave = false;
    }
  }
  return fallback();
}
export const autosave = (data: AutosaveData) => viaNative<void>('autosave', { data }, () => mock.autosaveLocal(data));
export const loadAutosave = () => viaNative<AutosaveData | null>('load_autosave', {}, () => mock.loadAutosaveLocal<AutosaveData>());
export const clearAutosave = () => viaNative<void>('clear_autosave', {}, () => mock.clearAutosaveLocal());

// ---------- cancel export / installed fonts / launch file (each feature-detected independently) ----------
const isCancelledError = (e: unknown) => /Export cancelled/i.test(String((e as Error)?.message ?? e));

let nativeCancelExport = isTauri;
/** Request cancellation of the export in progress (no-op if none). Mock: stops its own render loop. */
export async function cancelExport(): Promise<void> {
  if (!isTauri) { mock.cancelMockExport(); return; }
  if (!nativeCancelExport) return;
  try { await invoke<void>('cancel_export'); } catch (e) { if (isMissingCommand(e)) nativeCancelExport = false; else throw e; }
}

let nativeListFonts = isTauri;
/** Installed font family names. Falls back to the mock FONTS list on an older backend or in the browser. */
export async function listFonts(): Promise<string[]> {
  if (nativeListFonts) {
    try { return await invoke<string[]>('list_fonts'); } catch (e) {
      if (!isMissingCommand(e)) throw e;
      nativeListFonts = false;
    }
  }
  return mock.listFonts();
}

let nativeLaunchFile = isTauri;
/** First CLI argument that is an existing .tych / .json project, else null. Browser mock: always null. */
export async function launchFile(): Promise<string | null> {
  if (!nativeLaunchFile) return null;
  try { return await invoke<string | null>('launch_file'); } catch (e) {
    if (!isMissingCommand(e)) throw e;
    nativeLaunchFile = false;
    return null;
  }
}
