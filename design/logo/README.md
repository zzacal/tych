# tych logo

A triptych: three panels with equal gutters, the app's own "big-left" layout. It nods to the name (diptych,
triptych). Flat, three colours, no gradients or glyphs, so it stays readable at 16 px.

| Colour | Hex | Use |
|---|---|---|
| Ink | `#1d1d1f` | tile |
| Paper | `#f4f1ea` | panels |
| Accent | `#2b7cff` | one panel (same accent as the UI selection colour) |

Files
- `tych.svg`: master artwork (1024 grid: tile radius 224, padding 176, gutter 64, panel radius 36). Used for 48 px and up.
- `tych-small.svg`: small-size version for 16–32 px, with larger panels (padding 128) and wider gutters (96) so
  the gutters don't vanish when downscaled.
- `tych-1024.png`, `tych-small-{16,24,32}.png`: rasters.
- `a-triptych.svg`, `b-freeform.svg`, `c-gutter-t.svg`, `preview.html`: the three explored options (A chosen).

Regenerating app icons
```
npx tauri icon design/logo/tych-1024.png        # all platform sizes (png/icns/ico/Square*Logo)
# then rebuild icon.ico so its 16/24/32 frames use tych-small-*.png (see git history: Pillow script)
```
`public/favicon.png` (32 px small variant) is the tab icon in browser/dev mode.
