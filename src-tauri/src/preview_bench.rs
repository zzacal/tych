//! Import / preview timing with realistic camera-sized JPEGs. Ignored by default; run with
//! `<test exe> preview_bench --ignored --nocapture` (debug and release builds).
//!
//! Photos (3 × 4032×3024 q90 and 1 × 6000×4000 q90, noise + gradients so they don't compress trivially) are
//! generated once into `$TMPDIR/tych-bench-photos` and reused across runs; every run uses a fresh preview cache.

use std::io::Cursor;
use std::path::PathBuf;
use std::time::Instant;

use image::{Rgb, RgbImage};

use super::*;

fn synth_photo(w: u32, h: u32, seed: u64) -> RgbImage {
    let mut s = seed | 1;
    let mut rnd = move || {
        // xorshift64*
        s ^= s >> 12;
        s ^= s << 25;
        s ^= s >> 27;
        (s.wrapping_mul(0x2545F4914F6CDD1D) >> 56) as i32
    };
    let mut img = RgbImage::new(w, h);
    let (wf, hf) = (w as f32, h as f32);
    for y in 0..h {
        let fy = y as f32 / hf;
        for x in 0..w {
            let fx = x as f32 / wf;
            // smooth gradients + mid-frequency "texture" + per-pixel sensor noise
            let tex = ((x as f32 * 0.031).sin() * (y as f32 * 0.017).cos() * 40.0) as i32;
            let n = rnd() - 128;
            let r = (fx * 180.0) as i32 + tex + n / 5 + 30;
            let g = (fy * 160.0) as i32 - tex / 2 + n / 6 + 40;
            let b = ((fx + fy) * 90.0) as i32 + n / 4 + 50;
            img.put_pixel(
                x,
                y,
                Rgb([r.clamp(0, 255) as u8, g.clamp(0, 255) as u8, b.clamp(0, 255) as u8]),
            );
        }
    }
    img
}

pub(crate) fn photos() -> Vec<PathBuf> {
    let dir = std::env::temp_dir().join("tych-bench-photos");
    std::fs::create_dir_all(&dir).unwrap();
    let specs = [
        ("p12a.jpg", 4032, 3024, 1u64),
        ("p12b.jpg", 4032, 3024, 2),
        ("p12c.jpg", 4032, 3024, 3),
        ("p24.jpg", 6000, 4000, 4),
    ];
    specs
        .iter()
        .map(|&(name, w, h, seed)| {
            let p = dir.join(name);
            if !p.is_file() {
                let t = Instant::now();
                let img = synth_photo(w, h, seed);
                let mut out = Cursor::new(Vec::new());
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
                    .encode_image(&img)
                    .unwrap();
                std::fs::write(&p, out.into_inner()).unwrap();
                eprintln!("generated {name} in {:?}", t.elapsed());
            }
            p
        })
        .collect()
}

pub(crate) fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

/// Machine-readable result line (collected by scripts/bench-rust.sh): `BENCH {"id":…,"value":…,"unit":…}`.
/// `id` is stable, lowercase, slash-separated and does not include the build profile; `unit` is "ms" or "MB".
pub(crate) fn bench_line(id: &str, value: f64, unit: &str) {
    assert!(value.is_finite(), "{id}: {value}");
    eprintln!("BENCH {{\"id\":\"{id}\",\"value\":{value:.3},\"unit\":\"{unit}\"}}");
}

#[test]
#[ignore]
fn preview_bench() {
    let files = photos();
    let profile = if cfg!(debug_assertions) { "dev" } else { "release" };
    let cache_root = std::env::temp_dir().join(format!(
        "tych-bench-cache-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let paths: Vec<String> = files.iter().map(|p| p.to_string_lossy().into_owned()).collect();

    let t = Instant::now();
    let res = import_images(paths.clone());
    let import_ms = ms(t);
    assert!(res.iter().all(|r| r.asset.is_some()));
    eprintln!(
        "[{profile}] import_images x{}: {import_ms:.1} ms total ({:.2} ms/file)",
        paths.len(),
        import_ms / paths.len() as f64
    );
    bench_line("rust/preview/import-4-files", import_ms, "ms");
    bench_line("rust/preview/import-per-file", import_ms / paths.len() as f64, "ms");

    // Sequential: 256 cold, then 2048, then both warm.
    let cache = cache_root.join("seq");
    for f in &files {
        let size = std::fs::metadata(f).unwrap().len() as f64 / 1e6;
        let t = Instant::now();
        let a = get_preview_cached(Some(&cache), f, 256).unwrap();
        let t256 = ms(t);
        let t = Instant::now();
        let b = get_preview_cached(Some(&cache), f, 2048).unwrap();
        let t2048 = ms(t);
        let t = Instant::now();
        get_preview_cached(Some(&cache), f, 256).unwrap();
        get_preview_cached(Some(&cache), f, 2048).unwrap();
        let warm = ms(t);
        let ia = image::load_from_memory(&a).unwrap();
        let ib = image::load_from_memory(&b).unwrap();
        eprintln!(
            "[{profile}] {} ({size:.1} MB): preview256 cold {t256:.0} ms -> {}x{}, then preview2048 {t2048:.0} ms -> {}x{}, cold total {:.0} ms, warm both {warm:.1} ms",
            f.file_name().unwrap().to_string_lossy(),
            ia.width(),
            ia.height(),
            ib.width(),
            ib.height(),
            t256 + t2048
        );
        let stem = f.file_stem().unwrap().to_string_lossy().to_lowercase();
        bench_line(&format!("rust/preview/{stem}/cold-256"), t256, "ms");
        bench_line(&format!("rust/preview/{stem}/then-2048"), t2048, "ms");
        bench_line(&format!("rust/preview/{stem}/warm-both"), warm, "ms");
    }

    // Breakdown for the first 12 MP file: decode / resize / encode.
    {
        let f = &files[0];
        let t = Instant::now();
        let img = ImageReader::open(f).unwrap().with_guessed_format().unwrap().decode().unwrap().into_rgb8();
        let dec = ms(t);
        let t = Instant::now();
        let big = downscale(img, 2048);
        let rs1 = ms(t);
        let t = Instant::now();
        let small = downscale(big.clone(), 256);
        let rs2 = ms(t);
        let t = Instant::now();
        encode_preview(&big).unwrap();
        encode_preview(&small).unwrap();
        let enc = ms(t);
        eprintln!(
            "[{profile}] breakdown 12 MP: decode {dec:.0} ms, resize->2048 {rs1:.1} ms, 2048->256 {rs2:.1} ms, encode both {enc:.1} ms"
        );
        bench_line("rust/preview/breakdown-12mp/decode", dec, "ms");
        bench_line("rust/preview/breakdown-12mp/resize-to-2048", rs1, "ms");
        bench_line("rust/preview/breakdown-12mp/resize-2048-to-256", rs2, "ms");
        bench_line("rust/preview/breakdown-12mp/encode-both", enc, "ms");
    }

    // Concurrent, like the frontend: all files, both sizes requested at once (bounded by rayon's pool).
    let cache = cache_root.join("par");
    let t = Instant::now();
    std::thread::scope(|s| {
        for f in &files {
            for edge in [256u32, 2048] {
                let cache = &cache;
                s.spawn(move || get_preview_cached(Some(cache), f, edge).unwrap());
            }
        }
    });
    let par = ms(t);
    eprintln!(
        "[{profile}] concurrent 256+2048 for {} files: {par:.0} ms wall",
        files.len()
    );
    bench_line("rust/preview/concurrent-4-files-wall", par, "ms");
    let _ = std::fs::remove_dir_all(&cache_root);
}
