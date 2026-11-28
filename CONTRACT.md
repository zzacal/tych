# tych — implementation contract (v2: freeform)

Authoritative spec for all workers. Types: `src/model.ts` (lead-owned, read it fully). IPC: `src/api.ts`.
Stack: Tauri 2 (Rust, `src-tauri/`) + Vite + TypeScript (no framework) + Konva. Tests: vitest, cargo test.
Runtime never touches the network.

## Product brief (from the user — follow it literally)

A collage builder that gives the user **creative freedom**, is actually useful, simple UI, function over form.
**No AI-slop**: no theme switcher, no novelty/"hacker" fonts, no gradients/glassmorphism/emoji icons, no fake
onboarding, no marketing copy, no placeholder features. Native-looking controls, system UI font (`system-ui`),
text-labelled buttons, follow the OS light/dark via `prefers-color-scheme` only. Every control must do something real.

Everything is freeform. Dropping photos still produces an instant tidy collage (auto rows), but every item can then
be moved / resized / rotated / restyled freely. Auto rows and grids are one-click **Arrange** actions, not modes.

## Ownership (one owner per file)

| Files | Owner |
|---|---|
| `src/model.ts`, `src/api.ts` (types/signatures), `CONTRACT.md`, `src-tauri/capabilities/*` | lead |
| `src-tauri/**` (except capabilities) | rust |
| `src/arrange.ts`, `src/arrange.test.ts`, `src/store.ts`, `src/store.test.ts` (old `src/layout*.ts` → delete) | core |
| `src/render.ts`, `src/render.test.ts` | render |
| `src/canvas.ts`, `dev/canvas-harness.*` | canvas |
| `index.html`, `src/styles.css`, `src/main.ts`, `src/tray.ts`, `src/layers.ts`, `src/inspector.ts`, `src/toolbar.ts`, `src/platform.ts`, `src/mock.ts`, `src/exporter.ts`, routing in `src/api.ts` | shell |

## Rust (`src-tauri`)

Commands unchanged in name: `import_images`, `get_preview`, `export_collage`, `save_project`, `load_project`
(existing behaviour stays; see the code). Changes:
- `export_collage(req)` with `ExportRequest.layers` (see `src/api.ts`), composited bottom→top over `background`.
  Output size `k = longEdge / max(docWidth, docHeight)`, `W = round(docWidth*k)`, `H = round(docHeight*k)`.
  - `photo`: decode original once per path (cache across layers), EXIF-orient, apply flipX/flipY, then crop the needed
    source region per `photoPlacement()` and resize (Lanczos3) to the frame size in output px; apply `applyAdjustPixel`
    maths exactly (see model.ts); build the item as a w×h RGBA tile: rounded-rect alpha mask (radius×k, anti-aliased),
    inner border of borderWidth×k in borderColor (also following the radius); multiply alpha by style.opacity.
    Shadow (if enabled): rounded-rect mask of the frame, colour shadow.color, alpha shadow.opacity×style.opacity,
    gaussian blur sigma = blur/2 ×k (3-pass box blur approximation is fine), offset (offsetX, offsetY)×k, drawn
    BEFORE the tile, rotated with it (offset is NOT rotated — screen-space, like Konva/CSS).
    Composite the tile rotated by `frame.rotation` (degrees clockwise) about the frame centre: inverse mapping,
    bilinear sampling, premultiplied alpha, clipped to the canvas. rotation 0 + no effects must stay pixel-identical
    to the current axis-aligned path.
  - `raster`: base64-decode PNG, resize to (w×k, h×k) if its pixel size differs by > 1 px, alpha-composite at (x×k, y×k).
  - `format`: png | jpeg (quality) | webp (lossless via image crate is fine; document if quality is ignored).
  - Progress events `export-progress {done,total}` per layer.
- Tests: rotation 90° maps pixels correctly, radius corners transparent → background shows, border colour at edge,
  shadow darkens offset region, opacity 0.5 blends, adjust maths matches the TS formula on sample values
  (brightness 0.2, contrast 0.5, saturation -1, grayscale), flipX swaps sides, raster layer placement, webp output.

## Arrange — `src/arrange.ts` (pure)

```ts
export function arrangeFrames(
  aspects: number[],                 // photo aspect (w/h) per item, in order
  canvas: { width: number; height: number },
  opts: { template: Template; gap: number; margin: number; fit: FitMode; resizeCanvas: boolean },
): { frames: FrameRect[]; height: number; placed: number };   // placed = how many items got a frame (grid templates may hold fewer)
```
- `auto-rows`: justified rows with the optimal in-order partition (port from the existing `src/layout.ts`).
  `resizeCanvas` → choose k for a pleasant ~4:3 overall, no trimming, `height` = natural height.
  Otherwise target the given canvas height: `fill` stretches row heights (frames no longer match photo aspect —
  the crop covers), `pad` uniform-scales the block to fit and centres it.
- `grid-auto`: cols = ceil(sqrt(n)), rows = ceil(n/cols), all cells same size; `RxC` templates; `big-left`
  (left 2/3 full height + 2 stacked right), `big-top` (top 2/3 full width + 2 side by side below).
  `resizeCanvas` → height so cells match the average photo aspect; else keep canvas height.
  Items beyond the cell count are not placed (`placed < n`).
- `rotation` always 0. Deterministic.
- `export function fitCanvasToContent(frames: FrameRect[], margin: number, width: number): { frames: FrameRect[]; height: number }`
  — uniform scale + translate so the union of `rotatedBounds` plus margin spans exactly `width`; height follows.
- Default frame for a new photo: `export function defaultPhotoFrame(aspect, canvas, index): FrameRect` —
  w = width/3 (shrink to fit inside canvas), centred, cascading +60,+60 per index.

## Store — `src/store.ts`

```ts
export interface UIState {
  selection: string[];          // item ids, in selection order
  cropItem: string | null;      // photo in crop mode
  editingText: string | null;   // text item being edited in place
  projectPath: string | null;
  dirty: boolean;
  message: string | null;       // last action feedback, e.g. "2 photos didn't fit this grid"
}
export function getProject(): Readonly<Project>;
export function getUI(): Readonly<UIState>;
export function getItem(id: string): Readonly<Item> | undefined;
export function getAsset(id: string): Readonly<Asset> | undefined;
export function subscribe(fn: () => void): () => void;
export function undo(): void; export function redo(): void; export function canUndo(): boolean; export function canRedo(): boolean;

type Coalesce = boolean | string;  // true = key derived from (action, ids, patched keys); merges consecutive edits within 800 ms into one undo entry

export const actions: {
  // content
  addAssets(assets: Omit<Asset, 'id'>[], at?: { x: number; y: number }): string[];  // returns new item ids.
      // dedupe assets by path (re-adding an existing path reuses the asset but still creates no duplicate item);
      // if the collage had no photo items → arrange ALL new photos with arrangeFrames(auto-rows, resizeCanvas from settings);
      // else default frames (cascade, or centred at `at`). New items selected.
  placeAsset(assetId: string, x: number, y: number): string;   // tray drop: ALWAYS a new item (same photo may be used many times), centred at (x,y), on top, selected
  replacePhoto(itemId: string, assetId: string): void;          // keep frame/style, reset crop
  relinkAsset(assetId: string, info: Omit<Asset, 'id'>): void;  // new path/dims, missing=false
  removeAsset(assetId: string): void;                           // remove from tray and every item using it
  addText(at?: { x: number; y: number }): string;               // default text, frame 1200×200 centred (or at), selected, editingText = id
  addShape(type: 'rect' | 'ellipse', at?: { x: number; y: number }): string;  // 800×600 centred, selected
  // editing
  updateItem(id: string, patch: ItemPatch, coalesce?: Coalesce): void;   // ItemPatch = deep partial of Item (frame/style/shadow/crop/adjust/text/shape/locked/hidden)
  setFrames(updates: { id: string; frame: Partial<FrameRect> }[], coalesce?: Coalesce): void;   // multi move/resize; clamps w,h >= 20
  remove(ids: string[]): void;
  duplicate(ids: string[]): string[];        // +60,+60 offset, inserted above originals, selects copies
  copy(ids: string[]): void; paste(): string[];   // in-memory clipboard, each paste offsets +60 more
  reorder(ids: string[], op: ZOp): void;
  align(ids: string[], op: AlignOp): void;   // one id → align to canvas; several → to selection bounds (rotatedBounds)
  distribute(ids: string[], axis: 'h' | 'v'): void;   // >= 3 items, equal gaps between rotatedBounds
  fillCanvas(id: string): void;              // frame = whole canvas, rotation 0, send to back (background photo)
  arrange(ids: string[] | null): void;       // null = all visible unlocked photos; uses project.arrange settings;
                                             // sets canvas.height when resizeCanvas; message when some didn't fit (those stay where they were)
  fitCanvasToContent(): void;
  setCanvas(patch: Partial<Project['canvas']>, coalesce?: Coalesce): void;  // changing height keeps items in place
  setArrange(patch: Partial<Project['arrange']>): void;   // settings only, not undoable, not dirty
  setExport(patch: Partial<Project['export']>): void;     // not undoable, not dirty
  // ui (not undoable)
  select(ids: string[]): void; toggleSelect(id: string): void; selectAll(): void;   // selectAll skips locked/hidden
  setCropItem(id: string | null): void; setEditingText(id: string | null): void; clearMessage(): void;
  // file
  newProject(): void;
  loadProject(p: unknown, path: string): void;   // normalizeProject; items with w=0 frames get arranged; clears history
  markSaved(path: string): void;
};
```
Rules: undo = structuredClone snapshots, cap 200, redo cleared on new undoable action, every undoable change sets
dirty. Removing items drops them from selection/crop/edit. Ids never reused (counters continue after load).
Hidden/locked items are skipped by selectAll, align, arrange. All geometry functions use `rotatedBounds`.

