// Shared data model (v3). SINGLE SOURCE OF TRUTH — do not change without updating CONTRACT.md.
// Infinite workspace: items live anywhere in unbounded document space (units ≈ px at 100% zoom).
// There is NO canvas boundary unless the user adds an optional frame (Project.canvas.frame).
// Export region = the frame if set, else the bounds of all visible items + canvas.padding (see exportRegion()).
// "Arrange" (auto rows / grids) is a one-shot action that rewrites item frames.
// Output pixel size is NOT part of the document; it is an export parameter (export.longEdge).

/** Width used by Arrange when there is no frame (and for the first import). */
export const ARRANGE_WIDTH = 3000;

export type ItemKind = 'photo' | 'text';
export type Template = 'auto-rows' | 'grid-auto';
export type FitMode = 'fill' | 'pad';
/** How a photo sits in its own frame: cover = fills the frame (cropped), contain = whole photo visible (letterboxed). */
export type PhotoFit = 'cover' | 'contain';
export type ExportFormat = 'png' | 'jpeg';
export type AlignOp = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom';
export type ZOp = 'front' | 'back' | 'forward' | 'backward';

export interface Asset {
  id: string;          // stable unique id ("a1", "a2", ...)
  path: string;        // absolute path to the original file
  rel?: string;        // path relative to the project file (written by Rust save_project)
  name: string;        // file name for display
  width: number;       // pixel width AFTER EXIF orientation
  height: number;      // pixel height AFTER EXIF orientation
  missing?: boolean;   // set by load_project when the file cannot be found
  takenAt?: string;    // ISO date from EXIF DateTimeOriginal when available (set by Rust import_images)
}

/** Unrotated rectangle in document units; rotation = degrees CLOCKWISE about the rect centre. */
export interface FrameRect { x: number; y: number; w: number; h: number; rotation: number }

export interface Crop {
  zoom: number;    // >= 1. 1 = photo just covers its frame
  offsetX: number; // 0..1, which part of the overflow is visible (0.5 = centred)
  offsetY: number; // 0..1
}

/** Photo adjustments. brightness/contrast/saturation in -1..1, 0 = unchanged. Maths: see applyAdjustPixel(). */
export interface Adjust { brightness: number; contrast: number; saturation: number; grayscale: boolean; flipX: boolean; flipY: boolean }

/** Drop shadow, sizes in document units. Shape = the item's (rounded) frame, offset, gaussian-blurred with sigma = blur/2. */
export interface Shadow { enabled: boolean; color: string; opacity: number; blur: number; offsetX: number; offsetY: number }

/**
 * Styling shared by all kinds.
 * opacity 0..1 applies to the whole item incl. border (shadow opacity is multiplied by it).
 * borderWidth (doc units) is an INNER stroke along the frame edge; radius (doc units) rounds the frame corners
 * and clips photo + border. Text ignores border/radius (shadow + opacity apply to glyphs).
 */
export interface Style { opacity: number; borderWidth: number; borderColor: string; radius: number; shadow: Shadow }

export interface TextProps {
  content: string;
  fontFamily: string;      // any installed font name or CSS generic family
  fontSize: number;        // document units
  color: string;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  lineHeight: number;      // multiple of fontSize
}

export interface Item {
  id: string;          // stable unique id ("i1", ...)
  kind: ItemKind;
  frame: FrameRect;
  style: Style;
  locked: boolean;     // locked items cannot be selected/moved on the canvas (select via the layers list)
  groupId: string | null; // layout group created by Arrange (see LayoutGroup); null = free item
  hidden: boolean;     // hidden items are not drawn and not exported
  // photo only
  assetId?: string;
  crop?: Crop;
  fit?: PhotoFit;      // default 'cover'
  adjust?: Adjust;
  // text only
  text?: TextProps;
}

/** Deep-partial patch for actions.updateItem (kind, id, assetId are not patchable — use replacePhoto). */
export interface ItemPatch {
  frame?: Partial<FrameRect>;
  style?: Partial<Omit<Style, 'shadow'>> & { shadow?: Partial<Shadow> };
  crop?: Partial<Crop>;
  adjust?: Partial<Adjust>;
  text?: Partial<TextProps>;
  locked?: boolean;
  hidden?: boolean;
  fit?: PhotoFit;
}

/**
 * An editable arrangement produced by Arrange. Its settings can be changed live (re-runs the layout over itemIds in
 * order inside region). Dragging a gutter edits member frames directly (settings stay). Moving/resizing a member by
 * hand detaches it (removes it from itemIds and clears its groupId). Groups with < 2 members are dissolved.
 */
