//! Export timing with realistic camera-sized JPEGs (the same generated photos as `preview_bench`). Ignored by
//! default; run with `<test exe> export_bench --ignored --nocapture` (debug and release builds), or through
//! `bash scripts/bench-rust.sh`, which also collects the `BENCH {json}` lines into a result file.
//!
//! Every scenario is timed best-of-3 (min and median reported) unless its first run takes 10 s or more, in which
//! case that single run is reported for both.

use std::time::Instant;

use super::*;
use crate::imaging::preview_bench::{bench_line, ms, photos};

/// Slower than this on the first run: do not repeat.
const REPEAT_BELOW_MS: f64 = 10_000.0;

/// Run `f(setup())` up to 3 times, timing only `f`. Returns (min ms, median ms, runs, last result).
fn timed_with<S, T>(
    mut setup: impl FnMut() -> S,
    mut f: impl FnMut(S) -> T,
) -> (f64, f64, usize, T) {
    let mut times = Vec::new();
    let mut out = None;
    for _ in 0..3 {
        drop(out.take()); // free the previous (large) result outside the timed region
        let s = setup();
        let t = Instant::now();
        out = Some(f(s));
        times.push(ms(t));
        if times[0] >= REPEAT_BELOW_MS {
            break;
        }
    }
    let runs = times.len();
    times.sort_by(f64::total_cmp);
    (times[0], times[runs / 2], runs, out.expect("ran at least once"))
}

fn timed<T>(mut f: impl FnMut() -> T) -> (f64, f64, usize, T) {
    timed_with(|| (), |_| f())
}

/// One human line plus the machine lines `<id>` (min) and `<id>/median`.
fn report(profile: &str, id: &str, what: &str, min: f64, median: f64, runs: usize) {
    eprintln!("[{profile}] {what}: {min:.1} ms min, {median:.1} ms median ({runs} run(s))");
    bench_line(id, min, "ms");
    bench_line(&format!("{id}/median"), median, "ms");
}

const DOC_W: f64 = 4000.0;
const DOC_H: f64 = 3000.0;
const LONG_EDGE: u32 = 6000;
const GAP: f64 = 40.0;

/// 12 photo layers in a 4×3 grid (cycling the source files), each tweaked by `tweak`.
fn grid(files: &[std::path::PathBuf], tweak: impl Fn(&mut ExportPhoto)) -> ExportRequest {
    let (cols, rows) = (4usize, 3usize);
    let cw = (DOC_W - GAP * (cols as f64 + 1.0)) / cols as f64;
    let ch = (DOC_H - GAP * (rows as f64 + 1.0)) / rows as f64;
    let layers = (0..cols * rows)
        .map(|i| {
            let (c, r) = ((i % cols) as f64, (i / cols) as f64);
            let mut p = ExportPhoto {
                frame: FrameRect {
                    x: GAP + c * (cw + GAP),
                    y: GAP + r * (ch + GAP),
                    w: cw,
                    h: ch,
                    rotation: 0.0,
                },
                path: files[i % files.len()].to_string_lossy().into_owned(),
                crop: CropSpec::default(),
                fit: PhotoFit::Cover,
                adjust: Adjust::default(),
                style: Style::default(),
            };
            tweak(&mut p);
            ExportLayer::Photo(p)
        })
        .collect();
    ExportRequest {
        doc_width: DOC_W,
        doc_height: DOC_H,
        background: "#ffffff".into(),
        long_edge: LONG_EDGE,
        format: ExportFormat::Jpeg,
        quality: 90,
        ppi: None,
        out_path: String::new(),
        layers,
        to_clipboard: false,
    }
}

