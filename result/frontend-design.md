# Front-end Design — Collage Builder ("tych")

Guiding principles:
- **Function over form.** One window, native-looking controls, no modals except OS file dialogs.
- **Photos first, decisions later.** The user never has to choose a size, shape, or template
  before seeing their photos arranged. Every decision has a sensible default and can be made
  (or changed) at any point. Output pixel size is only asked for at export.

## 1. User workflow

1. **Drop photos.** Drag files anywhere onto the window (or "Add photos"). Every photo is
   placed immediately in an *Auto rows* layout: photos at their natural shape, no cropping,
   frame shape derived from the photos. There is a usable collage after one action.
2. **Arrange.** Drag a photo onto another to swap them; "Shuffle" for a quick new order;
   Del (or click its tray thumbnail) to leave a photo out. Optionally switch to a Grid
   template or adjust gap / margin / background.
3. **Frame (optional).** Keep "Free — fit the photos", or pick a shape (1:1, 4:3, 3:2, 16:9,
   A4, …). Then choose *Fill* (photos trimmed slightly so the frame is filled) or *Pad*
   (photos stay whole, background shows around them). The layout re-flows to fit the shape.
4. **Fine-tune crops (optional).** Double-click a photo → drag to pan, wheel to zoom, Esc when done.
5. **Export.** Choose a long-edge size (1080 social / 2048 screen / 3000–6000 print, shown
   in inches at 300 dpi) and format. Save the project at any time with Ctrl/Cmd+S.

Steps 2–4 are all optional and in any order.

## 2. Window layout

```
┌──────────────────────────────────────────────────────────────────────────┐
│ [Add photos] [Shuffle] [Open] [Save] [Export] │ Undo Redo │ Zoom [Fit][-][+]│  ← toolbar
├──────────────┬───────────────────────────────────────────┬───────────────┤
│ PHOTOS       │                                           │ 1 ARRANGE     │
│ ┌──┐ ┌──┐    │        ┌───────────────────────────┐      │ Layout [Auto▾]│
│ │✓ │ │✓ │    │        │ ┌────────┐ ┌──────────┐   │      │ Gap    [24]   │
│ └──┘ └──┘    │        │ │ photo  │ │  photo   │   │      │ Margin [48]   │
│ ┌──┐ ┌──┐    │        │ └────────┘ └──────────┘   │      │ Background ■  │
│ │✓ │ │  │    │        │ ┌────┐┌─────┐┌──────────┐ │      │ 2 FRAME (opt) │
│ └──┘ └──┘    │        │ │    ││     ││          │ │      │ Shape [Free▾] │
│ (click =     │        │ └────┘└─────┘└──────────┘ │      │ Fit [Fill ▾]  │
│  include /   │        └───────────────────────────┘      │ 3 OUTPUT      │
│  exclude)    │                                           │ Long edge ▾   │
│              │   empty state: "Drop photos anywhere"     │ Format ▾      │
│              │                                           │ SELECTION     │
│              │                                           │ Crop zoom     │
│              │                                           │ [Adjust crop] │
├──────────────┴───────────────────────────────────────────┴───────────────┤
│ 5 of 6 photos in collage · shape 1.76:1 (free) · output 3000×1707 px      │  ← status bar
└──────────────────────────────────────────────────────────────────────────┘
```

- **Left — Photo tray:** every imported photo; highlighted = in the collage, dimmed = left out. Click toggles; drag onto a photo on the canvas to insert at that position.
- **Center — Canvas:** the collage at "fit" zoom on a grey pasteboard. Only previews are rendered here.
- **Right — Inspector:** numbered sections in workflow order (Arrange → Frame → Output), then Selection. Numbering tells the user the order without forcing it.
- **Bottom — Status bar:** photos used, current shape, resulting output size, dirty/saved state.

Minimum window 1024×640. Side panes fixed width (200 px / 250 px), canvas flexes.

## 3. Layout modes

1. **Auto rows** (default) — justified rows (like Google Photos / Flickr): photos keep their aspect ratio, each row is scaled to span the full width. The number of rows is chosen automatically: in Free frame it targets a pleasant ~4:3 overall; with a chosen frame shape it picks the row count that comes closest to that shape, then Fill stretches row heights to match exactly (small trims) or Pad centres the block (no trims).
2. **Grid templates** — 2×2, 1×2, strip, 2×3, 3×3, 1 big + 2. Cells are crop-to-fill. In Free frame the frame is shaped so cells match the photos' average aspect, minimising trimming. Photos beyond the cell count are reported in the status bar, not silently dropped.
3. **Freeform** (v1, not in prototype) — free objects with Konva Transformer handles: move, resize (Shift = keep ratio), rotate (snaps at 15°), z-order, snapping. "Convert to freeform" turns the current Auto/Grid result into free objects at the same positions (undoable).

