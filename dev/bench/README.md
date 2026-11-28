# Benchmarks

Three suites, one result format, one compare tool. Nothing here changes the app: the UI suite drives the real
app from outside through its existing test hook, the other two are separate test targets.

```
npm run bench:store -- --label baseline      # ~40 s   store / snapping micro-benchmarks (node)
npm run bench:ui    -- --label baseline      # ~6 min  the app in Edge/Chrome: interaction, startup, open
npm run bench:rust  -- baseline              # release build + run: preview and export pipeline
npm run bench:compare -- baseline after      # what changed between two labels
```

Results go to `bench-results/<label>/<suite>.json` (git-ignored: they are only comparable on the same machine,
window size and refresh rate; the file records all three). Take a baseline, change the code, run again under
another label, compare. Close other heavy programs first and keep the benchmark window in front and visible -
a hidden or occluded window is throttled by the browser (the runner warns when it sees that).

## What is measured

Every metric is lower-is-better. `value` is the median of the runs, `min`/`max` the fastest / slowest run.

### store (`dev/bench/store.bench.ts`)

Pure functions, no DOM, at 50 / 200 / 1000 photos. Time per call.

| metric | what it is |
|---|---|
| `commit-coalesced` | one drag step: clone the project, write a frame, enforce invariants (same undo entry) |
| `commit-undoable` | the same as a separate undo step |
| `select-deselect`, `undo-redo` | changes that do not clone |
| `reconcile-keys` | the per-item `JSON.stringify` the canvas does on every render |
| `snap-move` | one snapping step against every other item |
| `arrange-all` | re-running the layout for all photos |
| `project-json` | size of one undo snapshot (the stack keeps up to 200) |

### ui (`dev/bench/run.mjs` + `page.js`)

The production bundle (`npm run build`, served by `vite preview`) in a browser the runner launches, at a fixed
1600x1000 viewport, scale 1. Fixtures: `photosN` (N generated 2048 px photos, auto-arranged), `photosNfx` (the
same with a shadow and rounded corners on every photo) and `calendar` (the monthwise calendar: 12 sheets, 12 date
grids, 12 photos). Each fixture is built from a fresh page load `--runs` times (default 3).

Scenarios - one synthetic input step per animation frame, 120 frames after a 15-frame warm-up:

| scenario | input |
|---|---|
| `drag` | drag one photo around with snapping on |
| `pan` | middle-button pan |
| `zoom` | Ctrl+wheel in and back out |
| `hover` | mouse moving over the canvas, nothing pressed |
| `hoverGrouped` | the same after "Arrange" (photos form a layout group, so gutters show) |
| `select` | selecting a different photo every frame |
| `liveEdit` | an inspector-slider style edit every frame |
| `marquee` | rubber-band selection across the canvas |

Per scenario:

| metric | what it is |
|---|---|
| `taskMsPerFrame` | **main-thread time per frame** (CDP `TaskDuration`): script + style + layout + issuing the canvas draw. The headline number; 16.7 ms is the whole budget at 60 Hz |
| `scriptMsPerFrame`, `layoutMsPerFrame` | the script and the style+layout parts of that |
| `handlerMsMean` / `P95` | synchronous cost of the input step: handler + store commit + every listener (not the draw) |
| `frameMsMean` / `P95` / `Max`, `droppedFramesPct` | actual frame intervals; "dropped" = longer than 1.5 refresh periods. These only move once a frame is over budget, so use `--cpu 4` to see headroom shrink earlier |
| `layoutsPerFrame`, `styleRecalcsPerFrame`, `longTasks` | layout work the panels cause |

Work counters, from a separate short pass (they add overhead, so they never run during timing). They are
deterministic, which makes them the most reliable before/after signal:

| metric | what it shows |
|---|---|
| `docLayerDrawsPerFrame`, `uiLayerDrawsPerFrame` | how often each canvas layer was fully redrawn |
| `drawImagePerFrame`, `fillTextPerFrame` | photos / text drawn per frame (culling, layer split) |
| `shadowDrawsPerFrame` | draws with a canvas shadow (blurred every time) |
| `jsonStringifyPerFrame` | reconcile keys rebuilt |
| `panelMutationsPerFrame` | DOM writes in tray / layers / inspector / toolbar / status bar |
| `getBoundingClientRectPerFrame` | layout reads (each can force a layout after those writes) |
| `titleSetsPerFrame`, `ipcCallsPerFrame` | window-title writes; backend calls (Tauri mode) |

Other:

