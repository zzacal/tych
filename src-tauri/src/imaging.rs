//! Image probing, EXIF orientation and preview generation.

use std::fs::File;
use std::io::{BufReader, Cursor};
use std::path::{Path, PathBuf};

use image::{DynamicImage, ImageReader, imageops::FilterType};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AssetInfo {
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportResult {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<AssetInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// EXIF orientation (1..=8) of a file; 1 when absent or unreadable.
pub fn read_orientation(path: &Path) -> u32 {
    let Ok(file) = File::open(path) else { return 1 };
    let mut reader = BufReader::new(file);
    let Ok(exif) = exif::Reader::new().read_from_container(&mut reader) else {
        return 1;
    };
    exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .filter(|o| (1..=8).contains(o))
        .unwrap_or(1)
}

/// Dimensions after applying an EXIF orientation (5..=8 swap width and height).
pub fn oriented_dims(width: u32, height: u32, orientation: u32) -> (u32, u32) {
    if (5..=8).contains(&orientation) {
        (height, width)
    } else {
        (width, height)
    }
}

/// Apply EXIF orientation 1..=8 to a decoded image so it displays upright.
pub fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(), // transpose
        6 => img.rotate90(),
        7 => img.rotate270().fliph(), // transverse
        8 => img.rotate270(),
        _ => img,
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// Probe one file: header dimensions + EXIF orientation, no full decode.
pub fn probe(path: &str) -> Result<AssetInfo, String> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(format!("File not found: {path}"));
    }
    let (w, h) = ImageReader::open(p)
        .map_err(|e| format!("Cannot open {}: {e}", file_name(p)))?
        .with_guessed_format()
        .map_err(|e| format!("Cannot read {}: {e}", file_name(p)))?
        .into_dimensions()
        .map_err(|e| format!("Not a supported image ({}): {e}", file_name(p)))?;
    let (width, height) = oriented_dims(w, h, read_orientation(p));
    Ok(AssetInfo {
        path: path.to_string(),
        name: file_name(p),
        width,
        height,
    })
}

pub fn import_images(paths: Vec<String>) -> Vec<ImportResult> {
    use rayon::prelude::*;
    paths
        .into_par_iter()
        .map(|path| match probe(&path) {
            Ok(asset) => ImportResult {
                path,
                asset: Some(asset),
                error: None,
            },
            Err(e) => ImportResult {
                path,
                asset: None,
                error: Some(e),
            },
        })
        .collect()
}

/// Fully decode an image and rotate it upright according to EXIF.
pub fn open_oriented(path: &Path) -> Result<DynamicImage, String> {
    let img = ImageReader::open(path)
        .map_err(|e| format!("Cannot open {}: {e}", file_name(path)))?
        .with_guessed_format()
        .map_err(|e| format!("Cannot read {}: {e}", file_name(path)))?
        .decode()
        .map_err(|e| format!("Cannot decode {}: {e}", file_name(path)))?;
    Ok(apply_orientation(img, read_orientation(path)))
}

/// Encode an EXIF-rotated JPEG preview with long edge <= max_edge.
pub fn make_preview(path: &Path, max_edge: u32) -> Result<Vec<u8>, String> {
    let max_edge = max_edge.max(1);
    let img = open_oriented(path)?;
    let img = if img.width().max(img.height()) > max_edge {
        img.resize(max_edge, max_edge, FilterType::Triangle)
    } else {
        img
    };
    let rgb = img.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85)
        .encode_image(&rgb)
        .map_err(|e| format!("Cannot encode preview: {e}"))?;
    Ok(out.into_inner())
}

