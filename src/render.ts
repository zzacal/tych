// Konva node factory for collage items (photo / text / shape). No store access.
// Owner: render worker. See CONTRACT.md § Render.
//
// Node structure (all children in local coords 0..w × 0..h):
//   Group(name 'item', id)            x = frame.x + w/2, y = frame.y + h/2, offset (w/2, h/2), rotation, opacity
//   photo / shape:
//     Shape  'shadow'                 custom draw: only the blurred shadow of the (rounded) frame, never the fill
//     Group  'content'                clipFunc = rounded rect (or ellipse); isolated when opacity < 1
//       photo: Image 'img' | Rect 'placeholder' (+ dashed 'missing' outline + Text 'missingLabel')
//       shape: Rect/Ellipse 'fill'
//       Rect/Ellipse 'border'          inner stroke, inset by bw/2
//   text:
//     Text 'text'                     Konva shadow on the glyphs
import Konva from 'konva';
import { applyAdjustPixel, photoPlacement } from './model';
import type { Adjust, Asset, Crop, FrameRect, Item, PhotoFit, Shadow } from './model';

export interface RenderCtx {
  getImage(assetId: string): HTMLImageElement | undefined;
  getAsset(id: string): Asset | undefined;
}

const PLACEHOLDER = '#c8c8cc';
const MISSING = '#e5484d';

// ---------------------------------------------------------------- pure helpers (unit-tested)

/** Corner radius actually used for a w×h frame. */
export function clampRadius(r: number, w: number, h: number): number {
  return Math.max(0, Math.min(r || 0, Math.min(w, h) / 2));
}

/** Border width actually used (an inner stroke can be at most half the short side). */
export function clampBorder(bw: number, w: number, h: number): number {
  return Math.max(0, Math.min(bw || 0, Math.min(w, h) / 2));
}

/** Adjust needs the pixel filter (flips are geometric and handled by negative scale). */
export function needsFilter(a?: Adjust): boolean {
  return !!a && (a.brightness !== 0 || a.contrast !== 0 || a.saturation !== 0 || a.grayscale);
}

/**
 * Konva.Image attrs placing an image of natural size natW×natH so the whole (possibly flipped) photo covers
 * photoPlacement() in the frame's local space (frame at 0,0,w,h). fit 'contain' letterboxes (the frame area outside
 * the photo stays empty/transparent). Sizes come from the asset (export uses those);
 * natW/natH only set the scale so the node draws the preview at the right size and caches at native resolution.
 */
export function localImageAttrs(
  w: number, h: number, srcW: number, srcH: number, natW: number, natH: number, crop: Crop, flipX: boolean, flipY: boolean,
  fit: PhotoFit = 'cover',
) {
  const p = photoPlacement({ x: 0, y: 0, w, h }, srcW, srcH, crop, fit);
  const sx = p.w / natW, sy = p.h / natH;
  return {
    x: flipX ? p.x + p.w : p.x,
    y: flipY ? p.y + p.h : p.y,
    width: natW,
    height: natH,
    scaleX: flipX ? -sx : sx,
    scaleY: flipY ? -sy : sy,
  };
}

/**
 * Device-space shadow offset for the "shape drawn far away, only its shadow lands here" trick.
 * m = current device transform (a,b,c,d), the path is translated by L local units along local +x.
 * Canvas shadow offsets ignore the transform, so the resulting shadow offset is screen-space (not rotated).
 */
export function shadowTrickOffset(m: { a: number; b: number; c: number; d: number }, L: number, ox: number, oy: number) {
  const sc = deviceScale(m);
  return { x: ox * sc - m.a * L, y: oy * sc - m.b * L, blurScale: sc };
}

export function deviceScale(m: { a: number; b: number; c: number; d: number }): number {
  return Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
}