Because photo order is the only arrangement state in Auto/Grid, switching between them is lossless.

## 4. Interaction details

| Action | Mouse | Keyboard |
|--------|-------|----------|
| Add photos | Toolbar / drop files on window | Ctrl/Cmd+I |
| Open / Save project | Toolbar | Ctrl/Cmd+O / Ctrl/Cmd+S |
| Export image | Toolbar → OS save dialog | Ctrl/Cmd+E |
| Select | Click | Tab cycles photos |
| Swap / reorder | Drag photo onto another | Alt+Arrows moves selection earlier/later |
| Adjust crop | Double-click, then drag (pan) / wheel (zoom) | Esc to finish |
| Leave photo out | Click tray thumbnail | Del / Backspace |
| Shuffle | Toolbar | Ctrl/Cmd+R |
| Undo / Redo | Toolbar | Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z |
| Zoom view | Ctrl+wheel | Ctrl/Cmd+0 fit, +/- |

Drag = arrange and double-click = crop is deliberate: arranging is the primary activity, so
it gets the plain gesture; cropping is a refinement, so it gets an explicit mode with a
dashed outline.

- Undo/redo: command stack of project-JSON patches (cap 200).
- Missing source files on project open: placeholder with red outline + "Relink…". Never block opening.

## 5. Data model (single source of truth)

Geometry is stored in **document units** with a fixed document width (3000 units); height
comes from the layout/frame. **Output pixels are not part of the document** — they're an
export parameter (`longEdge`), so changing output size never changes the layout.
In Auto/Grid modes item frames are *derived* (computed from order + settings) and not
stored; only Freeform stores explicit frames.

```json
{
  "version": 1,
  "arrange": { "mode": "auto", "template": null, "gap": 24, "margin": 48, "background": "#ffffff" },
  "frame":   { "shape": "free", "fit": "fill" },
  "export":  { "longEdge": 3000, "format": "jpeg", "quality": 92 },
  "assets": [
    { "id": "a1", "path": "C:/Photos/IMG_0012.jpg", "rel": "../Photos/IMG_0012.jpg", "width": 4032, "height": 3024, "orientation": 6 }
  ],
  "items": [
    { "assetId": "a1", "crop": { "zoom": 1.0, "offsetX": 0.5, "offsetY": 0.5 }, "frame": null }
  ]
}
```

- `items` order = arrangement order. Assets not in `items` are in the tray but left out.
- `frame.shape`: `"free"` or a number (width/height). `frame` per item is only set in freeform.
- Project file `*.tych.json`; no embedded images in v1.

## 6. Rendering pipeline

1. Import → Rust decodes, applies EXIF orientation, writes a ≤2048 px preview and a 256 px thumbnail to the app cache dir, returns `{id, path, w, h, previewUrl}`.
2. Layout engine (TypeScript, pure function: project → cell rects) runs on every change; Konva draws previews into those rects.
3. Export → Rust receives the project JSON + the computed rects, re-decodes originals, crops/scales with Lanczos3, composites at `longEdge`, encodes, writes. Progress shown in the status bar.

Keeping the layout engine a pure function means it can be unit-tested and, if needed, ported to Rust so both sides compute identical rects.

## 7. Visual style

- System font stack, 13 px base, native form controls, OS light/dark via `prefers-color-scheme`.
- One accent color for selection only; dashed outline = crop mode / drop target.
- Text-labelled buttons (no icon assets).

## 8. Scope for v1 (MVP) vs later

v1: drop-to-collage, Auto rows, grid templates, swap/shuffle/include-exclude, frame shapes with fill/pad, crop pan/zoom, gap/margin/background, export by long edge (PNG/JPEG), save/open, undo/redo, freeform conversion.

Later: text captions, borders/shadows/rounded corners, per-photo filters, custom templates, batch export, packaging project with assets, "smart" ordering (by date / colour).

## 9. Prototype

`prototype.html` is a dependency-free, offline, single-file mock of this design: drop photos →
instant Auto-rows collage, swap by drag, shuffle, tray include/exclude, grid templates, frame
shape with Fill/Pad, crop mode, export by long edge as PNG/JPEG. Not included: freeform,
undo, save/open, keyboard reordering. Open it in any browser.
