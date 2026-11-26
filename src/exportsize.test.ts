import { describe, expect, it } from 'vitest';
import {
  FRAME_PRESETS, describeSize, matchPreset, parseSizeSpec, presetRatio, presetSizeSpec, reshapeKeepArea, resolveSizeSpec, sizeFor,
} from './exportsize';

const region = { w: 3000, h: 2000 };
const ok = (raw: string, r = region) => {
  const v = sizeFor(raw, r);
  if ('error' in v) throw new Error(`${raw}: ${v.error}`);
  return v;
};

describe('parseSizeSpec', () => {
  it('parses every form', () => {
    expect(parseSizeSpec('3000')).toEqual({ kind: 'long', px: 3000 });
    expect(parseSizeSpec(' 3000px ')).toEqual({ kind: 'long', px: 3000 });
    expect(parseSizeSpec('2x')).toEqual({ kind: 'scale', factor: 2 });
    expect(parseSizeSpec('0.5X')).toEqual({ kind: 'scale', factor: 0.5 });
    expect(parseSizeSpec('4000w')).toEqual({ kind: 'width', px: 4000 });
    expect(parseSizeSpec('3000h')).toEqual({ kind: 'height', px: 3000 });
    expect(parseSizeSpec('10in@300')).toEqual({ kind: 'physical', long: 10, ppi: 300, unit: 'in' });
    expect(parseSizeSpec('10 in @ 150 ppi')).toEqual({ kind: 'physical', long: 10, ppi: 150, unit: 'in' });
    expect(parseSizeSpec('25cm@300')).toEqual({ kind: 'physical', long: 25, ppi: 300, unit: 'cm' });
    expect(parseSizeSpec('8x10in@300')).toEqual({ kind: 'physical', long: 10, ppi: 300, unit: 'in' });
    expect(parseSizeSpec('10in')).toEqual({ kind: 'physical', long: 10, ppi: 300, unit: 'in' });
  });
  it('rejects junk', () => {
    for (const s of ['', 'abc', '10ft', '2xx', '-5', '10in@0', '3000q']) expect('error' in parseSizeSpec(s)).toBe(true);
  });
});

describe('resolveSizeSpec', () => {
  it('long edge', () => { expect(ok('3000')).toMatchObject({ longEdge: 3000, w: 3000, h: 2000, ppi: null }); });
  it('scale uses the region doc size', () => { expect(ok('2x')).toMatchObject({ longEdge: 6000, w: 6000, h: 4000 }); });
  it('width / height', () => {
    expect(ok('4000w')).toMatchObject({ longEdge: 4000, w: 4000, h: 2667 });
    expect(ok('3000h')).toMatchObject({ longEdge: 4500, w: 4500, h: 3000 });
    expect(ok('1080w', { w: 800, h: 1000 })).toMatchObject({ longEdge: 1350, w: 1080, h: 1350 });
  });
  it('physical units', () => {
    expect(ok('10in@300')).toMatchObject({ longEdge: 3000, ppi: 300 });
    expect(ok('25cm@300')).toMatchObject({ longEdge: 2953 });
    expect(ok('8x10in@300', { w: 800, h: 1000 })).toMatchObject({ longEdge: 3000, w: 2400, h: 3000 });
  });
  it('limits', () => {
    expect('error' in resolveSizeSpec({ kind: 'long', px: 0 }, region)).toBe(true);
    expect('error' in resolveSizeSpec({ kind: 'scale', factor: 100 }, region)).toBe(true);
  });
  it('describes', () => {
    expect(describeSize(ok('8x10in@300', { w: 800, h: 1000 }))).toBe('→ 2400×3000 px (8×10 in @300 ppi)');
    expect(describeSize(ok('3000'))).toBe('→ 3000×2000 px (10×6.67 in @300 ppi)');
  });
});

describe('presets', () => {
  const byId = (id: string) => FRAME_PRESETS.find(p => p.id === id)!;
  it('flips orientation for print sizes only', () => {
    expect(presetRatio(byId('8x10'), 'portrait')).toBeCloseTo(0.8);
    expect(presetRatio(byId('8x10'), 'landscape')).toBeCloseTo(1.25);
    expect(presetRatio(byId('16:9'), 'portrait')).toBeCloseTo(16 / 9);
  });
  it('size spec for print presets', () => {
    expect(presetSizeSpec(byId('8x10'))).toBe('10in@300');
    expect(presetSizeSpec(byId('a4'))).toBe('29.7cm@300');
    expect(presetSizeSpec(byId('16:9'))).toBeNull();
  });
  it('includes every requested preset', () => {
    for (const id of ['wallet', '4x6', '5x7', '8x10', '11x14', '12x12', '16x20', '20x30', '24x36', 'a6', 'a5', 'a4', 'a3', 'a2', 'a1', 'a0',
      'letter', 'legal', 'tabloid', 'pano2', 'pano3', 'pano4', 'social-1:1', 'social-4:5', 'social-9:16', 'social-1.91:1']) expect(byId(id)).toBeTruthy();
  });
  it('matches the current frame', () => {
    expect(matchPreset(800, 1000, FRAME_PRESETS.filter(p => p.group === 'Print'))?.id).toBe('8x10');
    expect(matchPreset(1000, 800, FRAME_PRESETS.filter(p => p.group === 'Print'))?.id).toBe('8x10');
    expect(matchPreset(1000, 371)).toBeUndefined();
  });
  it('reshape keeps centre and area', () => {
    const f = reshapeKeepArea({ x: 0, y: 0, w: 400, h: 100 }, 1);
    expect(f).toEqual({ x: 100, y: -50, w: 200, h: 200 });
  });
});