## Render — `src/render.ts` (Konva node factory, no store access)

```ts
export interface RenderCtx { getImage(assetId: string): HTMLImageElement | undefined; getAsset(id: string): Asset | undefined }
export function buildItemNode(item: Item, ctx: RenderCtx): Konva.Group;          // group positioned per FrameRect convention
export function updateItemNode(group: Konva.Group, item: Item, ctx: RenderCtx): void; // cheap in-place update (drag/transform/style edits)
export function rasterizeItem(item: Item, ctx: RenderCtx, scale: number): Promise<{ pngBase64: string; x: number; y: number; w: number; h: number }>;
      // for export of text/shape: offscreen Konva stage, includes rotation/shadow/opacity; x,y,w,h in doc units = bbox incl. shadow; pixel size = w*scale × h*scale
export function adjustFilter(adjust: Adjust): (imageData: ImageData) => void;    // Konva custom filter implementing applyAdjustPixel exactly
```
Konva convention: Group at (frame.x + w/2, frame.y + h/2), `offset(w/2, h/2)`, `rotation(frame.rotation)`; children
drawn in local 0..w × 0..h. Photo: clip group (rounded rect, radius) containing Konva.Image at photoPlacement
(local coords) with scaleX/scaleY = -1 for flips (flip the image inside the frame, not the frame); adjust via cached
filter (cache only when adjust is non-neutral; invalidate on change). Border: inner stroke rect (inset by bw/2) with
the same radius. Shadow: Konva shadow on a separate filled rounded-rect behind the photo (shadowBlur = blur, offsets,
opacity, colour) — must look like the Rust export. Opacity on the group. Text: Konva.Text width=w, wrap word, align,
fontStyle bold/italic, lineHeight, fill, shadow on the text. Shape: Konva.Rect (cornerRadius) / Konva.Ellipse fill +
inner border. Missing photo: grey rect with red dashed outline + file name. Image not yet loaded: grey rect.
Hidden items: node not visible. Mark nodes with `name('item')` and `id(item.id)`.

## Canvas — `src/canvas.ts`

```ts
export function createCanvas(container: HTMLElement, ctx: RenderCtx & { requestImage(assetId: string): void }): {
  refresh(): void; fitView(): void; zoomBy(f: number): void; zoomTo100(): void;
  clientToDoc(clientX: number, clientY: number): { x: number; y: number };
  hitTest(clientX: number, clientY: number): string | null;          // topmost visible, unlocked item id
  setDropHighlight(clientX: number | null, clientY?: number): void;  // highlight canvas (or photo under pointer when Alt held → replace)
  destroy(): void;
}
```
Subscribes to the store, re-renders via render.ts (reuse nodes by id). Behaviour:
- Click selects (Shift/Ctrl/Cmd+click toggles); drag on empty canvas/pasteboard = marquee select (intersects
  rotatedBounds); click empty = clear selection. Locked/hidden items ignore pointer.