/// FNV-1a 64 — stable across builds, good enough for cache file names.
fn fnv1a(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Cache file for (path, mtime, size, maxEdge).
pub fn cache_file(cache_dir: &Path, path: &Path, max_edge: u32) -> Result<PathBuf, String> {
    let meta =
        std::fs::metadata(path).map_err(|e| format!("File not found: {} ({e})", path.display()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = format!(
        "{}|{}|{}|{}",
        path.to_string_lossy(),
        mtime,
        meta.len(),
        max_edge
    );
    Ok(cache_dir.join(format!("{:016x}_{}.jpg", fnv1a(key.as_bytes()), max_edge)))
}

/// Preview with on-disk cache. Cache failures are non-fatal.
pub fn get_preview_cached(
    cache_dir: Option<&Path>,
    path: &Path,
    max_edge: u32,
) -> Result<Vec<u8>, String> {
    let cached = cache_dir.and_then(|d| cache_file(d, path, max_edge).ok());
    if let Some(cf) = &cached {
        if let Ok(bytes) = std::fs::read(cf) {
            if !bytes.is_empty() {
                return Ok(bytes);
            }
        }
    }
    let bytes = make_preview(path, max_edge)?;
    if let Some(cf) = &cached {
        if let Some(dir) = cf.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = cf.with_extension(format!("tmp{}", std::process::id()));
        if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, cf).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
    Ok(bytes)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use image::{Rgb, RgbImage};

    pub fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "tych-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// JPEG bytes with a minimal EXIF APP1 segment carrying `orientation`.
    fn jpeg_with_orientation(w: u32, h: u32, orientation: u16) -> Vec<u8> {
        let img = RgbImage::from_pixel(w, h, Rgb([200, 10, 10]));
        let mut jpg = Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 90)
            .encode_image(&img)
            .unwrap();
        let jpg = jpg.into_inner();
        let mut tiff: Vec<u8> = b"MM\0\x2a\0\0\0\x08".to_vec();
        tiff.extend_from_slice(&[0, 1]); // 1 entry
        tiff.extend_from_slice(&[0x01, 0x12, 0, 3, 0, 0, 0, 1]);
        tiff.extend_from_slice(&orientation.to_be_bytes());
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&[0, 0, 0, 0]); // next IFD
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend_from_slice(&tiff);
        let len = (payload.len() + 2) as u16;
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&payload);
        out.extend_from_slice(&jpg[2..]); // skip original SOI
        out
    }

    #[test]
    fn oriented_dims_swap() {
        for o in 1..=4 {
            assert_eq!(oriented_dims(40, 30, o), (40, 30));
        }
        for o in 5..=8 {
            assert_eq!(oriented_dims(40, 30, o), (30, 40));
        }
    }

    #[test]
    fn apply_orientation_maps_pixels() {
        // 2x1 image: left red, right blue.
        let mut img = RgbImage::new(2, 1);
        img.put_pixel(0, 0, Rgb([255, 0, 0]));
        img.put_pixel(1, 0, Rgb([0, 0, 255]));
        let d = DynamicImage::ImageRgb8(img);
        // 6 = rotate 90 CW: red ends up on top.
        let r6 = apply_orientation(d.clone(), 6).to_rgb8();
        assert_eq!(r6.dimensions(), (1, 2));
        assert_eq!(r6.get_pixel(0, 0), &Rgb([255, 0, 0]));
        // 8 = rotate 270 CW: blue on top.
        let r8 = apply_orientation(d.clone(), 8).to_rgb8();
        assert_eq!(r8.dimensions(), (1, 2));
        assert_eq!(r8.get_pixel(0, 0), &Rgb([0, 0, 255]));
        let r2 = apply_orientation(d.clone(), 2).to_rgb8();
        assert_eq!(r2.get_pixel(0, 0), &Rgb([0, 0, 255]));
        let r5 = apply_orientation(d.clone(), 5).to_rgb8();
        assert_eq!(r5.dimensions(), (1, 2));
        assert_eq!(r5.get_pixel(0, 0), &Rgb([255, 0, 0]));
        let r7 = apply_orientation(d, 7).to_rgb8();
        assert_eq!(r7.get_pixel(0, 0), &Rgb([0, 0, 255]));
    }

    #[test]
    fn probe_reads_exif_orientation() {
        let dir = temp_dir("exif");
        for (o, expect) in [
            (1u16, (40, 24)),
            (6, (24, 40)),
            (8, (24, 40)),
            (3, (40, 24)),
        ] {
            let p = dir.join(format!("o{o}.jpg"));
            std::fs::write(&p, jpeg_with_orientation(40, 24, o)).unwrap();
            assert_eq!(read_orientation(&p), o as u32);
            let a = probe(p.to_str().unwrap()).unwrap();
            assert_eq!((a.width, a.height), expect, "orientation {o}");
            assert_eq!(a.name, format!("o{o}.jpg"));
            // Full decode agrees with the header probe.
            let img = open_oriented(&p).unwrap();
            assert_eq!((img.width(), img.height()), expect);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_reports_errors() {
        let dir = temp_dir("import");
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, "hello").unwrap();
        let good = dir.join("a.png");
        RgbImage::from_pixel(5, 3, Rgb([1, 2, 3]))
            .save(&good)
            .unwrap();
        let res = import_images(vec![
            good.to_string_lossy().into_owned(),
            txt.to_string_lossy().into_owned(),
            dir.join("nope.jpg").to_string_lossy().into_owned(),
        ]);
        assert_eq!(res.len(), 3);
        assert_eq!(
            res[0].asset.as_ref().map(|a| (a.width, a.height)),
            Some((5, 3))
        );
        assert!(res[1].error.is_some() && res[1].asset.is_none());
        assert!(res[2].error.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_downscales_and_caches() {
        let dir = temp_dir("preview");
        let p = dir.join("big.jpg");
        std::fs::write(&p, jpeg_with_orientation(400, 200, 6)).unwrap();
        let cache = dir.join("cache");
        let bytes = get_preview_cached(Some(&cache), &p, 100).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!((img.width(), img.height()), (50, 100));
        let cf = cache_file(&cache, &p, 100).unwrap();
        assert!(cf.is_file());
        assert_eq!(get_preview_cached(Some(&cache), &p, 100).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
