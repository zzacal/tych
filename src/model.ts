// Shared data model (v3). SINGLE SOURCE OF TRUTH — do not change without updating CONTRACT.md.
// Infinite workspace: items live anywhere in unbounded document space (units ≈ px at 100% zoom).
// There is NO canvas boundary unless the user adds an optional frame (Project.canvas.frame).
// Export region = the frame if set, else the bounds of all visible items + canvas.padding (see exportRegion()).
// "Arrange" (auto rows / grids) is a one-shot action that rewrites item frames.
// Output pixel size is NOT part of the document; it is an export parameter (export.longEdge).

/** Width used by Arrange when there is no frame (and for the first import). */
export const ARRANGE_WIDTH = 3000;

export type ItemKind = 'photo' | 'text' | 'calendar';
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

/**
 * A month grid (stationery item, v8). Its CONTENT is derived, never stored: the dates come from `year`/`month`
 * and `weekStart`, so a calendar can never show a wrong date. Only presentation is editable (font, colour,
 * heading), plus the frame like any other item. Layout maths: `src/stationery/calendar.ts` (monthGrid/gridLayout).
 */
export interface CalendarProps {
  year: number;            // 1..9999
  month: number;           // 1..12
  weekStart: 0 | 1;        // 0 = Sunday, 1 = Monday (default)
  fontFamily: string;      // one font for the whole calendar (see actions.setStationeryStyle)
  color: string;
  showTitle: boolean;      // month name + year heading above the grid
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
  // calendar only (stationery)
  calendar?: CalendarProps;
}

/** Deep-partial patch for actions.updateItem (kind, id, assetId are not patchable — use replacePhoto). */
export interface ItemPatch {
  frame?: Partial<FrameRect>;
  style?: Partial<Omit<Style, 'shadow'>> & { shadow?: Partial<Shadow> };
  crop?: Partial<Crop>;
  adjust?: Partial<Adjust>;
  text?: Partial<TextProps>;
  /** Presentation only — `year`/`month` are NOT patchable: a calendar's dates are derived and immutable. */
  calendar?: Partial<Pick<CalendarProps, 'fontFamily' | 'color' | 'showTitle' | 'weekStart'>>;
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

/**
 * One printable sheet of a stationery project (v8). Sheets tile the infinite workspace side by side; nothing about
 * the normal editing model changes — a sheet is just a rectangle with a name. "Export sheets" walks them in order
 * and writes one file per sheet (items are clipped to the sheet rect, exactly like the frame).
 */
export interface Sheet {
  id: string;      // "s1", ...
  label: string;   // shown above the sheet on the canvas and used in the exported file name
  x: number; y: number; w: number; h: number;
  /**
   * The parts of the sheet the plugin leaves to the user (a calendar: the photo half of every month). Only used
   * for the margin guides (sheetGuideBoxes), so each free area gets the same margin on all four sides.
   */
  areas?: { x: number; y: number; w: number; h: number }[];
}

/**
 * What the stationery plugin produced, kept so the inspector can show / rebuild it.
 * `kind` is a plugin id from the registry (`src/stationery/index.ts`); `options` is that plugin's own option
 * object (validated by the plugin when read — an unknown kind is simply dropped on load).
 */
export interface StationeryState { kind: string; options: Record<string, unknown> }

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
  sheets: Sheet[];             // v8 stationery: [] = a normal single-surface collage
  /** Margin guide distance (doc units) inside every sheet and free area; 0 = no guides. Not printed. */
  sheetMargin: number;
  stationery: StationeryState | null;   // v8: null = none
}

export function defaultProject(): Project {
  return {
    version: 3,
    canvas: { frame: null, background: '#ffffff', padding: 48 },
    arrange: { template: 'auto-rows', gap: 24, margin: 48, fit: 'fill', resizeFrame: true },
    export: { longEdge: 3000, format: 'jpeg', quality: 100 },
    assets: [],
    items: [],
    groups: [],
    sheets: [],
    sheetMargin: 100,
    stationery: null,
  };
}

export const defaultCrop = (): Crop => ({ zoom: 1, offsetX: 0.5, offsetY: 0.5 });
export const defaultAdjust = (): Adjust => ({ brightness: 0, contrast: 0, saturation: 0, grayscale: false, flipX: false, flipY: false });
export const defaultShadow = (): Shadow => ({ enabled: false, color: '#000000', opacity: 0.35, blur: 30, offsetX: 0, offsetY: 12 });
export const defaultStyle = (): Style => ({ opacity: 1, borderWidth: 0, borderColor: '#ffffff', radius: 0, shadow: defaultShadow() });
export const defaultText = (): TextProps => ({
  content: 'Text', fontFamily: 'Georgia', fontSize: 120, color: '#111111', bold: false, italic: false, align: 'center', lineHeight: 1.2,
});
export const defaultCalendar = (): CalendarProps => ({
  year: new Date().getFullYear(), month: 1, weekStart: 1, fontFamily: 'Georgia', color: '#111111', showTitle: true,
});
/** Valid item kinds (anything else in a project file becomes a photo — see "Loading old files"). */
const VALID_KINDS: ItemKind[] = ['photo', 'text', 'calendar'];
/** Valid arrange/group templates (see "Loading old files" in CONTRACT.md: unknown → 'grid-auto'). */
const VALID_TEMPLATES: Template[] = ['auto-rows', 'grid-auto'];
const validTemplate = (t: unknown, fallback: Template): Template => (VALID_TEMPLATES.includes(t as Template) ? (t as Template) : fallback);

