// Dev-only harness for src/canvas.ts (v4: snapping engine, groups/gutters, swap, duplicate, contain, crop ghost). Open /dev/canvas-harness.html on the Vite dev server.
// Uses the real store + render; images are generated on a 2D canvas, asset dims are fake (10x preview).
import Konva from 'konva';
import { createCanvas } from '../src/canvas';
import * as store from '../src/store';
import { actions, getAsset, getItem, getProject, getUI, subscribe } from '../src/store';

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
  return actions.addAssets(list);
}

const requests: string[] = [];
const container = document.getElementById('stage')!;
const canvas = createCanvas(container, {
  getImage(assetId) {
    const a = getAsset(assetId);
    return a ? images.get(a.path) : undefined;
  },
  getAsset: (id) => getAsset(id),
  requestImage(assetId) { requests.push(assetId); },
});

const log = document.getElementById('log')!;
subscribe(() => {
  const ui = getUI();
  log.textContent = `items=${getProject().items.length} sel=[${ui.selection.join(',')}] crop=${ui.cropItem} edit=${ui.editingText} frameEdit=${ui.editingFrame} frame=${JSON.stringify(getProject().canvas.frame)}`;
});

document.getElementById('fit')!.onclick = () => canvas.fitView();
document.getElementById('z100')!.onclick = () => canvas.zoomTo100();
document.getElementById('add')!.onclick = () => addPhotos(1);
document.getElementById('missing')!.onclick = () => addPhotos(1, true);
document.getElementById('text')!.onclick = () => actions.addText(canvas.viewCenter());
document.getElementById('rect')!.onclick = () => actions.addShape('rect', canvas.viewCenter());
document.getElementById('ell')!.onclick = () => actions.addShape('ellipse', canvas.viewCenter());
document.getElementById('addframe')!.onclick = () => { actions.frameToContent(); actions.setEditingFrame(true); };
document.getElementById('editframe')!.onclick = () => actions.setEditingFrame(!getUI().editingFrame);
document.getElementById('noframe')!.onclick = () => { actions.setEditingFrame(false); actions.setFrame(null); };
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && getUI().editingFrame) actions.setEditingFrame(false); });
document.getElementById('arrange')!.onclick = () => { actions.arrange(null); };
document.getElementById('contain')!.onclick = () => {
  for (const id of getUI().selection) { const it = getItem(id); if (it?.kind === 'photo') actions.updateItem(id, { fit: it.fit === 'contain' ? 'cover' : 'contain' }); }
};
document.getElementById('lockpos')!.onclick = () => {
  for (const id of getUI().selection) actions.updateItem(id, { lockPosition: !getItem(id)?.lockPosition });
};
const off = document.getElementById('off')!;
canvas.onOffscreenChange((v) => { off.textContent = v ? '[content off-screen]' : ''; });
document.getElementById('undo')!.onclick = () => store.undo();
document.getElementById('clear')!.onclick = () => actions.newProject();

const params = new URLSearchParams(location.search);
const n = +(params.get('n') ?? 4);
if (n > 0) addPhotos(n);
actions.select([]);

(window as unknown as { __h: unknown }).__h = { actions, store, getProject, getUI, getItem, getAsset, canvas, requests, images, addPhotos, container, Konva,
  /** Live guide overlay: [name, label text] of every guide label currently drawn (snap gaps, distances, dims). */
  guideLabels: () => Konva.stages[0].find((n: Konva.Node) => /^guide-.*(label|dims)$/.test(n.name())).map(n => [n.name(), (n as Konva.Group).findOne<Konva.Text>('Text')?.text() ?? '']),
};
