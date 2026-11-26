# Tech Stack Recommendation — Collage Builder ("tych")

## Requirements (from the brief)

| # | Requirement | Implication |
|---|-------------|-------------|
| R1 | Simple UI, function over form | Plain HTML controls or immediate-mode GUI; no design system needed |
| R2 | Fully local, no network | No CDN assets, no telemetry, no auto-updater, no login. All deps vendored at build time |
| R3 | Windows, macOS, Linux | One codebase, native installers/bundles for each |
| (implied) | Load many large photos, arrange them, export a high-res image | Fast image decode/resize, export not bounded by screen/canvas limits |

## Recommendation

**Tauri 2 (Rust core) + TypeScript + Svelte 5 (or vanilla TS) + Konva.js, built with Vite. Full-resolution export done in Rust with the `image` crate.**

```
┌──────────────── Tauri window (system WebView) ────────────────┐
│  UI: Svelte + plain HTML controls                              │
│  Canvas editor: Konva.js (drag / resize / rotate / z-order)    │
│  Works on downscaled previews (e.g. ≤ 2048 px long edge)       │
└───────────────▲─────────────────────────────┬──────────────────┘
                │ invoke() IPC (in-process,   │ project JSON
                │ no network ports)           ▼
┌───────────────┴──── Rust core (src-tauri) ────────────────────┐
│  open/save dialogs (tauri-plugin-dialog), fs access           │
│  thumbnail/preview generation (image crate, rayon)            │
│  EXIF orientation fix (kamadak-exif)                          │
│  final export: re-composite from ORIGINAL files at target DPI │
│  -> PNG / JPEG / WebP                                          │
└────────────────────────────────────────────────────────────────┘
```

### Why this fits

- **R2 local-only:** Tauri bundles the frontend into the binary and serves it over an internal custom protocol — no localhost server, no network. Konva/Svelte are npm packages compiled into the bundle (no CDN). Leave out the updater plugin and set a strict CSP (`default-src 'self'; img-src 'self' asset: blob: data:`) so the app *cannot* reach the network.
- **R3 portable:** Tauri 2 builds MSI/NSIS (Windows), .app/.dmg (macOS), .deb/.rpm/AppImage (Linux) from one codebase. It uses the OS WebView (WebView2 on Windows — preinstalled on Win 11; WKWebView on macOS; WebKitGTK on Linux), so a minimal app is < 1 MB and a realistic one ~5–15 MB vs ~150 MB for Electron.
- **R1 simple UI:** HTML form controls + one canvas is the least-effort way to get a usable editor. Konva gives drag, snapping, and a ready-made `Transformer` (resize/rotate handles) — the hardest part of a collage editor — out of the box.
- **Export correctness:** WebViews differ (WebKit has tighter canvas size/memory limits than Chromium). Doing the final composite in Rust from original files makes export output identical on all three OSes and independent of screen size. The UI only ever handles previews, which keeps it fast with 50+ photos.
- **Toolchain already present:** `cargo 1.99` and npm are on this machine.

### Known risks & mitigations

| Risk | Mitigation |
|------|-----------|
| Linux WebKitGTK rendering/perf quirks | Keep the canvas simple (2D only, no WebGL filters); test on Ubuntu LTS in CI; export is in Rust anyway |
| Three different WebView engines | Use only baseline web features; avoid File System Access API (Chromium-only) — use Tauri dialog/fs instead |
| Rust learning curve | Rust surface is small: ~5 commands (`open_images`, `make_preview`, `save_project`, `load_project`, `export`) |
| Code signing for macOS/Windows distribution | Not needed for personal use; required only for frictionless public distribution |
| WYSIWYG mismatch between Konva preview and Rust export | Single source of truth = project JSON in *document units*; both renderers read the same transforms. Golden-image test comparing a Konva preview export vs Rust export at small size |

## Alternatives considered

| Option | Bundle size | Portability | UI effort for drag/resize/rotate | Verdict |
|--------|-------------|-------------|----------------------------------|---------|
| **Tauri 2 + web UI + Konva** | ~5–15 MB | Win/Mac/Linux | Low (Konva Transformer) | **Chosen** |
| Electron + web UI + Konva | ~150 MB+ | Excellent, identical Chromium everywhere | Low | Solid fallback if WebView differences become painful. Heavier; Node in the app is unnecessary |
| Wails v3 (Go) + web UI | ~15 MB | Win/Mac/Linux | Low (same frontend) | Equivalent to Tauri; pick it if you prefer Go over Rust. Go not installed here |
| Rust + egui/eframe (no web) | ~5–10 MB single exe | Excellent, no WebView dependency | Medium — must hand-write handles, hit-testing, text | Best "function over form" purist choice; strong runner-up |
| Flutter desktop | ~20–40 MB | Good | Medium | Fine, but Dart + heavier toolchain for no clear gain |
| Python + Qt (PySide6) | ~60–120 MB frozen | Good, but PyInstaller packaging is fiddly per-OS | Medium (QGraphicsView is good) | Viable; packaging is the pain point |
| Single offline HTML file in a browser | ~200 KB | Any browser | Low | Great prototype (see `prototype.html`), but no real file system, canvas size limits on export, "app" feel is weak |

## Concrete dependency list

Frontend (`package.json`):
- `vite`, `typescript`
- `svelte` (optional — vanilla TS is enough for v1)
- `konva` (canvas object model, Transformer, drag/snap)
- `@tauri-apps/api`, `@tauri-apps/plugin-dialog`, `@tauri-apps/plugin-fs`

Rust (`src-tauri/Cargo.toml`):
- `tauri = "2"`, `tauri-plugin-dialog`, `tauri-plugin-fs`
- `image` (decode/encode JPEG/PNG/WebP, resize)
- `fast_image_resize` (optional, much faster high-quality downscale)
- `kamadak-exif` (rotate phone photos correctly)
- `rayon` (parallel preview generation)
- `serde`, `serde_json` (project file)

Release profile (from Tauri's size guide):
```toml
[profile.release]
codegen-units = 1
lto = true
opt-level = "s"
panic = "abort"
strip = true
```

## Build & distribution

- Dev: `npm create tauri-app@latest` → `npm run tauri dev`
- Release: `npm run tauri build` on each OS (or GitHub Actions matrix `windows-latest`, `macos-latest`, `ubuntu-22.04` using `tauri-apps/tauri-action`). Outputs: `.msi`/`-setup.exe`, `.dmg`/`.app`, `.deb`/`.AppImage`.
- Portable (no install) builds: the Windows `.exe` from `target/release` and the Linux AppImage both run without installation.

## Sources

- Tauri overview, sizes, WebView model: https://v2.tauri.app/start/
- Tauri WebView versions per OS: https://v2.tauri.app/reference/webview-versions/
- Tauri size optimisation: https://v2.tauri.app/concept/size/
- Tauri distribution formats: https://v2.tauri.app/distribute/
- Konva (object model, Transformer, framework bindings): https://konvajs.org/docs/index.html
- Fabric.js (alternative canvas lib): https://fabricjs.com/
- Wails v3 (Go alternative, size/memory claims): https://wails.io/