/// ~3000×1000 RGBA "text/shapes" layer as the frontend would send it: transparent background, soft-edged
/// opaque and half-transparent shapes.
fn raster_png() -> RgbaImage {
    let (w, h) = (3000u32, 1000u32);
    let mut img = RgbaImage::new(w, h);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let (fx, fy) = (x as f32, y as f32);
        // a row of discs with anti-aliased edges, plus a translucent band
        let cx = (fx / 250.0).floor() * 250.0 + 125.0;
        let d = ((fx - cx).powi(2) + (fy - 400.0).powi(2)).sqrt();
        let disc = (110.0 - d).clamp(0.0, 1.0);
        let band = if (700..850).contains(&y) { 0.5 } else { 0.0 };
        let a = disc.max(band);
        if a > 0.0 {
            *px = Rgba([
                (fx / w as f32 * 255.0) as u8,
                (fy / h as f32 * 255.0) as u8,
                ((x ^ y) & 0xff) as u8,
                (a * 255.0) as u8,
            ]);
        }
    }
    img
}

#[test]
#[ignore]
fn export_bench() {
    let files = photos();
    let profile = if cfg!(debug_assertions) { "dev" } else { "release" };
    let out_dir = std::env::temp_dir().join(format!("tych-bench-export-{}", std::process::id()));
    std::fs::create_dir_all(&out_dir).unwrap();
    let noop = |_: usize, _: usize| {};

    // (a) plain grid
    let plain_req = grid(&files, |_| {});
    let (plain_min, plain_med, runs, plain) = timed(|| render(&plain_req, noop).unwrap());
    assert_eq!(plain.dimensions(), (6000, 4500));
    report(
        profile,
        "rust/export/render-plain-12x6000",
        "render 12 photos 4x3 -> 6000x4500, plain",
        plain_min,
        plain_med,
        runs,
    );

    // (b) every effect on
    let styled_req = grid(&files, |p| {
        p.style.radius = 20.0;
        p.style.border_width = 8.0;
        p.style.border_color = "#ffffff".into();
        p.style.shadow = Shadow {
            enabled: true,
            blur: 30.0,
            ..Shadow::default()
        };
        p.adjust.brightness = 0.05;
        p.adjust.contrast = 0.1;
        p.adjust.saturation = 0.15;
    });
    let (min, med, runs, img) = timed(|| render(&styled_req, noop).unwrap());
    drop(img);
    report(
        profile,
        "rust/export/render-styled-12x6000",
        "render 12 photos, radius + border + shadow(blur 30) + adjust",
        min,
        med,
        runs,
    );

    // (c) rotated
    let rotated_req = grid(&files, |p| p.frame.rotation = 7.0);
    let (min, med, runs, img) = timed(|| render(&rotated_req, noop).unwrap());
    drop(img);
    report(
        profile,
        "rust/export/render-rotated-12x6000",
        "render 12 photos, each rotated 7 deg",
        min,
        med,
        runs,
    );

    // (d) one raster layer over the plain grid
    {
        let src = raster_png();
        let mut bytes = std::io::Cursor::new(Vec::new());
        src.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let bytes = bytes.into_inner();
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        eprintln!(
            "[{profile}] raster layer {}x{}: PNG {:.2} MB, base64 {:.2} MB",
            src.width(),
            src.height(),
            bytes.len() as f64 / 1e6,
            b64.len() as f64 / 1e6
        );
        // 2000 × 666.67 doc units at k = 1.5 is exactly the PNG's 3000×1000: no resize, as the frontend sends it.
        let raster = ExportRaster {
            x: 1000.0,
            y: 1166.0,
            w: 2000.0,
            h: 2000.0 / 3.0,
            png_base64: b64,
        };
        let mut with_raster = plain_req.clone();
        with_raster.layers.push(ExportLayer::Raster(raster.clone()));
        let (min, med, runs, img) = timed(|| render(&with_raster, noop).unwrap());
        drop(img);
        report(
            profile,
            "rust/export/render-plain-12x6000-plus-raster",
            "render 12 photos + 1 raster 3000x1000 (total)",
            min,
            med,
            runs,
        );
        // The layers are prepared in parallel, so the extra wall time can be far below the raster's own cost.
        let extra = min - plain_min;
        eprintln!("[{profile}] raster layer extra over plain render (min - min): {extra:.1} ms");
        bench_line("rust/export/raster-extra-over-plain", extra, "ms");

        let k = LONG_EDGE as f64 / DOC_W;
        let (min, med, runs, prepared) = timed(|| prepare_raster(&raster, k).unwrap());
        report(
            profile,
            "rust/export/raster-prepare-3000x1000",
            "raster alone: base64 + PNG decode",
            min,
            med,
            runs,
        );
        let Prepared::Raster { x, y, img: tile } = prepared else {
            panic!("expected a raster tile");
        };
        assert_eq!(tile.dimensions(), (3000, 1000));
        let (min, med, runs, _) = timed_with(
            || plain.clone(),
            |mut canvas| {
                blit(&mut canvas, &tile, x, y);
                canvas
            },
        );
        report(
            profile,
            "rust/export/raster-blit-3000x1000",
            "raster alone: blit onto the 6000x4500 canvas",
            min,
            med,
            runs,
        );
    }

    // (e) encode the plain result
    for (format, ext, id, what) in [
        (ExportFormat::Jpeg, "jpg", "encode-jpeg-q90-6000x4500", "encode JPEG q90 6000x4500"),
        (ExportFormat::Png, "png", "encode-png-6000x4500", "encode PNG 6000x4500"),
    ] {
        let out = out_dir.join(format!("out.{ext}"));
        let (min, med, runs, _) = timed(|| encode_to_file(&plain, format, 90, None, &out).unwrap());
        report(profile, &format!("rust/export/{id}"), what, min, med, runs);
        let mb = std::fs::metadata(&out).unwrap().len() as f64 / 1e6;
        eprintln!("[{profile}] {what}: file size {mb:.2} MB");
        bench_line(&format!("rust/export/{id}/size"), mb, "MB");
    }
    drop(plain);

    // (f) breakdown for one 24 MP source
    {
        let p24 = files
            .iter()
            .find(|f| f.file_name().is_some_and(|n| n == "p24.jpg"))
            .expect("p24.jpg");
        let (min, med, runs, img) = timed(|| open_oriented(p24).unwrap());
        assert_eq!((img.width(), img.height()), (6000, 4000));
        report(
            profile,
            "rust/export/breakdown-24mp/decode",
            "breakdown 24 MP: open_oriented (decode + EXIF)",
            min,
            med,
            runs,
        );

        let frame = Rect {
            x: 0.0,
            y: 0.0,
            w: 1500.0,
            h: 1000.0,
        };
        let (min, med, runs, content) = timed(|| {
            render_photo_content(
                &img,
                frame,
                CropSpec::default(),
                PhotoFit::Cover,
                false,
                false,
                1500,
                1000,
            )
            .unwrap()
        });
        let tile = content.2;
        assert_eq!(tile.dimensions(), (1500, 1000));
        report(
            profile,
            "rust/export/breakdown-24mp/resize-1500x1000",
            "breakdown 24 MP: render_photo_content -> 1500x1000 (Lanczos3)",
            min,
            med,
            runs,
        );

        let eff = Effects {
            adjust: Some(Adjust {
                brightness: 0.05,
                contrast: 0.1,
                saturation: 0.15,
                ..Adjust::default()
            }),
            radius: 30.0,
            border: 12.0,
            border_rgb: [255.0; 3],
            opacity: 1.0,
            fw: 1500.0,
            fh: 1000.0,
        };
        let (min, med, runs, _) = timed_with(
            || tile.clone(),
            |mut t| {
                apply_effects(&mut t, 0.0, 0.0, &eff);
                t
            },
        );
        report(
            profile,
            "rust/export/breakdown-24mp/effects-1500x1000",
            "breakdown: apply_effects 1500x1000 (adjust + radius + border)",
            min,
            med,
            runs,
        );

        let sigma = 15.0 * 1.5;
        let (min, med, runs, shadow) =
            timed(|| build_shadow(1500.0, 1000.0, 30.0, sigma, 0.35, [0, 0, 0]));
        report(
            profile,
            "rust/export/breakdown-24mp/shadow-1500x1000",
            &format!(
                "breakdown: build_shadow 1500x1000 sigma {sigma} ({}x{} buffer)",
                shadow.w, shadow.h
            ),
            min,
            med,
            runs,
        );
    }

    let _ = std::fs::remove_dir_all(&out_dir);
}
