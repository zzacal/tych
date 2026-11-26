// Dev-only harness for src/canvas.ts. Open /dev/canvas-harness.html on the Vite dev server.
import { createCanvas } from '../src/canvas';
import * as store from '../src/store';
import { actions, getLayout, getProject, getUI, subscribe } from '../src/store';

const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45', '#469990', '#9a6324'];
const SIZES: [number, number][] = [[400, 300], [300, 400], [400, 400], [480, 270], [300, 450], [400, 300]];

const images = new Map<string, HTMLImageElement>(); // by path
let counter = 0;

function makeImage(i: number, w: number, h: number): HTMLImageElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  g.fillStyle = COLORS[i % COLORS.length]; g.fillRect(0, 0, w, h);
  // quadrant markers so crop pan/zoom is visible
  g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(0, 0, w / 2, h / 2); g.fillRect(w / 2, h / 2, w / 2, h / 2);
  g.strokeStyle = '#000'; g.lineWidth = 4; g.strokeRect(2, 2, w - 4, h - 4);
  g.beginPath(); g.moveTo(0, 0); g.lineTo(w, h); g.moveTo(w, 0); g.lineTo(0, h); g.stroke();
  g.fillStyle = '#000'; g.font = `bold ${Math.round(Math.min(w, h) / 4)}px sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(i + 1), w / 2, h / 2);
  const img = new Image(); img.src = c.toDataURL('image/png');
  return img;
}

function addPhotos(n: number, missing = false) {
  const list = [];
  for (let k = 0; k < n; k++) {
    const i = counter++;
    const [w, h] = SIZES[i % SIZES.length];
    const path = `C:/fake/photo${i + 1}.png`;
    if (!missing) images.set(path, makeImage(i, w, h));
    // asset dims deliberately 10x the preview size: only aspect matters
    list.push({ path, name: `photo${i + 1}.png`, width: w * 10, height: h * 10, ...(missing ? { missing: true } : {}) });
  }
  actions.addAssets(list);
}

const requests: string[] = [];
const pending = new Set<string>();
const container = document.getElementById('stage')!;
const canvas = createCanvas(container, {
  getImage(assetId) {
    if (pending.has(assetId)) return undefined;
    const a = getProject().assets.find(x => x.id === assetId);
    return a ? images.get(a.path) : undefined;
  },
  requestImage(assetId) { requests.push(assetId); },
});

const log = document.getElementById('log')!;
subscribe(() => {
  const ui = getUI();
  log.textContent = `items=${getProject().items.map(i => i.assetId).join(',')} sel=${ui.selected} crop=${ui.cropMode}`;
});

document.getElementById('fit')!.onclick = () => canvas.fitView();
document.getElementById('grid')!.onclick = () => actions.setArrange({ mode: 'grid', template: '3x3' });
document.getElementById('auto')!.onclick = () => actions.setArrange({ mode: 'auto' });
document.getElementById('add')!.onclick = () => addPhotos(1);
document.getElementById('missing')!.onclick = () => addPhotos(1, true);
document.getElementById('clear')!.onclick = () => actions.newProject();

const params = new URLSearchParams(location.search);
addPhotos(+(params.get('n') ?? 6));

(window as unknown as { __h: unknown }).__h = { actions, getProject, getUI, getLayout, store, canvas, requests, pending, images, addPhotos, container };