export interface LayoutGroup {
  id: string;                 // "g1", ...
  template: Template;
  gap: number; margin: number; radius: number; fit: FitMode;
  region: { x: number; y: number; w: number; h: number };   // area the layout fills (frame or computed)
  itemIds: string[];          // layout order
}

/** Optional export frame ("constrain the canvas"), axis-aligned, document units. */
export interface CanvasFrame { x: number; y: number; w: number; h: number }

export interface Project {
  version: 3;
  canvas: {
    frame: CanvasFrame | null;    // null = unconstrained (default)
    background: string | null;    // '#rrggbb', or null = transparent (PNG; JPEG flattens onto white)
    padding: number;              // space around content in the export region when unconstrained
  };
  arrange: { template: Template; gap: number; margin: number; fit: FitMode; resizeFrame: boolean }; // settings for the Arrange action
  export: { longEdge: number; format: ExportFormat; quality: number };
  assets: Asset[];   // everything in the tray (a photo can be used by several items)
  items: Item[];     // z-order: first = bottom, last = top
  groups: LayoutGroup[];
}

export function defaultProject(): Project {
  return {
    version: 3,
    canvas: { frame: null, background: '#ffffff', padding: 48 },
    arrange: { template: 'auto-rows', gap: 24, margin: 48, fit: 'fill', resizeFrame: true },
    export: { longEdge: 3000, format: 'jpeg', quality: 92 },
    assets: [],
    items: [],
    groups: [],
  };
}

export const defaultCrop = (): Crop => ({ zoom: 1, offsetX: 0.5, offsetY: 0.5 });
export const defaultAdjust = (): Adjust => ({ brightness: 0, contrast: 0, saturation: 0, grayscale: false, flipX: false, flipY: false });
export const defaultShadow = (): Shadow => ({ enabled: false, color: '#000000', opacity: 0.35, blur: 30, offsetX: 0, offsetY: 12 });
export const defaultStyle = (): Style => ({ opacity: 1, borderWidth: 0, borderColor: '#ffffff', radius: 0, shadow: defaultShadow() });
export const defaultText = (): TextProps => ({
  content: 'Text', fontFamily: 'Georgia', fontSize: 120, color: '#111111', bold: false, italic: false, align: 'center', lineHeight: 1.2,
});
/** Valid arrange/group templates (see "Loading old files" in CONTRACT.md: unknown → 'grid-auto'). */
const VALID_TEMPLATES: Template[] = ['auto-rows', 'grid-auto'];
const validTemplate = (t: unknown, fallback: Template): Template => (VALID_TEMPLATES.includes(t as Template) ? (t as Template) : fallback);

/**
 * Fill in fields missing from older/partial project files. Items without frames get w=h=0 (the store re-arranges
 * those). "Loading old files" rules (CONTRACT.md): items with kind 'shape' are dropped; lockPosition: true becomes
 * locked: true; unknown arrange/group templates fall back to 'grid-auto'; export format 'webp' becomes 'png';
 * canvas.backgroundImage is ignored.
 */
export function normalizeProject(p: Partial<Omit<Project, 'items' | 'version'>> & { version?: number; items?: Partial<Item>[] }): Project {
  const d = defaultProject();
  const items = (p.items ?? [])
    .filter((it) => (it as { kind?: string }).kind !== 'shape')
    .map((it, n) => {
      const kind: ItemKind = it.kind ?? 'photo';
      const legacyLockPosition = !!(it as { lockPosition?: boolean }).lockPosition;
      const base: Item = {
        id: it.id ?? `i${n + 1}`, kind,
        frame: { x: 0, y: 0, w: 0, h: 0, rotation: 0, ...(it.frame ?? {}) },
        style: { ...defaultStyle(), ...(it.style ?? {}), shadow: { ...defaultShadow(), ...(it.style?.shadow ?? {}) } },
        locked: (it.locked ?? false) || legacyLockPosition, hidden: it.hidden ?? false,
        groupId: it.groupId ?? null,
      };
      if (kind === 'photo') { base.assetId = it.assetId; base.crop = { ...defaultCrop(), ...(it.crop ?? {}) }; base.fit = it.fit ?? 'cover'; base.adjust = { ...defaultAdjust(), ...(it.adjust ?? {}) }; }
      if (kind === 'text') base.text = { ...defaultText(), ...(it.text ?? {}) };
      return base;
    });
  // v2 files had canvas {height, background} with an implicit 0..3000 wide canvas → becomes an explicit frame.
  // canvas.backgroundImage (v4) is ignored — the feature is cut.
  const c = (p.canvas ?? {}) as Partial<Project['canvas']> & { height?: number };
  const frame = c.frame !== undefined ? c.frame : typeof c.height === 'number' ? { x: 0, y: 0, w: ARRANGE_WIDTH, h: c.height } : d.canvas.frame;
  const a = (p.arrange ?? {}) as Partial<Project['arrange']> & { resizeCanvas?: boolean };
  const exp = (p.export ?? {}) as Partial<Omit<Project['export'], 'format'>> & { format?: string };
  const groups = ((p as { groups?: LayoutGroup[] }).groups ?? []).map((g) => ({ ...g, template: validTemplate(g?.template, 'grid-auto') }));
  return {
    version: 3,
    canvas: { frame, background: c.background !== undefined ? c.background : d.canvas.background, padding: c.padding ?? d.canvas.padding },
    arrange: {
      ...d.arrange, ...a,
      template: validTemplate(a.template, 'grid-auto'),
      resizeFrame: a.resizeFrame ?? a.resizeCanvas ?? d.arrange.resizeFrame,
    },
    export: { ...d.export, ...exp, format: exp.format === 'webp' ? 'png' : ((exp.format as ExportFormat | undefined) ?? d.export.format) },
    assets: p.assets ?? [],
    items,
    groups,
  };
}