/** How far a shadow can paint beyond the item (doc units): 3 sigma (sigma = blur/2) + offset. */
export function shadowExtent(s: Shadow | undefined): { left: number; right: number; top: number; bottom: number } {
  if (!s || !s.enabled || s.opacity <= 0) return { left: 0, right: 0, top: 0, bottom: 0 };
  const b = Math.max(0, s.blur) * 1.5;
  return {
    left: Math.max(0, b - s.offsetX),
    right: Math.max(0, b + s.offsetX),
    top: Math.max(0, b - s.offsetY),
    bottom: Math.max(0, b + s.offsetY),
  };
}

/**
 * Bounding box (doc units) used by rasterizeItem: rotatedBounds of the frame (content height may exceed the frame
 * for text: contentH, measured from the frame top, rotating about the frame centre) expanded by the shadow extent,
 * snapped outward to the output pixel grid so w*scale and h*scale are integers.
 */
export function rasterBounds(frame: FrameRect, shadow: Shadow | undefined, scale: number, contentH = frame.h) {
  const cx = frame.x + frame.w / 2, cy = frame.y + frame.h / 2;
  const rad = (frame.rotation * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
  const hh = Math.max(frame.h, contentH);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [lx, ly] of [[0, 0], [frame.w, 0], [0, hh], [frame.w, hh]]) {
    const dx = lx - frame.w / 2, dy = ly - frame.h / 2;
    const x = cx + dx * cos - dy * sin, y = cy + dx * sin + dy * cos;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const e = shadowExtent(shadow);
  minX -= e.left; maxX += e.right; minY -= e.top; maxY += e.bottom;
  const eps = 1e-6;
  const x0 = Math.floor(minX * scale + eps) / scale, y0 = Math.floor(minY * scale + eps) / scale;
  const pw = Math.max(1, Math.ceil(maxX * scale - eps) - Math.floor(minX * scale + eps));
  const ph = Math.max(1, Math.ceil(maxY * scale - eps) - Math.floor(minY * scale + eps));
  return { x: x0, y: y0, w: pw / scale, h: ph / scale, pw, ph };
}

/** 256-entry LUT for the brightness+contrast stage, same float ops as applyAdjustPixel. */
function bcStage(a: Adjust): Float64Array {
  const t = new Float64Array(256), k = 1 + a.contrast;
  for (let v = 0; v < 256; v++) { let x = v / 255; x += a.brightness; t[v] = (x - 0.5) * k + 0.5; }
  return t;
}

const toByte = (v: number) => (v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0);

/** Konva custom filter implementing applyAdjustPixel exactly (bytes rounded half-up), alpha untouched. */
export function adjustFilter(adjust: Adjust): (imageData: ImageData) => void {
  const a = { ...adjust };
  if (a.saturation === 0 && !a.grayscale) {
    // Per-channel only: full LUT. applyAdjustPixel computes l + (r-l)*1, which can differ from r by an ulp and
    // flip the rounding when v*255 sits exactly on a .5 boundary; those (rare) LUT entries fall back to exact maths.
    const lut = new Uint8Array(256), exact = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      const y = applyAdjustPixel(v / 255, v / 255, v / 255, a)[0];
      lut[v] = toByte(y);
      const f = y * 255 + 0.5;
      if (y > 0 && y < 1 && Math.abs(f - Math.round(f)) < 1e-6) exact[v] = 1;
    }
    return (imageData: ImageData) => {
      const d = imageData.data;
      for (let i = 0, n = d.length; i < n; i += 4) {
        if (d[i + 3] === 0) continue;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (exact[r] | exact[g] | exact[b]) {
          const o = applyAdjustPixel(r / 255, g / 255, b / 255, a);
          d[i] = toByte(o[0]); d[i + 1] = toByte(o[1]); d[i + 2] = toByte(o[2]);
        } else { d[i] = lut[r]; d[i + 1] = lut[g]; d[i + 2] = lut[b]; }
      }
    };
  }
  const bc = bcStage(a), s = 1 + a.saturation, gray = a.grayscale;
  return (imageData: ImageData) => {
    const d = imageData.data;
    for (let i = 0, n = d.length; i < n; i += 4) {
      if (d[i + 3] === 0) continue;
      let r = bc[d[i]], g = bc[d[i + 1]], b = bc[d[i + 2]];
      let l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = l + (r - l) * s; g = l + (g - l) * s; b = l + (b - l) * s;
      if (gray) { l = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = g = b = l; }
      d[i] = toByte(r); d[i + 1] = toByte(g); d[i + 2] = toByte(b);
    }
  };
}

