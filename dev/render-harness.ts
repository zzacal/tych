// Dev-only harness for src/render.ts. Open /dev/render-harness.html on the Vite dev server.
import Konva from 'konva';
import { buildItemNode, rasterizeItem, updateItemNode } from '../src/render';
import type { RenderCtx } from '../src/render';
import { defaultAdjust, defaultCrop, defaultShadow, defaultShape, defaultStyle, defaultText } from '../src/model';
import type { Asset, Item } from '../src/model';

const log = (s: string) => { (document.getElementById('log') as HTMLElement).textContent = s; console.log(s); };

/** Asymmetric test picture: coloured quadrants, an arrow pointing right/up and "TL" in the top-left corner. */
function makeImage(w: number, h: number, hue: number): Promise<HTMLImageElement> {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  g.fillStyle = `hsl(${hue} 70% 55%)`; g.fillRect(0, 0, w, h);
  g.fillStyle = `hsl(${hue + 120} 70% 55%)`; g.fillRect(0, 0, w / 2, h / 2);
  g.fillStyle = `hsl(${hue + 240} 70% 45%)`; g.fillRect(w / 2, h / 2, w / 2, h / 2);
  g.fillStyle = '#fff'; g.font = `bold ${Math.round(h / 5)}px sans-serif`; g.textBaseline = 'top'; g.fillText('TL', w * 0.04, h * 0.04);
  g.strokeStyle = '#000'; g.lineWidth = h / 25; g.beginPath();
  g.moveTo(w * 0.3, h * 0.65); g.lineTo(w * 0.7, h * 0.65); g.lineTo(w * 0.6, h * 0.55); g.moveTo(w * 0.7, h * 0.65); g.lineTo(w * 0.6, h * 0.75);
  g.moveTo(w * 0.3, h * 0.65); g.lineTo(w * 0.3, h * 0.35); g.stroke();
  return loadImage(c.toDataURL('image/png'));
}

// onload, not decode(): decode() never settles while the tab is hidden
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = rej; img.src = src; });
}

const images = new Map<string, HTMLImageElement>();
const assets = new Map<string, Asset>();
const ctx: RenderCtx = { getImage: (id) => images.get(id), getAsset: (id) => assets.get(id) };

let n = 0;
const base = (kind: Item['kind'], x: number, y: number, w: number, h: number, rotation = 0): Item =>
  ({ id: `i${++n}`, kind, frame: { x, y, w, h, rotation }, style: defaultStyle(), locked: false, hidden: false });
const photo = (assetId: string, x: number, y: number, w: number, h: number, rotation = 0, patch: Partial<Item> = {}): Item =>
  ({ ...base('photo', x, y, w, h, rotation), assetId, crop: defaultCrop(), adjust: defaultAdjust(), ...patch });
const shadowOn = (o: Partial<Item['style']['shadow']> = {}) => ({ ...defaultShadow(), enabled: true, opacity: 0.6, blur: 30, offsetX: 0, offsetY: 24, ...o });

const stage = new Konva.Stage({ container: 'stage', width: 1400, height: 1000 });
const layer = new Konva.Layer();
stage.add(layer);
const SCALE = 0.36; // doc → screen
const docGroup = new Konva.Group({ scaleX: SCALE, scaleY: SCALE });
layer.add(docGroup);

function cellLabel(text: string, x: number, y: number) {
  docGroup.add(new Konva.Text({ x, y, text, fontSize: 34, fill: '#222', fontFamily: 'system-ui, sans-serif' }));
}

let items: Item[] = [];
const nodes = new Map<string, Konva.Group>();

