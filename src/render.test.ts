import { describe, expect, it } from 'vitest';
import { adjustFilter, backgroundPlan, BG_MAX_EDGE, clampBorder, clampRadius, localImageAttrs, needsFilter, rasterBounds, shadowExtent, shadowTrickOffset, stackBlurRadius } from './render';
import { applyAdjustPixel, defaultAdjust, defaultShadow, photoPlacement, rotatedBounds } from './model';
import type { Adjust } from './model';

const close = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);

/** Map a local point through Konva's x/scale (no rotation on the image node). */
const map = (at: ReturnType<typeof localImageAttrs>, u: number, v: number) => ({ x: at.x + u * at.scaleX, y: at.y + v * at.scaleY });

describe('localImageAttrs', () => {
  const crop = { zoom: 1.5, offsetX: 0.2, offsetY: 0.7 };
  it('matches photoPlacement without flips', () => {
    const at = localImageAttrs(300, 200, 4000, 3000, 400, 300, crop, false, false);
    const p = photoPlacement({ x: 0, y: 0, w: 300, h: 200 }, 4000, 3000, crop);
    const tl = map(at, 0, 0), br = map(at, at.width, at.height);
    close(tl.x, p.x); close(tl.y, p.y); close(br.x, p.x + p.w); close(br.y, p.y + p.h);
    expect(at.scaleX).toBeGreaterThan(0); expect(at.scaleY).toBeGreaterThan(0);
  });
  it('flipX mirrors the image inside the same placement rect', () => {
    const at = localImageAttrs(300, 200, 4000, 3000, 400, 300, crop, true, false);
    const p = photoPlacement({ x: 0, y: 0, w: 300, h: 200 }, 4000, 3000, crop);
    expect(at.scaleX).toBeLessThan(0); expect(at.scaleY).toBeGreaterThan(0);
    const tl = map(at, 0, 0), br = map(at, at.width, at.height);
    close(tl.x, p.x + p.w); close(br.x, p.x); close(tl.y, p.y); close(br.y, p.y + p.h);
  });
  it('flipY and both', () => {
    const p = photoPlacement({ x: 0, y: 0, w: 100, h: 100 }, 300, 600, crop);
    const at = localImageAttrs(100, 100, 300, 600, 150, 300, crop, true, true);
    const tl = map(at, 0, 0), br = map(at, at.width, at.height);
    close(tl.x, p.x + p.w); close(tl.y, p.y + p.h); close(br.x, p.x); close(br.y, p.y);
  });
  it('covers the frame', () => {
    const at = localImageAttrs(500, 100, 1000, 1000, 64, 64, { zoom: 1, offsetX: 0.5, offsetY: 0.5 }, false, false);
    const br = map(at, at.width, at.height);
    expect(at.x).toBeLessThanOrEqual(1e-9); expect(at.y).toBeLessThanOrEqual(1e-9);
    expect(br.x).toBeGreaterThanOrEqual(500 - 1e-9); expect(br.y).toBeGreaterThanOrEqual(100 - 1e-9);
  });
  it('contain letterboxes inside the frame (whole photo visible, centred)', () => {
    const c = { zoom: 1, offsetX: 0.5, offsetY: 0.5 };
    const at = localImageAttrs(500, 100, 1000, 1000, 64, 64, c, false, false, 'contain');
    const tl = map(at, 0, 0), br = map(at, at.width, at.height);
    close(tl.y, 0); close(br.y, 100); close(tl.x, 200); close(br.x, 300);
    const p = photoPlacement({ x: 0, y: 0, w: 500, h: 100 }, 1000, 1000, c, 'contain');
    close(tl.x, p.x); close(br.x, p.x + p.w);
  });
  it('contain honours offset (letterbox at the left) and flips', () => {
    const c = { zoom: 1, offsetX: 0, offsetY: 0.5 };
    const at = localImageAttrs(400, 100, 300, 300, 30, 30, c, true, false, 'contain');
    const tl = map(at, 0, 0), br = map(at, at.width, at.height);
    close(tl.x, 100); close(br.x, 0); close(tl.y, 0); close(br.y, 100);
  });
  it('defaults to cover', () => {
    const a = localImageAttrs(300, 200, 4000, 3000, 400, 300, crop, false, false);
    const b = localImageAttrs(300, 200, 4000, 3000, 400, 300, crop, false, false, 'cover');
    expect(a).toEqual(b);
  });
});

