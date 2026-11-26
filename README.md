# tych — local collage builder

Drop photos, get a collage instantly, then arrange it however you want. Fully offline.
Windows / macOS / Linux via Tauri 2.

What you can do:
- Freeform canvas: move, resize, rotate (15° snaps, Shift = free) with snapping guides; marquee + Shift/Ctrl multi-select
- Photos (same photo usable many times), text, rectangles, ellipses
- Per item: border, corner radius, drop shadow, opacity; photos: crop pan/zoom, flip, brightness/contrast/saturation, B&W,
  replace, relink, "make background"
- Layers panel (reorder, hide, lock), align / distribute, duplicate, copy/paste, z-order
- Arrange (one click, undoable): auto rows or grid templates, for all photos or the selection
- Canvas shape presets or custom ratio, background colour, fit canvas to content
- Export PNG / JPEG / WebP at any size, rendered from the original files (Rust); save/open projects; undo/redo everything

Design & research: `result/` (tech stack, UI design, original prototype). Module contracts: `CONTRACT.md`.

## Develop

Prerequisites: Node 20+, Rust stable, and the Tauri system deps for your OS
(https://v2.tauri.app/start/prerequisites/). On Linux: `webkit2gtk-4.1`.

```
npm install
npm run tauri dev       # desktop app with hot reload
npm run dev             # UI only in a normal browser (mock backend: files via picker/drop, export downloads)
npm test                # vitest: layout engine + store
npm run typecheck
cd src-tauri && cargo test   # imaging, export, project io
```

Release: `npm run tauri build` -> installers in `src-tauri/target/release/bundle/`.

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

## Layout

```
src/            TypeScript UI: model.ts (types), layout.ts (pure layout engine), store.ts (state + undo),
                canvas.ts (Konva editor), main.ts/tray.ts/inspector.ts/toolbar.ts (shell),
                api.ts (Rust IPC) + mock.ts (browser backend), platform.ts (dialogs, drops)
src-tauri/src/  imaging.rs (EXIF-aware probe + cached previews), export.rs (full-res render from originals),
                project.rs (save/load with relative paths), lib.rs (commands)
dev/            canvas harness, test-image generator, CDP driver
```
