# tych — Collage Builder: Research Results

| File | What it is |
|------|-----------|
| `tech-stack.md` | Stack recommendation, alternatives compared, dependency list, build/distribution plan, sources |
| `frontend-design.md` | UI layout wireframe, interaction model, keyboard map, project data model, rendering pipeline, MVP scope |
| `prototype.html` | Single-file, zero-dependency, offline clickable prototype of the UI (open in any browser) |

## TL;DR

- **Stack:** Tauri 2 (Rust) + TypeScript (+ optional Svelte) + Konva.js, built with Vite.
  Small native bundles for Windows/macOS/Linux, uses the OS WebView, no network needed.
- **Key design decision:** the UI edits downscaled previews; the final export is rendered
  in Rust from the original files. That makes output identical on all OSes and avoids
  WebView canvas-size limits.
- **Runner-up:** pure Rust + egui (no WebView at all) if you want maximum simplicity of
  distribution and accept hand-building the drag/resize/rotate handles.
- **UI:** photos-first. Drop photos → instant uncropped "Auto rows" collage whose shape
  comes from the photos. Then, optionally and in any order: rearrange (drag to swap,
  shuffle), pick a frame shape (Fill = trim / Pad = keep whole), fine-tune crops.
  Output size is chosen only at export (long edge in px, shown in inches @300dpi).
  Grid templates and Freeform are alternatives to Auto rows.