function sampleItems(): Item[] {
  n = 0;
  const W = 600, H = 420, col = (i: number) => 60 + i * 820, row = (j: number) => 90 + j * 700;
  const L: Item[] = [];
  const p1 = photo('a1', col(0), row(0), W, H, 12);
  p1.style = { ...p1.style, radius: 80, borderWidth: 24, borderColor: '#ffffff', shadow: shadowOn() };
  L.push(p1);
  L.push(photo('a1', col(1), row(0), W, H, 0));
  L.push(photo('a1', col(2), row(0), W, H, 0, { adjust: { ...defaultAdjust(), flipX: true } }));
  L.push(photo('a1', col(3), row(0), W, H, 0, { adjust: { ...defaultAdjust(), flipY: true } }));
  L.push(photo('a2', col(0), row(1), W, H, 0, { adjust: { ...defaultAdjust(), grayscale: true } }));
  L.push(photo('a2', col(1), row(1), W, H, 0, { adjust: { ...defaultAdjust(), brightness: 0.3, contrast: 0.4 } }));
  const t = base('text', col(2), row(1), W, H, -15);
  t.text = { ...defaultText(), content: 'Bold italic rotated text with shadow', bold: true, italic: true, fontSize: 90, color: '#c02040', align: 'center' };
  t.style = { ...t.style, shadow: shadowOn({ blur: 12, offsetX: 10, offsetY: 30, opacity: 0.8 }) };
  L.push(t);
  const r45 = photo('a2', col(3) + 60, row(1) + 40, 480, 340, 45);
  r45.style = { ...r45.style, radius: 40, shadow: shadowOn({ blur: 10, offsetX: 0, offsetY: 80, opacity: 0.9 }) };
  L.push(r45);
  const rect = base('shape', col(0), row(2), W, H, 0);
  rect.shape = { ...defaultShape('rect'), fill: '#4a90d9' };
  rect.style = { ...rect.style, radius: 60, borderWidth: 30, borderColor: '#203050', shadow: shadowOn() };
  L.push(rect);
  const ell = base('shape', col(1), row(2), W, H, 20);
  ell.shape = { ...defaultShape('ellipse'), fill: '#f0c040' };
  ell.style = { ...ell.style, borderWidth: 30, borderColor: '#806000', shadow: shadowOn({ offsetX: 30 }) };
  L.push(ell);
  const miss = photo('a3', col(2), row(2), W, H, 0);
  miss.style = { ...miss.style, radius: 40 };
  L.push(miss);
  const unl = photo('a4', col(3), row(2), W * 0.45, H, 0);
  L.push(unl);
  const hid = photo('a1', col(3) + W * 0.55, row(2), W * 0.45, H, 0, { hidden: true });
  L.push(hid);
  // translucent photo with border + shadow over a stripe
  const stripe = base('shape', col(0) - 40, row(3) + 150, 1500, 120, 0);
  stripe.shape = { ...defaultShape('rect'), fill: '#000000' };
  L.push(stripe);
  const op = photo('a2', col(0), row(3), W, H, -8);
  op.style = { ...op.style, opacity: 0.5, radius: 60, borderWidth: 30, borderColor: '#ff0000', shadow: shadowOn() };
  L.push(op);
  const crop = photo('a1', col(1), row(3), W, H, 0, { crop: { zoom: 2, offsetX: 0.3, offsetY: 0.2 }, adjust: { ...defaultAdjust(), flipX: true, saturation: -0.6 } });
  L.push(crop);
  return L;
}

const LABELS = [
  'radius80 border24 shadow rot12', 'original', 'flipX', 'flipY',
  'B&W', 'bright+.3 contrast+.4', 'text bold italic -15° shadow', 'rot45 shadow offY80 (straight down)',
  'rect r60 border30 shadow', 'ellipse border rot20 shadow offX30', 'missing photo (r40)', 'unloaded | hidden (empty)',
  'opacity .5 border shadow (over stripe)', 'zoom2 offset.3,.2 flipX sat-.6',
];

function renderAll() {
  docGroup.destroyChildren(); nodes.clear();
  docGroup.add(new Konva.Rect({ x: 0, y: 0, width: 3400, height: 2900, fill: '#ffffff' }));
  LABELS.forEach((s, i) => cellLabel(s, 60 + (i % 4) * 820, 30 + Math.floor(i / 4) * 700));
  for (const it of items) { const g = buildItemNode(it, ctx); nodes.set(it.id, g); docGroup.add(g); }
  layer.draw();
}