/**
 * Where the WHOLE photo is drawn relative to its frame, in the frame's unrotated coordinate space
 * (same maths in TS preview and Rust export). Caller clips to the frame (with radius).
 */
export function photoPlacement(frame: { x: number; y: number; w: number; h: number }, imgW: number, imgH: number, crop: Crop, fit: PhotoFit = 'cover') {
  // cover: scale to cover the frame; contain: scale to fit inside (same offset formula centres/positions the letterbox).
  const base = fit === 'contain' ? Math.min(frame.w / imgW, frame.h / imgH) : Math.max(frame.w / imgW, frame.h / imgH);
  const s = base * Math.max(1, crop.zoom);
  const w = imgW * s, h = imgH * s;
  return { x: frame.x - (w - frame.w) * crop.offsetX, y: frame.y - (h - frame.h) * crop.offsetY, w, h };
}

/** Axis-aligned bounding box of a rotated frame. */
export function rotatedBounds(f: FrameRect) {
  const r = (f.rotation * Math.PI) / 180, c = Math.abs(Math.cos(r)), s = Math.abs(Math.sin(r));
  const bw = f.w * c + f.h * s, bh = f.w * s + f.h * c, cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  return { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh };
}

/**
 * Photo adjustment maths, channels 0..1 (sRGB, no linearisation). Rust export implements the SAME formula.
 * Order: brightness (add), contrast (around 0.5), saturation (around Rec.709 luma), grayscale, clamp.
 * Flip is geometric and applied to the source image before cropping.
 */
export function applyAdjustPixel(r: number, g: number, b: number, a: Adjust): [number, number, number] {
  r += a.brightness; g += a.brightness; b += a.brightness;
  const k = 1 + a.contrast;
  r = (r - 0.5) * k + 0.5; g = (g - 0.5) * k + 0.5; b = (b - 0.5) * k + 0.5;
  let l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const s = 1 + a.saturation;
  r = l + (r - l) * s; g = l + (g - l) * s; b = l + (b - l) * s;
  if (a.grayscale) { l = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = g = b = l; }
  const c = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  return [c(r), c(g), c(b)];
}

export const isNeutralAdjust = (a?: Adjust) =>
  !a || (a.brightness === 0 && a.contrast === 0 && a.saturation === 0 && !a.grayscale && !a.flipX && !a.flipY);

/** Union of rotatedBounds of the given items (null if none). */
export function contentBounds(items: readonly Item[]): CanvasFrame | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) {
    if (it.hidden || it.frame.w <= 0 || it.frame.h <= 0) continue;
    const b = rotatedBounds(it.frame);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** What gets exported: the frame, else visible content bounds + padding (null when there is nothing to export). */
export function exportRegion(p: Readonly<Project>): CanvasFrame | null {
  if (p.canvas.frame) return p.canvas.frame;
  const b = contentBounds(p.items);
  if (!b) return null;
  const pad = p.canvas.padding;
  return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
}

/** Output pixel size for a region (same formula as the Rust export). */
export function outputSizeFor(region: { w: number; h: number }, longEdge: number) {
  const k = longEdge / Math.max(region.w, region.h, 1e-9);
  return { k, w: Math.max(1, Math.round(region.w * k)), h: Math.max(1, Math.round(region.h * k)) };
}