// ---------------------------------------------------------------- node state

interface GeoState { w: number; h: number; r: number; ellipse: boolean; shadow: Shadow | null }
interface ImgState { img: HTMLImageElement | null; key: string }

const geo = new WeakMap<Konva.Group, GeoState>();
const imgState = new WeakMap<Konva.Image, ImgState>();

function pathRoundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  if (r <= 0) { c.rect(x, y, w, h); return; }
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function pathFrame(c: CanvasRenderingContext2D, g: GeoState, dx = 0) {
  if (g.ellipse) c.ellipse(dx + g.w / 2, g.h / 2, g.w / 2, g.h / 2, 0, 0, Math.PI * 2);
  else pathRoundRect(c, dx, 0, g.w, g.h, g.r);
}

function native(ctx: Konva.Context): CanvasRenderingContext2D {
  return (ctx as unknown as { _context: CanvasRenderingContext2D })._context;
}

function makeShadowShape(state: GeoState): Konva.Shape {
  return new Konva.Shape({
    name: 'shadow',
    listening: false,
    sceneFunc(ctx) {
      const s = state.shadow;
      if (!s || !s.enabled || s.opacity <= 0) return;
      const c = native(ctx);
      const m = c.getTransform();
      const sc = deviceScale(m);
      if (!(sc > 0)) return;
      // Draw the frame far to the side so only its shadow lands on the canvas (no fill under semi-transparent items).
      const far = (c.canvas.width + c.canvas.height) * 2 + (state.w + state.h + s.blur * 4 + Math.abs(s.offsetX) + Math.abs(s.offsetY)) * sc;
      const L = far / Math.hypot(m.a, m.b);
      const o = shadowTrickOffset(m, L, s.offsetX, s.offsetY);
      c.save();
      c.globalAlpha *= s.opacity;
      c.shadowColor = s.color;
      c.shadowBlur = s.blur * o.blurScale;
      c.shadowOffsetX = o.x;
      c.shadowOffsetY = o.y;
      c.fillStyle = '#000';
      c.beginPath();
      pathFrame(c, state, L);
      c.fill();
      c.restore();
    },
  });
}

function makeContentGroup(state: GeoState): Konva.Group {
  return new Konva.Group({
    name: 'content',
    clipFunc(ctx) {
      const c = native(ctx);
      pathFrame(c, state);
    },
  });
}

function borderNode(ellipse: boolean): Konva.Shape {
  return ellipse
    ? new Konva.Ellipse({ name: 'border', radiusX: 1, radiusY: 1, listening: false })
    : new Konva.Rect({ name: 'border', listening: false });
}

function buildChildren(group: Konva.Group, item: Item, state: GeoState) {
  group.destroyChildren();
  group.setAttr('tychKind', item.kind + (item.kind === 'shape' ? ':' + (item.shape?.type ?? 'rect') : ''));
  if (item.kind === 'text') {
    group.add(new Konva.Text({ name: 'text', wrap: 'word', padding: 0 }));
    return;
  }
  const content = makeContentGroup(state);
  if (item.kind === 'photo') {
    content.add(
      new Konva.Rect({ name: 'placeholder', fill: PLACEHOLDER }),
      new Konva.Image({ name: 'img', image: undefined }),
      new Konva.Rect({ name: 'missing', stroke: MISSING, fillEnabled: false, listening: false }),
      new Konva.Text({ name: 'missingLabel', fill: MISSING, align: 'center', verticalAlign: 'middle', wrap: 'char', listening: false, fontFamily: 'system-ui, sans-serif' }),
    );
  } else {
    const ell = item.shape?.type === 'ellipse';
    content.add(ell ? new Konva.Ellipse({ name: 'fill', radiusX: 1, radiusY: 1 }) : new Konva.Rect({ name: 'fill' }));
  }
  content.add(borderNode(item.kind === 'shape' && item.shape?.type === 'ellipse'));
  group.add(makeShadowShape(state), content);
}