| metric | what it is |
|---|---|
| `open/itemsMs` | import call -> placeholders drawn |
| `open/firstPreviewMs`, `allPreviewsMs` | first / last canvas preview ready |
| `open/meanPreviewMs` | **average time a photo stayed a grey placeholder** - the proxy for perceived load speed |
| `open/firstThumbMs`, `allThumbsMs` | tray thumbnails |
| `undo200/heapMB`, `commitMs`, `undoMs` | JS heap held by 200 undo steps (after GC); a full commit / undo with every panel attached |
| `calendar/exportPrep/ms`, `rasterMB` | frontend half of an export: rasterising the date grids at output size |
| `startup/*` | first paint, app ready (5 loads), bundle size |

In the browser the backend is the mock, so `open/*` there measures the frontend pipeline (queueing, decode,
swap-in), not Rust. For the real thing use Tauri mode.

### ui in the real window (`--tauri`)

```
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333 make run dev
npm run bench:ui -- --label baseline --tauri [--photos <folder of real photos>]
```

Same scenarios against the WebView2 window (ids start with `tauri/`, file `ui-tauri.json`), with real IPC, so
`ipcCallsPerFrame` and `open/*` are the true numbers. Photos come from `--photos` (default: the camera-sized JPEGs
`bench:rust` generates in the temp folder) and are hard-linked under a new name for each run, so `open/*` is a
cold import; `openWarm/*` imports the same files a second time = reopening a project with cached previews.
It replaces whatever project is open, uses the window at its current size (keep it the same between runs) and
leaves preview-cache entries behind in the app's cache folder. This is a dev build of the Rust side.

### rust (`scripts/bench-rust.sh`)

`preview_bench` (import probe, cold / warm previews, decode / resize / encode breakdown) and `export_bench`
(full-resolution render of a 12-photo collage plain / with effects / rotated, a raster layer, JPEG and PNG
encoding, per-stage breakdown) on generated 12 and 24 MP JPEGs. `--dev` runs the dev profile.

## What keeps the numbers comparable

- **Performance-core pinning.** On a hybrid CPU (Intel 12th gen and later) Windows moves a process whose window is
  not in the foreground to the efficiency cores after a few seconds, where the same code runs about half as fast -
  so an unpinned run differs 2x depending on which window you happen to have focused. Every runner pins itself and
  what it starts to the performance cores (`dev/bench/lib.mjs`, `pinned.mjs`; the mask is in `meta.pinned`).
  Measured on this machine: drag at 200 photos 17 ms/frame pinned, 32 ms unpinned or on efficiency cores; JPEG
  encode 527 ms pinned, 937 ms unpinned. `--no-pin` / `--affinity 0xff` override it.
- **Calibration.** `ui.json` stores `meta.calibrationMs`: a fixed CPU workload timed at the start and the end of the
  run. `bench:compare` warns when it drifted during a run or differs between the two result sets.
- **One run at a time** (`bench-results/.lock`), each with its own browser on its own port and a throwaway profile.
- **All-or-nothing runs.** If the browser goes away mid-run (crash, window closed) that run's numbers are dropped and
  the run is repeated in a fresh browser; `meta.browserRestarts` records it.
- **Fixed viewport** (1600x1000 at scale 1) and a fresh page load per run.
- `bench:compare` also warns when CPU, refresh rate, window size, throttle, build profile or pinning differ.
- **Thresholds.** `bench:compare` calls a timing changed only when the medians differ by 10 % or more and the run
  bands do not overlap: a baseline and an immediate repeat of the same code differed by 3-10 % on 16 of 212
  metrics, and by less than 10 % on all of them. Work counters are exact, so they count from 2 %.
  `--threshold 5` lowers the 10 %; take two runs per side before trusting anything that small.

## A/B on the same machine state

A baseline from an hour ago may have been taken on a quieter or busier machine (the same code measured 15 % apart
here once another program started using the CPU). For a before/after that can be trusted, measure both sides back
to back from built bundles:

```
cp -r dist bench-results/.ab/before          # snapshot the bundle before changing the code
npm run build                                # ...change the code, build again
node dev/bench/ab.mjs myopt bench-results/.ab/before dist --fixtures photos200 --only drag,select
```

`ab.mjs` runs `bench:ui --dist <bundle>` for each side and prints the comparison (`--dist` serves an existing
bundle instead of building). The Rust suite has no such mode: there, check the stages you did not touch as a control.

## Options (`bench:ui`)

`--n 50,200` photo counts · `--frames 120` · `--runs 3` · `--only drag,pan` · `--fixtures photos200,calendar` ·
`--cpu 4` CPU throttle · `--headless` (software rendering: fine for the counters, not for frame times) ·
`--viewport 1600x1000` · `--skip-build` · `--url <running app>` · `--browser <exe>` · `--no-pin` · `--affinity <mask>`.

## Not covered

- Resize / rotate through the Konva transformer handles and crop panning (they take the same store and redraw
  path as `drag`).
- GPU raster time itself: it only shows up as longer frames / dropped frames.
- Decoded image memory (outside the JS heap).