describe('shadowTrickOffset', () => {
  it('shadow lands back at the original spot + screen-space offset, for any rotation', () => {
    for (const deg of [0, 30, 90, 135, -60]) {
      const zoom = 0.37, rad = (deg * Math.PI) / 180;
      const m = { a: Math.cos(rad) * zoom, b: Math.sin(rad) * zoom, c: -Math.sin(rad) * zoom, d: Math.cos(rad) * zoom };
      const L = 5000;
      const o = shadowTrickOffset(m, L, 10, 20);
      // path displaced by (L,0) local → device (a*L, b*L); shadow = path + offset
      close(m.a * L + o.x, 10 * zoom, 1e-6);
      close(m.b * L + o.y, 20 * zoom, 1e-6);
      close(o.blurScale, zoom, 1e-12);
    }
  });
});

describe('geometry helpers', () => {
  it('clamps radius and border', () => {
    expect(clampRadius(500, 300, 200)).toBe(100);
    expect(clampRadius(-3, 300, 200)).toBe(0);
    expect(clampBorder(150, 300, 200)).toBe(100);
  });
  it('needsFilter ignores flips', () => {
    expect(needsFilter(undefined)).toBe(false);
    expect(needsFilter({ ...defaultAdjust(), flipX: true, flipY: true })).toBe(false);
    expect(needsFilter({ ...defaultAdjust(), grayscale: true })).toBe(true);
    expect(needsFilter({ ...defaultAdjust(), contrast: 0.1 })).toBe(true);
  });
  it('shadowExtent', () => {
    expect(shadowExtent(undefined)).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
    expect(shadowExtent({ ...defaultShadow(), enabled: false })).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
    expect(shadowExtent({ ...defaultShadow(), enabled: true, blur: 20, offsetX: 5, offsetY: 40 })).toEqual({ left: 25, right: 35, top: 0, bottom: 70 });
  });
  it('rasterBounds = rotatedBounds without shadow, snapped to the pixel grid', () => {
    const f = { x: 100.3, y: 50.7, w: 400, h: 120, rotation: 33 };
    const rb = rotatedBounds(f);
    for (const scale of [1, 0.5, 2.37]) {
      const b = rasterBounds(f, undefined, scale);
      expect(b.x).toBeLessThanOrEqual(rb.x + 1e-9); expect(b.y).toBeLessThanOrEqual(rb.y + 1e-9);
      expect(b.x + b.w).toBeGreaterThanOrEqual(rb.x + rb.w - 1e-9); expect(b.y + b.h).toBeGreaterThanOrEqual(rb.y + rb.h - 1e-9);
      expect(b.w - rb.w).toBeLessThan(2 / scale + 1e-9); expect(b.h - rb.h).toBeLessThan(2 / scale + 1e-9);
      expect(Number.isInteger(b.pw)).toBe(true); close(b.w * scale, b.pw, 1e-6); close(b.h * scale, b.ph, 1e-6);
    }
  });
  it('rasterBounds includes shadow extent and taller text content', () => {
    const f = { x: 0, y: 0, w: 100, h: 50, rotation: 0 };
    const b = rasterBounds(f, { ...defaultShadow(), enabled: true, blur: 10, offsetX: 0, offsetY: 20 }, 1);
    expect(b).toMatchObject({ x: -15, y: 0, w: 130, h: 50 + 0 + 35 });
    const t = rasterBounds(f, undefined, 1, 80);
    expect(t).toMatchObject({ x: 0, y: 0, w: 100, h: 80 });
    // rotated 180°: taller content extends upward about the frame centre
    const r = rasterBounds({ ...f, rotation: 180 }, undefined, 1, 80);
    close(r.y, -30, 1e-6); close(r.h, 80, 1e-6);
  });
});

/** Fake ImageData for node (no canvas). */
function imageData(px: number[][]): ImageData {
  const data = new Uint8ClampedArray(px.length * 4);
  px.forEach((p, i) => data.set(p, i * 4));
  return { data, width: px.length, height: 1, colorSpace: 'srgb' } as ImageData;
}
const ref = (r: number, g: number, b: number, a: Adjust) =>
  applyAdjustPixel(r / 255, g / 255, b / 255, a).map((v) => Math.round(v * 255));