function kindKey(item: Item) {
  return item.kind + (item.kind === 'shape' ? ':' + (item.shape?.type ?? 'rect') : '');
}

// ---------------------------------------------------------------- public API

export function buildItemNode(item: Item, ctx: RenderCtx): Konva.Group {
  const group = new Konva.Group({ name: 'item', id: item.id });
  updateItemNode(group, item, ctx);
  return group;
}

export function updateItemNode(group: Konva.Group, item: Item, ctx: RenderCtx): void {
  const f = item.frame, w = Math.max(1e-3, f.w), h = Math.max(1e-3, f.h);
  let state = geo.get(group);
  if (!state) { state = { w, h, r: 0, ellipse: false, shadow: null }; geo.set(group, state); }
  if (group.getAttr('tychKind') !== kindKey(item)) buildChildren(group, item, state);

  group.setAttrs({
    x: f.x + w / 2, y: f.y + h / 2, offsetX: w / 2, offsetY: h / 2, rotation: f.rotation || 0,
    opacity: item.style.opacity, visible: !item.hidden,
  });
  if (group.id() !== item.id) group.id(item.id);

  const st = item.style;
  const shadow = st.shadow && st.shadow.enabled && st.shadow.opacity > 0 ? st.shadow : null;

  if (item.kind === 'text') {
    const t = item.text!;
    const txt = group.findOne<Konva.Text>('.text')!;
    const fontStyle = t.bold && t.italic ? 'italic bold' : t.bold ? 'bold' : t.italic ? 'italic' : 'normal';
    txt.setAttrs({
      x: 0, y: 0, width: w, text: t.content, fontFamily: t.fontFamily, fontSize: t.fontSize, fontStyle,
      fill: t.color, align: t.align, lineHeight: t.lineHeight,
      shadowEnabled: !!shadow,
      shadowColor: shadow?.color ?? '#000', shadowBlur: shadow?.blur ?? 0, shadowOpacity: shadow?.opacity ?? 0,
      shadowOffsetX: shadow?.offsetX ?? 0, shadowOffsetY: shadow?.offsetY ?? 0,
    });
    return;
  }

  const ellipse = item.kind === 'shape' && item.shape?.type === 'ellipse';
  const r = ellipse ? 0 : clampRadius(st.radius, w, h);
  const bw = clampBorder(st.borderWidth, w, h);
  state.w = w; state.h = h; state.r = r; state.ellipse = ellipse; state.shadow = shadow;

  const shadowNode = group.findOne<Konva.Shape>('.shadow')!;
  shadowNode.setAttrs({ width: w, height: h, visible: !!shadow });
  const content = group.findOne<Konva.Group>('.content')!;
  // composite fill/photo + border as one image so a translucent item doesn't show the photo under its border
  content.isolated(st.opacity < 1);

  const border = content.findOne<Konva.Shape>('.border')!;
  if (bw > 0) {
    if (ellipse) border.setAttrs({ x: w / 2, y: h / 2, radiusX: Math.max(0, w / 2 - bw / 2), radiusY: Math.max(0, h / 2 - bw / 2) });
    else border.setAttrs({ x: bw / 2, y: bw / 2, width: w - bw, height: h - bw, cornerRadius: Math.max(0, r - bw / 2) });
    border.setAttrs({ visible: true, stroke: st.borderColor, strokeWidth: bw, fillEnabled: false });
  } else border.visible(false);

  if (item.kind === 'shape') {
    const fill = content.findOne<Konva.Shape>('.fill')!;
    if (ellipse) fill.setAttrs({ x: w / 2, y: h / 2, radiusX: w / 2, radiusY: h / 2 });
    else fill.setAttrs({ x: 0, y: 0, width: w, height: h, cornerRadius: r });
    fill.fill(item.shape?.fill ?? '#e0e0e0');
    return;
  }

  // photo
  const asset = item.assetId ? ctx.getAsset(item.assetId) : undefined;
  const missing = !asset || !!asset.missing;
  const imgEl = !missing && item.assetId ? ctx.getImage(item.assetId) : undefined;
  const loaded = !!imgEl && imgEl.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0;
  const ph = content.findOne<Konva.Rect>('.placeholder')!;
  const imgNode = content.findOne<Konva.Image>('.img')!;
  const miss = content.findOne<Konva.Rect>('.missing')!;
  const label = content.findOne<Konva.Text>('.missingLabel')!;

  // contain: the letterbox area stays transparent once the image is loaded (placeholder only while loading)
  ph.setAttrs({ x: 0, y: 0, width: w, height: h, visible: !loaded });
  if (missing) {
    const sw = Math.max(2, Math.min(w, h) * 0.012);
    miss.setAttrs({ visible: true, x: sw / 2, y: sw / 2, width: w - sw, height: h - sw, cornerRadius: Math.max(0, r - sw / 2), strokeWidth: sw, dash: [sw * 4, sw * 3] });
    const fs = Math.max(8, Math.min(w, h) * 0.08);
    label.setAttrs({ visible: true, x: fs * 0.5, y: 0, width: Math.max(1, w - fs), height: h, fontSize: fs, text: asset ? `Missing: ${asset.name}` : 'Missing photo' });
  } else { miss.visible(false); label.visible(false); }

  if (!loaded) {
    if (imgNode.visible()) imgNode.visible(false);
    return;
  }
  const img = imgEl!;
  const adj = item.adjust;
  const crop = item.crop ?? { zoom: 1, offsetX: 0.5, offsetY: 0.5 };
  const srcW = asset!.width > 0 ? asset!.width : img.naturalWidth, srcH = asset!.height > 0 ? asset!.height : img.naturalHeight;
  imgNode.setAttrs({ image: imgNode.image() ?? img, visible: true, ...localImageAttrs(w, h, srcW, srcH, img.naturalWidth, img.naturalHeight, crop, !!adj?.flipX, !!adj?.flipY, item.fit ?? 'cover') });

  // pixel adjustments: cache the image node at its natural resolution (local scale-independent → no re-cache on resize)
  const prev = imgState.get(imgNode) ?? { img: null, key: '' };
  const key = needsFilter(adj) ? `${adj!.brightness}|${adj!.contrast}|${adj!.saturation}|${adj!.grayscale}|${img.naturalWidth}x${img.naturalHeight}` : '';
  if (prev.img !== img) imgNode.image(img);
  if (prev.img !== img || prev.key !== key) {
    if (key) {
      imgNode.cache({ pixelRatio: 1, imageSmoothingEnabled: true });
      imgNode.filters([adjustFilter(adj!)]);
    } else {
      imgNode.filters([]);
      imgNode.clearCache();
    }
    imgState.set(imgNode, { img, key });
  }
}

