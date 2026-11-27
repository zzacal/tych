import { describe, expect, it } from 'vitest';
import {
  buildCalendar, cellGrid, dayOfWeek, daysInMonth, defaultCalendarOptions, gridHalf, gridLayout, isLeapYear,
  monthCells, monthGrid, normalizeCalendarOptions, photoHalf, sheetCount, sheetLabel, sheetSize, SHEET_LONG,
  type CalendarOptions,
} from './calendar';
import { getStationery, CALENDAR_MONTHWISE } from './index';

const ids = () => {
  let s = 0, i = 0;
  return { sheetId: () => `s${++s}`, itemId: () => `i${++i}` };
};
const opts = (o: Partial<CalendarOptions> = {}): CalendarOptions => ({ ...defaultCalendarOptions(), year: 2026, ...o });

describe('date maths', () => {
  it('knows leap years', () => {
    expect([2024, 2000, 2028].map(isLeapYear)).toEqual([true, true, true]);
    expect([2026, 1900, 2100].map(isLeapYear)).toEqual([false, false, false]);
  });
  it('days per month, February included', () => {
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2026, 1)).toBe(31);
    expect(daysInMonth(2026, 4)).toBe(30);
  });
  it('matches the weekday of known dates', () => {
    expect(dayOfWeek(2026, 1, 1)).toBe(4);    // Thursday
    expect(dayOfWeek(2026, 12, 25)).toBe(5);  // Friday
    expect(dayOfWeek(2000, 1, 1)).toBe(6);    // Saturday
    expect(dayOfWeek(2024, 2, 29)).toBe(4);   // Thursday
  });
  it('agrees with Date (UTC) across a whole year', () => {
    for (let m = 1; m <= 12; m++) {
      for (let d = 1; d <= daysInMonth(2026, m); d++) {
        expect(dayOfWeek(2026, m, d)).toBe(new Date(Date.UTC(2026, m - 1, d)).getUTCDay());
      }
    }
  });
});

describe('monthGrid', () => {
  it('puts every date in its day-of-week column (Monday start)', () => {
    const g = monthGrid(2026, 1, 1);
    expect(g.title).toBe('January 2026');
    expect(g.dayNames).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    // 1 Jan 2026 is a Thursday → column 3 with a Monday start
    expect(g.weeks[0]).toEqual([null, null, null, 1, 2, 3, 4]);
    expect(g.weeks[g.rows - 1].filter(d => d !== null).pop()).toBe(31);
    for (const week of g.weeks) {
      for (let c = 0; c < 7; c++) {
        const day = week[c];
        if (day != null) expect((dayOfWeek(2026, 1, day) + 6) % 7).toBe(c);
      }
    }
  });
  it('shifts the columns for a Sunday start', () => {
    const g = monthGrid(2026, 1, 0);
    expect(g.dayNames[0]).toBe('Sun');
    expect(g.weeks[0]).toEqual([null, null, null, null, 1, 2, 3]);
  });
  it('covers every date exactly once, every month of the year', () => {
    for (const ws of [0, 1] as const) {
      for (let m = 1; m <= 12; m++) {
        const g = monthGrid(2026, m, ws);
        const days = g.weeks.flat().filter((d): d is number => d !== null);
        expect(days).toEqual(Array.from({ length: daysInMonth(2026, m) }, (_, i) => i + 1));
        expect(g.weeks.every(w => w.length === 7)).toBe(true);
        expect(g.rows).toBeGreaterThanOrEqual(4);
        expect(g.rows).toBeLessThanOrEqual(6);
      }
    }
  });
  it('needs six rows for a 31-day month starting on the last column', () => {
    expect(monthGrid(2026, 8, 1).rows).toBe(6);   // 1 Aug 2026 is a Saturday
  });
});