const int = (v: unknown, lo: number, hi: number, fallback: number) =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback);

/** Fill in / clamp a calendar's fields. year 1..9999, month 1..12; anything unusable falls back to the default. */
export function normalizeCalendar(c: Partial<CalendarProps> | undefined): CalendarProps {
  const d = defaultCalendar();
  return {
    year: int(c?.year, 1, 9999, d.year),
    month: int(c?.month, 1, 12, d.month),
    weekStart: c?.weekStart === 0 ? 0 : 1,
    fontFamily: typeof c?.fontFamily === 'string' && c.fontFamily.trim() ? c.fontFamily : d.fontFamily,
    color: typeof c?.color === 'string' && c.color ? c.color : d.color,
    showTitle: typeof c?.showTitle === 'boolean' ? c.showTitle : d.showTitle,
  };
}

/** Keep only well-formed sheets (finite rect, positive size); ids/labels are filled in when missing. */
function normalizeSheets(raw: unknown): Sheet[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is Partial<Sheet> => !!s && typeof s === 'object')
    .map((s, i) => {
      const areas = (Array.isArray(s.areas) ? s.areas : [])
        .filter((a) => !!a && [a.x, a.y, a.w, a.h].every(Number.isFinite) && a.w > 0 && a.h > 0)
        .map((a) => ({ x: a.x, y: a.y, w: a.w, h: a.h }));
      const sheet: Sheet = {
        id: typeof s.id === 'string' && s.id ? s.id : `s${i + 1}`,
        label: typeof s.label === 'string' ? s.label : `Sheet ${i + 1}`,
        x: Number(s.x), y: Number(s.y), w: Number(s.w), h: Number(s.h),
      };
      if (areas.length) sheet.areas = areas;
      return sheet;
    })
    .filter((s) => [s.x, s.y, s.w, s.h].every(Number.isFinite) && s.w > 0 && s.h > 0);
}

/** A stationery record survives only when it has a string kind and an object of options. */
function normalizeStationery(raw: unknown): StationeryState | null {
  const s = raw as Partial<StationeryState> | null | undefined;
  if (!s || typeof s !== 'object' || typeof s.kind !== 'string' || !s.kind) return null;
  const options = s.options && typeof s.options === 'object' && !Array.isArray(s.options) ? { ...s.options } : {};
  return { kind: s.kind, options: options as Record<string, unknown> };
}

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
      const kind: ItemKind = VALID_KINDS.includes(it.kind as ItemKind) ? (it.kind as ItemKind) : 'photo';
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
      if (kind === 'calendar') base.calendar = normalizeCalendar(it.calendar);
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
    sheets: normalizeSheets((p as { sheets?: unknown }).sheets),
    sheetMargin: int((p as { sheetMargin?: unknown }).sheetMargin, 0, 100000, d.sheetMargin),
    stationery: normalizeStationery((p as { stationery?: unknown }).stationery),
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
  const pad = p.canvas.padding;
  // v8: with stationery sheets, "everything" means every whole sheet (an overview of the set), not just the
  // bounds of the items lying on them. One file per sheet is the separate "Export sheets" path.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  if (b) { x0 = b.x; y0 = b.y; x1 = b.x + b.w; y1 = b.y + b.h; }
  for (const s of p.sheets) { x0 = Math.min(x0, s.x); y0 = Math.min(y0, s.y); x1 = Math.max(x1, s.x + s.w); y1 = Math.max(y1, s.y + s.h); }
  if (x0 === Infinity) return null;
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
}

/**
 * Margin guides (v8): every sheet, and every free area on it, inset by `sheetMargin` on all four sides. They are
 * drawn as thin non-printing lines and are snap targets, so photos dragged or resized near them land exactly on
 * the margin. A rect too small to hold the margin twice gives no guide; identical rects are listed once.
 */
export function sheetGuideBoxes(p: Readonly<Pick<Project, 'sheets' | 'sheetMargin'>>): CanvasFrame[] {
  const m = p.sheetMargin;
  if (!(m > 0)) return [];
  const out = new Map<string, CanvasFrame>();
  const add = (r: { x: number; y: number; w: number; h: number }) => {
    if (r.w <= 2 * m || r.h <= 2 * m) return;
    const b = { x: r.x + m, y: r.y + m, w: r.w - 2 * m, h: r.h - 2 * m };
    out.set(`${b.x},${b.y},${b.w},${b.h}`, b);
  };
  for (const s of p.sheets) { add(s); for (const a of s.areas ?? []) add(a); }
  return [...out.values()];
}

/** The sheet whose rect contains the point (the first one, sheets never overlap), else null. */
export function sheetAt(p: Readonly<Pick<Project, 'sheets'>>, x: number, y: number): Sheet | null {
  return p.sheets.find((s) => x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h) ?? null;
}

/** Output pixel size for a region (same formula as the Rust export). */
export function outputSizeFor(region: { w: number; h: number }, longEdge: number) {
  const k = longEdge / Math.max(region.w, region.h, 1e-9);
  return { k, w: Math.max(1, Math.round(region.w * k)), h: Math.max(1, Math.round(region.h * k)) };
}