/** Render one item to a PNG on an offscreen stage (rotation, shadow and opacity included). */
export async function rasterizeItem(item: Item, ctx: RenderCtx, scale: number): Promise<{ pngBase64: string; x: number; y: number; w: number; h: number }> {
  const node = buildItemNode(item, ctx);
  node.visible(true);
  let contentH = item.frame.h;
  if (item.kind === 'text') {
    const t = node.findOne<Konva.Text>('.text');
    if (t) contentH = Math.max(contentH, t.height());
  }
  const b = rasterBounds(item.frame, item.style.shadow, scale, contentH);
  const div = document.createElement('div');
  div.style.cssText = 'position:absolute;left:-100000px;top:0;width:1px;height:1px;overflow:hidden;visibility:hidden;';
  document.body.appendChild(div);
  const stage = new Konva.Stage({ container: div, width: b.w, height: b.h, listening: false });
  try {
    const layer = new Konva.Layer({ listening: false });
    stage.add(layer);
    node.x(node.x() - b.x); node.y(node.y() - b.y);
    layer.add(node);
    layer.draw();
    // toCanvas sizes the canvas by width*pixelRatio; use the snapped pixel size exactly
    const canvas = layer.toCanvas({ x: 0, y: 0, width: b.pw / scale, height: b.ph / scale, pixelRatio: scale }) as HTMLCanvasElement;
    let out = canvas;
    if (canvas.width !== b.pw || canvas.height !== b.ph) {
      out = document.createElement('canvas'); out.width = b.pw; out.height = b.ph;
      out.getContext('2d')!.drawImage(canvas, 0, 0, b.pw, b.ph);
    }
    const url = out.toDataURL('image/png');
    return { pngBase64: url.slice(url.indexOf(',') + 1), x: b.x, y: b.y, w: b.w, h: b.h };
  } finally {
    stage.destroy();
    div.remove();
  }
}


