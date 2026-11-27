// Stationery — the extensible set of printed-product layouts (v8).
//
// A "stationery" is a self-contained plugin that generates SHEETS (printable rectangles tiled across the infinite
// workspace) plus its own immutable items, and nothing else. It never touches the rest of tych: no mode, no special
// cases in the editor. Once generated, everything it produced is ordinary tych content — selectable, movable,
// stylable, deletable — and the user fills the empty half of each sheet with photos in the usual way.
//
// Adding one (e.g. postcard, poster, paper ad) = write a module exporting a StationeryDef and register it below.
// The inspector builds its whole panel from `fields`, so a new plugin needs NO UI code.
import type { Item, ItemKind, ItemPatch, Sheet } from '../model';
import {
  buildCalendar, defaultCalendarOptions, MONTHS_PER_SHEET, normalizeCalendarOptions, sheetCount,
  type CalendarOptions,
} from './calendar';

/** How a plugin option is edited, and what changing it does. */
export type FieldKind = 'number' | 'select' | 'font' | 'color' | 'checkbox';

export interface Field {
  key: string;
  label: string;
  kind: FieldKind;
  /**
   * 'geometry' = changing it REBUILDS the sheets and the plugin's items (the user's photos stay exactly where
   * they are); 'style' = applied to the existing items in place, so nothing moves.
   */
  effect: 'geometry' | 'style';
  min?: number;
  max?: number;
  step?: number;
  options?: [string, string][];   // select only: [value, label]
  title?: string;                 // tooltip
}

/** Ids for the things a build creates. The store supplies them so ids stay unique across the project. */
export interface IdSource { sheetId(): string; itemId(): string }

export interface StationeryDef<O = Record<string, unknown>> {
  id: string;
  label: string;
  /** Item kinds this plugin owns; rebuilding / removing it only ever deletes items of these kinds. */
  itemKinds: ItemKind[];
  fields: Field[];
  defaults(): O;
  /** Validate anything (project file, UI input) into usable options. */
  normalize(raw: unknown): O;
  build(options: O, ids: IdSource): { sheets: Sheet[]; items: Item[] };
  /** Patch applied to existing owned items when only 'style' fields changed (no geometry rebuild). */
  stylePatch(options: O): ItemPatch;
  /** One line for the inspector, e.g. "12 sheets · 1 month each". */
  describe(options: O): string;
  /** Base name for exported sheet files, e.g. "calendar-2026". */
  exportBaseName(options: O): string;
}

export const CALENDAR_MONTHWISE = 'calendar-monthwise';

const calendarDef: StationeryDef<CalendarOptions> = {
  id: CALENDAR_MONTHWISE,
  label: 'Calendar (monthwise)',
  itemKinds: ['calendar'],
  fields: [
    { key: 'year', label: 'Year', kind: 'number', effect: 'geometry', min: 1, max: 9999, step: 1, title: 'All twelve months of this year' },
    {
      key: 'monthsPerSheet', label: 'Months per sheet', kind: 'select', effect: 'geometry',
      options: MONTHS_PER_SHEET.map(m => [String(m), `${m} (${sheetCount(m)} sheet${sheetCount(m) === 1 ? '' : 's'})`] as [string, string]),
      title: 'Divisors of 12 only, so the year always fills whole sheets',
    },
    { key: 'ratioW', label: 'Media ratio W', kind: 'number', effect: 'geometry', min: 0.01, step: 0.01, title: 'Aspect of the printed sheet, e.g. 3 : 2' },
    { key: 'ratioH', label: 'Media ratio H', kind: 'number', effect: 'geometry', min: 0.01, step: 0.01 },
    { key: 'gridFirstHalf', label: 'Dates in first half', kind: 'checkbox', effect: 'geometry', title: 'Put the date grid in the top / left half instead of the bottom / right half' },
    { key: 'fontFamily', label: 'Font', kind: 'font', effect: 'style', title: 'One font for the whole calendar' },
    { key: 'color', label: 'Colour', kind: 'color', effect: 'style' },
    { key: 'showTitle', label: 'Month heading', kind: 'checkbox', effect: 'style' },
    { key: 'weekStart', label: 'Week starts', kind: 'select', effect: 'style', options: [['1', 'Monday'], ['0', 'Sunday']] },
  ],
  defaults: defaultCalendarOptions,
  normalize: normalizeCalendarOptions,
  build: (o, ids) => buildCalendar(o, ids),
  stylePatch: (o) => ({ calendar: { fontFamily: o.fontFamily, color: o.color, showTitle: o.showTitle, weekStart: o.weekStart } }),
  describe: (o) => {
    const n = sheetCount(o.monthsPerSheet);
    return `${n} sheet${n === 1 ? '' : 's'} · ${o.monthsPerSheet} month${o.monthsPerSheet === 1 ? '' : 's'} each · ${o.year}`;
  },
  exportBaseName: (o) => `calendar-${o.year}`,
};

/**
 * A plugin with its option type erased. Options live in the project as plain JSON (`StationeryState.options`)
 * and every def validates its own through `normalize`, so the store can stay generic.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyStationeryDef = StationeryDef<any>;

const REGISTRY: AnyStationeryDef[] = [calendarDef];

/** Every registered stationery, in menu order. */
export const listStationery = (): readonly AnyStationeryDef[] => REGISTRY;

/** A plugin by id, or undefined when a project names one this build does not have. */
export const getStationery = (id: string | null | undefined): AnyStationeryDef | undefined =>
  REGISTRY.find(d => d.id === id);

/** Item kinds owned by any stationery plugin (these are never created by the normal editor). */
export const stationeryItemKinds = (): ItemKind[] => [...new Set(REGISTRY.flatMap(d => d.itemKinds))];