describe('gridLayout', () => {
  const g = monthGrid(2026, 1, 1);
  it('lays out one cell per date inside the item', () => {
    const l = gridLayout(1000, 600, g, true);
    expect(l.cells).toHaveLength(31);
    expect(l.dayNames).toHaveLength(7);
    for (const c of l.cells) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(1000 + 1e-9);
      expect(c.y + c.h).toBeLessThanOrEqual(600 + 1e-9);
    }
  });
  it('keeps the columns aligned and evenly wide', () => {
    const l = gridLayout(1000, 600, g, true);
    const col0 = l.cells.filter(c => Math.abs(c.x - l.cells[0].x) < 1e-9);
    expect(col0.length).toBeGreaterThan(3);
    expect(new Set(l.cells.map(c => Math.round(c.w * 1e6))).size).toBe(1);
  });
  it('drops the title row but keeps the grid when the heading is off', () => {
    const on = gridLayout(1000, 600, g, true), off = gridLayout(1000, 600, g, false);
    expect(on.title).not.toBeNull();
    expect(off.title).toBeNull();
    expect(off.cells[0].h).toBeGreaterThan(on.cells[0].h);
  });
  it('is identical for every month: same heading, first row, row height and font sizes', () => {
    // 2027: February needs 4 rows (starts on a Monday), January 5, May 6
    const rows = [2, 1, 5].map(m => monthGrid(2027, m, 1).rows);
    expect(rows).toEqual([4, 5, 6]);
    const [feb, jan, may] = [2, 1, 5].map(m => gridLayout(1000, 1500, monthGrid(2027, m, 1), true));
    for (const l of [jan, may]) {
      expect(l.title).toEqual(feb.title);
      expect(l.dayNames.map(d => [d.x, d.y, d.w, d.h])).toEqual(feb.dayNames.map(d => [d.x, d.y, d.w, d.h]));
      expect(l.rule).toEqual(feb.rule);
      expect(l.headerFontSize).toBe(feb.headerFontSize);
      expect(l.dateFontSize).toBe(feb.dateFontSize);
      expect(l.cells[0].y).toBe(feb.cells[0].y);          // first week on the same line
      expect(l.cells[0].h).toBe(feb.cells[0].h);          // same row height
      expect(l.cells[0].w).toBe(feb.cells[0].w);
    }
    // a 6-row month still fits inside the item
    const last = may.cells[may.cells.length - 1];
    expect(last.y + last.h).toBeLessThanOrEqual(1500 + 1e-9);
  });
  it('scales with the item', () => {
    const a = gridLayout(1000, 600, g, true), b = gridLayout(2000, 1200, g, true);
    expect(b.dateFontSize).toBeCloseTo(a.dateFontSize * 2, 6);
    expect(b.cells[0].x).toBeCloseTo(a.cells[0].x * 2, 6);
  });
});

