//! Full-resolution collage rendering. `render` is pure (no Tauri) and unit-testable.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use image::{DynamicImage, Rgba, RgbaImage, imageops::FilterType};
use serde::{Deserialize, Serialize};

use crate::imaging::open_oriented;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CropSpec {
    pub zoom: f64,
    pub offset_x: f64,
    pub offset_y: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCell {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub path: String,
    pub crop: CropSpec,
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
    pub out_path: String,
    pub cells: Vec<ExportCell>,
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

/// Same maths as `photoPlacement()` in src/model.ts: rect of the WHOLE image.
pub fn photo_placement(cell: Rect, img_w: f64, img_h: f64, crop: CropSpec) -> Rect {
    let s = (cell.w / img_w).max(cell.h / img_h) * crop.zoom.max(1.0);
    let (w, h) = (img_w * s, img_h * s);
    Rect {
        x: cell.x - (w - cell.w) * crop.offset_x,
        y: cell.y - (h - cell.h) * crop.offset_y,
        w,
        h,
    }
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

/// Parse "#rrggbb" (also "#rgb", "#rrggbbaa"). Output is always opaque.
pub fn parse_color(s: &str) -> Result<[u8; 3], String> {
    let hex = s.trim().trim_start_matches('#');
    let bad = || format!("Invalid background colour \"{s}\" (expected #rrggbb)");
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

/// Render one cell's tile: returns (dest_x, dest_y, tile) already clipped to the cell and canvas.
fn render_cell(
    img: &DynamicImage,
    cell: &ExportCell,
    k: f64,
    out_w: u32,
    out_h: u32,
) -> Option<(u32, u32, RgbaImage)> {
    let (iw, ih) = (img.width() as f64, img.height() as f64);
    if iw <= 0.0 || ih <= 0.0 || !(cell.w > 0.0 && cell.h > 0.0) {
        return None;
    }
    let c = Rect {
        x: cell.x * k,
        y: cell.y * k,
        w: cell.w * k,
        h: cell.h * k,
    };
    let crop = CropSpec {
        zoom: if cell.crop.zoom.is_finite() {
            cell.crop.zoom
        } else {
            1.0
        },
        offset_x: cell.crop.offset_x.clamp(0.0, 1.0),
        offset_y: cell.crop.offset_y.clamp(0.0, 1.0),
    };
    let p = photo_placement(c, iw, ih, crop);
    // Destination: cell ∩ photo ∩ canvas, snapped to whole pixels.
    let dx0 = c.x.max(p.x).round().max(0.0) as i64;
    let dy0 = c.y.max(p.y).round().max(0.0) as i64;
    let dx1 = ((c.x + c.w).min(p.x + p.w).round() as i64).min(out_w as i64);
    let dy1 = ((c.y + c.h).min(p.y + p.h).round() as i64).min(out_h as i64);
    if dx1 <= dx0 || dy1 <= dy0 {
        return None;
    }
    let (dw, dh) = ((dx1 - dx0) as u32, (dy1 - dy0) as u32);
    let scale = p.w / iw; // output px per source px
    // Source region needed (float), then whole-pixel bounds.
    let sx0 = (dx0 as f64 - p.x) / scale;
    let sy0 = (dy0 as f64 - p.y) / scale;
    let sx1 = (dx1 as f64 - p.x) / scale;
    let sy1 = (dy1 as f64 - p.y) / scale;
    let fx0 = sx0.floor().clamp(0.0, iw - 1.0) as u32;
    let fy0 = sy0.floor().clamp(0.0, ih - 1.0) as u32;
    let fx1 = (sx1.ceil().clamp(fx0 as f64 + 1.0, iw)) as u32;
    let fy1 = (sy1.ceil().clamp(fy0 as f64 + 1.0, ih)) as u32;
    // Crop FIRST, then resize only that region.
    let region = img.crop_imm(fx0, fy0, fx1 - fx0, fy1 - fy0).to_rgba8();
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
    let tile = image::imageops::crop_imm(&resized, ox, oy, dw, dh).to_image();
    Some((dx0 as u32, dy0 as u32, tile))
}

/// Render the collage. `progress(done, total)` is called after each cell (may be from worker threads).
pub fn render<F>(req: &ExportRequest, progress: F) -> Result<RgbaImage, String>
where
    F: Fn(usize, usize) + Sync,
{
    use rayon::prelude::*;
    let (out_w, out_h, k) = output_size(req.doc_width, req.doc_height, req.long_edge)?;
    let [r, g, b] = parse_color(&req.background)?;
    let total = req.cells.len();
    progress(0, total);
    let done = AtomicUsize::new(0);

    // Decode each distinct source once; share between cells using the same file.
    let cache: Mutex<HashMap<String, Arc<DynamicImage>>> = Mutex::new(HashMap::new());
    let load = |path: &str| -> Result<Arc<DynamicImage>, String> {
        if let Some(img) = cache.lock().unwrap().get(path) {
            return Ok(img.clone());
        }
        let img = Arc::new(open_oriented(Path::new(path))?);
        let uses = req.cells.iter().filter(|c| c.path == path).count();
        if uses > 1 {
            cache.lock().unwrap().insert(path.to_string(), img.clone());
        }
        Ok(img)
    };

    let tiles: Vec<Option<(u32, u32, RgbaImage)>> = req
        .cells
        .par_iter()
        .map(|cell| {
            let img = load(&cell.path)?;
            let tile = render_cell(&img, cell, k, out_w, out_h);
            drop(img);
            let n = done.fetch_add(1, Ordering::SeqCst) + 1;
            progress(n, total);
            Ok(tile)
        })
        .collect::<Result<_, String>>()?;

    let mut canvas = RgbaImage::from_pixel(out_w, out_h, Rgba([r, g, b, 255]));
    for (x, y, tile) in tiles.into_iter().flatten() {
        image::imageops::overlay(&mut canvas, &tile, x as i64, y as i64);
    }
    Ok(canvas)
}

/// Encode to PNG or JPEG (quality clamped to 1..=100).
pub fn encode_to_file(
    img: &RgbaImage,
    format: ExportFormat,
    quality: u8,
    out: &Path,
) -> Result<(), String> {
    use std::io::BufWriter;
    let rgb = DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    if let Some(dir) = out.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Cannot create folder {}: {e}", dir.display()))?;
    }
    let file =
        std::fs::File::create(out).map_err(|e| format!("Cannot write {}: {e}", out.display()))?;
    let mut w = BufWriter::new(file);
    let res = match format {
        ExportFormat::Png => rgb.write_to(&mut w, image::ImageFormat::Png),
        ExportFormat::Jpeg => {
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut w, quality.clamp(1, 100))
                .encode_image(&rgb)
        }
    };
    res.map_err(|e| format!("Cannot encode {}: {e}", out.display()))?;
    use std::io::Write;
    w.flush()
        .map_err(|e| format!("Cannot write {}: {e}", out.display()))
}

/// Render + write; used by the Tauri command inside spawn_blocking.
pub fn export<F>(req: &ExportRequest, progress: F) -> Result<ExportResult, String>
where
    F: Fn(usize, usize) + Sync,
{
    if req.out_path.trim().is_empty() {
        return Err("No output path given".into());
    }
    let img = render(req, progress)?;
    encode_to_file(&img, req.format, req.quality, Path::new(&req.out_path))?;
    Ok(ExportResult {
        path: req.out_path.clone(),
        width: img.width(),
        height: img.height(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::tests::temp_dir;
    use image::{Rgb, RgbImage};

    const RED: [u8; 3] = [255, 0, 0];
    const BLUE: [u8; 3] = [0, 0, 255];
    const GREEN: [u8; 3] = [0, 255, 0];

    fn near(px: &Rgba<u8>, c: [u8; 3]) -> bool {
        (0..3).all(|i| (px[i] as i32 - c[i] as i32).abs() <= 8)
    }

    fn req(doc_w: f64, doc_h: f64, long_edge: u32, cells: Vec<ExportCell>) -> ExportRequest {
        ExportRequest {
            doc_width: doc_w,
            doc_height: doc_h,
            background: "#00ff00".into(),
            long_edge,
            format: ExportFormat::Png,
            quality: 90,
            out_path: String::new(),
            cells,
        }
    }

    fn cell(x: f64, y: f64, w: f64, h: f64, path: &Path, ox: f64) -> ExportCell {
        ExportCell {
            x,
            y,
            w,
            h,
            path: path.to_string_lossy().into_owned(),
            crop: CropSpec {
                zoom: 1.0,
                offset_x: ox,
                offset_y: 0.5,
            },
        }
    }

    #[test]
    fn output_size_rounding() {
        let (w, h, _) = output_size(3000.0, 2000.0, 1080).unwrap();
        assert_eq!((w, h), (1080, 720));
        let (w, h, k) = output_size(3000.0, 1999.0, 2048).unwrap();
        assert_eq!((w, h), (2048, 1365)); // 1364.65 -> 1365
        assert!((k - 2048.0 / 3000.0).abs() < 1e-12);
        // Portrait: long edge is the height.
        let (w, h, _) = output_size(3000.0, 4500.0, 3000).unwrap();
        assert_eq!((w, h), (2000, 3000));
        assert_eq!(output_size(3000.0, 1000.0, 1000).unwrap().1, 333); // 333.33
        assert_eq!(output_size(3000.0, 1001.5, 1000).unwrap().1, 334); // 333.83
        assert!(output_size(0.0, 10.0, 100).is_err());
        assert!(output_size(10.0, 10.0, 0).is_err());
    }

    #[test]
    fn parse_colors() {
        assert_eq!(parse_color("#ffffff").unwrap(), [255, 255, 255]);
        assert_eq!(parse_color("#1a2B3c").unwrap(), [0x1a, 0x2b, 0x3c]);
        assert_eq!(parse_color("#f00").unwrap(), [255, 0, 0]);
        assert!(parse_color("red").is_err());
        assert!(parse_color("#ggg000").is_err());
    }

    #[test]
    fn placement_matches_ts() {
        let c = Rect {
            x: 10.0,
            y: 20.0,
            w: 100.0,
            h: 100.0,
        };
        let p = photo_placement(
            c,
            200.0,
            100.0,
            CropSpec {
                zoom: 1.0,
                offset_x: 0.5,
                offset_y: 0.5,
            },
        );
        assert_eq!(
            p,
            Rect {
                x: -40.0,
                y: 20.0,
                w: 200.0,
                h: 100.0
            }
        );
        let p = photo_placement(
            c,
            200.0,
            100.0,
            CropSpec {
                zoom: 2.0,
                offset_x: 0.0,
                offset_y: 1.0,
            },
        );
        assert_eq!(
            p,
            Rect {
                x: 10.0,
                y: -80.0,
                w: 400.0,
                h: 200.0
            }
        );
    }

    #[test]
    fn two_cells_side_by_side() {
        let dir = temp_dir("export2");
        let a = dir.join("red.png");
        let b = dir.join("blue.png");
        RgbImage::from_pixel(64, 48, Rgb(RED)).save(&a).unwrap();
        RgbImage::from_pixel(30, 90, Rgb(BLUE)).save(&b).unwrap();
        // Doc 300x100; cells [0,140]x[0,100] and [160,300]x[0,100]; gap 140..160. Long edge 600 -> k=2.
        let mut r = req(
            300.0,
            100.0,
            600,
            vec![
                cell(0.0, 0.0, 140.0, 100.0, &a, 0.5),
                cell(160.0, 0.0, 140.0, 100.0, &b, 0.5),
            ],
        );
        let calls = Mutex::new(Vec::new());
        let img = render(&r, |d, t| calls.lock().unwrap().push((d, t))).unwrap();
        assert_eq!(img.dimensions(), (600, 200));
        assert!(near(img.get_pixel(140, 100), RED));
        assert!(near(img.get_pixel(460, 100), BLUE));
        assert!(near(img.get_pixel(300, 100), GREEN)); // gap
        assert!(near(img.get_pixel(1, 1), RED));
        assert!(near(img.get_pixel(598, 198), BLUE));
        assert!(near(img.get_pixel(281, 5), GREEN));
        assert!(near(img.get_pixel(318, 195), GREEN));
        let mut c = calls.into_inner().unwrap();
        c.sort();
        assert_eq!(c, vec![(0, 2), (1, 2), (2, 2)]);

        // Full export writes a file of the right size, both formats.
        r.out_path = dir.join("out.png").to_string_lossy().into_owned();
        let res = export(&r, |_, _| {}).unwrap();
        assert_eq!((res.width, res.height), (600, 200));
        let back = image::open(&r.out_path).unwrap().to_rgba8();
        assert!(near(back.get_pixel(300, 100), GREEN));
        r.format = ExportFormat::Jpeg;
        r.out_path = dir.join("out.jpg").to_string_lossy().into_owned();
        export(&r, |_, _| {}).unwrap();
        assert_eq!(image::image_dimensions(&r.out_path).unwrap(), (600, 200));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn crop_offset_selects_side() {
        let dir = temp_dir("crop");
        let p = dir.join("halves.png");
        let mut src = RgbImage::new(200, 100);
        for (x, _, px) in src.enumerate_pixels_mut() {
            *px = Rgb(if x < 100 { RED } else { BLUE });
        }
        src.save(&p).unwrap();
        // Cell 50x100 (narrower than the 2:1 image): photo scaled to 200x100, overflow 150.
        let render_with = |ox: f64| {
            let r = req(50.0, 100.0, 100, vec![cell(0.0, 0.0, 50.0, 100.0, &p, ox)]);
            render(&r, |_, _| {}).unwrap()
        };
        let left = render_with(0.0);
        assert_eq!(left.dimensions(), (50, 100));
        assert!(near(left.get_pixel(25, 50), RED));
        assert!(near(left.get_pixel(2, 50), RED));
        assert!(near(left.get_pixel(47, 50), RED));
        let right = render_with(1.0);
        assert!(near(right.get_pixel(25, 50), BLUE));
        assert!(near(right.get_pixel(2, 50), BLUE));
        assert!(near(right.get_pixel(47, 50), BLUE));
        // Centred: the red/blue boundary sits in the middle of the cell.
        let mid = render_with(0.5);
        assert!(near(mid.get_pixel(10, 50), RED));
        assert!(near(mid.get_pixel(40, 50), BLUE));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_source_is_error() {
        let r = req(
            100.0,
            100.0,
            100,
            vec![cell(
                0.0,
                0.0,
                100.0,
                100.0,
                Path::new("Z:/does/not/exist.png"),
                0.5,
            )],
        );
        assert!(render(&r, |_, _| {}).is_err());
    }

    #[test]
    fn request_deserializes_camel_case() {
        let json = r##"{"docWidth":3000,"docHeight":2000,"background":"#ffffff","longEdge":1080,
            "format":"jpeg","quality":92,"outPath":"C:/x.jpg",
            "cells":[{"x":0,"y":0,"w":10,"h":10,"path":"a.jpg","crop":{"zoom":1,"offsetX":0.5,"offsetY":0.25}}]}"##;
        let r: ExportRequest = serde_json::from_str(json).unwrap();
        assert_eq!(r.format, ExportFormat::Jpeg);
        assert_eq!(r.long_edge, 1080);
        assert_eq!(r.cells[0].crop.offset_y, 0.25);
    }
}
