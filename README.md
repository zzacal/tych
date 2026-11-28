# tych — local collage builder

Drop photos, get a collage instantly, then arrange it however you want. Fully offline.
Windows / macOS / Linux via Tauri 2.

What you can do:
- Infinite workspace — no boundary. Add an optional sheet (the area that is exported) any time (fit to content, print/social presets with
  orientation flip, drag its edges); export = sheet, selection, or everything
- Move / resize / rotate with snapping to edges, centres, **equal gaps** and equal sizes (+ distance labels on Alt-hover).
  Ctrl = keep ratio, Alt = resize from centre, hold Space while dragging = no snapping, Shift while rotating = free
- Photos (same photo usable many times) and text; Ctrl-drag a photo onto another to swap, Alt-drag to duplicate
  (Ctrl+D repeats the offset), right-click "Select layer" to reach covered items
- Per item: border, corner radius, drop shadow, opacity; photos: cover/contain, crop pan/zoom (with ghost preview),
  flip, brightness/contrast/saturation, B&W, replace, relink, size frame to photo
- Arrange (auto rows / grid) creates a live group: gap, margin, radius sliders re-flow it, drag gutters to resize
  neighbours, order by name/date/shuffle (in the Group section). Also straighten, same height/width/size
- Layers panel (reorder, hide, lock, groups), align / distribute / straighten / make the same, copy/paste, z-order
- Sheet background: transparent, white, black or any colour
- **Stationery** — extendable printed layouts that bring their own sheets. First one: a **monthwise calendar**:
  pick the media ratio, months per sheet (1, 2, 3, 4, 6 or 12) and the year, and you get that many sheets laid out
  side by side with a generated, immutable date grid filling exactly half of every month (dates in day-of-week
  columns, Monday start, one font for the whole calendar). The other half is yours — drop as many photos per month
  as you like and arrange them with every normal tych tool. Thin cyan margin guides ("Margin guide px") sit inside
  every sheet and photo area and photos snap to them; added to an existing collage, the sheets are placed beside it; while you drag or resize, labels show the distance to the
  sheet edges. "Export N sheets…" writes one file per sheet
  (`calendar-2026-01.jpg`, `-02`, …): 12 JPEGs at 1 month per sheet, 6 at 2 months per sheet
- Export PNG / JPEG with two sliders: Scale (0.25–4; 1 = the sheet's own size, the shape always follows the sheet)
  and Quality (JPEG, default 100); Export selection.
  Rendered from the original files (Rust); cancel an export in progress from the status bar.
  Export scale/format/quality are remembered across New projects (not when opening a project). Projects save
  as `.tych` (old `.tych.json` files still open). File menu keeps up to 8 recent projects, and the OS can
  launch tych directly on a project file. Save/open projects, undo/redo everything, crash recovery (autosave)
- Native File / Edit / View / Help menu bar (Tauri builds); text tool's font list is filled from the fonts installed
  on the machine when available
- Keyboard shortcut and mouse gesture sheet on `?` / F1; right-click menus on the canvas and on tray thumbnails;
  panels (Photos, Layers, inspector) resize by dragging their dividers and inspector sections collapse; errors stay
  on screen until dismissed and an export shows a progress bar with Cancel in the status bar; the Photos and Layers
  panels and every menu work from the keyboard
- Fast import: placeholders instantly, previews stream in (~0.2 s for eight 12–24 MP photos)

Design & research: `result/` (tech stack, UI design, original prototype). Module contracts: `CONTRACT.md`.

## Develop

Prerequisites: Node 20+, Rust stable, and the Tauri system deps for your OS
(https://v2.tauri.app/start/prerequisites/). On Linux: `webkit2gtk-4.1`.

```
npm install
make run dev            # desktop app with hot reload; frees port 1420 from a leftover session and retries the
                        # Windows build blocks first (scripts/dev.sh), so it starts every time
npm run tauri dev       # the same without that safety net
npm run dev             # UI only in a normal browser (mock backend: files via picker/drop, export downloads)
npm test                # vitest: layout engine + store
npm run typecheck
cd src-tauri && cargo test   # imaging, export, project io
```

Release: `make installer` (or just `make`; `make install` also runs the installer) -> installers in `src-tauri/target/release/bundle/` (runs `scripts/dist.sh`, which wraps
`npm run tauri build` and retries the Windows build blocks described below; progress detail goes to `build.log`).

### Windows without MSVC (this machine)

Uses the GNU Rust toolchain + mingw from scoop:

```
export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"
```

Windows Application Control may block freshly built build scripts (`os error 4551`); build with `-j1`
and delete the blocked artifact, then retry (automated by the `cargo-app-control-4551` Hermes skill's
`cargo_retry.sh`). `cdylib` is intentionally removed from `crate-type` (mingw `ld` export-ordinal limit).

### End-to-end testing in the real app

```
node dev/make-test-images.mjs <dir>                        # synthetic PNG photos
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333 npm run tauri dev
node dev/cdp-eval.mjs script.js                            # evaluates JS in the app window (Windows / WebView2)
```

In dev builds `window.__tychDev = { store, actions, importPaths, api }` is available for scripts.

### Benchmarks

```
npm run bench:store -- --label baseline    # store / snapping micro-benchmarks
npm run bench:ui -- --label baseline       # the app in Edge/Chrome: frame cost of drag / pan / zoom / hover, open, startup
npm run bench:rust -- baseline             # preview + export pipeline (release build)
npm run bench:compare -- baseline after    # what changed between two labels
```

Results land in `bench-results/<label>/` (git-ignored, machine-specific). What every metric means, the real-window
(`--tauri`) mode and the options: `dev/bench/README.md`.

## Layout

```
src/stationery/ printed-layout plugins: index.ts (registry + field descriptions the inspector renders),
                calendar.ts (pure date + sheet maths). Add a product = one module + one registry entry
src/            TypeScript UI: model.ts (types), arrange.ts (pure layout engine), store.ts (state + undo),
                canvas.ts (Konva editor), main.ts/tray.ts/layers.ts/inspector.ts/toolbar.ts/menu.ts (shell),
                ctxmenu.ts (context menus), help.ts (shortcut sheet), splitter.ts (panel dividers),
                api.ts (Rust IPC) + mock.ts (browser backend), platform.ts (dialogs, drops)
src-tauri/src/  imaging.rs (EXIF-aware probe + cached previews), export.rs (full-res render from originals),
                project.rs (save/load with relative paths), lib.rs (commands)
dev/            canvas harness, test-image generator, CDP driver
dev/bench/      benchmarks: store.bench.ts, run.mjs + page.js (UI over CDP), compare.mjs; scripts/bench-rust.sh
```
