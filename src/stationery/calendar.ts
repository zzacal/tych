// Monthwise calendar — a stationery plugin (v8). PURE: no DOM, no store, no Konva.
//
// What it owns:
//   * the date maths (dayOfWeek / daysInMonth / monthGrid) — the dates are DERIVED, never stored, so a calendar
//     cannot show a wrong date;
//   * the sheet + month-cell geometry (buildCalendar) — sheets tile the workspace, each month cell is split in
//     half, the date grid fills exactly one half and the other half is left empty for the user's photos;
//   * the drawing geometry of one grid (gridLayout) — used by render.ts for the preview AND (through
//     rasterizeItem) for the export, so both are identical by construction.
import { defaultStyle, type CalendarProps, type FrameRect, type Item, type Sheet } from '../model';

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;
/** Index 0 = Sunday (JS convention). English only, by design — see CONTRACT.md v8. */
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** Long edge of one sheet in document units. */
export const SHEET_LONG = 3000;
/** Space between sheets on the workspace, as a fraction of the sheet's long edge. */
const GUTTER_FRACTION = 0.08;
/** How many months fit on one sheet — divisors of 12 only, so the 12 months always fill whole sheets. */
export const MONTHS_PER_SHEET = [1, 2, 3, 4, 6, 12] as const;
export type MonthsPerSheet = (typeof MONTHS_PER_SHEET)[number];

export const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** Days in `month` (1..12) of `year`. */
export function daysInMonth(year: number, month: number): number {
  return month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
}

/**
 * Day of week of a proleptic-Gregorian date, 0 = Sunday (Sakamoto's method; exact, no Date/time-zone involved —
 * `new Date()` would shift dates for users west of UTC and mangles years < 100).
 */
export function dayOfWeek(year: number, month: number, day: number): number {
  const t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const y = month < 3 ? year - 1 : year;
  return (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + t[month - 1] + day) % 7;
}

export interface MonthGrid {
  title: string;                   // "January 2026"
  dayNames: string[];              // 7 entries, in column order (weekStart first)
  weeks: (number | null)[][];      // rows × 7, null = empty cell
  rows: number;
}

/** The month's dates arranged in day-of-week columns. `weekStart`: 0 = Sunday, 1 = Monday. */
export function monthGrid(year: number, month: number, weekStart: 0 | 1 = 1): MonthGrid {
  const n = daysInMonth(year, month);
  const lead = (dayOfWeek(year, month, 1) - weekStart + 7) % 7;
  const rows = Math.ceil((lead + n) / 7);
  const weeks: (number | null)[][] = [];
  for (let r = 0; r < rows; r++) {
    const week: (number | null)[] = [];
    for (let c = 0; c < 7; c++) {
      const day = r * 7 + c - lead + 1;
      week.push(day >= 1 && day <= n ? day : null);
    }
    weeks.push(week);
  }
  return {
    title: `${MONTH_NAMES[month - 1]} ${year}`,
    dayNames: Array.from({ length: 7 }, (_, c) => DAY_NAMES[(c + weekStart) % 7]),
    weeks,
    rows,
  };
}

// ---------------------------------------------------------------- drawing geometry

export interface GridCell { day: number; x: number; y: number; w: number; h: number }
export interface GridLayout {
  title: { x: number; y: number; w: number; h: number; fontSize: number } | null;
  dayNames: { x: number; y: number; w: number; h: number; text: string }[];
  rule: { x: number; y: number; w: number; thickness: number } | null;   // hairline under the weekday row
  headerFontSize: number;
  dateFontSize: number;
  cells: GridCell[];
}

/** Week rows every month is laid out for: the most a month can need (31 days starting on the last column). */
export const GRID_ROWS = 6;

/**
 * Where everything sits inside a w×h calendar item (local coordinates, 0,0 = top-left of the item).
 * Proportional to the item, so resizing a grid just rescales it.
 * The layout is the SAME for every month: it always reserves GRID_ROWS week rows, so the heading, the weekday row,
 * the first week, the row height and the font sizes are identical whether a month needs 4, 5 or 6 rows — months
 * side by side line up, and a shorter month simply leaves its last row(s) empty.
 */