describe('sheet geometry', () => {
  it('derives the sheet size from the media ratio, long edge 3000', () => {
    expect(sheetSize(3, 2)).toEqual({ w: 3000, h: 2000 });
    expect(sheetSize(2, 3)).toEqual({ w: 2000, h: 3000 });
    expect(sheetSize(1, 1)).toEqual({ w: 3000, h: 3000 });
    const a4 = sheetSize(210, 297);
    expect(a4.h).toBe(SHEET_LONG);
    expect(a4.w / a4.h).toBeCloseTo(210 / 297, 3);
  });
  it('months per sheet always divide the year into whole sheets', () => {
    expect([1, 2, 3, 4, 6, 12].map(m => sheetCount(m as 1))).toEqual([12, 6, 4, 3, 2, 1]);
  });
  it('splits a sheet into the most square month cells', () => {
    expect(cellGrid(2, 2000, 3000)).toEqual({ rows: 2, cols: 1 });   // portrait sheet → stacked
    expect(cellGrid(2, 3000, 2000)).toEqual({ rows: 1, cols: 2 });   // landscape sheet → side by side
    expect(cellGrid(4, 3000, 3000)).toEqual({ rows: 2, cols: 2 });
    expect(cellGrid(1, 3000, 2000)).toEqual({ rows: 1, cols: 1 });
  });
  it('gives the date grid exactly half of the cell, split across the long axis', () => {
    const portrait = { x: 10, y: 20, w: 1000, h: 2000 };
    expect(gridHalf(portrait, false)).toEqual({ x: 10, y: 1020, w: 1000, h: 1000, rotation: 0 });
    expect(gridHalf(portrait, true)).toEqual({ x: 10, y: 20, w: 1000, h: 1000, rotation: 0 });
    const landscape = { x: 0, y: 0, w: 2000, h: 1000 };
    expect(gridHalf(landscape, false)).toEqual({ x: 1000, y: 0, w: 1000, h: 1000, rotation: 0 });
    expect(gridHalf(landscape, true)).toEqual({ x: 0, y: 0, w: 1000, h: 1000, rotation: 0 });
  });
  it('the two halves tile the cell exactly (odd sizes included)', () => {
    for (const cell of [{ x: 0, y: 0, w: 999, h: 501 }, { x: 7, y: 9, w: 500, h: 1001 }]) {
      for (const flip of [false, true]) {
        const g = gridHalf(cell, flip), p = photoHalf(cell, flip);
        expect(g.w * g.h + p.w * p.h).toBe(cell.w * cell.h);
        expect(Math.abs(g.w * g.h - p.w * p.h)).toBeLessThanOrEqual(Math.max(cell.w, cell.h));
      }
    }
  });
  it('names sheets by the months they hold', () => {
    expect(sheetLabel(opts({ monthsPerSheet: 1 }), 0)).toBe('January');
    expect(sheetLabel(opts({ monthsPerSheet: 2 }), 1)).toBe('March\u2013April');
    expect(sheetLabel(opts({ monthsPerSheet: 12 }), 0)).toBe('2026');
  });
});

