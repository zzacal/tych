// Sheet export plumbing (v8 stationery). Pure parts only — no rasterisation, so this runs without a DOM.
import { describe, expect, it } from 'vitest';
import { itemsOnSheet, setSizeSpec, sheetFileName, sheetOutputSize } from './exporter';
import { defaultProject, defaultStyle, type Item, type Project, type Sheet } from './model';
import { buildCalendar, defaultCalendarOptions } from './stationery/calendar';

const ids = () => {
  let s = 0, i = 0;
  return { sheetId: () => `s${++s}`, itemId: () => `i${++i}` };
};

function calendarProject(monthsPerSheet: 1 | 2 = 1): Project {
  const p = defaultProject();
  const o = { ...defaultCalendarOptions(), year: 2026, monthsPerSheet, ratioW: 3, ratioH: 2 };
  const built = buildCalendar(o, ids());
  p.sheets = built.sheets;
  p.items = built.items;
  return p;
}

const photo = (id: string, x: number, y: number, w = 100, h = 100): Item => ({
  id, kind: 'photo', frame: { x, y, w, h, rotation: 0 }, style: defaultStyle(), locked: false, groupId: null,
  hidden: false, assetId: 'a1', crop: { zoom: 1, offsetX: 0.5, offsetY: 0.5 }, fit: 'cover',
  adjust: { brightness: 0, contrast: 0, saturation: 0, grayscale: false, flipX: false, flipY: false },
});

describe('sheet file names', () => {
  it('numbers the files so they sort like the sheets', () => {
    expect(sheetFileName('/out/calendar-2026', 0, 12, 'jpg')).toBe('/out/calendar-2026-01.jpg');
    expect(sheetFileName('/out/calendar-2026', 11, 12, 'jpg')).toBe('/out/calendar-2026-12.jpg');
    expect(sheetFileName('c:/x/cal', 0, 6, 'png')).toBe('c:/x/cal-1.png');
  });
});

describe('itemsOnSheet', () => {
  const p = calendarProject();
  const sheet = p.sheets[1];
  it('takes the items that touch the sheet and nothing else', () => {
    const inside = photo('p-in', sheet.x + 10, sheet.y + 10);
    const edge = photo('p-edge', sheet.x - 50, sheet.y + 10);          // straddles the left edge
    const outside = photo('p-out', sheet.x - 500, sheet.y - 500);
    const hidden = { ...photo('p-hidden', sheet.x + 20, sheet.y + 20), hidden: true };
    const q: Project = { ...p, items: [...p.items, inside, edge, outside, hidden] };
    const got = itemsOnSheet(q, sheet).map(it => it.id);
    expect(got).toContain('p-in');
    expect(got).toContain('p-edge');
    expect(got).not.toContain('p-out');
    expect(got).not.toContain('p-hidden');
    // exactly the one month grid that belongs to this sheet
    const gridMonths = itemsOnSheet(q, sheet).filter(it => it.kind === 'calendar').map(it => it.calendar!.month);
    expect(gridMonths).toEqual([2]);
  });
});

describe('sheetOutputSize', () => {
  const p = calendarProject();
  it('resolves the size spec against the sheet, so every sheet is the same pixel size', () => {
    setSizeSpec('3000');
    const sizes = p.sheets.map(s => sheetOutputSize(p, s));
    expect(new Set(sizes.map(o => `${o.w}x${o.h}`)).size).toBe(1);
    expect(sizes[0]).toMatchObject({ w: 3000, h: 2000, ppi: null });
    expect(sizes[3].region).toMatchObject({ x: p.sheets[3].x, y: p.sheets[3].y, w: p.sheets[3].w, h: p.sheets[3].h });
  });
  it('tags the resolution for a physical spec', () => {
    setSizeSpec('12in@300');
    const o = sheetOutputSize(p, p.sheets[0]);
    expect(o.w).toBe(3600);
    expect(o.ppi).toBe(300);
    setSizeSpec(null);
  });
  it('a sheet holding two months is still one region', () => {
    const q = calendarProject(2);
    expect(q.sheets).toHaveLength(6);
    const o = sheetOutputSize(q, q.sheets[0] as Sheet);
    expect(o.region.w).toBe(q.sheets[0].w);
    expect(itemsOnSheet(q, q.sheets[0]).filter(it => it.kind === 'calendar')).toHaveLength(2);
  });
});