export function gridLayout(w: number, h: number, grid: MonthGrid, showTitle: boolean): GridLayout {
  const pad = Math.min(w, h) * 0.06;
  const innerW = Math.max(1, w - 2 * pad);
  const innerH = Math.max(1, h - 2 * pad);
  const titleH = showTitle ? innerH * 0.17 : 0;
  const below = Math.max(1, innerH - titleH);
  // weekday row ≈ 70 % of a date row, then GRID_ROWS date rows share what is left (never grid.rows — see above)
  const headerH = below / (GRID_ROWS + 0.7) * 0.7;
  const cellH = (below - headerH) / GRID_ROWS;
  const cellW = innerW / 7;
  const gridY = pad + titleH + headerH;
  const cells: GridCell[] = [];
  grid.weeks.forEach((week, r) => week.forEach((day, c) => {
    if (day == null) return;
    cells.push({ day, x: pad + c * cellW, y: gridY + r * cellH, w: cellW, h: cellH });
  }));
  return {
    title: showTitle ? { x: pad, y: pad, w: innerW, h: titleH, fontSize: Math.max(1, titleH * 0.58) } : null,
    dayNames: grid.dayNames.map((text, c) => ({ x: pad + c * cellW, y: pad + titleH, w: cellW, h: headerH, text })),
    rule: { x: pad, y: gridY, w: innerW, thickness: Math.max(0.5, Math.min(w, h) * 0.0035) },
    headerFontSize: Math.max(1, Math.min(headerH * 0.62, cellW * 0.26)),
    dateFontSize: Math.max(1, Math.min(cellH * 0.5, cellW * 0.44)),
    cells,
  };
}

// ---------------------------------------------------------------- sheet / cell geometry

export interface CalendarOptions {
  year: number;
  monthsPerSheet: MonthsPerSheet;
  ratioW: number;            // media aspect, e.g. 3 : 2
  ratioH: number;
  weekStart: 0 | 1;
  fontFamily: string;
  color: string;
  showTitle: boolean;
  /** Put the date grid in the FIRST half of each month cell (top / left) instead of the second. */
  gridFirstHalf: boolean;
}

export function defaultCalendarOptions(): CalendarOptions {
  return {
    year: new Date().getFullYear() + 1,
    monthsPerSheet: 1,
    ratioW: 3, ratioH: 2,
    weekStart: 1,
    fontFamily: 'Georgia',
    color: '#111111',
    showTitle: true,
    gridFirstHalf: false,
  };
}

const r = Math.round;
const clampInt = (v: unknown, lo: number, hi: number, fallback: number) =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, r(v))) : fallback);

/** Validate options coming from a project file / the UI. Unknown or impossible values fall back to the default. */
export function normalizeCalendarOptions(raw: unknown): CalendarOptions {
  const d = defaultCalendarOptions();
  const o = (raw ?? {}) as Partial<CalendarOptions>;
  const mps = MONTHS_PER_SHEET.includes(o.monthsPerSheet as MonthsPerSheet) ? (o.monthsPerSheet as MonthsPerSheet) : d.monthsPerSheet;
  const ratio = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  return {
    year: clampInt(o.year, 1, 9999, d.year),
    monthsPerSheet: mps,
    ratioW: ratio(o.ratioW, d.ratioW),
    ratioH: ratio(o.ratioH, d.ratioH),
    weekStart: o.weekStart === 0 ? 0 : 1,
    fontFamily: typeof o.fontFamily === 'string' && o.fontFamily.trim() ? o.fontFamily : d.fontFamily,
    color: typeof o.color === 'string' && o.color ? o.color : d.color,
    showTitle: typeof o.showTitle === 'boolean' ? o.showTitle : d.showTitle,
    gridFirstHalf: typeof o.gridFirstHalf === 'boolean' ? o.gridFirstHalf : d.gridFirstHalf,
  };
}

export const sheetCount = (monthsPerSheet: MonthsPerSheet) => 12 / monthsPerSheet;

/** Sheet size in document units from the media aspect (long edge = SHEET_LONG). */
export function sheetSize(ratioW: number, ratioH: number): { w: number; h: number } {
  return ratioW >= ratioH
    ? { w: SHEET_LONG, h: Math.max(1, r(SHEET_LONG * ratioH / ratioW)) }
    : { w: Math.max(1, r(SHEET_LONG * ratioW / ratioH)), h: SHEET_LONG };
}

/**
 * How `m` month cells are laid out on a w×h sheet: the rows × cols split (rows*cols = m) whose cell comes out
 * closest to square, so months never end up as extreme slivers. Ties go to more rows (a portrait stack).
 */
export function cellGrid(m: number, w: number, h: number): { rows: number; cols: number } {
  let best = { rows: m, cols: 1 }, bestScore = Infinity;
  for (let rows = 1; rows <= m; rows++) {
    if (m % rows) continue;
    const cols = m / rows;
    const score = Math.abs(Math.log((w / cols) / (h / rows)));
    if (score < bestScore - 1e-12) { bestScore = score; best = { rows, cols }; }
  }
  return best;
}