- Drag moves the selection (all selected items) live via `actions.setFrames(..., true)`. Snapping (unless Alt held)
  of the moving selection's bounds edges/centres to canvas edges/centre lines and other items' bounds edges/centres,
  threshold 6 screen px, thin 1px guide lines (#ff00aa) while snapping.
- Konva.Transformer on the selection: corner anchors keep aspect, side anchors free (photo re-covers via crop),
  rotation anchor with rotationSnaps every 15° (tolerance 5°), Shift while rotating = no snap. Multi-selection
  transforms all. Bake scale into frame w/h (text: corner drag also scales fontSize proportionally; side drag only
  changes box width). Min size 20. Live commits coalesced.
- Double-click photo → crop mode (`actions.setCropItem`): transformer hidden, dashed outline, drag pans crop offsets
  (photoPlacement maths, clamp 0..1), wheel zooms 1..8; Esc / click elsewhere exits (shell handles Esc).
  Double-click text → in-place edit: positioned <textarea> over the text (matching font/size/rotation at current
  zoom), commit on blur/Ctrl+Enter, Esc cancels, via `actions.updateItem(id, {text:{content}})`.
- Wheel without modifier = scroll view vertically, Shift+wheel horizontal, Ctrl/Cmd+wheel = zoom about pointer;
  Space+drag / middle-drag pans. (Wheel over a photo in crop mode = crop zoom.)
- Pasteboard grey; canvas rect with background colour and a thin shadow-free border; items outside the canvas are
  drawn but dimmed (export clips). Empty project → centred text "Drop photos here, or use Add photos".
- ResizeObserver keeps fit until the user zooms. DPR-crisp.

## Shell

Window: toolbar / left panel (tray on top, layers list below, resizable split not required) 220 px / canvas /
right inspector 260 px / status bar. Port look from the existing shell (keep it plain).
- **Toolbar:** New, Add photos, Add text, Rectangle, Ellipse | Open, Save, Export | Undo, Redo | Arrange ▾ (applies
  current template to selection if ≥2 photos selected, else all) | Fit, 100%, −, +.
- **Tray:** thumbnails (preview 256), count of uses badge, missing = red outline + "Relink…" on click. Click = add one
  more instance of the photo to the canvas (placeAsset at canvas centre); pointer-drag onto canvas = placeAsset at
  drop point; Alt+drop onto a photo = replacePhoto. Right-click (or a small × on hover) = remove from tray (confirm if used).
- **Layers list** (`src/layers.ts`): one row per item top→bottom: kind + name (file name / first text line /
  "Rectangle"), eye toggle (hidden), lock toggle; click selects (Shift/Ctrl multi), pointer-drag reorders
  (maps to reorder via a new order; you may add `actions.moveTo(id, index)` only by asking lead — prefer repeated
  reorder ops).
- **Inspector** (sections show only what applies; numbers in doc units, labelled px):
  - Nothing selected → *Canvas*: shape presets (Free/custom, 1:1, 4:5, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, A4 ↔,
    Letter ↔) + custom W:H ratio inputs → setCanvas({height: W/ratio}); background colour; "Fit canvas to content".
    *Arrange*: template select, gap, margin, fill/pad (only for fixed canvas), "Resize canvas to fit" checkbox,
    Arrange button. *Export*: long edge (presets + custom number), format, quality, inch @300dpi hint.
  - Selection → *Position*: X, Y, W, H, rotation°, lock. *Style*: opacity %, border width + colour, corner radius,
    shadow on/off + colour, opacity, blur, offset X/Y. Photo → *Photo*: crop zoom, "Adjust crop" (crop mode),
    Reset crop, flip H, flip V, brightness/contrast/saturation sliders (−100..100) + B&W, Reset adjustments,
    Replace…, Make background (fillCanvas). Text → *Text*: content textarea, font family (input with datalist of
    fonts common to Win/Mac/Linux + generic families), size, colour, bold, italic, align, line height.
    Shape → *Shape*: type, fill. Multi → *Align* (6 buttons) + *Distribute* (H/V) + z-order buttons.
    All live edits use coalesce so a slider drag = one undo step.
- **Keyboard:** Ctrl/Cmd+N/O/S/Shift+S/E/Z/Shift+Z/Y/A/C/V/D/G(=Arrange)/0(fit)/1(100%), Del/Backspace delete,
  arrows nudge 10 (Shift 50), Ctrl/Cmd+]/[ forward/backward (+Shift front/back), T add text, Esc exits crop/edit then
  clears selection. Never fire shortcuts while typing in an input/textarea.
- **Export** (`src/exporter.ts`): builds `ExportRequest.layers` bottom→top from visible items: photos → ExportPhoto
  (skip missing), text/shape → `rasterizeItem(item, ctx, k)` → ExportRaster. Save dialog per format; progress in status.
- **Close guard:** Tauri `getCurrentWindow().onCloseRequested` → if dirty ask (save / discard / cancel via dialog
  `ask`/`message`); browser `beforeunload`.
- **Status bar:** "N items · canvas 3000×H · output W×H px · Saved/Unsaved" + transient UIState.message.
- **Browser mock** (`src/mock.ts`): keep working for `npm run dev`: import via File objects, export renders the layer
  list with a 2D canvas (photos: crop/flip/rotation/opacity/radius at least; rasters drawn as given) and downloads.
  `window.__tych = { store, actions, addFiles(files) }`; in Tauri dev keep `window.__tychDev = { store, actions, importPaths, api }`.


## v3 — Infinite workspace, optional frame, resize snapping, fast import (SUPERSEDES v2 text where they conflict)

User feedback (binding):
1. "There's still a white canvas that presupposes a boundary. I don't want a boundary. I want freedom. At any point I
   should be able to constrain the canvas."
2. "Holding Ctrl locks the scale to the current ratio" — keep and guarantee this.
3. "When scaling, elements should line up to other elements too, and get sticky like when translating."
4. "Significant load time when adding pictures."

### Model (`src/model.ts`, lead — already updated)
- `DOC_WIDTH` is gone. Document space is unbounded. `ARRANGE_WIDTH = 3000` is the width Arrange uses without a frame.
- `Project.version = 3`; `canvas = { frame: CanvasFrame | null, background: string | null (null = transparent), padding }`.
  v2 files migrate in `normalizeProject` (old height → frame {0,0,3000,height}).
- `arrange.resizeCanvas` → `arrange.resizeFrame`.
- Helpers: `contentBounds(items)`, `exportRegion(project)` (frame, else visible content bounds + padding, else null),
  `outputSizeFor(region, longEdge)`.

### Store / arrange (core)
- Remove `fitCanvasToContent` and `fillCanvas`; old `setCanvas(patch, coalesce)` stays (patch frame/background/padding).
- New actions:
  - `setFrame(frame: CanvasFrame | null, coalesce?)` — undoable; null removes the constraint. Clamp w,h >= 20.
  - `frameToContent()` — frame = exportRegion as if unconstrained (content bounds + padding). No-op without content.
  - `setFrameAspect(ratio: number)` — if no frame: start from content bounds (+padding) (or a 3000×2250 rect at 0,0 when
    empty) ; keep the centre and the AREA, set w/h = ratio; then grow uniformly if needed so the frame still contains
    the starting rect's... no — keep it simple: keep centre and area. Undoable.
  - `fillFrame(id)` — item frame = canvas frame (rotation 0) and send to back; no-op if no frame (UI disables).
- `align(ids, op)` with ONE id aligns to the frame; no-op without a frame. Multiple ids: unchanged.
- `arrange(ids)`: region = frame if set (resizeFrame → frame height follows the arrangement, frame x/y/w kept);
  else lay out at width ARRANGE_WIDTH with top-left = top-left of the arranged photos' current content bounds
  (or 0,0 when none), never creating a frame. Grid templates without a frame: use height from resizeFrame logic
  (cells match avg aspect). `arrangeFrames()` gets a `region: {x,y,width,height}` instead of `canvas`.
- `addAssets(assets, at?)`: first photos in an empty collage → auto-rows at ARRANGE_WIDTH starting at the frame's
  top-left if a frame exists (arranged into it), else at (0,0). Otherwise default frames centred on `at` (the shell
  passes the current view centre), cascading. `defaultPhotoFrame(aspect, center, index)`: w = 900 doc units
  (h by aspect, max 900 on the long side), centred at `center` + index*60.
- `addText(at?)`, `addShape(type, at?)`: centred on `at` (view centre from shell) — no canvas dependency.
- UIState gains `editingFrame: boolean` (UI-only) with `actions.setEditingFrame(on)`; entering it clears selection/crop/text edit.
- Tests updated accordingly (migration v2→v3, frame actions, arrange with/without frame, align to frame).

### Canvas
- Infinite pasteboard (neutral grey, follows OS light/dark). NO white canvas rect when unconstrained. Instead draw the
  implied export region (exportRegion) as a thin dashed outline only (so the user knows what export will contain).
  If background is a colour, do NOT paint it in unconstrained mode except inside that dashed outline at low emphasis
  is NOT needed — keep the workspace plain; paint the background colour only inside a set frame.
- With a frame: draw it as a rect filled with the background colour (checkerboard when background is null), items
  drawn on top; items outside the frame dimmed (existing evenodd overlay, but around the frame).
- Frame editing (`getUI().editingFrame`): a Konva.Transformer on a frame proxy rect (8 anchors, no rotation), drag
  inside the frame moves it, Ctrl/Cmd (or Shift) keeps ratio, snaps to item edges/centres with the same guides,
  commits via `actions.setFrame(.., true)`. Items not interactive while editing the frame. Esc exits (shell).
  Double-click the frame edge area (or the dashed region) is NOT required.
- **Resize snapping**: while dragging any Transformer anchor (items AND frame), snap the moving edge(s) to other visible
  items' rotatedBounds edges/centres and to the frame edges/centre (threshold 6 screen px, Alt disables, same magenta
  guides). Implement via `anchorDragBoundFunc` / `boundBoxFunc` for items with rotation ≡ 0 mod 90; for other
  rotations no resize snapping. With ratio lock active, snap the dominant axis and derive the other from the ratio.
- **Ratio lock**: holding Ctrl/Cmd while dragging ANY anchor (corner or side) keeps the item's current w/h ratio.
  Keep the current behaviour that users already like; make sure Ctrl works on side anchors too.
- New API: `viewCenter(): {x, y}` (doc coords of the viewport centre). `fitView()` fits contentBounds ∪ frame (or a
  3000×2250 rect at 0,0 when empty) with padding.
- Empty state text: "Drop photos here, or use Add photos" (centred in viewport).

### Shell
- Inspector *Canvas* section (nothing selected):
  - "Frame: none — exporting everything (W×H)" or "Frame: W×H" line.
  - Buttons: "Add frame" (= frameToContent, then setEditingFrame(true)), "Edit frame" toggle, "Frame to content",
    "Remove frame"; ratio presets (1:1, 4:5, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, A4 landscape/portrait, Letter
    landscape/portrait) + custom W:H → setFrameAspect; numeric X/Y/W/H of the frame (coalesced setFrame).
  - Background: colour input + "Transparent" checkbox (null). Padding (used when unconstrained).
  - Arrange: template, gap, margin, fill/pad (only with a frame), "Resize frame to fit" (only with a frame), Arrange button.
  - Export: unchanged plus output size from `outputSizeFor(exportRegion(p), longEdge)`; disable Export when region is null.
- Remove "Fit canvas to content" / "Make background" naming → "Fill frame" (disabled without frame).
- Toolbar adds "Frame" toggle button (setEditingFrame). Add photos/text/shapes pass `canvas.viewCenter()` as `at`.
- Esc order: text edit → crop → frame edit → selection.
- Exporter: region = exportRegion(p); translate every layer by (-region.x, -region.y); docWidth/docHeight = region
  w/h; background = p.canvas.background ?? 'transparent'; JPEG with transparent background → Rust flattens to white.
  Rasterized items need the same translation.
