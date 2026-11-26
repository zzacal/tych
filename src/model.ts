// Shared data model. SINGLE SOURCE OF TRUTH for all modules — do not change without updating CONTRACT.md.
// All geometry is in document units: fixed width DOC_WIDTH, height derived by the layout engine.
// Output pixel size is NOT part of the layout; it is an export parameter (export.longEdge).

export const DOC_WIDTH = 3000;

// 'free' (default): every photo has its own frame — move/resize/rotate anywhere.
// 'auto' / 'grid': frames are derived live from photo order + settings.
export type LayoutMode = 'free' | 'auto' | 'grid';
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

/** Unrotated rectangle in document units; rotation is degrees CLOCKWISE about the rect centre. */
export interface FrameRect { x: number; y: number; w: number; h: number; rotation: number }

export interface Item {
  id: string;      // stable unique id (e.g. "i1")
  assetId: string;
  crop: Crop;
  frame?: FrameRect; // used in 'free' mode (store guarantees it is set there); ignored by auto/grid
}

export interface Project {
  version: 1;
  arrange: { mode: LayoutMode; template: Template; gap: number; margin: number; background: string };
  frame: { shape: FrameShape; fit: FitMode };   // fit is ignored in 'free' mode
  canvas: { height: number };                   // canvas height for 'free' mode when frame.shape === 'free'
  export: { longEdge: number; format: ExportFormat; quality: number };
  assets: Asset[];   // everything in the tray
  items: Item[];     // what is in the collage, in arrangement order (free mode: z-order, last = on top)
}

/** One rectangle produced by the layout engine, in document units. */
export interface Cell {
  x: number; y: number; w: number; h: number;   // unrotated rect
  rotation: number;  // degrees clockwise about the cell centre (always 0 in auto/grid)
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
    arrange: { mode: 'free', template: '2x2', gap: 24, margin: 48, background: '#ffffff' },
    frame: { shape: 'free', fit: 'fill' },
    canvas: { height: 2250 },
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

/** Fill in fields added after a project file was written (older saves have no canvas / frames). */
export function normalizeProject(p: Project): Project {
  const d = defaultProject();
  return {
    ...d, ...p,
    arrange: { ...d.arrange, ...p.arrange },
    frame: { ...d.frame, ...p.frame },
    canvas: { ...d.canvas, ...(p.canvas ?? {}) },
    export: { ...d.export, ...p.export },
  };
}

/** Axis-aligned bounding box of a rotated frame. */
export function rotatedBounds(f: FrameRect) {
  const r = (f.rotation * Math.PI) / 180, c = Math.abs(Math.cos(r)), s = Math.abs(Math.sin(r));
  const bw = f.w * c + f.h * s, bh = f.w * s + f.h * c, cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  return { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh };
}
