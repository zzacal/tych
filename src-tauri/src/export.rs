//! Full-resolution collage rendering (v2 layer model). `render` is pure (no Tauri) and unit-testable.
//!
//! Layers are composited bottom→top over the background (a colour, or fully transparent for "transparent"/""/"none"):
//! - `photo`: rendered from the original file (EXIF orientation, flip, crop, adjust, rounded corners, inner border,
//!   opacity, shadow, rotation about the frame centre).
//! - `raster`: a PNG pre-rendered by the frontend (text/shapes), alpha-composited axis-aligned.
//!
//! Output formats: PNG, JPEG (quality honoured). PNG keeps alpha when the result has any transparency; JPEG
//! flattens it onto white. When the request carries a `ppi`, the resolution is tagged in the file (JFIF
//! density for JPEG, a `pHYs` chunk for PNG) so print software does not assume 72 dpi.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use image::buffer::ConvertBuffer;
use image::{DynamicImage, RgbImage, Rgba, RgbaImage, imageops::FilterType};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::imaging::open_oriented;

// ---------------------------------------------------------------------------------------------------------------
// Request / response types (mirror src/api.ts + src/model.ts)
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CropSpec {
    pub zoom: f64,
    pub offset_x: f64,
    pub offset_y: f64,
}

impl Default for CropSpec {
    fn default() -> Self {
        CropSpec {
            zoom: 1.0,
            offset_x: 0.5,
            offset_y: 0.5,
        }
    }
}

/// Unrotated rect in document units; rotation = degrees CLOCKWISE about the rect centre.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrameRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub rotation: f64,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Adjust {
    pub brightness: f64,
    pub contrast: f64,
    pub saturation: f64,
    pub grayscale: bool,
    pub flip_x: bool,
    pub flip_y: bool,
}

