# tych — implementation contract

Read this before touching code. Design docs: `result/frontend-design.md`, `result/tech-stack.md`.
Behavioural reference: `result/prototype.html` (working single-file prototype of the UX — port its behaviour).

Stack: Tauri 2 (Rust, `src-tauri/`) + Vite + TypeScript (no framework) + Konva. Tests: `vitest` (TS), `cargo test` (Rust).
Runtime must never touch the network. No CDN, no fetch to remote URLs.

## Module ownership (one owner per file — do not edit files you don't own)

| File(s) | Owner | Purpose |
|---|---|---|
| `src/model.ts`, `src/api.ts` (signatures), `CONTRACT.md` | lead | shared types, IPC wrapper |
| `src-tauri/**` | rust worker | commands, imaging, export, project io |
| `src/layout.ts`, `src/layout.test.ts` | core worker | pure layout engine |
| `src/store.ts`, `src/store.test.ts` | core worker | state, actions, undo/redo |
| `src/canvas.ts` | canvas worker | Konva stage: draw, select, swap, crop mode, tray-drop target |
| `index.html`, `src/styles.css`, `src/main.ts`, `src/tray.ts`, `src/inspector.ts`, `src/toolbar.ts`, `src/platform.ts`, `src/mock.ts` | shell worker | window chrome, wiring, dialogs, browser-mode mock |

## Rust commands (see `src/api.ts` for TS side)

| Command | Args | Returns |
|---|---|---|
| `import_images` | `paths: Vec<String>` | `Vec<ImportResult>` `{path, asset?: {path,name,width,height}, error?}` — width/height AFTER EXIF orientation. Parallel (rayon). Read only headers/EXIF where possible (`image::image_dimensions` + exif), do not fully decode. |
| `get_preview` | `path: String, maxEdge: u32` | raw JPEG bytes via `tauri::ipc::Response` (JS gets ArrayBuffer). EXIF-rotated, long edge ≤ maxEdge, quality ~85. Disk cache in app cache dir keyed by (path, mtime, size, maxEdge). |
| `export_collage` | `req: ExportRequest` (camelCase serde) | `ExportResult {path,width,height}`; emits `export-progress` `{done,total}`. Output size: `k = longEdge / max(docWidth, docHeight)`, `W = round(docWidth*k)`, `H = round(docHeight*k)`. Placement maths = `photoPlacement()` in `src/model.ts` (s = max(cw/iw, ch/ih)*zoom; x = cx - (w-cw)*offsetX). Crop the needed source region FIRST, then resize (Lanczos3) to the cell size — never resize the whole original up. Clip to the cell. Run in `spawn_blocking`/async so the UI doesn't freeze. |
| `save_project` | `path: String, project: serde_json::Value` | writes pretty JSON, sets `assets[].rel` relative to the project file's dir (forward slashes). Preserve unknown fields. |
| `load_project` | `path: String` | `serde_json::Value`; for each asset: keep `path` if exists, else resolve `rel` against project dir and update `path`, else set `missing: true`. |

Errors: commands return `Result<T, String>` with human-readable messages.

## Layout engine — `src/layout.ts`

