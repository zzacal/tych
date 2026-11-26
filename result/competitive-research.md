# Competitive research — where tych overlaps similar apps

Three parallel research passes (Nov 2026), each limited to the overlap with tych and backed by help/docs pages
(source list at the end). Claims the researchers could not verify on a fetched page are marked [unverified].

Apps covered
- Infinite canvas / reference boards: PureRef 2.0, tldraw, Excalidraw, Miro frames, FigJam, Milanote, BeeRef
- Design editors: Figma, Canva, Affinity Designer/Publisher 2, Photopea, Adobe Express
- Dedicated collage makers: Google Photos, BeFunky, Fotor, TurboCollage, CollageIt, Shape Collage, Picsart,
  Adobe Express collage, Canva grids, PhotoScape X (help unreachable → mostly unverified)

---

## 1. What the good ones agree on (the conventions users already know)

| Behaviour | Who does it | tych today |
|---|---|---|
| Unbounded canvas; an optional frame/artboard defines export bounds | PureRef, tldraw, Figma, Miro, FigJam, Affinity | v3 in progress (frame optional) |
| "Fit frame to content" + "Frame selection" (Ctrl+Alt+G) | tldraw (double-click frame corner = fit, edge = fit one axis), Figma (Resize to fit Ctrl+Alt+Shift+R), PureRef (Optimize canvas Ctrl+O), Excalidraw (wrap in frame, 0 margin around a single image) | "Frame to content" button only |
| Remove frame keeps contents | tldraw, Excalidraw (unwrap), FigJam (Ctrl+Backspace) | yes |
| Snapping on move **and resize**, zoom-independent threshold (5–8 screen px) | tldraw (8 px; corner snaps both axes, edge snaps perpendicular axis; aspect lock → dominant axis), Figma, Affinity, Photopea | move: yes; resize: v3 in progress |
| **Equal-gap snapping** (repeat an existing gap / centre in a gap) with markers | tldraw gap snapping, Affinity "snap to gaps and sizes" (double arrows), Figma [unverified] | missing |
| Distance labels between items (Alt+hover) | Figma, Affinity dynamic guides | missing |
| Alt = resize from centre | Figma, FigJam, Photopea, PureRef | missing (Alt currently = disable snapping) |
| Shift = 15° rotation steps | Figma, FigJam, Affinity (we snap by default, Shift frees it — inverse) | inverse |
| Shift+H / Shift+V flip; double-click rotate handle resets 0° | Figma, FigJam, tldraw / Affinity | buttons only |
| Alt-drag duplicate; Ctrl+D repeats the last offset/rotation | Figma, Affinity "power duplicate" | Ctrl+D fixed +60 offset |
| Photo-in-frame with fit modes: cover / contain / manual | Figma fill modes, Affinity picture frames (Max Fit / Min Fit / None — auto switches to None when you pan), Canva frames, TurboCollage Fit Inside/Outside | cover only |
| Crop mode: drag inside to pan, slider/wheel zoom, hidden part shown faded, Enter/click-out applies, reset | Figma, Canva, FigJam (aspect presets 1:1/circle/4:3/16:9), Excalidraw (ghost of uncropped image, handles hide while dragging) | pan + wheel zoom, no ghost, no presets |
| Swap two photos by dragging one onto the other | Google Photos, BeFunky, Fotor, TurboCollage, Adobe Express, Figma smart selection (Ctrl-drag swaps) | missing (only Alt-drop from tray = replace) |
| Replace photo keeps frame, crop mode, border, adjustments | Affinity (drop onto frame), Figma (paste to replace Ctrl+Shift+R), Canva, BeFunky | yes (Alt-drop) |
| Spacing / margin / corner-radius **sliders that update the layout live** | BeFunky, Fotor ("Sync Border"), Google Photos (Width/Radius), CollageIt, TurboCollage, Canva grid Spacing | settings applied only when pressing Arrange |
| Drag the gutter between cells to resize neighbours | BeFunky (Shift = only the two neighbours; Ctrl-drag detaches a cell), Figma smart selection (drag gap handle, px tooltip) | missing |
| Normalize sizes of a selection (same height/width/size, from first or average) | PureRef (Ctrl+Alt+Arrows), BeeRef, Affinity "Make same" | missing |
| Select an item that's under others | Figma right-click "Select layer" list, Ctrl-click deep select; Affinity select next/previous; layers-panel hover highlights item | layers panel only |
| Navigation: Shift+1 fit all, Shift+2 fit selection, Shift+0 100%; "focus" toggle that returns to previous view | tldraw, FigJam, Figma, PureRef (Space/double-click focus) | Ctrl+0 fit, Ctrl+1 100% |
| Export scope: frame → else selection → else everything; copy PNG to clipboard | tldraw, PureRef (Export scene / Selected as scene), Figma, FigJam, Excalidraw | frame or everything; no selection export, no clipboard |
| Export size as 2x / 4000w / 3000h / inches @ ppi; estimated size | Figma (1080w), TurboCollage (px/in/mm/cm + ppi, 300 recommended), Affinity (estimated file size) | long edge px only |
| Print + social size presets incl. orientation flip | TurboCollage (wallet … 24x36, A0–A6, Letter/Legal, panorama 2:1–4:1), BeFunky, Fotor, Picsart (1:1, 4:5, 9:16) | ratio presets only |
| Background: colour / transparent / image / tiled image | TurboCollage, Shape Collage, FigJam (solid/transparent) | colour / transparent |
| Lock "position only" vs full lock; locked items pickable from layers | FigJam, Canva, PureRef (lock a big image as background) | full lock only |
| Never degrade originals; display proxies separate from export source | counter-examples: Excalidraw downscales imports to 1440 px, PureRef optional auto-downscale | yes (Rust renders from originals) |
| Large batches: 100–200+ photos (desktop tools) vs 6–10 (web/mobile) | TurboCollage (no limit), CollageIt (200) | perf work in progress |
| Unsaved work always kept in a temp file | PureRef | missing (only close guard) |

