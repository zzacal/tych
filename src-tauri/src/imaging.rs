//! Image probing (header-only), EXIF orientation and preview generation (one decode per file, cached).

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use image::{DynamicImage, ImageReader, RgbImage};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AssetInfo {
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// EXIF DateTimeOriginal (fallback DateTime) as ISO 8601 local time, e.g. "2024-07-14T18:03:22".
    #[serde(rename = "takenAt", skip_serializing_if = "Option::is_none")]
    pub taken_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportResult {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<AssetInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn read_exif(path: &Path) -> Option<exif::Exif> {
    let file = File::open(path).ok()?;
    exif::Reader::new()
        .read_from_container(&mut BufReader::new(file))
        .ok()
}

fn exif_orientation(exif: &exif::Exif) -> u32 {
    exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .filter(|o| (1..=8).contains(o))
        .unwrap_or(1)
}

/// EXIF DateTimeOriginal, else DateTime, as "YYYY-MM-DDTHH:MM:SS". None when absent or malformed.
fn exif_taken_at(exif: &exif::Exif) -> Option<String> {
    [exif::Tag::DateTimeOriginal, exif::Tag::DateTime]
        .iter()
        .find_map(|&tag| {
            let f = exif.get_field(tag, exif::In::PRIMARY)?;
            let exif::Value::Ascii(v) = &f.value else {
                return None;
            };
            let dt = exif::DateTime::from_ascii(v.first()?).ok()?;
            let valid = dt.year > 0
                && (1..=12).contains(&dt.month)
                && (1..=31).contains(&dt.day)
                && dt.hour < 24
                && dt.minute < 60
                && dt.second < 61;
            valid.then(|| {
                format!(
                    "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
                    dt.year,
                    dt.month,
                    dt.day,
                    dt.hour,
                    dt.minute,
                    dt.second.min(59)
                )
            })
        })
}

/// EXIF orientation (1..=8) of a file; 1 when absent or unreadable.
pub fn read_orientation(path: &Path) -> u32 {
    read_exif(path).map(|e| exif_orientation(&e)).unwrap_or(1)
}

/// (orientation, takenAt) from one EXIF read (container header only, no image decode).
pub fn read_exif_meta(path: &Path) -> (u32, Option<String>) {
    match read_exif(path) {
        Some(e) => (exif_orientation(&e), exif_taken_at(&e)),
        None => (1, None),
    }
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

/// JPEG dimensions from the SOFn marker, reading only the marker segments before it (seeking over their
/// payloads, e.g. a large EXIF thumbnail). `None` if the stream is not a well-formed JPEG header.
pub fn jpeg_header_dims<R: Read + Seek>(r: &mut R) -> Option<(u32, u32)> {
    let mut b = [0u8; 2];
    r.read_exact(&mut b).ok()?;
    if b != [0xFF, 0xD8] {
        return None;
    }
    loop {
        // Marker: one or more 0xFF fill bytes followed by the marker code.
        let mut m = [0u8; 1];
        r.read_exact(&mut m).ok()?;
        if m[0] != 0xFF {
            return None;
        }
        let mut code = 0xFF;
        while code == 0xFF {
            r.read_exact(&mut m).ok()?;
            code = m[0];
        }
        match code {
            0x01 | 0xD0..=0xD7 => continue, // standalone markers
            0xD9 | 0xDA => return None,     // EOI / SOS before any SOF
            _ => {}
        }
        r.read_exact(&mut b).ok()?;
        let len = u16::from_be_bytes(b) as i64;
        if len < 2 {
            return None;
        }
        let is_sof = matches!(code, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF);
        if is_sof {
            let mut f = [0u8; 5];
            r.read_exact(&mut f).ok()?;
            let h = u16::from_be_bytes([f[1], f[2]]) as u32;
            let w = u16::from_be_bytes([f[3], f[4]]) as u32;
            return (w > 0 && h > 0).then_some((w, h));
        }
        r.seek(SeekFrom::Current(len - 2)).ok()?;
    }
}

/// Probe one file: header dimensions + EXIF orientation, no full decode. JPEGs are probed by reading only the
/// header segments (`image`'s JPEG decoder would read the whole file into memory first).
pub fn probe(path: &str) -> Result<AssetInfo, String> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(format!("File not found: {path}"));
    }
    let fast = File::open(p)
        .ok()
        .and_then(|f| jpeg_header_dims(&mut BufReader::with_capacity(16 * 1024, f)));
    let (w, h) = match fast {
        Some(d) => d,
        None => ImageReader::open(p)
            .map_err(|e| format!("Cannot open {}: {e}", file_name(p)))?
            .with_guessed_format()
            .map_err(|e| format!("Cannot read {}: {e}", file_name(p)))?
            .into_dimensions()
            .map_err(|e| format!("Not a supported image ({}): {e}", file_name(p)))?,
    };
    let (orientation, taken_at) = read_exif_meta(p);
    let (width, height) = oriented_dims(w, h, orientation);
    Ok(AssetInfo {
        path: path.to_string(),
        name: file_name(p),
        width,
        height,
        taken_at,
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

/// Standard preview sizes (long edge): one decode of the original fills both cache entries.
pub const PREVIEW_SIZES: [u32; 2] = [256, 2048];

/// Size fitting (w, h) into a max_edge square, aspect kept (unchanged when already small enough).
pub fn fit_dims(w: u32, h: u32, max_edge: u32) -> (u32, u32) {
    let long = w.max(h);
    if long <= max_edge {
        return (w, h);
    }
    let s = max_edge as f64 / long as f64;
    let d = |v: u32| ((v as f64 * s).round() as u32).clamp(1, max_edge);
    (d(w), d(h))
}

/// Fast SIMD downscale for previews (bilinear convolution with a proper support for large reductions — no
/// aliasing, much faster than Lanczos3). Export keeps `image`'s Lanczos3.
fn downscale(img: RgbImage, max_edge: u32) -> RgbImage {
    use fast_image_resize as fir;
    let (w, h) = img.dimensions();
    let (tw, th) = fit_dims(w, h, max_edge);
    if (tw, th) == (w, h) {
        return img;
    }
    let resized = fir::images::ImageRef::new(w, h, img.as_raw(), fir::PixelType::U8x3)
        .ok()
        .and_then(|src| {
            let mut dst = fir::images::Image::new(tw, th, fir::PixelType::U8x3);
            let opts = fir::ResizeOptions::new()
                .resize_alg(fir::ResizeAlg::Convolution(fir::FilterType::Bilinear));
            fir::Resizer::new().resize(&src, &mut dst, &opts).ok()?;
            RgbImage::from_raw(tw, th, dst.into_vec())
        });
    resized.unwrap_or_else(|| image::imageops::thumbnail(&img, tw, th))
}

/// JPEG q85 (4:2:0) via the SIMD `jpeg-encoder`; falls back to `image`'s encoder.
fn encode_preview(img: &RgbImage) -> Result<Vec<u8>, String> {
    let (w, h) = img.dimensions();
    if let (Ok(w16), Ok(h16)) = (u16::try_from(w), u16::try_from(h)) {
        let mut buf = Vec::with_capacity((w * h / 4) as usize);
        if jpeg_encoder::Encoder::new(&mut buf, 85)
            .encode(img.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgb)
            .is_ok()
        {
            return Ok(buf);
        }
    }
    let mut out = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85)
        .encode_image(img)
        .map_err(|e| format!("Cannot encode preview: {e}"))?;
    Ok(out.into_inner())
}

#[cfg(test)]
pub(crate) static DECODE_LOG: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Decode `path` ONCE and encode EXIF-rotated JPEG previews for every size in `sizes` (long edge <= size).
/// Sizes are produced largest first, each smaller one derived from the previous (already small) result.
pub fn make_previews(path: &Path, sizes: &[u32]) -> Result<HashMap<u32, Vec<u8>>, String> {
    let mut sizes: Vec<u32> = sizes.iter().map(|s| (*s).max(1)).collect();
    sizes.sort_unstable_by(|a, b| b.cmp(a));
    sizes.dedup();
    #[cfg(test)]
    DECODE_LOG
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(path.to_path_buf());
    let img = ImageReader::open(path)
        .map_err(|e| format!("Cannot open {}: {e}", file_name(path)))?
        .with_guessed_format()
        .map_err(|e| format!("Cannot read {}: {e}", file_name(path)))?
        .decode()
        .map_err(|e| format!("Cannot decode {}: {e}", file_name(path)))?
        .into_rgb8();
    let orientation = read_orientation(path);
    let mut out = HashMap::new();
    let mut cur: Option<RgbImage> = None;
    let mut full = Some(img);
    for s in sizes {
        // Rotate after the first (big) reduction: rotating a 2048 px image is far cheaper than the original.
        let next = match cur.take() {
            Some(c) => downscale(c, s),
            None => {
                let small = downscale(full.take().expect("decoded once"), s);
                apply_orientation(DynamicImage::ImageRgb8(small), orientation).into_rgb8()
            }
        };
        out.insert(s, encode_preview(&next)?);
        cur = Some(next);
    }
    Ok(out)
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

fn write_cache(cf: &Path, bytes: &[u8]) {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    if let Some(dir) = cf.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = cf.with_extension(format!("tmp{}-{n}", std::process::id()));
    if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, cf).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn read_cache(cache_dir: Option<&Path>, path: &Path, max_edge: u32) -> Option<Vec<u8>> {
    let cf = cache_file(cache_dir?, path, max_edge).ok()?;
    std::fs::read(cf).ok().filter(|b| !b.is_empty())
}

/// Results of one in-flight decode, shared with concurrent requests for the same path.
type Slot = Arc<Mutex<Option<Result<HashMap<u32, Arc<Vec<u8>>>, String>>>>;

static IN_FLIGHT: LazyLock<Mutex<HashMap<PathBuf, Slot>>> = LazyLock::new(Default::default);

/// Preview with on-disk cache. A miss decodes the original once and fills the requested size AND the standard
/// sizes (256, 2048). Concurrent requests for the same path wait for that decode instead of starting their own.
/// Cache failures are non-fatal.
pub fn get_preview_cached(
    cache_dir: Option<&Path>,
    path: &Path,
    max_edge: u32,
) -> Result<Vec<u8>, String> {
    let max_edge = max_edge.max(1);
    if let Some(bytes) = read_cache(cache_dir, path, max_edge) {
        return Ok(bytes);
    }
    let key = path.to_path_buf();
    let slot: Slot = IN_FLIGHT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(key.clone())
        .or_default()
        .clone();
    let result = (|| {
        let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
        match g.as_ref() {
            Some(Ok(m)) if m.contains_key(&max_edge) => return Ok(m[&max_edge].as_ref().clone()),
            Some(Err(e)) => return Err(e.clone()),
            _ => {}
        }
        // Another request may have finished (and released its slot) between our cache check and now.
        if let Some(bytes) = read_cache(cache_dir, path, max_edge) {
            return Ok(bytes);
        }
        let mut sizes = PREVIEW_SIZES.to_vec();
        sizes.push(max_edge);
        match make_previews(path, &sizes) {
            Ok(made) => {
                let entry = g.get_or_insert_with(|| Ok(HashMap::new()));
                let m = entry.as_mut().expect("checked above");
                for (s, bytes) in made {
                    if let Some(cf) = cache_dir.and_then(|d| cache_file(d, path, s).ok()) {
                        write_cache(&cf, &bytes);
                    }
                    m.insert(s, Arc::new(bytes));
                }
                Ok(m[&max_edge].as_ref().clone())
            }
            Err(e) => {
                *g = Some(Err(e.clone()));
                Err(e)
            }
        }
    })();
    // Last user of the slot removes it; later requests hit the disk cache.
    let mut map = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    if Arc::strong_count(&slot) == 2 {
        map.remove(&key);
    }
    drop(map);
    result
}

#[cfg(test)]
#[path = "preview_bench.rs"]
pub(crate) mod preview_bench;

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

    /// JPEG with an EXIF APP1 built from IFD0 entries plus an optional Exif sub-IFD (DateTimeOriginal).
    /// `datetime` goes into IFD0 DateTime (0x0132), `original` into ExifIFD DateTimeOriginal (0x9003).
    pub(crate) fn jpeg_with_exif_dates(
        w: u32,
        h: u32,
        orientation: Option<u16>,
        datetime: Option<&str>,
        original: Option<&str>,
    ) -> Vec<u8> {
        let img = RgbImage::from_pixel(w, h, Rgb([10, 200, 10]));
        let mut jpg = Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 90)
            .encode_image(&img)
            .unwrap();
        let jpg = jpg.into_inner();
        let ascii = |s: &str| {
            let mut v = s.as_bytes().to_vec();
            v.push(0);
            v
        };
        // (tag, type, count, value bytes) — values > 4 bytes go to a data area after the IFDs.
        let mut ifd0: Vec<(u16, u16, u32, Vec<u8>)> = Vec::new();
        if let Some(o) = orientation {
            ifd0.push((0x0112, 3, 1, o.to_be_bytes().to_vec()));
        }
        if let Some(d) = datetime {
            ifd0.push((0x0132, 2, d.len() as u32 + 1, ascii(d)));
        }
        let exif_ifd: Vec<(u16, u16, u32, Vec<u8>)> = original
            .map(|d| vec![(0x9003, 2, d.len() as u32 + 1, ascii(d))])
            .unwrap_or_default();
        if !exif_ifd.is_empty() {
            ifd0.push((0x8769, 4, 1, vec![0; 4])); // patched below
        }
        let ifd_len = |n: usize| 2 + 12 * n + 4;
        let ifd0_off = 8usize;
        let exif_off = ifd0_off + ifd_len(ifd0.len());
        let mut data_off = exif_off
            + if exif_ifd.is_empty() {
                0
            } else {
                ifd_len(exif_ifd.len())
            };
        if let Some(e) = ifd0.iter_mut().find(|e| e.0 == 0x8769) {
            e.3 = (exif_off as u32).to_be_bytes().to_vec();
        }
        let mut tiff: Vec<u8> = b"MM\0\x2a\0\0\0\x08".to_vec();
        let mut data: Vec<u8> = Vec::new();
        for ifd in [&ifd0, &exif_ifd] {
            if ifd.is_empty() {
                continue;
            }
            tiff.extend_from_slice(&(ifd.len() as u16).to_be_bytes());
            for (tag, ty, count, val) in ifd.iter() {
                tiff.extend_from_slice(&tag.to_be_bytes());
                tiff.extend_from_slice(&ty.to_be_bytes());
                tiff.extend_from_slice(&count.to_be_bytes());
                if val.len() <= 4 {
                    let mut v = val.clone();
                    v.resize(4, 0);
                    tiff.extend_from_slice(&v);
                } else {
                    tiff.extend_from_slice(&(data_off as u32).to_be_bytes());
                    data.extend_from_slice(val);
                    data_off += val.len();
                }
            }
            tiff.extend_from_slice(&[0, 0, 0, 0]); // next IFD
        }
        tiff.extend_from_slice(&data);
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend_from_slice(&tiff);
        let len = (payload.len() + 2) as u16;
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&payload);
        out.extend_from_slice(&jpg[2..]);
        out
    }

    #[test]
    fn import_reads_exif_capture_date() {
        let dir = temp_dir("takenat");
        let both = dir.join("both.jpg");
        std::fs::write(
            &both,
            jpeg_with_exif_dates(
                40,
                24,
                Some(6),
                Some("2025:01:02 03:04:05"),
                Some("2024:07:14 18:03:22"),
            ),
        )
        .unwrap();
        let only_dt = dir.join("dt.jpg");
        std::fs::write(
            &only_dt,
            jpeg_with_exif_dates(40, 24, None, Some("2023:12:31 23:59:58"), None),
        )
        .unwrap();
        let bad = dir.join("bad.jpg");
        std::fs::write(
            &bad,
            jpeg_with_exif_dates(40, 24, Some(1), Some("    :  :     :  :  "), None),
        )
        .unwrap();
        let none = dir.join("none.jpg");
        std::fs::write(&none, jpeg_with_orientation(40, 24, 1)).unwrap();
        let png = dir.join("p.png");
        RgbImage::from_pixel(4, 4, Rgb([1, 2, 3]))
            .save(&png)
            .unwrap();

        let res = import_images(
            [&both, &only_dt, &bad, &none, &png]
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
        );
        let a = |i: usize| res[i].asset.clone().unwrap();
        // DateTimeOriginal wins over DateTime; orientation still read from the same EXIF block.
        assert_eq!(a(0).taken_at.as_deref(), Some("2024-07-14T18:03:22"));
        assert_eq!((a(0).width, a(0).height), (24, 40));
        assert_eq!(a(1).taken_at.as_deref(), Some("2023-12-31T23:59:58"));
        assert_eq!(a(2).taken_at, None, "blank EXIF date");
        assert_eq!(a(3).taken_at, None, "EXIF without dates");
        assert_eq!(a(4).taken_at, None, "PNG without EXIF");
        // Serialised as camelCase `takenAt`, omitted when absent.
        let j = serde_json::to_value(&res[0]).unwrap();
        assert_eq!(j["asset"]["takenAt"], "2024-07-14T18:03:22");
        let j = serde_json::to_value(&res[3]).unwrap();
        assert!(j["asset"].get("takenAt").is_none());
        let _ = std::fs::remove_dir_all(&dir);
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

    #[test]
    fn jpeg_header_dims_matches_decoder() {
        for (w, h, o) in [(40u32, 24u32, 1u16), (17, 33, 6)] {
            let bytes = jpeg_with_orientation(w, h, o);
            assert_eq!(jpeg_header_dims(&mut Cursor::new(&bytes)), Some((w, h)));
        }
        // Not a JPEG / truncated
        assert_eq!(jpeg_header_dims(&mut Cursor::new(b"\x89PNG\r\n")), None);
        let bytes = jpeg_with_orientation(8, 8, 1);
        assert_eq!(jpeg_header_dims(&mut Cursor::new(&bytes[..30])), None);
    }

    fn decodes_of(p: &Path) -> usize {
        DECODE_LOG
            .lock()
            .unwrap()
            .iter()
            .filter(|q| q.as_path() == p)
            .count()
    }

    #[test]
    fn one_decode_fills_both_standard_sizes() {
        let dir = temp_dir("both");
        let p = dir.join("wide.jpg");
        std::fs::write(&p, jpeg_with_orientation(3000, 1000, 6)).unwrap();
        let cache = dir.join("cache");
        let small = get_preview_cached(Some(&cache), &p, 256).unwrap();
        assert_eq!(decodes_of(&p), 1);
        assert!(cache_file(&cache, &p, 2048).unwrap().is_file());
        let big = get_preview_cached(Some(&cache), &p, 2048).unwrap();
        assert_eq!(decodes_of(&p), 1, "2048 must come from the cache");
        let (s, b) = (
            image::load_from_memory(&small).unwrap(),
            image::load_from_memory(&big).unwrap(),
        );
        // 3000x1000 rotated by EXIF 6 -> 1000x3000 upright
        assert_eq!((b.width(), b.height()), (683, 2048));
        assert_eq!((s.width(), s.height()), (85, 256));
        let px = s.to_rgb8().get_pixel(40, 128).0;
        assert!(px[0] > 170 && px[1] < 60 && px[2] < 60, "{px:?}");
        // A non-standard size is generated (and cached) too.
        let odd = get_preview_cached(Some(&cache), &p, 100).unwrap();
        let o = image::load_from_memory(&odd).unwrap();
        assert_eq!(o.height(), 100);
        assert!(cache_file(&cache, &p, 100).unwrap().is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_requests_share_one_decode() {
        let dir = temp_dir("concurrent");
        let p = dir.join("c.jpg");
        std::fs::write(&p, jpeg_with_orientation(2600, 1800, 1)).unwrap();
        let cache = dir.join("cache");
        let outs: Vec<Vec<u8>> = std::thread::scope(|sc| {
            let hs: Vec<_> = (0..8)
                .map(|i| {
                    let (p, cache) = (&p, &cache);
                    sc.spawn(move || {
                        get_preview_cached(Some(cache), p, if i % 2 == 0 { 256 } else { 2048 })
                            .unwrap()
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert_eq!(decodes_of(&p), 1);
        for (i, o) in outs.iter().enumerate() {
            let img = image::load_from_memory(o).unwrap();
            assert_eq!(img.width(), if i % 2 == 0 { 256 } else { 2048 });
        }
        assert!(IN_FLIGHT.lock().unwrap().get(&p).is_none(), "slot released");
        // Without a cache dir it still works (decodes again, nothing to share).
        let b = get_preview_cached(None, &p, 64).unwrap();
        assert_eq!(image::load_from_memory(&b).unwrap().width(), 64);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_file_preview_errors() {
        let dir = temp_dir("missing");
        let p = dir.join("gone.jpg");
        assert!(get_preview_cached(Some(&dir), &p, 256).is_err());
        assert!(IN_FLIGHT.lock().unwrap().get(&p).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
