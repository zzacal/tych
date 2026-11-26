// Builds the export layer list (bottom → top) from the project and hands it to the backend.
// v3: the export region is the frame if set, else visible content bounds + padding (model.exportRegion).
// Every layer is translated by (-region.x, -region.y) so the backend sees a region starting at 0,0.
import type { ExportLayer, ExportRequest } from './api';
import { defaultAdjust, defaultCrop, exportRegion, outputSizeFor, type CanvasFrame, type Item, type Project } from './model';
import { rasterizeItem, type RenderCtx } from './render';

export type OutputInfo = { region: CanvasFrame; k: number; w: number; h: number };

/** Export region + output pixel size for the project (null when there is nothing to export). */
export function outputSize(p: Readonly<Project>, longEdge = p.export.longEdge): OutputInfo | null {
  const region = exportRegion(p);
  if (!region || region.w <= 0 || region.h <= 0) return null;
  return { region, ...outputSizeFor(region, longEdge) };
}

export interface BuildResult { layers: ExportLayer[]; skippedMissing: number; region: CanvasFrame }

/**
 * Visible items bottom → top: photos → ExportPhoto (missing files skipped),
 * text / shapes → rasterised at output scale → ExportRaster. Coordinates relative to the region origin.
 */
export async function buildLayers(
  p: Readonly<Project>, ctx: RenderCtx, onStep?: (done: number, total: number) => void,
): Promise<BuildResult> {
  const o = outputSize(p);
  if (!o) throw new Error('Nothing to export');
  const { k, region } = o;
  const ox = region.x, oy = region.y;
  const assets = new Map(p.assets.map(a => [a.id, a]));
  const visible = p.items.filter(it => !it.hidden);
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
        adjust: { ...(it.adjust ?? defaultAdjust()) },
        style: { ...it.style, shadow: { ...it.style.shadow } },
      });
    } else {
      const r = await rasterizeItem(it as Item, ctx, k);
      layers.push({ kind: 'raster', x: r.x - ox, y: r.y - oy, w: r.w, h: r.h, pngBase64: r.pngBase64 });
      onStep?.(++rasterDone, rasterTotal);
    }
  }
  return { layers, skippedMissing, region };
}

export async function buildExportRequest(
  p: Readonly<Project>, ctx: RenderCtx, outPath: string, onStep?: (done: number, total: number) => void,
): Promise<{ req: ExportRequest; skippedMissing: number }> {
  const { layers, skippedMissing, region } = await buildLayers(p, ctx, onStep);
  return {
    skippedMissing,
    req: {
      docWidth: region.w,
      docHeight: region.h,
      background: p.canvas.background ?? 'transparent',
      longEdge: p.export.longEdge,
      format: p.export.format,
      quality: p.export.quality,
      outPath,
      layers,
    },
  };
}