// ---------------------------------------------------------------- frame background photo
// Same model as the Rust export (`render_background`): cover = scale to cover the region (+3σ overscan on every side,
// so a blur never fades the edges), centred; tile = repeat from the region's top-left, `tileSize` doc units wide
// (height by the photo's aspect); blur = gaussian sigma blur/2 doc units. Rendered once into a small offscreen canvas
// (long edge <= maxEdge px, and reduced further for big blurs so sigma ≈ 2 px) and drawn scaled to the frame.

export const BG_MAX_EDGE = 2048;
/** Long-edge cap for a blurred background when the blur runs on the CPU (Konva stack blur). */
export const BG_MAX_EDGE_CPU_BLUR = 1024;

let nativeBlur: boolean | undefined;
/** Override the native-blur detection (undefined = detect again). For tests / debugging. */
export function setNativeCanvasBlur(v: boolean | undefined) { nativeBlur = v; }
function nativeCanvasBlur(): boolean {
  if (nativeBlur === undefined) {
    const g = document.createElement('canvas').getContext('2d') as (CanvasRenderingContext2D & { filter?: string }) | null;
    nativeBlur = !!g && typeof g.filter === 'string' && ((g.filter = 'blur(2px)'), g.filter === 'blur(2px)');
  }
  return nativeBlur;
}

export interface BackgroundPlan {
  res: number;     // bitmap px per doc unit
  w: number;       // bitmap size of the frame region
  h: number;
  pad: number;     // overscan px on every side (3σ when blurred)
  sigma: number;   // gaussian sigma in bitmap px (0 = no blur)
  radius: number;  // Konva stack-blur radius matching sigma
}

/** Stack blur radius whose kernel variance r(r+2)/6 equals sigma². */
export function stackBlurRadius(sigma: number): number {
  return sigma > 0 ? Math.max(1, Math.round(Math.sqrt(1 + 6 * sigma * sigma) - 1)) : 0;
}

export function backgroundPlan(fw: number, fh: number, blur: number, maxEdge = BG_MAX_EDGE): BackgroundPlan {
  const long = Math.max(fw, fh, 1e-6);
  const res0 = maxEdge / long;
  const sigmaDoc = Number.isFinite(blur) ? Math.max(0, blur) / 2 : 0;
  const sigma0 = sigmaDoc * res0;
  if (sigma0 < 0.3) return { res: res0, w: Math.max(1, Math.round(fw * res0)), h: Math.max(1, Math.round(fh * res0)), pad: 0, sigma: 0, radius: 0 };
  const res = sigma0 > 2 ? res0 / (sigma0 / 2) : res0;
  const sigma = sigmaDoc * res;
  return { res, w: Math.max(1, Math.round(fw * res)), h: Math.max(1, Math.round(fh * res)), pad: Math.ceil(3 * sigma), sigma, radius: stackBlurRadius(sigma) };
}