describe('adjustFilter', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const samples: number[][] = [];
  for (let i = 0; i < 4000; i++) samples.push([(rnd() * 256) | 0, (rnd() * 256) | 0, (rnd() * 256) | 0, 1 + ((rnd() * 255) | 0)]);
  for (let v = 0; v < 256; v++) samples.push([v, v, v, 255], [v, 255 - v, (v * 7) & 255, 255]);

  const cases: Adjust[] = [
    { ...defaultAdjust(), brightness: 0.2 },
    { ...defaultAdjust(), contrast: 0.5 },
    { ...defaultAdjust(), brightness: -0.3, contrast: -0.4 },
    { ...defaultAdjust(), saturation: -1 },
    { ...defaultAdjust(), saturation: 0.8, brightness: 0.1 },
    { ...defaultAdjust(), grayscale: true },
    { ...defaultAdjust(), grayscale: true, contrast: 0.7, brightness: -0.15, saturation: 0.3 },
    { ...defaultAdjust(), brightness: 1, contrast: 1, saturation: 1 },
    { ...defaultAdjust(), brightness: -1, contrast: -1, saturation: -1 },
  ];
  for (const a of cases) {
    it(`matches applyAdjustPixel ${JSON.stringify({ b: a.brightness, c: a.contrast, s: a.saturation, g: a.grayscale })}`, () => {
      const d = imageData(samples);
      adjustFilter(a)(d);
      let mismatches = 0;
      samples.forEach(([r, g, b, al], i) => {
        const [er, eg, eb] = ref(r, g, b, a);
        const got = [d.data[i * 4], d.data[i * 4 + 1], d.data[i * 4 + 2], d.data[i * 4 + 3]];
        if (got[0] !== er || got[1] !== eg || got[2] !== eb) mismatches++;
        expect(got[3]).toBe(al);
      });
      expect(mismatches).toBe(0);
    });
  }
  it('skips fully transparent pixels', () => {
    const d = imageData([[10, 20, 30, 0], [10, 20, 30, 255]]);
    adjustFilter({ ...defaultAdjust(), brightness: 0.5 })(d);
    expect(Array.from(d.data.slice(0, 4))).toEqual([10, 20, 30, 0]);
    expect(d.data[4]).toBe(Math.round(Math.min(1, 10 / 255 + 0.5) * 255));
  });
});

describe('background photo plan', () => {
  it('stack blur radius has the gaussian variance r(r+2)/6 = sigma²', () => {
    expect(stackBlurRadius(0)).toBe(0);
    expect(stackBlurRadius(2)).toBe(4);
    for (const s of [1, 3, 7.5, 20]) {
      const r = stackBlurRadius(s);
      expect(Math.abs(Math.sqrt(r * (r + 2) / 6) - s)).toBeLessThan(0.5);
    }
  });
  it('caps the bitmap long edge and keeps the aspect', () => {
    const p = backgroundPlan(30000, 15000, 0);
    expect(Math.max(p.w, p.h)).toBe(BG_MAX_EDGE);
    expect(p.h).toBe(BG_MAX_EDGE / 2);
    expect(p.pad).toBe(0); expect(p.radius).toBe(0);
  });
  it('big blurs render at reduced resolution with sigma ≈ 2 px; doc-space sigma is blur/2', () => {
    const p = backgroundPlan(3000, 2000, 40);
    expect(p.sigma).toBeCloseTo(2, 9);
    expect(p.sigma / p.res).toBeCloseTo(20, 9);        // sigma in doc units = blur / 2
    expect(p.pad).toBe(6);                              // 3σ overscan
    expect(p.w).toBe(Math.round(3000 * p.res));
    expect(Math.max(p.w, p.h)).toBeLessThan(BG_MAX_EDGE);
  });
  it('small blurs keep full resolution', () => {
    const p = backgroundPlan(2048, 1024, 2);           // sigma 1 doc = 1 px
    expect(p.res).toBe(1);
    expect(p.sigma).toBe(1); expect(p.pad).toBe(3); expect(p.radius).toBe(stackBlurRadius(1));
  });
});