---

## 2. What each category does best (in our overlap)

Infinite-canvas boards (PureRef, tldraw)
- The frame is a container you can toggle on and off: wrap a selection, shrink to fit, remove it and the content stays.
- Arranging moves things as little as possible. tldraw packs around the original centre. PureRef sorts by name, order
  or path, and running the same command again reverses the order. One global "alignment padding" applies to every
  arrange command.
- Keyboard-first navigation: a focus toggle, fit to all or to the selection, and "quick zoom" in tldraw (hold to
  see an overview, release to jump there).
- Quick per-item changes without opening a panel. PureRef has flip (Alt+Shift+H/V), grayscale (Alt+G), opacity on a
  modifier-drag, and reset transform (Ctrl+Shift+T).

Design editors (Figma, Affinity)
- Precise snapping that you can bypass with one key: coloured guides, distance labels, gap/size matching, and a
  screen-space tolerance so it behaves the same at any zoom.
- Modifier keys are consistent: Shift toggles aspect lock, Alt scales from the centre, Shift rotates in 15° steps.
  Number fields accept maths such as `+10`, `*2` or `50%`.
- The photo frame and the photo inside it are separate. Each frame has a fit mode, resizing the frame doesn't
  distort the photo, and holding Space during a resize scales the frame and photo together (Affinity).
- Figma's smart selection: a tidied row or grid gets handles to drag the gutters, the items can be reordered by
  dragging, and Ctrl-drag swaps two items.

Collage makers (BeFunky, TurboCollage, Fotor, Google Photos)
- The grid stays editable after it's created. Drag the dividers, drop a photo between cells to insert it, and
  delete a cell to close the gap.
- Spacing, margin and roundness sliders update the layout live.
- Drag a photo onto another to swap them; this is universal.
- Fill/Fit is a global toggle (TurboCollage Inside/Outside).
- Exploring layouts without AI: CollageIt's Random Layout, BeFunky's wizard where you step through generated
  layouts, and TurboCollage's pile with "straighten all" and "spread evenly".