/** Rendered background for an fw×fh doc-unit frame; draw it scaled to fw×fh. */
export function renderBackground(
  img: CanvasImageSource, iw: number, ih: number, fw: number, fh: number,
  bg: { mode: 'cover' | 'tile'; blur: number; tileSize: number }, maxEdge = BG_MAX_EDGE,
): HTMLCanvasElement {
  // Blur: the 2D context's native gaussian `filter` where available (GPU, exact); else Konva's stack blur filter at a
  // smaller bitmap (it runs on the CPU).
  const native = nativeCanvasBlur();
  const pl = backgroundPlan(fw, fh, bg.blur, native ? maxEdge : Math.min(maxEdge, BG_MAX_EDGE_CPU_BLUR));
  const PW = pl.w + 2 * pl.pad, PH = pl.h + 2 * pl.pad;
  const work = document.createElement('canvas');
  work.width = PW; work.height = PH;
  const g = work.getContext('2d', { willReadFrequently: pl.radius > 0 && !native })!;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  if (iw > 0 && ih > 0) {
    if (bg.mode === 'tile') {
      const tileDoc = Number.isFinite(bg.tileSize) && bg.tileSize > 0 ? bg.tileSize : 400;
      // exact (fractional) tile size: the bitmap is low-res, rounding here would drift the grid visibly
      const tw = Math.max(1 / 8, tileDoc * pl.res), th = Math.max(1 / 8, tileDoc * pl.res * ih / iw);
      const x0 = pl.pad - Math.ceil(pl.pad / tw) * tw, y0 = pl.pad - Math.ceil(pl.pad / th) * th;
      const pw = Math.max(1, Math.round(tw)), ph = Math.max(1, Math.round(th));
      const pat = pw * ph <= PW * PH && typeof DOMMatrix !== 'undefined' ? (() => {
        // small tiles: resize once, then fill with a pattern anchored at the region's top-left
        const t = document.createElement('canvas');
        t.width = pw; t.height = ph;
        const tg = t.getContext('2d')!;
        tg.imageSmoothingQuality = 'high';
        tg.drawImage(img, 0, 0, pw, ph);
        const pt = g.createPattern(t, 'repeat');
        pt?.setTransform(new DOMMatrix([tw / pw, 0, 0, th / ph, x0, y0]));
        return pt;
      })() : null;
      if (pat) {
        g.fillStyle = pat;
        g.fillRect(0, 0, PW, PH);
      } else {
        for (let y = y0; y < PH; y += th) for (let x = x0; x < PW; x += tw) g.drawImage(img, x, y, tw, th);
      }
    } else {
      const s = Math.max(PW / iw, PH / ih), w = iw * s, h = ih * s;
      g.drawImage(img, (PW - w) / 2, (PH - h) / 2, w, h);
    }
  }
  if (pl.radius <= 0) return work;
  if (native) {
    const out = document.createElement('canvas');
    out.width = pl.w; out.height = pl.h;
    const og = out.getContext('2d')!;
    og.filter = `blur(${pl.sigma}px)`;
    og.drawImage(work, -pl.pad, -pl.pad);
    return out;
  }
  const data = g.getImageData(0, 0, PW, PH);
  const radius = pl.radius;
  (Konva.Filters.Blur as unknown as (this: { blurRadius(): number }, d: ImageData, pixelRatio?: number) => void)
    .call({ blurRadius: () => radius }, data, 1);
  const out = document.createElement('canvas');
  out.width = pl.w; out.height = pl.h;
  out.getContext('2d')!.putImageData(data, -pl.pad, -pl.pad);
  return out;
}