describe('buildCalendar', () => {
  it('makes one sheet per group of months and one grid per month', () => {
    for (const m of [1, 2, 3, 4, 6, 12] as const) {
      const b = buildCalendar(opts({ monthsPerSheet: m }), ids());
      expect(b.sheets).toHaveLength(12 / m);
      expect(b.items).toHaveLength(12);
      expect(b.items.map(it => it.calendar!.month)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      expect(b.items.every(it => it.kind === 'calendar' && it.calendar!.year === 2026)).toBe(true);
    }
  });
  it('keeps every grid inside its own sheet and fills exactly half the sheet area per month', () => {
    const o = opts({ monthsPerSheet: 2, ratioW: 2, ratioH: 3 });
    const b = buildCalendar(o, ids());
    const { w, h } = sheetSize(o.ratioW, o.ratioH);
    b.sheets.forEach((s, i) => {
      const items = b.items.slice(i * o.monthsPerSheet, (i + 1) * o.monthsPerSheet);
      let area = 0;
      for (const it of items) {
        const f = it.frame;
        expect(f.x).toBeGreaterThanOrEqual(s.x);
        expect(f.y).toBeGreaterThanOrEqual(s.y);
        expect(f.x + f.w).toBeLessThanOrEqual(s.x + s.w);
        expect(f.y + f.h).toBeLessThanOrEqual(s.y + s.h);
        area += f.w * f.h;
      }
      // the grids together take half the sheet (one half of each month cell)
      expect(area / (w * h)).toBeCloseTo(0.5, 2);
    });
  });
  it('never overlaps two sheets', () => {
    const b = buildCalendar(opts({ monthsPerSheet: 1 }), ids());
    for (let i = 0; i < b.sheets.length; i++) {
      for (let j = i + 1; j < b.sheets.length; j++) {
        const a = b.sheets[i], c = b.sheets[j];
        const overlap = a.x < c.x + c.w && c.x < a.x + a.w && a.y < c.y + c.h && c.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
    expect(new Set(b.sheets.map(s => s.id)).size).toBe(b.sheets.length);
    expect(new Set(b.items.map(i => i.id)).size).toBe(12);
  });
  it('places the grids in the other half when flipped', () => {
    // 3:2 media, 1 month per sheet → landscape cell, so the split is left / right
    const plain = buildCalendar(opts({ gridFirstHalf: false }), ids());
    const flipped = buildCalendar(opts({ gridFirstHalf: true }), ids());
    expect(flipped.items[0].frame.x).toBeLessThan(plain.items[0].frame.x);
    expect(flipped.items[0].frame.w).toBe(plain.items[0].frame.w);
    // portrait media → the split is top / bottom instead
    const tall = buildCalendar(opts({ ratioW: 2, ratioH: 3 }), ids());
    const tallFlipped = buildCalendar(opts({ ratioW: 2, ratioH: 3, gridFirstHalf: true }), ids());
    expect(tallFlipped.items[0].frame.y).toBeLessThan(tall.items[0].frame.y);
  });
  it('month cells tile each sheet', () => {
    const o = opts({ monthsPerSheet: 4, ratioW: 1, ratioH: 1 });
    const cells = monthCells(o, 0);
    const { w, h } = sheetSize(o.ratioW, o.ratioH);
    expect(cells.reduce((s, c) => s + c.cell.w * c.cell.h, 0)).toBe(w * h);
    expect(cells.map(c => c.month)).toEqual([1, 2, 3, 4]);
    expect(monthCells(o, 1).map(c => c.month)).toEqual([5, 6, 7, 8]);
  });
});

describe('option validation', () => {
  it('repairs junk', () => {
    const o = normalizeCalendarOptions({ year: 2026.6, monthsPerSheet: 5, ratioW: -2, weekStart: 3, fontFamily: '  ', color: '', showTitle: 'yes' });
    expect(o.year).toBe(2027);
    expect(o.monthsPerSheet).toBe(defaultCalendarOptions().monthsPerSheet);
    expect(o.ratioW).toBe(defaultCalendarOptions().ratioW);
    expect(o.weekStart).toBe(1);
    expect(o.fontFamily).toBe(defaultCalendarOptions().fontFamily);
    expect(o.showTitle).toBe(defaultCalendarOptions().showTitle);
  });
  it('keeps valid values', () => {
    const o = normalizeCalendarOptions({ year: 2030, monthsPerSheet: 3, ratioW: 4, ratioH: 5, weekStart: 0, fontFamily: 'Helvetica', color: '#ff0000', showTitle: false, gridFirstHalf: true });
    expect(o).toEqual({ year: 2030, monthsPerSheet: 3, ratioW: 4, ratioH: 5, weekStart: 0, fontFamily: 'Helvetica', color: '#ff0000', showTitle: false, gridFirstHalf: true });
  });
  it('is reachable through the registry', () => {
    const def = getStationery(CALENDAR_MONTHWISE)!;
    expect(def.label).toMatch(/calendar/i);
    expect(def.itemKinds).toEqual(['calendar']);
    expect(getStationery('no-such-plugin')).toBeUndefined();
    const o = def.normalize({ year: 2026, monthsPerSheet: 2 });
    expect(def.describe(o)).toBe('6 sheets · 2 months each · 2026');
    expect(def.exportBaseName(o)).toBe('calendar-2026');
    expect(def.build(o, ids()).sheets).toHaveLength(6);
    expect(def.stylePatch(o).calendar?.fontFamily).toBe(o.fontFamily);
    // every field is editable by the generic inspector and declares what changing it does
    for (const f of def.fields) {
      expect(['number', 'select', 'font', 'color', 'checkbox']).toContain(f.kind);
      expect(['geometry', 'style']).toContain(f.effect);
      expect(o).toHaveProperty(f.key);
    }
  });
});
