// Pure helpers for export sizing and frame presets (no DOM, no store) — unit-tested in exportsize.test.ts.

export const MAX_LONG_EDGE = 30000;
export const DEFAULT_PPI = 300;

/** A parsed size spec. Resolution against a region happens in resolveSizeSpec(). */
export type SizeSpec =
  | { kind: 'long'; px: number }                       // "3000"  → long edge in px
  | { kind: 'scale'; factor: number }                  // "2x"    → region doc size × factor
  | { kind: 'width'; px: number }                      // "4000w"
  | { kind: 'height'; px: number }                     // "3000h"
  | { kind: 'physical'; long: number; ppi: number; unit: 'in' | 'cm' | 'mm' };  // "10in@300", "25cm@300", "8x10in@300" (long side)

const UNIT_IN: Record<'in' | 'cm' | 'mm', number> = { in: 1, cm: 1 / 2.54, mm: 1 / 25.4 };

/** Parse a size field. Returns an error string for anything not understood. */
export function parseSizeSpec(raw: string): SizeSpec | { error: string } {
  const s = raw.trim().toLowerCase().replace(/\s+/g, '').replace(/×/g, 'x').replace(/(inches|inch|")/g, 'in').replace(/dpi$|ppi$/, '');
  if (!s) return { error: 'Enter a size, e.g. 3000, 2x, 4000w, 10in@300' };
  let m: RegExpExecArray | null;
  const num = '(\\d+(?:\\.\\d+)?|\\.\\d+)';
  if ((m = new RegExp(`^${num}(?:px)?$`).exec(s))) return { kind: 'long', px: Number(m[1]) };
  if ((m = new RegExp(`^${num}x$`).exec(s))) return { kind: 'scale', factor: Number(m[1]) };
  if ((m = new RegExp(`^${num}(?:px)?w$`).exec(s))) return { kind: 'width', px: Number(m[1]) };
  if ((m = new RegExp(`^${num}(?:px)?h$`).exec(s))) return { kind: 'height', px: Number(m[1]) };
  // [WxH]unit[@ppi]  or  N unit[@ppi]
  if ((m = new RegExp(`^(?:${num}x)?${num}(in|cm|mm)(?:@${num})?$`).exec(s))) {
    const a = m[1] ? Number(m[1]) : 0, b = Number(m[2]);
    const ppi = m[4] ? Number(m[4]) : DEFAULT_PPI;
    if (!(ppi > 0)) return { error: 'ppi must be greater than 0' };
    return { kind: 'physical', long: Math.max(a, b), ppi, unit: m[3] as 'in' | 'cm' | 'mm' };
  }
  return { error: 'Not understood — try 3000, 2x, 4000w, 3000h, 10in@300 or 25cm@300' };
}

export interface ResolvedSize { longEdge: number; w: number; h: number; ppi: number | null }

/** Resolve a spec against a region (doc units) to the export long edge + output pixel size. */
export function resolveSizeSpec(spec: SizeSpec, region: { w: number; h: number }): ResolvedSize | { error: string } {
  const rw = Math.max(region.w, 1e-9), rh = Math.max(region.h, 1e-9), long = Math.max(rw, rh);
  let longEdge: number, ppi: number | null = null;
  switch (spec.kind) {
    case 'long': longEdge = spec.px; break;
    case 'scale': longEdge = long * spec.factor; break;
    case 'width': longEdge = spec.px * long / rw; break;
    case 'height': longEdge = spec.px * long / rh; break;
    case 'physical': longEdge = spec.long * UNIT_IN[spec.unit] * spec.ppi; ppi = spec.ppi; break;
  }
  longEdge = Math.round(longEdge);
  if (!(longEdge >= 1)) return { error: 'Size must be at least 1 px' };
  if (longEdge > MAX_LONG_EDGE) return { error: `Too large (${longEdge} px) — maximum long edge is ${MAX_LONG_EDGE} px` };
  const k = longEdge / long;
  return { longEdge, w: Math.max(1, Math.round(rw * k)), h: Math.max(1, Math.round(rh * k)), ppi };
}

/** Parse + resolve in one go. */
export function sizeFor(raw: string, region: { w: number; h: number }): ResolvedSize | { error: string } {
  const spec = parseSizeSpec(raw);
  return 'error' in spec ? spec : resolveSizeSpec(spec, region);
}

/** "→ 3000×2400 px (10×8 in @300 ppi)" */
export function describeSize(r: ResolvedSize): string {
  const ppi = r.ppi ?? DEFAULT_PPI;
  const inch = (v: number) => String(Math.round((v / ppi) * 100) / 100);
  return `→ ${r.w}×${r.h} px (${inch(r.w)}×${inch(r.h)} in @${ppi} ppi)`;
}

// ---------- frame presets ----------
export type PresetGroup = 'Ratio' | 'Print' | 'Paper' | 'Panorama' | 'Social';

export interface FramePreset {
  id: string;
  label: string;
  group: PresetGroup;
  /** Short side, long side (physical units for print/paper; ratio terms otherwise). */
  a: number; b: number;
  unit?: 'in' | 'mm';
  /** Fixed orientation (ratio/social presets). Print/paper presets follow the chosen orientation. */
  fixed?: boolean;
}

const inch = (id: string, a: number, b: number, label = `${a} × ${b} in`): FramePreset => ({ id, label, group: 'Print', a, b, unit: 'in' });
const mm = (id: string, label: string, a: number, b: number, group: PresetGroup = 'Paper'): FramePreset => ({ id, label: `${label} (${a} × ${b} mm)`, group, a, b, unit: 'mm' });

export const FRAME_PRESETS: FramePreset[] = [
  { id: '1:1', label: 'Square 1:1', group: 'Ratio', a: 1, b: 1, fixed: true },
  { id: '4:5', label: '4:5', group: 'Ratio', a: 4, b: 5, fixed: true },
  { id: '3:2', label: '3:2', group: 'Ratio', a: 3, b: 2, fixed: true },
  { id: '4:3', label: '4:3', group: 'Ratio', a: 4, b: 3, fixed: true },
  { id: '16:9', label: '16:9', group: 'Ratio', a: 16, b: 9, fixed: true },
  { id: '9:16', label: '9:16', group: 'Ratio', a: 9, b: 16, fixed: true },
  inch('4x6', 4, 6), inch('5x7', 5, 7), inch('8x10', 8, 10),
  mm('a4', 'A4', 210, 297),
  { id: 'letter', label: 'Letter (8.5 × 11 in)', group: 'Paper', a: 8.5, b: 11, unit: 'in' },
];

export type Orientation = 'portrait' | 'landscape';
export const isPhysical = (p: FramePreset) => !!p.unit;

/** Width / height ratio of a preset in an orientation (fixed presets ignore the orientation). */
export function presetRatio(p: FramePreset, o: Orientation): number {
  if (p.fixed) return p.a / p.b;
  const short = Math.min(p.a, p.b), long = Math.max(p.a, p.b);
  return o === 'landscape' ? long / short : short / long;
}

/** Export size spec for a physical preset: long side @300 ppi ("10in@300", "29.7cm@300"). */
export function presetSizeSpec(p: FramePreset, ppi = DEFAULT_PPI): string | null {
  if (!p.unit) return null;
  const long = Math.max(p.a, p.b);
  return p.unit === 'in' ? `${long}in@${ppi}` : `${Math.round(long) / 10}cm@${ppi}`;
}

/** Preset whose ratio (either orientation for non-fixed) matches w/h within 0.3%. Prefers the given group order. */
export function matchPreset(w: number, h: number, candidates: FramePreset[] = FRAME_PRESETS): FramePreset | undefined {
  if (!(w > 0 && h > 0)) return undefined;
  const r = w / h, o: Orientation = w >= h ? 'landscape' : 'portrait';
  return candidates.find(p => Math.abs(presetRatio(p, o) - r) / r < 0.003);
}

/** Frame of the same centre and area with the given ratio. */
export function reshapeKeepArea(f: { x: number; y: number; w: number; h: number }, ratio: number) {
  const area = f.w * f.h, w = Math.sqrt(area * ratio), h = Math.sqrt(area / ratio);
  return { x: f.x + f.w / 2 - w / 2, y: f.y + f.h / 2 - h / 2, w, h };
}