```ts
export function computeLayout(project: Project): LayoutResult;
```
Pure, deterministic, no DOM. Port `layoutAuto` / `layoutTemplate` / `justifiedRows` from `result/prototype.html`:
- auto: justified rows over `project.items` (aspect from the item's asset). Free shape: choose row count k (1..n) minimising |log(height / (W/(4/3)))|. Fixed shape: k closest to W/shape; `fill` stretches row heights to hit H exactly; `pad` scales the block uniformly to fit and centres it.
- grid: templates `RxC` and `big` (left 2/3 full height + two stacked on right). Free shape: H = W * rows / (cols * avgAspect) (avg over items, 4/3 if none). Cells beyond items get `itemIndex: -1`; `overflow = max(0, items - cells)`.
- No items: auto → H = shape ? W/shape : W*3/4, cells [].
- Missing asset (or width/height 0) → treat aspect as 4/3.

## Store — `src/store.ts`

```ts
export interface UIState { selected: number; cropMode: boolean; projectPath: string | null; dirty: boolean }
export function getProject(): Readonly<Project>;
export function getUI(): Readonly<UIState>;
export function getLayout(): LayoutResult;          // memoised computeLayout(getProject())
export function subscribe(fn: () => void): () => void;   // called after every change (project or UI)
export function undo(): void; export function redo(): void;
export function canUndo(): boolean; export function canRedo(): boolean;

export const actions: {
  addAssets(assets: Omit<Asset, 'id'>[]): void;      // assigns ids, skips paths already present, ALSO appends an item per new asset (photos-first)
  toggleInclude(assetId: string): void;              // in collage -> remove its item; else append item
  insertAt(assetId: string, index: number): void;    // move existing item (or create) so it sits at index
  swap(i: number, j: number): void;
  removeItem(i: number): void;
  shuffle(rand?: () => number): void;
  setArrange(patch: Partial<Project['arrange']>): void;
  setFrame(patch: Partial<Project['frame']>): void;
  setExport(patch: Partial<Project['export']>): void;   // does NOT create an undo entry
  setCrop(i: number, crop: Partial<Crop>): void;        // consecutive setCrop on the same item within 800 ms coalesce into ONE undo entry
  select(i: number): void;                              // -1 = none; selecting another item exits crop mode
  setCropMode(on: boolean): void;
  newProject(): void;
  loadProject(p: Project, path: string): void;          // replaces state, clears undo, dirty=false
  markSaved(path: string): void;                        // projectPath=path, dirty=false
};
```
Undo = snapshots of Project (structuredClone) before each undoable action, cap 200; redo cleared on new action. UI-only actions (select, setCropMode) are not undoable. Any undoable change sets `dirty = true`. Selection index must be clamped/fixed when items are removed or swapped (selection follows the moved item on swap/insertAt).

## Canvas — `src/canvas.ts`

```ts
export function createCanvas(container: HTMLElement, opts: {
  getImage: (assetId: string) => HTMLImageElement | undefined;   // preview image, may be undefined while loading
  requestImage: (assetId: string) => void;                       // ask the shell to load a preview
}): {
  refresh(): void;            // redraw from store (also subscribes itself to the store)
  fitView(): void;            // zoom to fit
  zoomBy(f: number): void;
  hitTest(clientX: number, clientY: number): number;    // item index under a screen point, -1 for none; cell index of an empty grid cell is encoded as -(cellIndex+2)
  setDropHighlight(clientX: number | null, clientY?: number): void; // dashed outline over the cell under the pointer (tray drag)
  destroy(): void;
}
```
Behaviour (from prototype): grey pasteboard, document rect with background colour; click selects; plain drag onto another photo = swap (dashed outline on target during drag); double-click = crop mode (dashed outline on the selected cell; drag pans offset, Esc or clicking another photo exits); wheel over a photo = crop zoom (1..8, ×1.1 per notch); Ctrl+wheel = view zoom; empty state text "Drop photos anywhere to start". Use Konva with a single scale for doc→screen; images drawn with `photoPlacement()` and clipped to cells (Konva Group with clip). Handle DPR. Resize with the container (ResizeObserver).

## Shell — `index.html`, `src/main.ts`, tray/inspector/toolbar, `src/platform.ts`, `src/mock.ts`

- Layout: toolbar / left tray (200 px) / canvas / right inspector (250 px) / status bar — see `result/frontend-design.md` §2 and prototype.
- Inspector sections: "1 · Arrange" (layout select: Auto rows + grid templates, gap, margin, background), "2 · Frame (optional)" (shape select incl. Free, fit select disabled when shape is free or mode is grid), "3 · Output (at export)" (long edge select 1080/2048/3000/3600/6000 with inch @300dpi hint, format PNG/JPEG, quality), "Selection" (name, crop zoom, Adjust crop, Remove).
- Toolbar: Add photos, Shuffle, Open, Save, Export, Undo, Redo, Fit view. Keyboard: Ctrl/Cmd+I/O/S/Shift+S/E/Z/Shift+Z/Y/R, Del/Backspace removes selection, Esc exits crop, Alt+Left/Right moves selection earlier/later, Ctrl/Cmd+0 fit.
- Tray: thumbnails (preview maxEdge 256), highlighted when in collage, dimmed otherwise; click toggles include; **drag to canvas uses pointer events, NOT HTML5 drag-and-drop** (Tauri's native file-drop handler disables HTML5 DnD on Windows). Use `canvas.setDropHighlight` / `canvas.hitTest` then `actions.insertAt`. Missing assets show a red outline.
- Status bar: "N of M photos in collage · shape X:1 (free) · output W×H px · K photos don't fit this grid · Unsaved/Saved".
- `src/platform.ts` hides Tauri vs browser:
  ```ts
  export const isTauri: boolean;                       // '__TAURI_INTERNALS__' in window
  export function pickImages(): Promise<string[]>;     // dialog open, multiple, image filters
  export function pickProjectOpen(): Promise<string | null>;
  export function pickProjectSave(): Promise<string | null>;   // *.tych.json
  export function pickExportPath(format: 'png'|'jpeg'): Promise<string | null>;
  export function onFileDrop(cb: (paths: string[]) => void): void;   // Tauri: getCurrentWebview().onDragDropEvent type 'drop'
  export function onExportProgress(cb: (done: number, total: number) => void): void;
  ```
- Browser mode (`npm run dev` in a normal browser, for testing without Tauri): `src/mock.ts` implements the same functions as `src/api.ts` using File objects: files chosen via `<input type=file>` or dropped are registered as `mock://<n>/<name>` paths; preview = object URL; export renders with a 2D canvas and downloads; save/load use localStorage. `api.ts` routes to `mock.ts` when `!isTauri` (shell worker may add that routing to api.ts — keep the exported signatures unchanged). Expose `window.__tych = { store, actions, addFiles(files: File[]) }` in browser mode for automated tests.
- Preview images: load with `previewUrl(path, 2048)` lazily, cache per assetId, revoke on removal.

## v0.2 — Freeform (supersedes conflicting text above)

User feedback: auto rows/grids alone are too rigid ("I can only stack them vertically"). Freeform is now the
DEFAULT mode: every photo is a free object (move / resize / rotate / z-order) anywhere on the canvas.
Auto rows and grid templates remain as modes and as one-click "Tidy up" arrangers.

Model (`src/model.ts`, already updated by lead): `LayoutMode = 'free' | 'auto' | 'grid'` (default 'free');
`Item.frame?: FrameRect {x,y,w,h,rotation}` (unrotated rect in doc units, rotation = degrees clockwise about
its centre); `Project.canvas.height` (canvas height in free mode when `frame.shape === 'free'`, default 2250);
`Cell.rotation` (0 in auto/grid); `ExportCell.rotation`; helpers `normalizeProject()`, `rotatedBounds()`.

### Layout (`computeLayout`) in free mode
- `height = frame.shape === 'free' ? canvas.height : DOC_WIDTH / shape`.
- `cells = items.map((it, i) => ({ ...it.frame, itemIndex: i }))` in item order (later = drawn on top).
  Item without a frame: fallback rect centred on the canvas, width DOC_WIDTH/3, photo aspect, rotation 0.
- `overflow = 0`. auto/grid cells get `rotation: 0`.
- Export a helper `autoFrames(project): FrameRect[]` = the auto-rows rects for all items (rotation 0) plus
  the resulting height — used by the store for first import and Tidy up:
  `export function autoArrange(project): { frames: FrameRect[]; height: number }`.

### Store additions
```ts
actions.setArrange({ mode })             // switching TO 'free' snapshots the CURRENT layout cells into item.frame
                                         //   (overflow grid items get default placements), canvas.height = current layout height.
                                         // switching away keeps frames on items (harmless) — undo restores everything.
actions.setItemFrame(i: number, patch: Partial<FrameRect>, coalesce?: boolean | string): void   // undoable; coalesce key default `frame:<itemId>`
actions.placeAt(assetId: string, x: number, y: number): void     // free mode (tray drop): if in collage move its centre to (x,y) and bring
                                                                 // to front; else create an item there (default size) on top. Select it.
actions.bringForward(i) / sendBackward(i) / bringToFront(i) / sendToBack(i)   // reorder items; selection follows
actions.tidy(): void                     // free mode: frames = autoArrange(); if shape free, canvas.height = its height. One undo entry.
actions.fitCanvasToPhotos(): void        // free mode + shape free: scale/translate all frames so the union of rotatedBounds()
                                         // plus arrange.margin fits exactly W wide; canvas.height follows. No-op without items.
```
- `addAssets` in free mode: if the collage had NO items before the call → place all new items with `autoArrange`
  and set canvas.height (when shape free). Otherwise each new item gets a default frame: w = DOC_WIDTH/3 (shrink so
  it fits the canvas), h = w/aspect, centred on the canvas, cascading +60/+60 per new item, appended (on top).
- `loadProject` runs `normalizeProject`; in free mode, items lacking frames get default frames.
- Default min frame size 40 doc units (clamp in setItemFrame).

### Canvas additions
- `clientToDoc(clientX, clientY): { x: number; y: number }`.
- `hitTest` in free mode returns the TOPMOST item whose rotated rect contains the point.
- Free-mode interaction: plain drag on a photo MOVES it (live), with snapping of its rotatedBounds edges/centre to
  canvas edges/centre lines and other photos' bounds edges/centres (threshold 6 screen px, thin magenta guide lines
  while snapping, hold Alt to disable). Selected photo shows a Konva.Transformer: corner anchors keep the photo's
  current frame aspect, middle anchors change the frame shape freely (photo re-covers the frame via photoPlacement —
  i.e. the crop adapts), rotation anchor with `rotationSnaps` every 15° (tolerance 5°). Bake Konva scale into w/h,
  min size 40 doc units, commit via `actions.setItemFrame(..., true)` during transform (live) — coalesced into one undo.
  Double-click = crop mode inside the frame (pan/zoom as before, handles hidden). Wheel over photo = crop zoom.
  No swap in free mode. Click empty canvas/pasteboard = deselect. Items may extend past the canvas; the pasteboard
  shows them dimmed outside the canvas rect (or simply clipped — your call, export clips).
- Konva node convention: Group at (cx, cy) with offset (w/2, h/2) and `rotation` → frame {x: cx-w/2, y: cy-h/2, w, h, rotation}.

### Shell additions
- Layout select: "Freeform" (first, default), "Auto rows", grid templates. In free mode the Arrange section shows
  buttons "Tidy up (auto rows)" → actions.tidy() and "Fit canvas to photos" (enabled only when shape is free);
  Fit (fill/pad) select disabled in free mode; Gap/Margin still used by Tidy.
- Selection section in free mode: X, Y, W, H, Rotation° number inputs (coalesced setItemFrame), buttons
  "To front", "Forward", "Backward", "To back". Shortcuts: Ctrl/Cmd+] forward, Ctrl/Cmd+[ backward, +Shift = to
  front/back; Arrow keys nudge 10 doc units (Shift = 50) in free mode (coalesced); Alt+Arrows reorder stays for auto/grid.
- Tray drop in free mode → `actions.placeAt(assetId, ...canvas.clientToDoc(x, y))`; auto/grid unchanged.
- Export passes `rotation` per cell. Toolbar hint text depends on mode
  (free: "Drag to move · handles resize/rotate · double-click to crop · Del removes").

### Rust export
- `ExportCell.rotation` (f64 degrees clockwise about the cell centre, `#[serde(default)]`).
- Render the cell's photo into a w×h buffer exactly as now (crop/resize/clip), then if rotation ≠ 0 composite it
  rotated about the cell centre onto the canvas with bilinear inverse mapping and anti-aliased edges (coverage alpha),
  clipped to the canvas. rotation 0 must stay pixel-identical to the current path.

## Definition of done (every worker)

- `npx tsc --noEmit` passes for TS; `npx vitest run` passes; `cargo build` and `cargo test` pass for Rust (Windows GNU toolchain: `export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"`).
- Report: files changed, commands run with their real results, known gaps.