- Status bar: "N items · frame W×H | no frame (export W×H) · output W×H px · Saved/Unsaved".
- **Import speed**: items must appear INSTANTLY after `import_images` returns (grey placeholders), previews stream in;
  load previews with bounded concurrency (navigator.hardwareConcurrency, max 6) and tray thumbnails first
  (they're tiny); never block the UI thread; decode with `img.decode()` before swapping in.

### Rust
- `background: "transparent"` (also accept "" / "none") → transparent RGBA canvas; PNG/WebP keep alpha; JPEG flattens
  onto white. Test it.
- **Preview performance** (the user's import is slow): measure first with realistic inputs (generate ~12 MP JPEGs,
  e.g. 4032×3024 q90, and a 24 MP one) in a test/bench, both dev and release profile. Then:
  - `[profile.dev.package."*"] opt-level = 3` in Cargo.toml (dev builds decode images ~10-30× faster).
  - One decode per file produces BOTH cached sizes: when any preview size is requested and not cached, decode once,
    write the requested size and the other standard size (256 and 2048) to the cache. Per-path lock so concurrent
    requests for the same file don't decode twice.
  - Fast resize: use `fast_image_resize` (or image's `thumbnail` for the large → small step) instead of Lanczos3 on the
    full original; for JPEG sources consider DCT-domain downscale if available in the decoder in use.
  - `import_images` must stay header-only (no full decode) — verify.
  Report before/after timings (ms per 12 MP photo, dev and release).


## v4 — Gap features from competitive research (SUPERSEDES earlier text where they conflict)

Source: `result/competitive-research.md` (read §3 and §4). The user approved ALL P1+P2 items plus these modifier decisions:
- **Alt held during resize = resize from centre** (industry standard). Alt no longer disables snapping.
- **Hold Space during an active drag/resize/rotate = bypass snapping** (move, resize, gap snapping, frame edit).
  Space pressed BEFORE pointer-down on empty space keeps panning the view (existing behaviour).
- Ctrl/Cmd = aspect lock (user's preference) — also accept Shift as aspect lock on resize.
- Rotation: keep 15° snapping by default, Shift = free (unchanged).

### Model additions (`src/model.ts`, lead — done)
`PhotoFit = 'cover' | 'contain'` (`Item.fit`, photos; `photoPlacement(..., fit)` uses min-scale for contain, same offset
formula positions the letterbox); `Item.lockPosition`; `Item.groupId`; `LayoutGroup` + `Project.groups`;
`Asset.takenAt?` (Rust will fill it later); `canvas.backgroundImage: BackgroundImage | null`; `ItemPatch.fit/lockPosition`;
`ExportPhoto.fit`; `ExportRequest.backgroundImage?`, `ExportRequest.toClipboard?` (Rust side lands in a later task —
shell may wire UI now; until Rust supports them, Copy-to-clipboard can fall back to the webview Clipboard API with a
PNG produced by the mock-style 2D renderer, and backgroundImage is previewed only).

### Store / arrange (core) — new or changed actions
```ts
// photos
swapPhotos(aId: string, bId: string): void;          // swap assetId + adjust between two photo items; frames/styles stay; crops reset to centred (zoom 1)
sizeFrameToPhoto(id: string): void;                  // keep centre and the frame's long side, set aspect to the photo's; crop reset
// layout groups (Arrange creates/updates a group; settings live)
arrange(ids | null, opts?: { template?: Template; order?: 'current' | 'name' | 'date' | 'shuffle' }): string | null;  // returns group id
     // creates a LayoutGroup {template, gap, margin, radius (applied to members' style.radius), fit, region, itemIds}
     // order 'name'/'date': sort; running the SAME order again on the same set reverses it (track last order+direction per group)
setGroup(groupId: string, patch: Partial<Pick<LayoutGroup,'template'|'gap'|'margin'|'radius'|'fit'>>, coalesce?): void  // re-runs layout live
moveGutter(groupId: string, edge: { axis: 'x' | 'y'; at: number }, delta: number, opts: { onlyNeighbours: boolean }, coalesce?): void
     // members whose right/bottom edge ≈ at-gap/2 shrink/grow by delta, members whose left/top edge ≈ at+gap/2 move/resize
     // oppositely; onlyNeighbours (Shift) limits to the two members adjacent at the pointer (shell/canvas passes their ids via edge.ids?)
     // → signature detail is the core worker's call; document it in store.ts and CONTRACT is updated from your report.
ungroup(groupId: string): void;                      // keep frames, clear groupIds
// any setFrames/updateItem(frame) on a group member that is NOT from moveGutter/setGroup detaches it (dissolve group if <2 left)
// more arrange layouts (one-shot, also create groups except pile):
pile(ids | null): void;            // scatter around current centre with random rotation ±8°, overlapping ~30%; deterministic with injectable rand
straighten(ids | null): void;      // rotation → 0
spreadEvenly(ids | null): void;    // remove overlaps with minimal movement (iterative separation), keep rotation
pack(ids | null): void;            // shelf/bin pack around the original centre (moves as little as possible), uses arrange.gap
normalize(ids: string[], dim: 'height' | 'width' | 'area', from: 'first' | 'average'): void;  // keep each centre & aspect
// frame
frameSelection(ids: string[]): void;   // frame = selection bounds + padding; a single photo → 0 padding; toggles OFF if the only thing "selected" is the frame (editingFrame with nothing else)
fitFrameAxis(axis: 'x' | 'y' | 'both'): void;   // fit frame to content on one axis (keeps the other)
// duplicate repeat
duplicate(ids) → remembers nothing; NEW duplicateRepeat(): string[]  // repeat the last (Alt-drag or duplicate) offset + rotation delta from the last copy
recordDuplicateDelta(fromIds: string[], toIds: string[]): void       // canvas calls after an Alt-drag duplicate finishes
nudgeResize(ids: string[], dw: number, dh: number): void              // Ctrl+arrows (keep top-left)
```
Rules: lockPosition items are selectable but setFrames/nudge/align/arrange/pile/... skip them (UI shows them with a
small pin hint). Tests for every new action incl. reverse-on-repeat ordering, group live re-run, detach-on-manual-edit,
gutter moves, pile determinism, pack minimal movement (centre preserved), spreadEvenly removes overlaps, normalize.

### Canvas (incl. `src/render.ts` this round)
- Render: `fit: 'contain'` photos (letterbox: frame area outside the photo shows nothing — transparent; border/radius
  still on the frame). Lock-position items show no resize/rotate handles, only a selection outline.
- **Equal-gap snapping** during move and resize: when the moving bounds' gap to a neighbour (same row/column band)
  equals an existing gap between two other visible items (±threshold), snap to it; also snap to the centre of a gap
  between two neighbours. Draw gap markers: short magenta bars in each matching gap with the px value label.
- **Size matching** during resize: snap width/height to an equal width/height of another visible item (show "=" marker).
- **Distance labels**: with one item selected and Alt held while hovering another item (not dragging), draw red
  measurement lines + px distances between their bounds (Figma).
- **Alt = resize from centre** (Transformer `centeredScaling` toggled while Alt is held). **Space during an active
  drag = no snapping** (any kind). Remove Alt-disables-snapping.
- **Ctrl/Cmd-drag a photo onto another photo = swap** (`actions.swapPhotos`): dashed highlight of the target, the
  dragged photo returns to its own frame on drop.
- **Alt-drag = duplicate** (copy follows the pointer, original stays; on drop `actions.recordDuplicateDelta`).
  **Alt+click without movement = select next item underneath** (cycles through items under the pointer).
- **Right-click on canvas** = small DOM context menu: "Select layer ›" listing every item under the pointer (top →
  bottom, locked ones included, marked), plus Duplicate, Delete, Bring to front, Send to back, Lock position.
- **Double-click the rotation anchor** = reset rotation to 0. **Double-click a frame corner anchor** (frame edit
  mode) = `fitFrameAxis('both')`, side anchor = that axis.
- **Group gutters**: when a selected item (or hover) belongs to a LayoutGroup, show thin draggable gutter handles in
  the gaps between members; drag → `moveGutter(..., true)` (Shift = only neighbours); cursor col/row-resize.
- **Crop mode upgrade**: show the full photo ghosted at 35% opacity outside the frame, handles hidden while dragging,
  Enter or click outside applies, aspect presets come from the shell (canvas exposes nothing new for presets).
- View API additions: `fitSelection()`, `zoomTo100()` (exists), `fitAll()` (= fitView), `isContentOffscreen(): boolean`
  and an event/callback so the shell can show a "Recenter" button; `setHoverHighlight(id | null)` (layers-panel hover
  outline).

### Shell
- Inspector:
  - Photo: Fit (Cover / Contain), "Size frame to photo", crop aspect presets (Free, 1:1, 4:5, 3:2, 4:3, 16:9,
    Circle = 1:1 + radius 50%) applied to the frame keeping centre + area.
  - Position: "Lock position" checkbox (next to Lock).
  - Group section (when the selection is in a LayoutGroup): template select, gap, margin, corner radius, fill/pad —
    all live via `setGroup` (coalesced); "Ungroup"; order buttons By name / By date / Shuffle (re-run arrange with
    that order; repeat reverses).
  - Multi-select: "Same height / width / size" (normalize, from first / average toggle), Pile, Straighten, Spread
    evenly, Pack.
  - Canvas/frame: print presets with physical size + orientation flip (wallet 2.5×3.5, 4×6, 5×7, 8×10, 11×14,
    12×12, 16×20, 20×30, 24×36 in; A6–A0; Letter, Legal, Tabloid; panorama 2:1, 3:1, 4:1; social 1:1, 4:5, 9:16,
    1.91:1) → setFrameAspect (+ sets export size spec to "<long side in>in@300" for print presets).
  - Frame background photo: pick from tray (select), mode cover/tile, blur, tile size; remove.
  - Export: size field accepting `3000` (long edge px), `2x` (region doc size × 2), `4000w`, `3000h`, `10in@300`,
    `25cm@300` → resolved to longEdge with live "→ W×H px (X×Y in @ppi)"; buttons Export… (Ctrl+E), Export selection
    (Ctrl+Shift+E: region = selection bounds, frame ignored), Copy as PNG (Ctrl+Shift+C).
- Toolbar Arrange ▾ adds: Pack, Pile, Straighten, Spread evenly, Order by name/date/shuffle.
- Keyboard: Shift+H / Shift+V flip selection, Shift+1 fit all, Shift+2 fit selection, Shift+0 100%, Ctrl+Alt+G frame
  selection, Ctrl+D (after an Alt-drag duplicate → duplicateRepeat), Ctrl+arrows nudge-resize 10 (Shift 50),
  Enter in crop mode applies. Keep the old Ctrl+0 / Ctrl+1 as aliases.
- "Recenter" button floating at the canvas bottom when content is off-screen.
- Layers panel: hovering a row → `canvas.setHoverHighlight(id)`; group members shown indented under "Group (N)"
  header row with Ungroup; lock-position toggle.
- Crash recovery (frontend part): every 5 s when dirty, write the project to localStorage key `tych:autosave`
  (browser) / call `api.autosave(project)` when Rust supports it (feature-detect: catch "unknown command" and fall back
  to localStorage); on startup, if an autosave newer than the last save exists, offer "Recover unsaved work?".

## v5 — Feature cuts (SUPERSEDES everything above where they conflict)

The user reviewed the feature list and asked for these removals. This is a deletion pass: remove the code, the UI,
the tests and the docs for each cut. Do not add features, do not refactor beyond what a cut requires, do not rename
things that stay. Old project files must still load (rules under "Loading old files").

### Cuts
1. **Shapes (rectangle, ellipse)** — gone entirely. `ItemKind = 'photo' | 'text'`. Remove `ShapeProps`, `defaultShape`,
   `Item.shape`, `ItemPatch.shape`, `actions.addShape`, toolbar Rectangle/Ellipse buttons (`addRect`/`addEllipse`
   handlers), inspector *Shape* section, shape rendering in `render.ts` (text rasterisation for export stays),
   shape naming in the layers panel, ellipse special cases in the Style section.
2. **Frame background photo** — gone entirely. Remove `BackgroundImage`, `Project.canvas.backgroundImage`,
   `ExportRequest.backgroundImage`, the inspector "Photo bg" row and its Mode/Blur/Tile/Remove box, canvas drawing of
   it, mock rendering of it, and the Rust cover/tile/blur background path. Background colour / transparent stay.
   "Fill frame" on a photo stays.
3. **Pile** — remove `actions.pile`, `pileFrames`, UI.
4. **Pack, Spread evenly** — remove `actions.pack`, `actions.spreadEvenly`, `packFrames`, `spreadFrames`, UI.
   **Straighten stays** (`actions.straighten`) as ONE button in the inspector's multi-select *Align* section.
   The inspector *Tidy* section is removed (see 9 for what moves) and the toolbar "More ▾" menu is removed completely
   (`TidyOp`, `tidy`, `canTidy`, `arrangeOrdered`, `canOrder` leave `ToolbarHandlers`).
5. **Order by name / date / shuffle** — kept in ONE place only: the inspector *Group* section buttons. Removed from
   the toolbar. Reverse-on-repeat is removed: `arrange(ids, { order })` always sorts ascending for 'name'/'date';
   drop the per-group last-order/direction tracking. Button tooltips lose "(again = reverse)".
6. **One lock** — `Item.locked` stays (cannot be selected or moved on the canvas; select via the layers list).
   `Item.lockPosition` and `ItemPatch.lockPosition` are removed with every special case for them (store geometry
   skips, canvas "outline only, no handles", pin hint, layers toggle, inspector checkbox, disabled position fields).
   The canvas context-menu entry "Lock position" becomes "Lock" and sets `locked`.
7. **Frame size presets** — `FRAME_PRESETS` shrinks to exactly: ratios 1:1, 4:5, 3:2, 4:3, 16:9, 9:16; print 4×6 in,
   5×7 in, 8×10 in; paper A4, Letter. Orientation select and custom W:H stay. Print/paper presets still set the
   export size spec.
8. **Arrange templates** — `Template = 'auto-rows' | 'grid-auto'`. Remove the `RxC`, `big-left`, `big-top` code
   paths in `arrange.ts` and their tests; `TEMPLATES` has two entries. `placed < n` handling may go if nothing can
   produce it any more.
9. **Same height / width / size** (`actions.normalize`) is NOT cut: keep it, with its "Match from" select, as a
   "Make the same" block inside the inspector *Align* section (the old Tidy section's other half).
10. **Redundant shortcuts** — remove Shift+0 (100%; Ctrl+1 and the button stay), Shift+1 (fit all; Ctrl+0, the Fit
    button and the Recenter button stay — fix the Recenter tooltip), Ctrl+arrows nudge-resize (`actions.nudgeResize`
    removed), Alt+click "select next item underneath" on the canvas (right-click "Select layer ›" stays).
    Shift+2 (fit selection), Shift+H / Shift+V stay.
12. **WebP export** — `ExportFormat = 'png' | 'jpeg'`. Remove the WebP option, save-dialog filter, mock path and the
    Rust encoder path (and the `image` crate webp feature if it is only used for encoding output; decoding WebP
    photos on import must keep working if it works today). Export selection and Copy as PNG stay.

(There is no cut 11: photo tone adjustments stay.)

### Loading old files (`normalizeProject`, `actions.loadProject`, Rust `project.rs` if it validates)
`Project.version` stays 3. Unknown/removed fields are tolerated and dropped:
- items with `kind: 'shape'` are dropped by `normalizeProject`; `loadProject` sets `UIState.message` to
  "N shapes from an older version were removed" when any were dropped (export a small helper or count before/after).
- `canvas.backgroundImage` ignored. `lockPosition: true` → `locked: true`.
- `arrange.template` and `groups[].template` not in the new union → `'grid-auto'`.
- `export.format === 'webp'` → `'png'`.
The same normalisation applies to autosave recovery (it goes through `loadProject`).

### Ownership for this pass (edit ONLY your files; one owner per file)
| Worker | Files |
|---|---|
| core | `src/model.ts`, `src/api.ts` (types only), `src/store.ts`, `src/store.test.ts`, `src/arrange.ts`, `src/arrange.test.ts`, `src/exportsize.ts`, `src/exportsize.test.ts`, `src/snapping.ts`, `src/snapping.test.ts` |
| canvas | `src/render.ts`, `src/render.test.ts`, `src/canvas.ts`, `dev/**` |
| shell | `src/inspector.ts`, `src/toolbar.ts`, `src/main.ts`, `src/layers.ts`, `src/tray.ts`, `src/mock.ts`, `src/exporter.ts`, `src/platform.ts`, `src/styles.css`, `index.html`, `README.md` |
| rust | `src-tauri/**` |

Workers run at the same time in ONE working tree. While others are mid-edit, `tsc` will show errors in files you do
not own: ignore those, never "fix" another owner's file, and say in your report what you expect the other owner to
have done. Do not commit, stash, reset or checkout. Do not run `npm run tauri dev` or `npm run tauri build`.

## v6 — Interaction fixes and desktop behaviour (adds to v5)

Eight items the user picked. Build exactly these; nothing here may move, resize or re-order the user's photos on
its own (the user explicitly rejected automatic re-layout). No new dependencies in the frontend.

### Canvas
- **Drag on top**: while a move drag is in progress (including Alt-drag duplicate and Ctrl-drag swap), the dragged
  item(s) are DRAWN above every other item so they never slide underneath a neighbour. Multi-selection keeps its
  relative order. On drop or cancel the nodes return to their real z-order. `Project.items` order is never changed by
  this and it creates no undo entry.
- **Crop dim**: while `UIState.cropItem` is set, a dim layer (black, ~55% opacity) covers the whole viewport above
  every other item and below the photo being cropped and its ghost, so only that photo reads clearly. It disappears
  when crop mode ends. Pointer behaviour is unchanged (click outside still applies and exits).

### New Rust commands (names and shapes are fixed; shell codes against them)
```
cancel_export() -> ()            // request cancellation of the export_collage call in progress (no-op if none)
list_fonts() -> string[]         // installed font FAMILY names, unique, sorted case-insensitively; no network
launch_file() -> string | null   // first CLI argument that is an existing file ending in .tych or .json, else null
```
- `export_collage` clears the cancel flag when it starts, checks it between layers and before encoding/writing, and
  on cancel returns the error string `Export cancelled` exactly, leaving no output file and the clipboard untouched.
- `list_fonts`: a small pure-Rust font enumeration crate (e.g. `fontdb`) is fine; run it off the main thread.
- File association: `bundle.fileAssociations` in `tauri.conf.json` registers the extension **`tych`** (name
  "tych project"). `.tych.json` cannot be associated on Windows without taking over every `.json` file, so the
  project extension becomes `.tych` (same JSON content). One process per launch; no single-instance plugin.
- Capabilities: allow what the JS menu API (`@tauri-apps/api/menu`) and window close need.

### Shell
- **Project extension**: save dialog default `collage.tych`; filter extensions `['tych', 'json']`; a chosen name
  without `.tych` / `.json` gets `.tych`. Old `.tych.json` files still open. Window-title base name strips `.tych`,
  `.tych.json`, `.json`.
- **Launch file**: at startup, if `api.launchFile()` returns a path, open it (same path as Open, without the
  discard prompt), then run the existing recovery offer as today. Browser mock returns null.
- **Menu bar** (`src/menu.ts`, Tauri only; the browser mock has none). Built with `@tauri-apps/api/menu`:
  File: New, Open…, Open Recent ▸, Save, Save As…, Add Photos…, Export…, Export Selection, Copy as PNG, Exit.
  Edit: Undo, Redo, Copy, Paste, Duplicate, Delete, Select All.
  View: Fit, Actual Size (100%), Zoom In, Zoom Out, Fit Selection.
  Every item calls the same function the toolbar button / shortcut already calls. Do NOT register accelerators:
  keyboard shortcuts stay in the `keydown` handler in `main.ts` (they must fire once, and must not fire while
  typing in a text field). Show the shortcut as a hint in the label (`"Undo\tCtrl+Z"` style on Windows). Exit goes
  through the close guard. The toolbar stays as it is.
- **Recent projects**: `localStorage['tych:recent']` = up to 8 paths, most recent first, updated on every
  successful open and save. Shown under File ▸ Open Recent with a "Clear" entry (disabled placeholder when empty).
  Choosing one behaves like Open (unsaved-changes prompt applies); a file that no longer exists gives an error
  message and is removed from the list.
- **Export defaults**: `localStorage['tych:exportDefaults']` = `{ sizeSpec, longEdge, format, quality }`, written
  whenever the user changes an export setting. Applied at startup and on New project (not when opening a project,
  which carries its own settings). Not undoable, does not mark the project dirty.
- **Cancel export**: `api.cancelExport()` (mock: stops its own loop). While an export or Copy as PNG is running the
  toolbar Export button reads "Cancel" and cancels it; the inspector export buttons stay disabled. A cancelled
  export shows "Export cancelled" as a normal message, not an error.
- **Installed fonts**: `api.listFonts()` (mock: the existing `FONTS` list) fills the Text section's font datalist
  once at startup, followed by the generic families `serif`, `sans-serif`, `monospace`. On failure keep `FONTS`.

### Ownership for this pass (edit ONLY your files)
| Worker | Files |
|---|---|
| canvas | `src/canvas.ts`, `src/render.ts`, `src/render.test.ts`, `dev/**` |
| shell | `src/main.ts`, `src/menu.ts` (new), `src/api.ts`, `src/mock.ts`, `src/platform.ts`, `src/inspector.ts`, `src/toolbar.ts`, `src/exporter.ts`, `src/layers.ts`, `src/tray.ts`, `src/styles.css`, `index.html`, `README.md` |
| rust | `src-tauri/**` (including `tauri.conf.json`, `capabilities/`, `Cargo.toml`) |

## v7 — Export resolution tag (adds to v6)

`ExportRequest` carries `ppi?: number | null` (Rust: `Option<f64>`, `#[serde(default)]`, so older request JSON
still deserialises). It is the PPI resolved from the size spec (`resolveFor` / `OutputInfo.ppi`, non-null only for
physical specs like `10in@300`) and is written into the output file as its resolution: JFIF density for JPEG,
a `pHYs` chunk (pixels per metre, injected directly after IHDR) for PNG. Without it, print software reads the
file as 72 dpi. `ppi` NEVER affects the pixel size — that stays `longEdge` alone. Values that are absent, ≤ 0
or non-finite leave the file untagged, exactly as before.

`src/model.ts`, `src/store.ts`, `src/arrange.ts`, `src/exportsize.ts`, `src/snapping.ts` and their tests have no owner
in this pass: nobody edits them. If you believe one must change, stop and say so in your report.
Same working-tree rules as v5: no commit / stash / reset / checkout, no `npm run tauri dev`, no `npm run tauri build`,
no `make`.

## v8 — Stationery: extensible printed layouts, starting with a monthwise calendar (adds to v7)

A **stationery** is a self-contained plugin that generates printable **sheets** plus its own fixed items, and
changes nothing else about tych: no mode, no new interaction, no special case in the editor. Once generated,
everything it produced is ordinary tych content (selectable, movable, stylable, deletable) and the user fills the
empty space with photos in the usual way. Calendars ship first; postcards / posters / paper ads are the same shape.

### Model (`src/model.ts`)
- `ItemKind = 'photo' | 'text' | 'calendar'`. Unknown kinds in a project file become `'photo'`.
- `CalendarProps { year, month, weekStart: 0|1, fontFamily, color, showTitle }` on `Item.calendar`. The dates are
  **derived, never stored** (`monthGrid(year, month, weekStart)`), so a grid can never show a wrong date.
  `ItemPatch.calendar` exposes presentation only — `year` / `month` are NOT patchable.
- `Sheet { id: 's1'…, label, x, y, w, h }` and `Project.sheets: Sheet[]` ([] = a normal collage).
  Sheets tile the infinite workspace side by side; integer geometry like every other rect.
- `Project.stationery: { kind, options } | null` records what generated them. `Project.version` stays **3**:
  older files simply have `sheets: []` / `stationery: null`, and Rust (`project.rs`, untyped `serde_json::Value`)
  passes both through unchanged.
- `normalizeProject` repairs both: sheets need a finite, positive rect (bad ones are dropped), a stationery record
  needs a string `kind` and an object `options`; an unknown `kind` is KEPT (its sheets still export) but cannot be
  edited.

### The plugin registry (`src/stationery/index.ts`)
```ts
interface StationeryDef<O> {
  id; label; itemKinds: ItemKind[];       // kinds this plugin owns — only these are replaced/removed
  fields: Field[];                        // the inspector builds its whole panel from this; no per-plugin UI code
  defaults(): O; normalize(raw): O;
  build(o, ids: { sheetId(); itemId() }): { sheets: Sheet[]; items: Item[] };
  stylePatch(o): ItemPatch;               // applied in place when only 'style' fields changed
  describe(o): string; exportBaseName(o): string;
}
Field = { key, label, kind: 'number'|'select'|'font'|'color'|'checkbox', effect: 'geometry'|'style', min?, max?, step?, options?, title? }
```
Adding a stationery = one module + one registry entry. Nothing else in the app may branch on a plugin id.

### Calendar plugin (`src/stationery/calendar.ts`, pure: no DOM / store / Konva)
- Options: `year`, `monthsPerSheet` (divisors of 12 only: 1, 2, 3, 4, 6, 12 → 12, 6, 4, 3, 2, 1 sheets),
  `ratioW`/`ratioH` (the media aspect), `weekStart`, `fontFamily`, `color`, `showTitle`, `gridFirstHalf`.
- Sheet size: long edge `SHEET_LONG = 3000` doc units from the ratio; sheets tiled `ceil(sqrt(n))` per row with a
  gutter of 8 % of the long edge. One sheet per group of months, labelled "January" / "January–February" / the year.
- A sheet is split into `monthsPerSheet` month cells by the rows × cols factorisation whose cell is closest to
  square (`cellGrid`). Each cell is split across its **longer** axis and the date grid fills **exactly half** of it
  (bottom of a portrait cell, right of a landscape one; `gridFirstHalf` flips it). The other half is left EMPTY —
  the plugin never creates photo items.
- Date maths is Sakamoto's `dayOfWeek` + an explicit leap rule, never `new Date()` (time zones / years < 100).
  Week starts Monday by default; month and day names are English only.
- `gridLayout(w, h, grid, showTitle)` returns the drawing geometry (heading, weekday row, hairline, one cell per
  date), proportional to the item, and is used by BOTH the canvas preview and the export raster.

### Store (`src/store.ts`)
```
applyStationery(kind, rawOptions?) -> number   // sheets created (0 = unknown plugin)
setStationeryOptions(patch, coalesce?) -> void
removeStationery() -> void
getStationeryOptions() -> Readonly<Record<string, unknown>> | null
getSheet(id) -> Readonly<Sheet> | undefined
```
- `applyStationery` is one undo step: it replaces `sheets`, deletes ONLY items of the plugin's own kinds and
  appends the freshly built ones **on top** (so dates stay readable over a full-bleed photo). The user's photos and
  text are never moved, resized or deleted. Selection / crop / text edit / frame edit are cleared.
- `setStationeryOptions`: a changed field whose `effect` is `'style'` is patched into the existing owned items in
  place (nothing moves); anything else — including an unknown key — rebuilds through `applyStationery`.
- `removeStationery` drops the sheets, the record and the owned items; photos and text stay.
- A project with sheets never auto-arranges an import (`addAssets` treats `sheets.length > 0` like "had photos").
- Sheet ids continue after load (`s1`, `s2`, …) exactly like item / group ids.

### Canvas (`src/canvas.ts`)
Sheets are drawn behind every item: background colour (or the transparency checker), a 1 px hairline border and the
sheet name above it at a screen-constant size. They join `fitBounds` / the offscreen check / the auto-fit key, and
their edges and centres are snap targets like any item. No new interaction: sheets are not clickable or draggable.

### Render (`src/render.ts`)
`kind: 'calendar'` → a `Group 'cal'` of Konva.Texts (month heading, weekday row, hairline Rect, one Text per date)
built from `monthGrid` + `gridLayout`. Rebuilt only when size / calendar props / shadow change, so dragging a grid
never re-lays it out. Border and corner radius do not apply (photos only); opacity, shadow and rotation do.
Export goes through the existing `rasterizeItem` path, so preview and output cannot drift apart.

### Export (`src/exporter.ts`, `src/main.ts`)
```
itemsOnSheet(p, rect) -> Item[]            // visible items whose rotated bounds touch the sheet
sheetOutputSize(p, sheet) -> OutputInfo    // the size spec resolved against THE SHEET
sheetFileName(base, index, total, ext)     // '<base>-01.jpg', zero-padded to the sheet count
buildSheetRequest(p, ctx, sheet, outPath, onStep?)
```
"Export sheets…" (inspector Stationery + Export sections, File menu) asks for ONE path, e.g. `…/calendar-2026.jpg`,
and writes `calendar-2026-01.jpg`, `-02`, … in sheet order — 12 files for 1 month/sheet, 6 for 2 months/sheet.
Each sheet is its own `ExportRequest` (region = the sheet rect, items clipped by the backend, `ppi` as in v7) and
the size spec applies PER SHEET, so every file has the same pixel size. Cancel stops the run and keeps the files
already written. No Rust change: it is N ordinary `export_collage` calls.

### Shell (`src/inspector.ts`)
- Nothing selected → a **Stationery** section between Canvas and Arrange: a Type select (None + every registered
  plugin), the plugin's own fields rendered from `fields`, a one-line description, "Rebuild sheets" (puts the fixed
  parts back on their halves) and "Export N sheets…". Choosing a type creates it immediately; choosing None removes it.
- A selected calendar → a **Calendar** section: the month it shows ("dates are generated and cannot be edited"),
  font, colour, month heading, week start. With a stationery present these edit the WHOLE calendar (one font for
  the whole calendar, per the brief) via `setStationeryOptions`; an orphan grid is patched on its own.

- **Font pickers** (Stationery, Calendar and Text sections) are one shared `<select>` listing every installed family
  from `api.listFonts()` plus `serif` / `sans-serif` / `monospace` (the `FONTS` fallback until it answers or if it
  fails). This replaces the v6 `<input list>`: a datalist only offers entries matching the text already in the
  field, so a field holding "Georgia" appeared to offer one font. A font in use that is not installed stays listed.
- With sheets present the dashed "implied export region" outline is not drawn (the sheets are the boundaries), and
  `exportRegion` without a frame covers every whole sheet plus the content (+ padding), so "Export…" gives an
  overview of the set.

- **Margins** (`Project.sheetMargin`, doc units, default 100, `actions.setSheetMargin`, undoable; inspector
  "Margin guide px" in the Stationery section while sheets exist):
  - `Sheet.areas?` = the parts of a sheet the plugin leaves to the user (calendar: the photo half of each month).
  - `sheetGuideBoxes(p)` = every sheet and every area inset by the margin on all four sides. The canvas draws them
    as 1 px cyan non-printing lines above the items and adds them to the snap targets, so moving or resizing a
    photo near one lands exactly on the margin. 0 = off; never exported.
  - Distance markers: with no canvas frame, `snapTargets` passes the sheet under the moving items as the snapping
    `frame`, so the existing always-on `spacing()` labels show the distance to that sheet's edges (and to the
    nearest neighbour, e.g. the date grid) while dragging or resizing.

### Definition of done for this pass
`npx tsc --noEmit` clean, `npx vitest run` green (new: `src/stationery/calendar.test.ts`, `src/exportsheets.test.ts`,
the `stationery (v8)` block in `src/store.test.ts`), `npm run build` clean. Rust is untouched by design.

## v9 — Benchmarks (adds to v8; changes no behaviour)

Performance work is measured before and after. Three suites write `bench-results/<label>/<suite>.json`
(`{ meta, metrics: [{ id, value, unit, min?, max? }] }`, every metric lower-is-better, `value` = median of the runs,
`min`/`max` = the noise band) and `npm run bench:compare -- <base> <new>` reports what moved outside the noise.
Full metric reference: `dev/bench/README.md`.

- **store** (`npm run bench:store`, `dev/bench/store.bench.ts`): commit / undo / reconcile keys / snapping / arrange at
  50, 200 and 1000 photos. Runs under vitest with its own config; `npm test` does not pick it up.
- **ui** (`npm run bench:ui`, `dev/bench/run.mjs` + `page.js`): the production bundle in Edge/Chrome over CDP, or the real
  window with `--tauri`. Drives the app only through `window.__tych` / `window.__tychDev` and synthetic pointer / wheel
  events on the stage — **those hooks and the stage's pointer handling are therefore part of the contract**: keep
  `store`, `actions`, `canvas`, `renderCtx`, `buildExportRequest`, `addFiles` (browser) / `importPaths` (Tauri) on them,
  and keep synthetic `PointerEvent`s working (the `setPointerCapture` try/catch in canvas.ts).
  Headline metric: `taskMsPerFrame` (main-thread time per frame) per scenario (drag, pan, zoom, hover, hoverGrouped,
  select, liveEdit, marquee) and fixture (photosN, photosNfx, calendar). Work counters (layer redraws, images / shadows
  drawn, `JSON.stringify` calls, panel DOM mutations, title writes, IPC calls per frame) are deterministic and are the
  first thing to check after an optimisation. Perceived-speed proxies: `open/meanPreviewMs` (average time a photo stays
  a grey placeholder), `open/first…`/`all…`, `startup/*`.
- **rust** (`npm run bench:rust`, `scripts/bench-rust.sh`): the ignored tests `preview_bench` and `export_bench`; each
  number is also printed as a `BENCH {"id","value","unit"}` line, which the script collects.

Rules: a benchmark never changes production behaviour (no bench-only branches in `src/` or the non-test Rust code);
results are machine-specific and stay out of git; compare only runs taken on the same machine, window size and
refresh rate (the result file records them and compare warns when they differ).

## v10 — Interaction performance (adds to v9; measured with the v9 benchmarks)

Rules the editor now relies on. Break one and the matching work counter in `npm run bench:ui` goes back up.

- **Panels sync once per animation frame** (`subscribeFrame` in `src/dom.ts`): tray, layers, inspector and the
  toolbar / status bar / window title follow the store a frame later, never inside the input handler. Code (and
  test scripts) must read state from the store, not from panel DOM, right after an action. The canvas still
  renders synchronously.
- **Panel syncs write only what changed**: use `setText` / `setTitle` / `setHidden` / `setAttr` from `src/dom.ts` for
  anything set on every sync. Assigning an unchanged `textContent` re-lays-out the panel (that was 4.7 ms of a
  17.5 ms drag frame at 200 photos).
- **The window title is set only when it changes** (`platform.setWindowTitle`): it is an IPC call in Tauri.
- **Canvas, three levels of redraw**:
  1. hover-only changes (group gutters, lit gutter, Alt distances) → `scheduleOverlay()`: ui layer only, and only
     when the overlay differs. Group gutters are memoised per project + group.
  2. `render()` reconciles item nodes only when the items array, the edited item, the drag order or a preview image
     changed (the store keeps the items array for selection / view changes; `canvas.refresh()` marks images dirty).
  3. `render()` repaints the document layer only when the project, the item nodes, the view, the crop / swap state,
     the theme or the stage size changed. Anything that changes what the document layer shows WITHOUT going through
     the store or a Konva node attribute must set `docDirty` (the swap drag does).
- **Preview queue order**: the canvas now asks for its previews before the tray asks for thumbnails (the tray syncs a
  frame later), so the first few canvas previews start first; thumbnails still take priority for every slot after
  that, and one decode still fills both sizes.
- **JPEG export** uses the SIMD `jpeg-encoder`, configured to match what `image` wrote: baseline, 4:4:4 at every
  quality, JFIF density from `ppi`; an opaque image is encoded straight from the RGBA buffer. Files are a few
  percent larger than before at the same quality. Sides over 65535 px fall back to `image`'s encoder.

## v11 — UX pass: feedback, keyboard, toolbar, menus, inspector, panels, wording (adds to v10)

No model or file-format change. Store: one behaviour change (stationery placement). Everything else is shell.

### Wording
- The optional export area (`canvas.frame`, `setFrame`, `editingFrame`…) is called the **artboard** everywhere the
  user can read it (toolbar, inspector, status bar, tooltips, help). "Frame" in the UI now only means the box a
  photo sits in ("Size frame to photo", "Cover (fill frame)"). Identifiers in the model / store / canvas keep
  their names; do not rename them.

### Store (`src/store.ts`)
- `applyStationery`: the plugin still builds at (0,0); the store translates the result. A rebuild keeps the
  existing sheets' top-left. A first build that would overlap the user's items or artboard is placed to their
  right (`STATIONERY_GAP`), tops aligned. User items and the artboard never move (v8 rule unchanged).

### Feedback (`src/main.ts`, `index.html`)
- `message(text)` → status bar (`#status-msg`, `role=status`), cleared after 6 s. `message(text, {error})` → a
  toast in `#toasts` (`role=alert`, outside `#stage`) that stays until dismissed; max 3, a repeat replaces itself.
- While an export / copy runs: `#status-busy` shows a `<progress>` (per layer; per sheet for sheet exports) and the
  **Cancel** button. The toolbar Export button is disabled and reads "Exporting…" — it never turns into Cancel.
- Toolbar Export / Ctrl+E / File > Export call `exportPrimary()`: sheets and no artboard → `exportSheets()`,
  otherwise `exportImage()`.

### Keyboard and accessibility
- Focus is not taken off buttons in their handlers. One document-level click listener blurs a button after a
  POINTER click (`detail > 0`) so Space / Enter go back to the canvas; keyboard activation keeps focus.
- The canvas ignores Space / Enter while focus is on a button, link, `[role]` element or inside a dialog; the
  shell's arrow-nudge ignores sliders, radios and selects; no shortcut fires while a `<dialog>` is open.
- Layers: one tab stop (roving `tabindex`); Up / Down / Home / End select, Shift extends, Space toggles.
- Tray: one tab stop; arrows move, Enter adds (relinks a missing file), Delete removes, Menu key opens the menu.
- Every control is at least 24 px high (`--ctl-h`); `:focus-visible` ring everywhere; smallest text 11 px.

### Context menus (`src/ctxmenu.ts`)
- `openContextMenu(x, y, entries, onClose?)`: `role=menu`, arrow keys, submenus, Esc; keeps the
  `data-tych-context-menu` / `data-menu` / `data-sub` / `data-item` attributes. Used by the canvas and the tray.
- Canvas: Select layer (when something is covered), Copy, Paste, Duplicate, Delete, Crop / Edit text, shell extras
  (`CanvasHost.menuExtras`: Replace photo…, Export selection…, Copy as PNG), order ×4, Lock, Hide. Empty space:
  Paste, Select all, Add photos…, Add text here, Fit view.
- Tray: right-click opens a menu (Add to canvas, Replace selected photo, Relink, Remove) — it no longer removes.

### Toolbar (`src/toolbar.ts`)
- Order: New Open Save | Add photos, Add text | Undo Redo | Arrange + template | Artboard — spacer — − zoom% + Fit |
  ? | **Export** (`.primary`). The zoom readout shows `CanvasApi.zoom()` (kept current through `onZoomChange`) and
  a click sets 100%.

### Help (`src/help.ts`)
- `toggleHelp()`: modal `<dialog>` listing every shortcut and mouse gesture. Opened by `?`, F1, the toolbar `?`
  and Help > Keyboard Shortcuts. It documents; bindings stay in `main.ts` / `canvas.ts` and are unchanged
  (Ctrl or Shift keeps ratio, Shift rotates freely, Ctrl+G arranges). Update the list when a binding changes.

### Inspector (`src/inspector.ts`)
- Sections collapse (legend button, `aria-expanded`); state per section title in `localStorage`
  (`tych:inspector:sections`); Stationery is collapsed by default until the project has one.
- X/Y and W/H share a row (`pair`). Export size: a preset `<select>` plus the free-form field (no datalist).
- "Export N sheets…" exists once, in the Export section.

### Panels (`src/splitter.ts`, `src/tray.ts`, `src/layers.ts`)
- `createSplitter`: `role=separator` dividers for the left panel width, inspector width and tray height; drag,
  arrow keys, double-click / Enter resets; sizes in `localStorage` (`tych:panel:*`), applied as `--left-w`,
  `--right-w` (on `:root`) and `--tray-h`.
- Tray: a used photo shows only its count badge (no accent border). `thumbUrlFor` / `onThumbChange` share the
  thumbnails with the layers panel, whose rows show the photo (or `T` / `31`) instead of the kind word.

## v12 — Sheet wording, export = Scale + Quality (adds to v11; supersedes v11 "Wording" and the v6 size field)

- **Wording**: the optional export area (`canvas.frame`) is a **sheet** in the UI, the same word as a stationery
  sheet (both are "an area that is exported"). "Artboard" (v11) is gone from the UI. With stationery sheets present
  the user's own one reads "custom sheet" in the status bar. Identifiers are unchanged.
- **Sheet section**: Ratio presets set the shape only (they no longer set an export size). The Orientation dropdown
  is replaced by a `⇄` button between W and H (swap about the centre). Background is a radio group of swatches:
  transparent (checkerboard), white, black, plus a colour picker; no checkbox. Hints are one short line or absent.
- **Export section**: Scale slider (0.25–4, step 0.25, default 1) and Quality slider (1–100, default 100, disabled
  for PNG), Format, and the output size in px as a read-only line. No size text field, presets or physical units
  in the UI. Scale is stored as the size spec `"<n>x"` (`exporter.setSizeSpec`); `parseSizeSpec` still understands
  the other forms but nothing in the UI produces them, so the v7 ppi tag is not reachable from the UI.
- `main.ts`: `applyExportDefaults` ignores remembered defaults that are not a scale; `scaleSpecFor(project)` turns a
  loaded project's `export.longEdge` into a scale; `save` first writes the long edge the current scale yields.
- `model.ts`: default `export.quality` is 100.
- **Copy as PNG** is removed from the inspector, context menu, File menu and shortcuts (Ctrl+Shift+C is free). The
  function stays for the dev / test hook.

## Definition of done (every worker)

`npx tsc --noEmit` clean (ignore errors solely in files you don't own while others are mid-edit, re-check at end),
`npx vitest run` green, `cargo build` + `cargo test` green for Rust (Windows GNU: `export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"`;
on `os error 4551` use `bash C:/Users/zzacal/AppData/Local/hermes/skills/software-development/cargo-app-control-4551/scripts/cargo_retry.sh <log> <cargo args>`).
Report files changed, real command results, deviations, gaps. Do not commit. Do not run `npm run tauri dev`.
