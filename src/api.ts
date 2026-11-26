// Thin typed wrapper over the Rust commands. The only file that calls invoke().
import { invoke } from '@tauri-apps/api/core';
import type { Adjust, Asset, Crop, ExportFormat, FrameRect, Project, Style } from './model';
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
  background: string;   // "#rrggbb", or "transparent" (PNG/WebP keep alpha; JPEG flattens onto white)
  longEdge: number;     // output pixels of the longer side
  format: ExportFormat;
  quality: number;      // 1..100, jpeg/webp
  outPath: string;
  layers: ExportLayer[]; // bottom to top; hidden items omitted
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
