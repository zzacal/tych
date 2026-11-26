// Builds the export layer list (bottom → top) from the project and hands it to the backend.
import type { ExportLayer, ExportRequest } from './api';
import { DOC_WIDTH, defaultAdjust, defaultCrop, type Item, type Project } from './model';
import { rasterizeItem, type RenderCtx } from './render';

/** Output pixel size for the current canvas (same formula as the Rust export). */
export function outputSize(p: Readonly<Project>, longEdge = p.export.longEdge) {
  const k = longEdge / Math.max(DOC_WIDTH, p.canvas.height || 1);
  return { k, w: Math.round(DOC_WIDTH * k), h: Math.round(p.canvas.height * k) };
}

export interface BuildResult { layers: ExportLayer[]; skippedMissing: number }

/**
 * Visible items bottom → top: photos → ExportPhoto (missing files skipped),
 * text / shapes → rasterised at output scale → ExportRaster.
 */
export async function buildLayers(
  p: Readonly<Project>, ctx: RenderCtx, onStep?: (done: number, total: number) => void,
): Promise<BuildResult> {
  const { k } = outputSize(p);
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
        frame: { ...it.frame },
        path: a.path,
        crop: { ...(it.crop ?? defaultCrop()) },
        adjust: { ...(it.adjust ?? defaultAdjust()) },
        style: { ...it.style, shadow: { ...it.style.shadow } },
      });
    } else {
      const r = await rasterizeItem(it as Item, ctx, k);
      layers.push({ kind: 'raster', x: r.x, y: r.y, w: r.w, h: r.h, pngBase64: r.pngBase64 });
      onStep?.(++rasterDone, rasterTotal);
    }
  }
  return { layers, skippedMissing };
}

export async function buildExportRequest(
  p: Readonly<Project>, ctx: RenderCtx, outPath: string, onStep?: (done: number, total: number) => void,
): Promise<{ req: ExportRequest; skippedMissing: number }> {
  const { layers, skippedMissing } = await buildLayers(p, ctx, onStep);
  return {
    skippedMissing,
    req: {
      docWidth: DOC_WIDTH,
      docHeight: p.canvas.height,
      background: p.canvas.background,
      longEdge: p.export.longEdge,
      format: p.export.format,
      quality: p.export.quality,
      outPath,
      layers,
    },
  };
}