impl Adjust {
    /// True when the colour maths is a no-op (flips are geometric and handled separately).
    pub fn colour_neutral(&self) -> bool {
        self.brightness == 0.0 && self.contrast == 0.0 && self.saturation == 0.0 && !self.grayscale
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Shadow {
    pub enabled: bool,
    pub color: String,
    pub opacity: f64,
    pub blur: f64,
    pub offset_x: f64,
    pub offset_y: f64,
}

impl Default for Shadow {
    fn default() -> Self {
        Shadow {
            enabled: false,
            color: "#000000".into(),
            opacity: 0.35,
            blur: 30.0,
            offset_x: 0.0,
            offset_y: 12.0,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Style {
    pub opacity: f64,
    pub border_width: f64,
    pub border_color: String,
    pub radius: f64,
    pub shadow: Shadow,
}

impl Default for Style {
    fn default() -> Self {
        Style {
            opacity: 1.0,
            border_width: 0.0,
            border_color: "#ffffff".into(),
            radius: 0.0,
            shadow: Shadow::default(),
        }
    }
}

/// How a photo fills its frame (`PhotoFit` in src/model.ts).
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PhotoFit {
    /// Scale to cover the frame (crop the overflow).
    #[default]
    Cover,
    /// Scale to fit inside the frame (letterbox; the frame area outside the photo stays transparent).
    Contain,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportPhoto {
    pub frame: FrameRect,
    pub path: String,
    #[serde(default)]
    pub crop: CropSpec,
    #[serde(default)]
    pub fit: PhotoFit,
    #[serde(default)]
    pub adjust: Adjust,
    #[serde(default)]
    pub style: Style,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportRaster {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub png_base64: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportLayer {
    Photo(ExportPhoto),
    Raster(ExportRaster),
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Png,
    #[serde(alias = "jpg")]
    Jpeg,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub doc_width: f64,
    pub doc_height: f64,
    pub background: String,
    pub long_edge: u32,
    pub format: ExportFormat,
    pub quality: u8,
    /// Resolution tag written into the file (JPEG JFIF density, PNG `pHYs`). `None` = no density tag,
    /// which print software reads as 72 dpi. Does not affect the pixel size (that is `long_edge`).
    #[serde(default)]
    pub ppi: Option<f64>,
    pub out_path: String,
    pub layers: Vec<ExportLayer>,
    /// Put the rendered image on the system clipboard (also writes `out_path` when it is non-empty).
    #[serde(default)]
    pub to_clipboard: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ExportResult {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[cfg_attr(test, allow(dead_code))] // only used by the (non-test) Tauri command wrapper
pub struct Progress {
    pub done: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

// ---------------------------------------------------------------------------------------------------------------
// Shared maths (same as src/model.ts)
// ---------------------------------------------------------------------------------------------------------------

/// Same maths as `photoPlacement()` in src/model.ts (fit = cover): rect of the WHOLE image.
#[cfg_attr(not(test), allow(dead_code))]
pub fn photo_placement(cell: Rect, img_w: f64, img_h: f64, crop: CropSpec) -> Rect {
    photo_placement_fit(cell, img_w, img_h, crop, PhotoFit::Cover)
}

/// `photoPlacement(frame, w, h, crop, fit)`: cover = max scale, contain = min scale; the same offset formula
/// positions the letterbox (offset 0.5 = centred).
pub fn photo_placement_fit(
    cell: Rect,
    img_w: f64,
    img_h: f64,
    crop: CropSpec,
    fit: PhotoFit,
) -> Rect {
    let (sx, sy) = (cell.w / img_w, cell.h / img_h);
    let base = match fit {
        PhotoFit::Cover => sx.max(sy),
        PhotoFit::Contain => sx.min(sy),
    };
    let s = base * crop.zoom.max(1.0);
    let (w, h) = (img_w * s, img_h * s);
    Rect {
        x: cell.x - (w - cell.w) * crop.offset_x,
        y: cell.y - (h - cell.h) * crop.offset_y,
        w,
        h,
    }
}

/// Same maths as `applyAdjustPixel()` in src/model.ts. Channels 0..1.
pub fn apply_adjust_pixel(r: f64, g: f64, b: f64, a: &Adjust) -> [f64; 3] {
    let (mut r, mut g, mut b) = (r + a.brightness, g + a.brightness, b + a.brightness);
    let k = 1.0 + a.contrast;
    r = (r - 0.5) * k + 0.5;
    g = (g - 0.5) * k + 0.5;
    b = (b - 0.5) * k + 0.5;
    let mut l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let s = 1.0 + a.saturation;
    r = l + (r - l) * s;
    g = l + (g - l) * s;
    b = l + (b - l) * s;
    if a.grayscale {
        l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = l;
        g = l;
        b = l;
    }
    let c = |v: f64| v.clamp(0.0, 1.0);
    [c(r), c(g), c(b)]
}

/// Output pixel size: k = longEdge / max(docW, docH); W = round(docW*k), H = round(docH*k).
pub fn output_size(doc_w: f64, doc_h: f64, long_edge: u32) -> Result<(u32, u32, f64), String> {
    if !(doc_w > 0.0 && doc_h > 0.0) || !doc_w.is_finite() || !doc_h.is_finite() {
        return Err(format!("Invalid document size {doc_w}×{doc_h}"));
    }
    if long_edge == 0 {
        return Err("Output long edge must be > 0".into());
    }
    let k = long_edge as f64 / doc_w.max(doc_h);
    let w = ((doc_w * k).round() as u32).max(1);
    let h = ((doc_h * k).round() as u32).max(1);
    Ok((w, h, k))
}

/// Parse "#rrggbb" (also "#rgb", "#rrggbbaa"; alpha ignored).
pub fn parse_color(s: &str) -> Result<[u8; 3], String> {
    let hex = s.trim().trim_start_matches('#');
    let bad = || format!("Invalid colour \"{s}\" (expected #rrggbb)");
    let v = |i: usize, n: usize| u8::from_str_radix(&hex[i..i + n], 16).map_err(|_| bad());
    if !hex.is_ascii() {
        return Err(bad());
    }
    match hex.len() {
        6 | 8 => Ok([v(0, 2)?, v(2, 2)?, v(4, 2)?]),
        3 => Ok([v(0, 1)? * 17, v(1, 1)? * 17, v(2, 1)? * 17]),
        _ => Err(bad()),
    }
}

/// Export background: `None` = transparent ("transparent", "none" or empty), else an opaque colour.
pub fn parse_background(s: &str) -> Result<Option<[u8; 3]>, String> {
    let t = s.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("transparent") || t.eq_ignore_ascii_case("none") {
        return Ok(None);
    }
    parse_color(t).map(Some)
}

/// Signed distance from (px,py) to a rounded rect [0,w]×[0,h] with corner radius r (negative inside).
#[inline]
fn rrect_sdf(px: f64, py: f64, w: f64, h: f64, r: f64) -> f64 {
    let (hx, hy) = (w * 0.5, h * 0.5);
    let r = r.min(hx).min(hy).max(0.0);
    let qx = (px - hx).abs() - (hx - r);
    let qy = (py - hy).abs() - (hy - r);
    let (ox, oy) = (qx.max(0.0), qy.max(0.0));
    (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - r
}

/// Anti-aliased coverage of a pixel whose centre has signed distance `d`.
#[inline]
fn cov(d: f64) -> f64 {
    (0.5 - d).clamp(0.0, 1.0)
}

#[inline]
fn to_u8(v: f64) -> u8 {
    v.round().clamp(0.0, 255.0) as u8
}

fn finite_or(v: f64, d: f64) -> f64 {
    if v.is_finite() { v } else { d }
}

// ---------------------------------------------------------------------------------------------------------------
// Photo content
// ---------------------------------------------------------------------------------------------------------------

/// Photo pixels for frame `c` (target px coords), clipped to frame ∩ photo ∩ [0,bound_w)×[0,bound_h), snapped to
/// whole pixels. Returns (dest_x, dest_y, tile). Flips mirror the (EXIF-oriented) source before cropping; only
/// the cropped region is actually mirrored.
fn render_photo_content(
    img: &DynamicImage,
    c: Rect,
    crop: CropSpec,
    fit: PhotoFit,
    flip_x: bool,
    flip_y: bool,
    bound_w: u32,
    bound_h: u32,
) -> Option<(u32, u32, RgbaImage)> {
    let (iwu, ihu) = (img.width(), img.height());
    let (iw, ih) = (iwu as f64, ihu as f64);
    if iwu == 0 || ihu == 0 || !(c.w > 0.0 && c.h > 0.0) {
        return None;
    }
    let p = photo_placement_fit(c, iw, ih, crop, fit);
    // Destination: frame ∩ photo ∩ bounds, snapped to whole pixels.
    let dx0 = c.x.max(p.x).round().max(0.0) as i64;
    let dy0 = c.y.max(p.y).round().max(0.0) as i64;
    let dx1 = ((c.x + c.w).min(p.x + p.w).round() as i64).min(bound_w as i64);
    let dy1 = ((c.y + c.h).min(p.y + p.h).round() as i64).min(bound_h as i64);
    if dx1 <= dx0 || dy1 <= dy0 {
        return None;
    }
    let (dw, dh) = ((dx1 - dx0) as u32, (dy1 - dy0) as u32);
    let scale = p.w / iw; // output px per source px
    // Source region needed (float, in flipped-image coords), then whole-pixel bounds.
    let sx0 = (dx0 as f64 - p.x) / scale;
    let sy0 = (dy0 as f64 - p.y) / scale;
    let sx1 = (dx1 as f64 - p.x) / scale;
    let sy1 = (dy1 as f64 - p.y) / scale;
    let fx0 = sx0.floor().clamp(0.0, iw - 1.0) as u32;
    let fy0 = sy0.floor().clamp(0.0, ih - 1.0) as u32;
    let fx1 = (sx1.ceil().clamp(fx0 as f64 + 1.0, iw)) as u32;
    let fy1 = (sy1.ceil().clamp(fy0 as f64 + 1.0, ih)) as u32;
    // The flipped image's region [f0,f1) is the source's mirrored region: crop that, then mirror the crop.
    let cx0 = if flip_x { iwu - fx1 } else { fx0 };
    let cy0 = if flip_y { ihu - fy1 } else { fy0 };
    let mut region = img.crop_imm(cx0, cy0, fx1 - fx0, fy1 - fy0).to_rgba8();
    if flip_x {
        image::imageops::flip_horizontal_in_place(&mut region);
    }
    if flip_y {
        image::imageops::flip_vertical_in_place(&mut region);
    }
    let ox = ((sx0 - fx0 as f64) * scale).round().max(0.0) as u32;
    let oy = ((sy0 - fy0 as f64) * scale).round().max(0.0) as u32;
    let tw = (((fx1 - fx0) as f64 * scale).round() as u32)
        .max(ox + dw)
        .max(1);
    let th = (((fy1 - fy0) as f64 * scale).round() as u32)
        .max(oy + dh)
        .max(1);
    let resized = if (tw, th) == region.dimensions() {
        region
    } else {
        image::imageops::resize(&region, tw, th, FilterType::Lanczos3)
    };
    let tile = if (ox, oy, dw, dh) == (0, 0, tw, th) {
        resized
    } else {
        image::imageops::crop_imm(&resized, ox, oy, dw, dh).to_image()
    };
    Some((dx0 as u32, dy0 as u32, tile))
}

/// Per-item effects applied to a tile in place. Geometry is in output px, local to the frame's top-left.
struct Effects {
    adjust: Option<Adjust>,
    radius: f64,
    border: f64,
    border_rgb: [f64; 3],
    opacity: f64,
    fw: f64,
    fh: f64,
}

impl Effects {
    fn any(&self) -> bool {
        self.adjust.is_some() || self.radius > 0.0 || self.border > 0.0 || self.opacity < 1.0
    }
}

/// `ox, oy`: frame-local coords of the tile's pixel (0,0) top-left corner.
fn apply_effects(tile: &mut RgbaImage, ox: f64, oy: f64, e: &Effects) {
    if !e.any() {
        return;
    }
    let w = tile.width() as usize;
    if w == 0 {
        return;
    }
    let mask = e.radius > 0.0 || e.border > 0.0;
    let buf: &mut [u8] = tile;
    buf.par_chunks_mut(w * 4).enumerate().for_each(|(j, row)| {
        let py = oy + j as f64 + 0.5;
        for (i, px) in row.chunks_exact_mut(4).enumerate() {
            let (mut r, mut g, mut b) = (px[0] as f64, px[1] as f64, px[2] as f64);
            let mut a = px[3] as f64 / 255.0;
            if let Some(adj) = &e.adjust {
                let [nr, ng, nb] = apply_adjust_pixel(r / 255.0, g / 255.0, b / 255.0, adj);
                r = nr * 255.0;
                g = ng * 255.0;
                b = nb * 255.0;
            }
            if mask {
                let d = rrect_sdf(ox + i as f64 + 0.5, py, e.fw, e.fh, e.radius);
                if e.border > 0.0 {
                    // `inside` = coverage of the inner (photo) area; the rest of the frame is border.
                    // Blend in premultiplied space: identical to a plain lerp for opaque photo pixels, and correct
                    // over transparent ones (contain letterbox), where the border must keep its own colour.
                    let inside = cov(d + e.border);
                    let [br, bg, bb] = e.border_rgb;
                    let (wb, wp) = (1.0 - inside, a * inside);
                    let na = wb + wp;
                    if na > 0.0 {
                        r = (br * wb + r * wp) / na;
                        g = (bg * wb + g * wp) / na;
                        b = (bb * wb + b * wp) / na;
                    }
                    a = na;
                }
                if e.radius > 0.0 {
                    a *= cov(d);
                }
            }
            a *= e.opacity;
            px[0] = to_u8(r);
            px[1] = to_u8(g);
            px[2] = to_u8(b);
            px[3] = to_u8(a * 255.0);
        }
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Shadow
// ---------------------------------------------------------------------------------------------------------------

/// Alpha-only buffer (0..1, already × opacity) positioned in frame-local output px.
struct ShadowBuf {
    a: Vec<f32>,
    w: u32,
    h: u32,
    ox: f64,
    oy: f64,
    rgb: [f32; 3],
}

/// Box radii for an n-pass box blur approximating a gaussian of `sigma` (Kutskir / W3C filter-effects).
fn box_radii(sigma: f64, n: usize) -> Vec<usize> {
    let nf = n as f64;
    let w_ideal = (12.0 * sigma * sigma / nf + 1.0).sqrt();
    let mut wl = w_ideal.floor() as i64;
    if wl % 2 == 0 {
        wl -= 1;
    }
    let wl = wl.max(1);
    let wu = wl + 2;
    let wlf = wl as f64;
    let m = ((12.0 * sigma * sigma - nf * wlf * wlf - 4.0 * nf * wlf - 3.0 * nf)
        / (-4.0 * wlf - 4.0))
        .round() as i64;
    (0..n as i64)
        .map(|i| (((if i < m { wl } else { wu }) - 1) / 2) as usize)
        .collect()
}

/// Box-blur every row of `buf` (width `w`) with each radius in turn; zero outside.
fn blur_rows(buf: &mut [f32], w: usize, radii: &[usize]) {
    buf.par_chunks_mut(w).for_each_init(
        || vec![0f32; w],
        |tmp, row| {
            for &r in radii {
                if r == 0 {
                    continue;
                }
                tmp.copy_from_slice(row);
                let n = row.len();
                let inv = 1.0 / (2 * r + 1) as f64;
                let mut acc: f64 = tmp[..(r + 1).min(n)].iter().map(|&v| v as f64).sum();
                for i in 0..n {
                    row[i] = (acc * inv) as f32;
                    if i + r + 1 < n {
                        acc += tmp[i + r + 1] as f64;
                    }
                    if i >= r {
                        acc -= tmp[i - r] as f64;
                    }
                }
            }
        },
    );
}

fn transpose(src: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut dst = vec![0f32; w * h];
    dst.par_chunks_mut(h).enumerate().for_each(|(x, col)| {
        for (y, v) in col.iter_mut().enumerate() {
            *v = src[y * w + x];
        }
    });
    dst
}

/// 3-pass box blur ≈ gaussian(sigma), separable (rows, transpose, rows, transpose back).
fn gaussian_blur(buf: &mut Vec<f32>, w: usize, h: usize, sigma: f64) {
    if sigma < 0.3 || w == 0 || h == 0 {
        return;
    }
    let radii = box_radii(sigma, 3);
    blur_rows(buf, w, &radii);
    let mut t = transpose(buf, w, h);
    blur_rows(&mut t, h, &radii);
    *buf = transpose(&t, h, w);
}

fn build_shadow(fw: f64, fh: f64, radius: f64, sigma: f64, alpha: f64, rgb: [u8; 3]) -> ShadowBuf {
    let pad = if sigma >= 0.3 {
        (3.0 * sigma).ceil() as i64 + 2
    } else {
        1
    };
    let w = (fw.ceil() as i64 + 2 * pad).max(1) as usize;
    let h = (fh.ceil() as i64 + 2 * pad).max(1) as usize;
    let (ox, oy) = (-pad as f64, -pad as f64);
    let mut a = vec![0f32; w * h];
    a.par_chunks_mut(w).enumerate().for_each(|(j, row)| {
        let py = oy + j as f64 + 0.5;
        for (i, v) in row.iter_mut().enumerate() {
            *v = (cov(rrect_sdf(ox + i as f64 + 0.5, py, fw, fh, radius)) * alpha) as f32;
        }
    });
    gaussian_blur(&mut a, w, h, sigma);
    ShadowBuf {
        a,
        w: w as u32,
        h: h as u32,
        ox,
        oy,
        rgb: [rgb[0] as f32, rgb[1] as f32, rgb[2] as f32],
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Compositing
// ---------------------------------------------------------------------------------------------------------------

/// Source of premultiplied texels (0..255 scale). `x`,`y` are always in bounds.
trait Texels: Sync {
    fn size(&self) -> (u32, u32);
    fn texel(&self, x: u32, y: u32) -> [f32; 4];
}

impl Texels for RgbaImage {
    fn size(&self) -> (u32, u32) {
        self.dimensions()
    }
    #[inline]
    fn texel(&self, x: u32, y: u32) -> [f32; 4] {
        let p = self.get_pixel(x, y).0;
        let a = p[3] as f32;
        let m = a / 255.0;
        [p[0] as f32 * m, p[1] as f32 * m, p[2] as f32 * m, a]
    }
}

impl Texels for ShadowBuf {
    fn size(&self) -> (u32, u32) {
        (self.w, self.h)
    }
    #[inline]
    fn texel(&self, x: u32, y: u32) -> [f32; 4] {
        let a = self.a[y as usize * self.w as usize + x as usize];
        [self.rgb[0] * a, self.rgb[1] * a, self.rgb[2] * a, a * 255.0]
    }
}

/// Where a frame-local layer lands on the canvas: rotate by θ about the frame centre, then translate.
#[derive(Debug, Clone, Copy)]
struct Placement {
    /// frame centre in canvas px
    cc: (f64, f64),
    /// frame centre in local px (w/2, h/2)
    cl: (f64, f64),
    cos: f64,
    sin: f64,
    /// screen-space translation (shadow offset, not rotated), canvas px
    t: (f64, f64),
}

impl Placement {
    fn forward(&self, lx: f64, ly: f64) -> (f64, f64) {
        let (dx, dy) = (lx - self.cl.0, ly - self.cl.1);
        (
            self.cc.0 + self.t.0 + dx * self.cos - dy * self.sin,
            self.cc.1 + self.t.1 + dx * self.sin + dy * self.cos,
        )
    }
}

/// Composite `src` (whose pixel (0,0) top-left sits at local (ox,oy)) onto the PREMULTIPLIED canvas with bilinear
/// inverse mapping and premultiplied alpha, clipped to the canvas. Only the rotated bbox is visited.
fn composite<S: Texels>(canvas: &mut RgbaImage, src: &S, ox: f64, oy: f64, pl: &Placement) {
    let (sw, sh) = src.size();
    if sw == 0 || sh == 0 {
        return;
    }
    let (cw, ch) = canvas.dimensions();
    let corners = [
        pl.forward(ox, oy),
        pl.forward(ox + sw as f64, oy),
        pl.forward(ox, oy + sh as f64),
        pl.forward(ox + sw as f64, oy + sh as f64),
    ];
    let minx = corners.iter().map(|c| c.0).fold(f64::INFINITY, f64::min);
    let maxx = corners
        .iter()
        .map(|c| c.0)
        .fold(f64::NEG_INFINITY, f64::max);
    let miny = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
    let maxy = corners
        .iter()
        .map(|c| c.1)
        .fold(f64::NEG_INFINITY, f64::max);
    if !(minx.is_finite() && maxx.is_finite() && miny.is_finite() && maxy.is_finite()) {
        return;
    }
    let x0 = minx.floor().max(0.0) as i64;
    let x1 = (maxx.ceil() as i64).min(cw as i64);
    let y0 = miny.floor().max(0.0) as i64;
    let y1 = (maxy.ceil() as i64).min(ch as i64);
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let (x0, x1, y0, y1) = (x0 as usize, x1 as usize, y0 as usize, y1 as usize);
    let stride = cw as usize * 4;
    let (swf, shf) = (sw as f64, sh as f64);
    let (swi, shi) = (sw as i64, sh as i64);
    let buf: &mut [u8] = canvas;
    buf[y0 * stride..y1 * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(jj, row)| {
            let dy = (y0 + jj) as f64 + 0.5 - pl.cc.1 - pl.t.1;
            for x in x0..x1 {
                let dx = x as f64 + 0.5 - pl.cc.0 - pl.t.0;
                // inverse rotation into local space, then into texel space (texel centres at i + 0.5)
                let u = pl.cl.0 + dx * pl.cos + dy * pl.sin - ox - 0.5;
                let v = pl.cl.1 - dx * pl.sin + dy * pl.cos - oy - 0.5;
                if u <= -1.0 || v <= -1.0 || u >= swf || v >= shf {
                    continue;
                }
                let (fu, fv) = (u.floor(), v.floor());
                let (tx, ty) = ((u - fu) as f32, (v - fv) as f32);
                let (iu, iv) = (fu as i64, fv as i64);
                let mut acc = [0f32; 4];
                for (yy, wy) in [(iv, 1.0 - ty), (iv + 1, ty)] {
                    if yy < 0 || yy >= shi || wy == 0.0 {
                        continue;
                    }
                    for (xx, wx) in [(iu, 1.0 - tx), (iu + 1, tx)] {
                        if xx < 0 || xx >= swi || wx == 0.0 {
                            continue;
                        }
                        let t = src.texel(xx as u32, yy as u32);
                        let wgt = wx * wy;
                        for k in 0..4 {
                            acc[k] += t[k] * wgt;
                        }
                    }
                }
                if acc[3] <= 0.0 {
                    continue;
                }
                let inv = 1.0 - (acc[3] / 255.0).min(1.0);
                let d = &mut row[x * 4..x * 4 + 4];
                for k in 0..4 {
                    d[k] = (acc[k] + d[k] as f32 * inv).round().clamp(0.0, 255.0) as u8;
                }
            }
        });
}

/// Straight-alpha tile blitted at an integer position onto the premultiplied canvas (clipped). Opaque pixels are
/// copied exactly.
fn blit(canvas: &mut RgbaImage, tile: &RgbaImage, x: i64, y: i64) {
    let (cw, ch) = (canvas.width() as i64, canvas.height() as i64);
    let (tw, th) = (tile.width() as i64, tile.height() as i64);
    let (x0, y0) = (x.max(0), y.max(0));
    let (x1, y1) = ((x + tw).min(cw), (y + th).min(ch));
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let stride = cw as usize * 4;
    let tstride = tw as usize * 4;
    let traw: &[u8] = tile;
    let buf: &mut [u8] = canvas;
    buf[y0 as usize * stride..y1 as usize * stride]
        .par_chunks_mut(stride)
        .enumerate()
        .for_each(|(jj, row)| {
            let ty = (y0 + jj as i64 - y) as usize;
            let trow = &traw[ty * tstride..(ty + 1) * tstride];
            for cx in x0..x1 {
                let tx = (cx - x) as usize;
                let s = &trow[tx * 4..tx * 4 + 4];
                let a = s[3] as u32;
                let d = &mut row[cx as usize * 4..cx as usize * 4 + 4];
                match a {
                    0 => {}
                    255 => {
                        d[..3].copy_from_slice(&s[..3]);
                        d[3] = 255;
                    }
                    _ => {
                        for k in 0..3 {
                            d[k] = ((s[k] as u32 * a + d[k] as u32 * (255 - a) + 127) / 255) as u8;
                        }
                        d[3] = ((a * 255 + d[3] as u32 * (255 - a) + 127) / 255) as u8;
                    }
                }
            }
        });
}

// ---------------------------------------------------------------------------------------------------------------
// Layer preparation
// ---------------------------------------------------------------------------------------------------------------

enum PhotoTile {
    /// rotation 0: tile already in canvas px at an integer position (identical to the v1 axis-aligned path)
    Blit { x: i64, y: i64, img: RgbaImage },
    /// rotated: tile in frame-local px with pixel (0,0) at (ox, oy)
    Rotated {
        img: RgbaImage,
        ox: f64,
        oy: f64,
        pl: Placement,
    },
}

enum Prepared {
    Empty,
    Photo {
        shadow: Option<(ShadowBuf, Placement)>,
        tile: Option<PhotoTile>,
    },
    Raster {
        x: i64,
        y: i64,
        img: RgbaImage,
    },
}

fn prepare_photo(
    img: &DynamicImage,
    p: &ExportPhoto,
    k: f64,
    out_w: u32,
    out_h: u32,
) -> Result<Prepared, String> {
    let f = &p.frame;
    let c = Rect {
        x: f.x * k,
        y: f.y * k,
        w: f.w * k,
        h: f.h * k,
    };
    if ![c.x, c.y, c.w, c.h].iter().all(|v| v.is_finite()) || !(c.w > 0.0 && c.h > 0.0) {
        return Ok(Prepared::Empty);
    }
    let crop = CropSpec {
        zoom: finite_or(p.crop.zoom, 1.0),
        offset_x: finite_or(p.crop.offset_x, 0.5).clamp(0.0, 1.0),
        offset_y: finite_or(p.crop.offset_y, 0.5).clamp(0.0, 1.0),
    };
    let s = &p.style;
    let opacity = finite_or(s.opacity, 1.0).clamp(0.0, 1.0);
    if opacity <= 0.0 {
        return Ok(Prepared::Empty);
    }
    let theta = finite_or(f.rotation, 0.0).rem_euclid(360.0);
    let rotated = theta > 1e-9 && theta < 360.0 - 1e-9;
    let rad = theta.to_radians();
    let pl = Placement {
        cc: (c.x + c.w * 0.5, c.y + c.h * 0.5),
        cl: (c.w * 0.5, c.h * 0.5),
        cos: if rotated { rad.cos() } else { 1.0 },
        sin: if rotated { rad.sin() } else { 0.0 },
        t: (0.0, 0.0),
    };
    let radius = (finite_or(s.radius, 0.0) * k).max(0.0);
    let border = (finite_or(s.border_width, 0.0) * k).max(0.0);
    let border_rgb = if border > 0.0 {
        let [r, g, b] = parse_color(&s.border_color)?;
        [r as f64, g as f64, b as f64]
    } else {
        [0.0; 3]
    };
    let eff = Effects {
        adjust: (!p.adjust.colour_neutral()).then_some(p.adjust),
        radius,
        border,
        border_rgb,
        opacity,
        fw: c.w,
        fh: c.h,
    };

    let sh = &s.shadow;
    let shadow_alpha = (finite_or(sh.opacity, 0.0) * opacity).clamp(0.0, 1.0);
    let shadow = if sh.enabled && shadow_alpha > 0.0 {
        let rgb = parse_color(&sh.color)?;
        let sigma = finite_or(sh.blur, 0.0).max(0.0) / 2.0 * k;
        let buf = build_shadow(c.w, c.h, radius, sigma, shadow_alpha, rgb);
        let spl = Placement {
            t: (
                finite_or(sh.offset_x, 0.0) * k,
                finite_or(sh.offset_y, 0.0) * k,
            ),
            ..pl
        };
        Some((buf, spl))
    } else {
        None
    };

    let (fx, fy) = (p.adjust.flip_x, p.adjust.flip_y);
    // Contain + border: the photo does not cover the frame, so the tile must span the whole frame for the border
    // ring to be drawn around the (transparent) letterbox bars.
    let full_frame = p.fit == PhotoFit::Contain && border > 0.0;
    let tile = if !rotated {
        let content = render_photo_content(img, c, crop, p.fit, fx, fy, out_w, out_h);
        let content = if full_frame {
            let x0 = c.x.round().max(0.0) as i64;
            let y0 = c.y.round().max(0.0) as i64;
            let x1 = ((c.x + c.w).round() as i64).min(out_w as i64);
            let y1 = ((c.y + c.h).round() as i64).min(out_h as i64);
            frame_sized(content, x0, y0, x1, y1)
        } else {
            content
        };
        content.map(|(dx, dy, mut t)| {
            apply_effects(&mut t, dx as f64 - c.x, dy as f64 - c.y, &eff);
            PhotoTile::Blit {
                x: dx as i64,
                y: dy as i64,
                img: t,
            }
        })
    } else {
        // Render only the frame-sized tile; rotation happens while compositing.
        let local = Rect {
            x: 0.0,
            y: 0.0,
            w: c.w,
            h: c.h,
        };
        let (tw, th) = (c.w.ceil() as u32, c.h.ceil() as u32);
        let content = render_photo_content(img, local, crop, p.fit, fx, fy, tw, th);
        let content = if full_frame {
            frame_sized(content, 0, 0, tw as i64, th as i64)
        } else {
            content
        };
        content.map(|(dx, dy, mut t)| {
            apply_effects(&mut t, dx as f64, dy as f64, &eff);
            PhotoTile::Rotated {
                img: t,
                ox: dx as f64,
                oy: dy as f64,
                pl,
            }
        })
    };
    Ok(Prepared::Photo { shadow, tile })
}

/// Transparent tile spanning [x0,x1)×[y0,y1) with the photo content (if any) copied in at its position.
fn frame_sized(
    content: Option<(u32, u32, RgbaImage)>,
    x0: i64,
    y0: i64,
    x1: i64,
    y1: i64,
) -> Option<(u32, u32, RgbaImage)> {
    if x1 <= x0 || y1 <= y0 || x0 < 0 || y0 < 0 {
        return content;
    }
    let mut out = RgbaImage::new((x1 - x0) as u32, (y1 - y0) as u32);
    if let Some((dx, dy, t)) = content {
        image::imageops::replace(&mut out, &t, dx as i64 - x0, dy as i64 - y0);
    }
    Some((x0 as u32, y0 as u32, out))
}

/// Resize straight-alpha RGBA via premultiplied alpha (avoids dark fringes around transparent pixels).
fn resize_premultiplied(img: &RgbaImage, w: u32, h: u32, filter: FilterType) -> RgbaImage {
    let mut pre = img.clone();
    for p in pre.pixels_mut() {
        let a = p[3] as u32;
        for k in 0..3 {
            p[k] = ((p[k] as u32 * a + 127) / 255) as u8;
        }
    }
    let mut out = image::imageops::resize(&pre, w, h, filter);
    for p in out.pixels_mut() {
        let a = p[3] as u32;
        if a == 0 {
            p.0 = [0, 0, 0, 0];
        } else if a < 255 {
            for k in 0..3 {
                p[k] = ((p[k] as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    out
}

fn prepare_raster(r: &ExportRaster, k: f64) -> Result<Prepared, String> {
    let b64 = r.png_base64.trim();
    let b64 = match b64.find(";base64,") {
        Some(i) if b64.starts_with("data:") => &b64[i + 8..],
        _ => b64,
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("Invalid raster layer data: {e}"))?;
    let img = image::load_from_memory(&bytes)
        .map_err(|e| format!("Cannot decode raster layer: {e}"))?
        .to_rgba8();
    let (tw, th) = (r.w * k, r.h * k);
    if ![r.x, r.y, tw, th].iter().all(|v| v.is_finite()) || !(tw > 0.0 && th > 0.0) {
        return Ok(Prepared::Empty);
    }
    let (tw, th) = ((tw.round() as u32).max(1), (th.round() as u32).max(1));
    let (iw, ih) = img.dimensions();
    let img = if (iw as i64 - tw as i64).abs() > 1 || (ih as i64 - th as i64).abs() > 1 {
        resize_premultiplied(&img, tw, th, FilterType::Lanczos3)
    } else {
        img
    };
    Ok(Prepared::Raster {
        x: (r.x * k).round() as i64,
        y: (r.y * k).round() as i64,
        img,
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Decoded-source cache
// ---------------------------------------------------------------------------------------------------------------

type Slot = (Mutex<Option<Arc<DynamicImage>>>, AtomicUsize);

/// Decoded originals: one decode per distinct path, dropped after the last layer using it.
struct SourceCache {
    entries: HashMap<String, Slot>,
}

impl SourceCache {
    fn new(layers: &[ExportLayer]) -> Self {
        let mut entries: HashMap<String, Slot> = HashMap::new();
        let paths = layers.iter().filter_map(|l| match l {
            ExportLayer::Photo(p) => Some(p.path.as_str()),
            _ => None,
        });
        for path in paths {
            {
                entries
                    .entry(path.to_string())
                    .or_insert_with(|| (Mutex::new(None), AtomicUsize::new(0)))
                    .1
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        SourceCache { entries }
    }

    fn get(&self, path: &str) -> Result<Arc<DynamicImage>, String> {
        let (slot, _) = &self.entries[path];
        // Holding the slot lock while decoding makes other users of the same path wait instead of re-decoding.
        let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(img) = g.as_ref() {
            return Ok(img.clone());
        }
        let img = Arc::new(open_oriented(Path::new(path))?);
        *g = Some(img.clone());
        Ok(img)
    }

    fn release(&self, path: &str) {
        let (slot, remaining) = &self.entries[path];
        if remaining.fetch_sub(1, Ordering::AcqRel) == 1 {
            slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        }
    }
}

fn unpremultiply(img: &mut RgbaImage) {
    let buf: &mut [u8] = img;
    buf.par_chunks_mut(4 * 1024).for_each(|chunk| {
        for p in chunk.chunks_exact_mut(4) {
            let a = p[3] as u32;
            if a == 0 {
                p[..3].fill(0);
            } else if a < 255 {
                for k in 0..3 {
                    p[k] = ((p[k] as u32 * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
    });
}

/// Straight-alpha RGBA flattened onto white (JPEG output).
fn flatten_on_white(img: &RgbaImage) -> RgbImage {
    let mut out = RgbImage::new(img.width(), img.height());
    for (d, s) in out.pixels_mut().zip(img.pixels()) {
        let a = s[3] as u32;
        for k in 0..3 {
            d[k] = ((s[k] as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
        }
    }
    out
}

/// Render the collage. `progress(done, total)` is called once with 0 and after each layer (may be from worker
/// threads). Layers are prepared in parallel and composited in order.
pub fn render<F>(req: &ExportRequest, progress: F) -> Result<RgbaImage, String>
where
    F: Fn(usize, usize) + Sync,
{
    render_cancellable(req, progress, || false)
}

/// `render` with an injectable cancellation check, polled before starting and between every layer
/// (the same points `progress` is called from). Returns `Err(cancel::CANCELLED_ERR)` as soon as it
/// observes cancellation; no partial output is produced.
pub fn render_cancellable<F, Cn>(
    req: &ExportRequest,
    progress: F,
    is_cancelled: Cn,
) -> Result<RgbaImage, String>
where
    F: Fn(usize, usize) + Sync,
    Cn: Fn() -> bool + Sync,
{
    if is_cancelled() {
        return Err(crate::cancel::CANCELLED_ERR.into());
    }
    let (out_w, out_h, k) = output_size(req.doc_width, req.doc_height, req.long_edge)?;
    let background = parse_background(&req.background)?;
    let total = req.layers.len();
    progress(0, total);
    let done = AtomicUsize::new(0);
    let cache = SourceCache::new(&req.layers);

    let prepared: Vec<Prepared> = req
        .layers
        .par_iter()
        .map(|layer| {
            if is_cancelled() {
                return Err(crate::cancel::CANCELLED_ERR.to_string());
            }
            let res = match layer {
                ExportLayer::Photo(p) => {
                    let res = cache
                        .get(&p.path)
                        .and_then(|img| prepare_photo(&img, p, k, out_w, out_h));
                    cache.release(&p.path);
                    res
                }
                ExportLayer::Raster(r) => prepare_raster(r, k),
            }?;
            let n = done.fetch_add(1, Ordering::SeqCst) + 1;
            progress(n, total);
            if is_cancelled() {
                return Err(crate::cancel::CANCELLED_ERR.to_string());
            }
            Ok(res)
        })
        .collect::<Result<_, String>>()?;

    // The canvas is kept premultiplied while compositing (identical to straight alpha when the background is opaque).
    let bg = match background {
        Some([r, g, b]) => Rgba([r, g, b, 255]),
        None => Rgba([0, 0, 0, 0]),
    };
    let mut canvas = RgbaImage::from_pixel(out_w, out_h, bg);
    for p in &prepared {
        match p {
            Prepared::Empty => {}
            Prepared::Photo { shadow, tile } => {
                if let Some((buf, pl)) = shadow {
                    composite(&mut canvas, buf, buf.ox, buf.oy, pl);
                }
                match tile {
                    Some(PhotoTile::Blit { x, y, img }) => blit(&mut canvas, img, *x, *y),
                    Some(PhotoTile::Rotated { img, ox, oy, pl }) => {
                        composite(&mut canvas, img, *ox, *oy, pl)
                    }
                    None => {}
                }
            }
            Prepared::Raster { x, y, img } => blit(&mut canvas, img, *x, *y),
        }
    }
    if background.is_none() {
        unpremultiply(&mut canvas);
    }
    Ok(canvas)
}

/// A valid `ppi` as whole pixels-per-inch, or `None` when absent / not a sane printable resolution.
/// Capped at 65535 because the JFIF density field is a u16.
fn density_dpi(ppi: Option<f64>) -> Option<u16> {
    let p = ppi?;
    (p.is_finite() && p >= 1.0).then(|| p.round().clamp(1.0, 65535.0) as u16)
}

/// CRC-32 (IEEE, as PNG uses). Only ever run over a 13-byte chunk, so the bitwise form is fine.
fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c ^= b as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                (c >> 1) ^ 0xedb8_8320
            } else {
                c >> 1
            };
        }
    }
    !c
}

/// A PNG `pHYs` chunk declaring `dpi` in both axes (PNG stores pixels per metre).
fn phys_chunk(dpi: u16) -> [u8; 21] {
    let ppm = ((dpi as f64) / 0.0254).round().clamp(1.0, u32::MAX as f64) as u32;
    let mut body = [0u8; 13];
    body[..4].copy_from_slice(b"pHYs");
    body[4..8].copy_from_slice(&ppm.to_be_bytes());
    body[8..12].copy_from_slice(&ppm.to_be_bytes());
    body[12] = 1; // unit: metre
    let mut out = [0u8; 21];
    out[..4].copy_from_slice(&9u32.to_be_bytes()); // data length (not incl. type/CRC)
    out[4..17].copy_from_slice(&body);
    out[17..].copy_from_slice(&crc32(&body).to_be_bytes());
    out
}

const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
/// signature (8) + IHDR (4 len + 4 type + 13 data + 4 CRC)
const PNG_HEADER_LEN: usize = 8 + 25;

/// Streaming `Write` that injects a `pHYs` chunk straight after IHDR (where the spec requires it: after
/// IHDR, before IDAT). Buffers only the 33-byte header, so memory is O(1) regardless of image size. If the
/// stream does not start with a PNG signature + IHDR the bytes pass through untouched.
struct PhysInjector<W: std::io::Write> {
    inner: W,
    phys: [u8; 21],
    head: Vec<u8>,
    done: bool,
}

impl<W: std::io::Write> PhysInjector<W> {
    fn new(inner: W, dpi: u16) -> Self {
        PhysInjector {
            inner,
            phys: phys_chunk(dpi),
            head: Vec::with_capacity(PNG_HEADER_LEN),
            done: false,
        }
    }

    /// Flush the buffered header plus the pHYs chunk once the whole IHDR has arrived.
    fn flush_head(&mut self) -> std::io::Result<()> {
        let valid = self.head[..8] == PNG_SIG && &self.head[12..16] == b"IHDR";
        self.inner.write_all(&self.head[..PNG_HEADER_LEN])?;
        if valid {
            self.inner.write_all(&self.phys)?;
        }
        let rest = self.head.split_off(PNG_HEADER_LEN);
        self.head = Vec::new();
        self.done = true;
        self.inner.write_all(&rest)
    }
}

impl<W: std::io::Write> std::io::Write for PhysInjector<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.done {
            return self.inner.write(buf);
        }
        self.head.extend_from_slice(buf);
        if self.head.len() >= PNG_HEADER_LEN {
            self.flush_head()?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        // A stream shorter than a PNG header is not a PNG we can tag; pass it through as-is.
        if !self.done && !self.head.is_empty() {
            let head = std::mem::take(&mut self.head);
            self.done = true;
            self.inner.write_all(&head)?;
        }
        self.inner.flush()
    }
}

/// Encode to PNG or JPEG (quality clamped to 1..=100). If any pixel is not opaque, PNG is written as RGBA and
/// JPEG is flattened onto white; otherwise RGB. `ppi` (when printable) is tagged as the file's resolution.
pub fn encode_to_file(
    img: &RgbaImage,
    format: ExportFormat,
    quality: u8,
    ppi: Option<f64>,
    out: &Path,
) -> Result<(), String> {
    use std::io::BufWriter;
    let has_alpha = img.pixels().any(|p| p[3] != 255);
    let dpi = density_dpi(ppi);
    if let Some(dir) = out.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Cannot create folder {}: {e}", dir.display()))?;
    }
    let file =
        std::fs::File::create(out).map_err(|e| format!("Cannot write {}: {e}", out.display()))?;
    let mut w_file = BufWriter::new(file);
    // Holds the RGB copy alive while the PNG encoder borrows it.
    let mut rgb: Option<RgbImage> = None;
    let res = match format {
        ExportFormat::Jpeg => {
            let q = quality.clamp(1, 100);
            let (w, h) = img.dimensions();
            match (u16::try_from(w), u16::try_from(h)) {
                // The SIMD `jpeg-encoder` (the one previews use), set up to write what `image`'s encoder wrote:
                // baseline, standard tables, no chroma subsampling (4:4:4) at every quality. It reads the RGBA
                // buffer directly (alpha ignored), so an opaque export needs no RGB copy either.
                (Ok(w16), Ok(h16)) => {
                    let mut enc = jpeg_encoder::Encoder::new(&mut w_file, q);
                    enc.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
                    if let Some(d) = dpi {
                        enc.set_density(jpeg_encoder::PixelDensity::dpi(d));
                    }
                    let r = if has_alpha {
                        let rgb = flatten_on_white(img);
                        enc.encode(rgb.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgb)
                    } else {
                        enc.encode(img.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgba)
                    };
                    r.map_err(|e| image::ImageError::IoError(std::io::Error::other(e.to_string())))
                }
                // A side over 65535 px is beyond baseline JPEG anyway; let `image` report it its own way.
                _ => {
                    let rgb: RgbImage = if has_alpha {
                        flatten_on_white(img)
                    } else {
                        img.convert()
                    };
                    let mut enc =
                        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut w_file, q);
                    if let Some(d) = dpi {
                        enc.set_pixel_density(image::codecs::jpeg::PixelDensity::dpi(d));
                    }
                    enc.encode_image(&rgb)
                }
            }
        }
        ExportFormat::Png => {
            // PngEncoder (unlike `write_to`) needs only `Write`, so it can go through PhysInjector.
            use image::ImageEncoder as _;
            let (bytes, ct): (&[u8], image::ExtendedColorType) = if has_alpha {
                (img.as_raw(), image::ExtendedColorType::Rgba8)
            } else {
                rgb = Some(img.convert());
                (
                    rgb.as_ref().expect("just set").as_raw(),
                    image::ExtendedColorType::Rgb8,
                )
            };
            let (w, h) = img.dimensions();
            match dpi {
                Some(d) => {
                    let mut inj = PhysInjector::new(&mut w_file, d);
                    let r = image::codecs::png::PngEncoder::new(&mut inj).write_image(
                        bytes,
                        w,
                        h,
                        ct,
                    );
                    use std::io::Write;
                    inj.flush().map_err(image::ImageError::IoError).and(r)
                }
                None => image::codecs::png::PngEncoder::new(&mut w_file)
                    .write_image(bytes, w, h, ct),
            }
        }
    };
    res.map_err(|e| format!("Cannot encode {}: {e}", out.display()))?;
    drop(rgb);
    use std::io::Write;
    w_file
        .flush()
        .map_err(|e| format!("Cannot write {}: {e}", out.display()))
}

/// Put a straight-alpha RGBA image on the system clipboard.
#[cfg(not(test))]
pub fn copy_to_clipboard(img: &RgbaImage) -> Result<(), String> {
    let mut cb =
        arboard::Clipboard::new().map_err(|e| format!("Cannot open the clipboard: {e}"))?;
    cb.set_image(arboard::ImageData {
        width: img.width() as usize,
        height: img.height() as usize,
        bytes: std::borrow::Cow::Borrowed(img.as_raw()),
    })
    .map_err(|e| format!("Cannot copy the image to the clipboard: {e}"))
}

/// Unit tests never touch the real clipboard (use `export_with` with a fake sink).
#[cfg(test)]
pub fn copy_to_clipboard(_img: &RgbaImage) -> Result<(), String> {
    Err("System clipboard is not available in unit tests".into())
}

/// Render + write (and/or copy to the system clipboard); used by the Tauri command inside spawn_blocking.
pub fn export<F>(req: &ExportRequest, progress: F) -> Result<ExportResult, String>
where
    F: Fn(usize, usize) + Sync,
{
    export_with(req, progress, copy_to_clipboard)
}

/// `export` with an injectable clipboard sink. Writes `outPath` when non-empty; copies when `toClipboard`.
/// The result path is "" for a clipboard-only export.
pub fn export_with<F, C>(
    req: &ExportRequest,
    progress: F,
    clipboard: C,
) -> Result<ExportResult, String>
where
    F: Fn(usize, usize) + Sync,
    C: FnOnce(&RgbaImage) -> Result<(), String>,
{
    export_with_cancellable(req, progress, clipboard, || false)
}

/// `export` with an injectable cancellation check (used by the real `export_collage` command,
/// which passes `cancel::is_cancelled`). See `export_with_cancellable` for behaviour.
pub fn export_cancellable<F, Cn>(
    req: &ExportRequest,
    progress: F,
    is_cancelled: Cn,
) -> Result<ExportResult, String>
where
    F: Fn(usize, usize) + Sync,
    Cn: Fn() -> bool + Sync,
{
    export_with_cancellable(req, progress, copy_to_clipboard, is_cancelled)
}

/// `export_with` with an injectable cancellation check, polled by `render_cancellable` (before
/// starting and between layers) and again here before encoding/writing the output file and before
/// touching the clipboard. On cancellation returns `Err(cancel::CANCELLED_ERR)` exactly, writes no
/// file (an already-started encode is never partially written: the check happens before it starts)
/// and never touches the clipboard.
pub fn export_with_cancellable<F, C, Cn>(
    req: &ExportRequest,
    progress: F,
    clipboard: C,
    is_cancelled: Cn,
) -> Result<ExportResult, String>
where
    F: Fn(usize, usize) + Sync,
    C: FnOnce(&RgbaImage) -> Result<(), String>,
    Cn: Fn() -> bool + Sync,
{
    let to_file = !req.out_path.trim().is_empty();
    if !to_file && !req.to_clipboard {
        return Err("No output path given".into());
    }
    let img = render_cancellable(req, progress, &is_cancelled)?;
    if to_file {
        if is_cancelled() {
            return Err(crate::cancel::CANCELLED_ERR.into());
        }
        encode_to_file(&img, req.format, req.quality, req.ppi, Path::new(&req.out_path))?;
    }
    if req.to_clipboard {
        if is_cancelled() {
            return Err(crate::cancel::CANCELLED_ERR.into());
        }
        clipboard(&img)?;
    }
    Ok(ExportResult {
        path: if to_file {
            req.out_path.clone()
        } else {
            String::new()
        },
        width: img.width(),
        height: img.height(),
    })
}

#[cfg(test)]
#[path = "export_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "export_bench.rs"]
mod export_bench;
