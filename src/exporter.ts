// Builds the export layer list (bottom → top) from the project and hands it to the backend.
// v3: the export region is the frame if set, else visible content bounds + padding (model.exportRegion).
// v4: optional scope = a set of items (Export selection: region = their rotatedBounds union, frame ignored);
//     output size comes from a size spec ("3000", "2x", "4000w", "3000h", "10in@300", "25cm@300" — exportsize.ts).
// Every layer is translated by (-region.x, -region.y) so the backend sees a region starting at 0,0.
import type { ExportLayer, ExportRequest } from './api';
import { defaultAdjust, defaultCrop, exportRegion, outputSizeFor, rotatedBounds, type CanvasFrame, type Item, type Project } from './model';
import { rasterizeItem, type RenderCtx } from './render';
import { sizeFor, type ResolvedSize } from './exportsize';

export type OutputInfo = { region: CanvasFrame; k: number; w: number; h: number; longEdge: number; ppi: number | null };

// ----- size spec (shell state; the resolved long edge is mirrored into project.export.longEdge) -----
let sizeSpec: string | null = null;
/** Current size field text (defaults to the project's long edge). */
export const getSizeSpec = (p: Readonly<Project>) => sizeSpec ?? String(p.export.longEdge);
/** null = follow project.export.longEdge (e.g. after New / Open). */
export function setSizeSpec(s: string | null) { sizeSpec = s == null ? null : s.trim(); }

/** The spec resolved against a region; falls back to the project's long edge when the spec is invalid. */
export function resolveFor(p: Readonly<Project>, region: { w: number; h: number }): ResolvedSize {
  const r = sizeFor(getSizeSpec(p), region);
  if (!('error' in r)) return r;
  const o = outputSizeFor(region, p.export.longEdge);
  return { longEdge: p.export.longEdge, w: o.w, h: o.h, ppi: null };
}

export interface ExportScope { ids: string[] }

/** Union of rotatedBounds of the visible scoped items. */
export function scopeRegion(p: Readonly<Project>, scope: ExportScope): CanvasFrame | null {
  const ids = new Set(scope.ids);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of p.items) {
    if (!ids.has(it.id) || it.hidden || it.frame.w <= 0 || it.frame.h <= 0) continue;
    const b = rotatedBounds(it.frame);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Export region + output pixel size for the project or a scope (null when there is nothing to export). */
export function outputSize(p: Readonly<Project>, scope?: ExportScope): OutputInfo | null {
  const region = scope ? scopeRegion(p, scope) : exportRegion(p);
  if (!region || region.w <= 0 || region.h <= 0) return null;
  const r = resolveFor(p, region);
  return { region, k: r.longEdge / Math.max(region.w, region.h), w: r.w, h: r.h, longEdge: r.longEdge, ppi: r.ppi };
}

export interface BuildResult { layers: ExportLayer[]; skippedMissing: number; region: CanvasFrame; longEdge: number }

/**
 * Visible items bottom → top: photos → ExportPhoto (missing files skipped),
 * text / shapes → rasterised at output scale → ExportRaster. Coordinates relative to the region origin.
 */
export async function buildLayers(
  p: Readonly<Project>, ctx: RenderCtx, onStep?: (done: number, total: number) => void, scope?: ExportScope,
): Promise<BuildResult> {
  const o = outputSize(p, scope);
  if (!o) throw new Error('Nothing to export');
  const { k, region } = o;
  const ox = region.x, oy = region.y;
  const assets = new Map(p.assets.map(a => [a.id, a]));
  const inScope = scope ? new Set(scope.ids) : null;
  const visible = p.items.filter(it => !it.hidden && (!inScope || inScope.has(it.id)));
  const layers: ExportLayer[] = [];
  let skippedMissing = 0;
  const rasterTotal = visible.filter(it => it.kind !== 'photo').length;
  let rasterDone = 0;
  for (const it of visible) {
    if (it.kind === 'photo') {
      const a = it.assetId ? assets.get(it.assetId) : undefined;
      if (!a || a.missing) { skippedMissing++; continue; }
      layers.push({
        kind: 'photo',
        frame: { ...it.frame, x: it.frame.x - ox, y: it.frame.y - oy },
        path: a.path,
        crop: { ...(it.crop ?? defaultCrop()) },
        fit: it.fit ?? 'cover',
        adjust: { ...(it.adjust ?? defaultAdjust()) },
        style: { ...it.style, shadow: { ...it.style.shadow } },
      });
    } else {
      const r = await rasterizeItem(it as Item, ctx, k);
      layers.push({ kind: 'raster', x: r.x - ox, y: r.y - oy, w: r.w, h: r.h, pngBase64: r.pngBase64 });
      onStep?.(++rasterDone, rasterTotal);
    }
  }
  return { layers, skippedMissing, region, longEdge: o.longEdge };
}

/** Frame background photo for the request (only with a frame, not for scoped exports, not when missing). */
export function backgroundImageFor(p: Readonly<Project>, scope?: ExportScope): ExportRequest['backgroundImage'] {
  const bg = p.canvas.backgroundImage;
  if (scope || !bg || !p.canvas.frame) return null;
  const a = p.assets.find(x => x.id === bg.assetId);
  if (!a || a.missing) return null;
  return { path: a.path, mode: bg.mode, blur: bg.blur, tileSize: bg.tileSize };
}

export async function buildExportRequest(
  p: Readonly<Project>, ctx: RenderCtx, outPath: string, onStep?: (done: number, total: number) => void,
  opts: { scope?: ExportScope; toClipboard?: boolean } = {},
): Promise<{ req: ExportRequest; skippedMissing: number }> {
  const { layers, skippedMissing, region, longEdge } = await buildLayers(p, ctx, onStep, opts.scope);
  const req: ExportRequest = {
    docWidth: region.w,
    docHeight: region.h,
    background: p.canvas.background ?? 'transparent',
    longEdge,
    format: opts.toClipboard ? 'png' : p.export.format,
    quality: p.export.quality,
    outPath,
    layers,
  };
  const bgi = backgroundImageFor(p, opts.scope);
  if (bgi) req.backgroundImage = bgi;
  if (opts.toClipboard) req.toClipboard = true;
  return { skippedMissing, req };
}
