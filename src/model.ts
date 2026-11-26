// Shared data model. SINGLE SOURCE OF TRUTH for all modules — do not change without updating CONTRACT.md.
// All geometry is in document units: fixed width DOC_WIDTH, height derived by the layout engine.
// Output pixel size is NOT part of the layout; it is an export parameter (export.longEdge).

export const DOC_WIDTH = 3000;

export type LayoutMode = 'auto' | 'grid';
export type Template = '2x2' | '1x2' | '1x3' | '2x3' | '3x3' | 'big';
export type FrameShape = 'free' | number; // number = width / height
export type FitMode = 'fill' | 'pad';
export type ExportFormat = 'png' | 'jpeg';

export interface Asset {
  id: string;          // stable unique id (e.g. "a1", "a2"...)
  path: string;        // absolute path to the original file
  rel?: string;        // path relative to the project file (written by Rust save_project)
  name: string;        // file name for display
  width: number;       // pixel width AFTER EXIF orientation is applied
  height: number;      // pixel height AFTER EXIF orientation is applied
  missing?: boolean;   // set by load_project when the file cannot be found
}

export interface Crop {
  zoom: number;    // >= 1. 1 = photo just covers its cell
  offsetX: number; // 0..1, which part of the overflow is visible (0.5 = centred)
  offsetY: number; // 0..1
}

export interface Item {
  id: string;      // stable unique id (e.g. "i1")
  assetId: string;
  crop: Crop;
}

export interface Project {
  version: 1;
  arrange: { mode: LayoutMode; template: Template; gap: number; margin: number; background: string };
  frame: { shape: FrameShape; fit: FitMode };
  export: { longEdge: number; format: ExportFormat; quality: number };
  assets: Asset[];   // everything in the tray
  items: Item[];     // what is in the collage, in arrangement order
}

/** One rectangle produced by the layout engine, in document units. */
export interface Cell {
  x: number; y: number; w: number; h: number;
  itemIndex: number; // index into project.items, or -1 for an empty grid cell
}

export interface LayoutResult {
  width: number;    // always DOC_WIDTH
  height: number;
  cells: Cell[];
  overflow: number; // number of items that did not fit (grid mode); 0 in auto mode
}

export function defaultProject(): Project {
  return {
    version: 1,
    arrange: { mode: 'auto', template: '2x2', gap: 24, margin: 48, background: '#ffffff' },
    frame: { shape: 'free', fit: 'fill' },
    export: { longEdge: 3000, format: 'jpeg', quality: 92 },
    assets: [],
    items: [],
  };
}

export const defaultCrop = (): Crop => ({ zoom: 1, offsetX: 0.5, offsetY: 0.5 });

/**
 * Where a photo is drawn for a given cell (same maths in TS preview and Rust export).
 * imgW/imgH = oriented image size in any unit; returns the destination rect of the WHOLE
 * image in document units. Caller clips to the cell.
 */
export function photoPlacement(cell: { x: number; y: number; w: number; h: number }, imgW: number, imgH: number, crop: Crop) {
  const s = Math.max(cell.w / imgW, cell.h / imgH) * Math.max(1, crop.zoom);
  const w = imgW * s, h = imgH * s;
  return { x: cell.x - (w - cell.w) * crop.offsetX, y: cell.y - (h - cell.h) * crop.offsetY, w, h };
}