/**
 * The half of `cell` that holds the date grid: the cell is split across its LONGER axis, so the grid keeps a
 * sensible shape — bottom half of a portrait cell, right half of a landscape one (`gridFirstHalf` → top / left).
 * The two halves differ by at most one unit when the cell has an odd size; "exactly half" within integer geometry.
 */
export function gridHalf(cell: { x: number; y: number; w: number; h: number }, gridFirstHalf: boolean): FrameRect {
  if (cell.w >= cell.h) {
    const left = r(cell.w / 2);
    return gridFirstHalf
      ? { x: cell.x, y: cell.y, w: left, h: cell.h, rotation: 0 }
      : { x: cell.x + left, y: cell.y, w: cell.w - left, h: cell.h, rotation: 0 };
  }
  const top = r(cell.h / 2);
  return gridFirstHalf
    ? { x: cell.x, y: cell.y, w: cell.w, h: top, rotation: 0 }
    : { x: cell.x, y: cell.y + top, w: cell.w, h: cell.h - top, rotation: 0 };
}

/** The other half — where the user's photos go. Not an item; the inspector only reports it. */
export function photoHalf(cell: { x: number; y: number; w: number; h: number }, gridFirstHalf: boolean): FrameRect {
  return gridHalf(cell, !gridFirstHalf);
}

/** Month cells of sheet `index`, in reading order (left→right, top→bottom). */
export function monthCells(o: CalendarOptions, index: number): { month: number; cell: FrameRect }[] {
  const { w, h } = sheetSize(o.ratioW, o.ratioH);
  const gut = r(SHEET_LONG * GUTTER_FRACTION);
  const n = sheetCount(o.monthsPerSheet);
  const cols = Math.ceil(Math.sqrt(n));
  const sx = (index % cols) * (w + gut);
  const sy = Math.floor(index / cols) * (h + gut);
  const g = cellGrid(o.monthsPerSheet, w, h);
  const out: { month: number; cell: FrameRect }[] = [];
  for (let j = 0; j < o.monthsPerSheet; j++) {
    const cc = j % g.cols, cr = Math.floor(j / g.cols);
    const x0 = sx + r((cc * w) / g.cols), x1 = sx + r(((cc + 1) * w) / g.cols);
    const y0 = sy + r((cr * h) / g.rows), y1 = sy + r(((cr + 1) * h) / g.rows);
    out.push({ month: index * o.monthsPerSheet + j + 1, cell: { x: x0, y: y0, w: x1 - x0, h: y1 - y0, rotation: 0 } });
  }
  return out;
}

const dash = '\u2013';   // en dash
/** "January" / "January–February" / "January–December" / the year when a sheet holds all twelve. */
export function sheetLabel(o: CalendarOptions, index: number): string {
  if (o.monthsPerSheet === 12) return String(o.year);
  const first = index * o.monthsPerSheet + 1;
  const last = first + o.monthsPerSheet - 1;
  return first === last ? MONTH_NAMES[first - 1] : `${MONTH_NAMES[first - 1]}${dash}${MONTH_NAMES[last - 1]}`;
}

export interface CalendarBuild { sheets: Sheet[]; items: Item[] }

/**
 * The whole calendar: one sheet per group of months, one immutable date grid filling half of every month cell.
 * No photo items are created — the other half of each cell is left empty for the user to fill freely.
 */
export function buildCalendar(o: CalendarOptions, mk: { sheetId(): string; itemId(): string }): CalendarBuild {
  const n = sheetCount(o.monthsPerSheet);
  const { w, h } = sheetSize(o.ratioW, o.ratioH);
  const gut = r(SHEET_LONG * GUTTER_FRACTION);
  const cols = Math.ceil(Math.sqrt(n));
  const sheets: Sheet[] = [];
  const items: Item[] = [];
  for (let i = 0; i < n; i++) {
    const cells = monthCells(o, i);
    sheets.push({
      id: mk.sheetId(), label: sheetLabel(o, i),
      x: (i % cols) * (w + gut), y: Math.floor(i / cols) * (h + gut), w, h,
      // the photo half of every month: margin guides are drawn inside each of them
      areas: cells.map(({ cell }) => { const a = photoHalf(cell, o.gridFirstHalf); return { x: a.x, y: a.y, w: a.w, h: a.h }; }),
    });
    for (const { month, cell } of cells) {
      const calendar: CalendarProps = {
        year: o.year, month, weekStart: o.weekStart,
        fontFamily: o.fontFamily, color: o.color, showTitle: o.showTitle,
      };
      items.push({
        id: mk.itemId(), kind: 'calendar', frame: gridHalf(cell, o.gridFirstHalf), style: defaultStyle(),
        locked: false, groupId: null, hidden: false, calendar,
      });
    }
  }
  return { sheets, items };
}