- Print presets with ppi, and transparent backgrounds limited to PNG.

---

## 3. Recommendations for tych (ranked by value to the core collage loop)

P1 — closes the biggest gaps in everyday use
1. **Equal-gap snapping and distance labels** (tldraw, Affinity). While moving or resizing, snap so a gap matches an
   existing gap, or centre the item in a gap, and show markers with px values. Even gutters without a grid.
2. **Drag photo onto photo = swap** (universal). In freeform: holding Ctrl (or Shift) while dragging a photo onto another photo swaps their
   *contents*. Both keep their frames, and each crop re-covers its new frame.
3. **Arranged groups stay editable** (BeFunky, Figma smart selection, Fotor):
   - Arrange remembers the set and its layout.
   - Gap, margin and radius sliders re-run that layout live, with each slider drag counted as one undo step.
   - Dragging a shared gutter resizes the neighbours (Shift drags only the two neighbours).
   - Moving an item by hand detaches it.
4. **Photo fit modes** (Figma, Affinity, TurboCollage). Cover (default), Contain and Manual; Manual switches on
   automatically as soon as you pan or zoom. Add a "Size frame to photo" action. In crop mode, show the hidden part
   of the photo faded, offer aspect presets (1:1, 4:5, 3:2, 4:3, 16:9, circle), and have Enter or a click outside
   apply the crop.
5. **Frame gestures** (tldraw, Figma):
   - Double-click a frame corner handle to fit it to content; double-click an edge handle to fit that axis only.
   - "Frame selection" (Ctrl+Alt+G).
   - A frame made around a single photo gets 0 margin.
6. **Navigation keys**: Shift+1 fits everything, Shift+2 fits the selection, Shift+0 is 100%. Add a "Recenter" hint
   when the content is off-screen.
7. **Export scope and size**:
   - Export Selection (Ctrl+Shift+E).
   - Copy as PNG to the clipboard.
   - The size field accepts `2x`, `4000w`, `3000h`, or inches @ ppi.
   - Show the estimated pixel size before exporting.

P2 — power and polish
8. **Normalize sizes**: give the selection the same height, width or area, taken from the first item or the average
   (PureRef, Affinity "Make same").
9. **Modifier conventions**:
   - Alt = resize from centre (industry standard).
   - Shift+H / Shift+V flip.
   - Double-click the rotate handle resets rotation.
   - Alt-drag duplicates.
   - Ctrl+D repeats the last duplicate offset and rotation.
   - Ctrl+arrows nudge-resize.
10. **Picking items underneath**: right-click opens "Select layer" with a list of everything under the cursor, Alt+click
    cycles through them, and hovering a layers-panel row highlights the item on the canvas.
11. **More arrange options**:
    - A pile/scatter layout with small random rotations, plus "Straighten all" and "Spread evenly" (TurboCollage).
    - A pack that keeps things near where they are (tldraw).
    - Ordering by name or date, where running it again reverses the order (PureRef).
    - "Shuffle / next layout", undoable (CollageIt, BeFunky).
12. **Print presets with units and ppi**: 4x6, 5x7, 8x10, 11x14, 12x12, 16x20, A-sizes, Letter/Legal and panoramas,
    plus an orientation flip button and a 300 ppi default for print (TurboCollage).
13. **More frame backgrounds**: a photo as the background, optionally blurred, and a tiled image (TurboCollage,
    Shape Collage). The blurred-photo option is [unverified] demand.
14. **"Lock position only"** alongside the full lock (FigJam, Canva).
15. **Crash safety**: unsaved work is always mirrored to a temp file and offered for recovery on the next launch
    (PureRef).
16. **Groups** (Ctrl+G): move and transform as one, double-click to enter. Do this only if P1 item 3 doesn't
    already cover the need.