async function init() {
  images.set('a1', await makeImage(800, 600, 10));
  images.set('a2', await makeImage(640, 480, 200));
  assets.set('a1', { id: 'a1', path: 'C:/fake/a1.png', name: 'a1.png', width: 4000, height: 3000 });
  assets.set('a2', { id: 'a2', path: 'C:/fake/a2.png', name: 'a2.png', width: 3200, height: 2400 });
  assets.set('a3', { id: 'a3', path: 'C:/gone/holiday-0042.jpg', name: 'holiday-0042.jpg', width: 4000, height: 3000, missing: true });
  assets.set('a4', { id: 'a4', path: 'C:/fake/slow.png', name: 'slow.png', width: 4000, height: 3000 }); // never loaded
  items = sampleItems();
  renderAll();
  // live update sanity: change adjust in place (re-cache) and back
  const bw = items[4];
  updateItemNode(nodes.get(bw.id)!, { ...bw, adjust: { ...bw.adjust!, grayscale: false, brightness: -0.4 } }, ctx);
  updateItemNode(nodes.get(bw.id)!, bw, ctx);
  layer.draw();
  log(`rendered ${items.length} items; hidden visible=${nodes.get(items[12].id)!.visible()}`);
}

async function raster() {
  const out = document.getElementById('out')!;
  out.innerHTML = '';
  const t = items.find((i) => i.kind === 'text')!;
  const s = items.find((i) => i.kind === 'shape' && i.shape?.type === 'ellipse')!;
  const res: string[] = [];
  for (const it of [t, s, items[0]]) {
    const scale = 0.5;
    const r = await rasterizeItem(it, ctx, scale);
    const img = await loadImage('data:image/png;base64,' + r.pngBase64);
    img.title = `${it.id} x=${r.x.toFixed(1)} y=${r.y.toFixed(1)} w=${r.w.toFixed(1)} h=${r.h.toFixed(1)}`;
    out.appendChild(img);
    res.push(`${it.id}: ${r.w.toFixed(1)}x${r.h.toFixed(1)} @(${r.x.toFixed(1)},${r.y.toFixed(1)}) px ${img.naturalWidth}x${img.naturalHeight} expect ${Math.round(r.w * scale)}x${Math.round(r.h * scale)}`);
    // overlay the raster in the doc at its bbox, outlined: should coincide with the live node
    const k = new Konva.Image({ image: img, x: r.x, y: r.y, width: r.w, height: r.h, opacity: 0.85 });
    docGroup.add(k, new Konva.Rect({ x: r.x, y: r.y, width: r.w, height: r.h, stroke: '#00a', strokeWidth: 3, dash: [12, 8] }));
    nodes.get(it.id)?.visible(false);
  }
  layer.draw();
  log(res.join(' | '));
  return res;
}

function perf() {
  docGroup.destroyChildren(); nodes.clear();
  const list: Item[] = [];
  for (let i = 0; i < 50; i++) {
    const it = photo(i % 2 ? 'a1' : 'a2', 40 + (i % 10) * 330, 40 + Math.floor(i / 10) * 420, 300, 220, (i * 7) % 30 - 15);
    it.style = { ...it.style, radius: 30, borderWidth: 10, shadow: shadowOn({ blur: 15 }) };
    if (i % 5 === 0) it.adjust = { ...it.adjust!, grayscale: true };
    if (i % 7 === 0) it.adjust = { ...it.adjust!, flipX: true, brightness: 0.2 };
    list.push(it);
    const g = buildItemNode(it, ctx); nodes.set(it.id, g); docGroup.add(g);
  }
  layer.draw();
  const frames = 120; let tUpd = 0, tDraw = 0;
  for (let f = 0; f < frames; f++) {
    const t0 = performance.now();
    for (const it of list) {
      it.frame = { ...it.frame, x: it.frame.x + 1, w: it.frame.w + (f % 2 ? 1 : -1) };
      updateItemNode(nodes.get(it.id)!, it, ctx);
    }
    const t1 = performance.now();
    layer.draw();
    tDraw += performance.now() - t1; tUpd += t1 - t0;
  }
  const msg = `50 photos: updateItemNode ${(tUpd / frames).toFixed(3)} ms/frame, layer.draw ${(tDraw / frames).toFixed(2)} ms/frame`;
  log(msg);
  return { upd: tUpd / frames, draw: tDraw / frames };
}

document.getElementById('raster')!.onclick = () => void raster();
document.getElementById('perf')!.onclick = () => perf();
document.getElementById('grid')!.onclick = () => { items = sampleItems(); renderAll(); document.getElementById('out')!.innerHTML = ''; };
(window as unknown as { __render: unknown }).__render = { raster, perf, nodes, get items() { return items; } };
void init();