Deliberately not adopting: AI layouts/"smart crop", sticker or graphic marketplaces, shape-mask collages
(Shape Collage), social sharing, cloud/collaboration, and PSD export (maybe later).

---

## 4. Decisions needed (conventions that clash with what tych does now)

| Topic | Industry convention | tych now | Recommendation |
|---|---|---|---|
| Aspect lock key | Shift (Figma, FigJam, Photopea, Affinity) | Ctrl (the user likes it) | Keep Ctrl; also accept Shift |
| Resize from centre | Alt | — (Alt disables snapping) | Alt = from centre; move snapping-bypass to **holding Space while dragging** or a toolbar "Snap" toggle (S key) |
| Rotation snapping | free by default, Shift = 15° steps | 15° by default, Shift = free | Keep ours (better default for collages) unless the user prefers the convention |
| Snap bypass | Ctrl (Figma), Alt (Affinity), Ctrl enables (tldraw) | Alt | See row 2 |

---

## Sources

PureRef handbook: /navigation /features /images /images/organize /canvas /saveload /settings /shortcuts/all-shortcuts (pureref.com/handbook/2.0/)
tldraw: tldraw.dev/sdk-features/{frame-shape, snapping, shape-transforms, image-export, external-content, camera, default-shapes, culling, locked-shapes}; tldraw actions.tsx (GitHub)
Excalidraw: ImageExportDialog.tsx, constants.ts, actionFrame.ts (GitHub), PR #8613 (image cropping), plus.excalidraw.com/blog/excalidraw-in-2024
Miro help 360018261813 (Frames), 360017572754 · FigJam help 4939765379351, 1500004290881, 4407699832855, 1500006206242, 1500004414582, 1500004292221 · Milanote help 359381, 1721940 · github.com/rbreu/beeref
Figma help: 360039956914 (alignment/snapping), 360039956974 (measure), 360040450233 (smart selection), 360040675194 (crop), 360041098433 (image properties), 360040451453 (proportions), 27378154668951 (text resizing), 360040449873 (selection), 360041539473 (frames), 13402894554519 + 360040028114 (export), 4409078832791 (copy/paste), 360041596573 (lock), 360039958934 (rename), 360041065034 (zoom), 360040028034 (images), 4404575206295 (nudge)
Canva help: using-frames, using-grids, resize-and-crop, flip-and-rotate, moving-elements, layer-group-align, add-elements, finding-and-arranging-layers, lock-and-unlock-elements, adding-and-removing-guides, download-or-purchase, transparent-background, download-selection; canva.com/create/photo-grids, /features/design-grid, /create/photo-collages
Affinity help (designer2): snapping, dynamicGuides, transform, rotateShear, duplicate, distribute, select, tools_move, tools_crop, layerClip, artboards_about, artboards_moveResize, export; (publisher2): pictureFrames, placeImagesAutoflow
Photopea learn: free-transform, layer-manipulation, guides-grid-snapping, artboards, opening-saving, smart-objects
Adobe Express: helpx keyboard-shortcuts, crop-and-shape-images, align-elements, rulers, layers; adobe.com/express/create/photo-collage
Google Photos help 12637115 (Android + Desktop) · BeFunky learn: collage-maker, personalize-your-collage-layout, collage-wizard; features/collage-maker; support 360025107732
Fotor: fotor.com/collage, /features/collage · TurboCollage: home, how-to-make-photo-grid-collage, overlapping-photo-collage, howto-make-collage-in-any-custom-size, set-collage-background-color-or-picture, collage-png-jpg-tiff, howto-add-pictures-to-collage, tutorials, quick-start-guide
CollageIt: collageitfree.com, /features.html, pearlmountainsoft.com/collageit · Shape Collage: shapecollage.com, /features, /how-it-works, /help, /help/customization, /help/add-photos
Picsart: picsart.com/collage-maker, blog/how-to-make-a-collage-for-instagram · PhotoScape X: x.photoscape.org, apps.microsoft.com/detail/9nblggh4twwg
