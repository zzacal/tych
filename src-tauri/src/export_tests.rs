//! Unit tests for export.rs (kept in a separate file for size).

use super::*;
use crate::imaging::tests::temp_dir;
use image::{Rgb, RgbImage};
use std::sync::atomic::AtomicBool;

const RED: [u8; 3] = [255, 0, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const GREEN: [u8; 3] = [0, 255, 0];
const WHITE: [u8; 3] = [255, 255, 255];
const BLACK: [u8; 3] = [0, 0, 0];

fn near(px: &Rgba<u8>, c: [u8; 3]) -> bool {
    near_tol(px, c, 8)
}

fn near_tol(px: &Rgba<u8>, c: [u8; 3], tol: i32) -> bool {
    (0..3).all(|i| (px[i] as i32 - c[i] as i32).abs() <= tol)
}

fn req(doc_w: f64, doc_h: f64, long_edge: u32, layers: Vec<ExportLayer>) -> ExportRequest {
    ExportRequest {
        doc_width: doc_w,
        doc_height: doc_h,
        background: "#00ff00".into(),
        long_edge,
        format: ExportFormat::Png,
        quality: 90,
        ppi: None,
        out_path: String::new(),
        layers,
        to_clipboard: false,
    }
}

fn photo_layer(frame: FrameRect, path: &Path, ox: f64) -> ExportPhoto {
    ExportPhoto {
        frame,
        path: path.to_string_lossy().into_owned(),
        crop: CropSpec {
            zoom: 1.0,
            offset_x: ox,
            offset_y: 0.5,
        },
        fit: PhotoFit::Cover,
        adjust: Adjust::default(),
        style: Style::default(),
    }
}

fn fr(x: f64, y: f64, w: f64, h: f64) -> FrameRect {
    FrameRect {
        x,
        y,
        w,
        h,
        rotation: 0.0,
    }
}

fn cell(x: f64, y: f64, w: f64, h: f64, path: &Path, ox: f64) -> ExportLayer {
    ExportLayer::Photo(photo_layer(fr(x, y, w, h), path, ox))
}

fn solid(dir: &Path, name: &str, w: u32, h: u32, c: [u8; 3]) -> std::path::PathBuf {
    let p = dir.join(name);
    RgbImage::from_pixel(w, h, Rgb(c)).save(&p).unwrap();
    p
}

fn halves(dir: &Path) -> std::path::PathBuf {
    let p = dir.join("halves.png");
    let mut src = RgbImage::new(200, 100);
    for (x, _, px) in src.enumerate_pixels_mut() {
        *px = Rgb(if x < 100 { RED } else { BLUE });
    }
    src.save(&p).unwrap();
    p
}

fn render1(doc: f64, layer: ExportPhoto, bg: &str) -> RgbaImage {
    let mut r = req(doc, doc, doc as u32, vec![ExportLayer::Photo(layer)]);
    r.background = bg.into();
    render(&r, |_, _| {}).unwrap()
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
    let p = photo_placement(c, 200.0, 100.0, CropSpec::default());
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
    let a = solid(&dir, "red.png", 64, 48, RED);
    let b = solid(&dir, "blue.png", 30, 90, BLUE);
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
    let p = halves(&dir);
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
fn same_path_decoded_once_and_reused() {
    let dir = temp_dir("reuse");
    let a = solid(&dir, "red.png", 10, 10, RED);
    let layers = (0..6)
        .map(|i| cell(i as f64 * 10.0, 0.0, 10.0, 10.0, &a, 0.5))
        .collect();
    let img = render(&req(60.0, 10.0, 60, layers), |_, _| {}).unwrap();
    for i in 0..6 {
        assert!(near(img.get_pixel(i * 10 + 5, 5), RED));
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rotation_90_maps_pixels() {
    let dir = temp_dir("rot");
    // 100x50 source: top-left red, bottom-left white, top-right blue, bottom-right black.
    let p = dir.join("quad.png");
    let mut src = RgbImage::new(100, 50);
    for (x, y, px) in src.enumerate_pixels_mut() {
        *px = Rgb(match (x < 50, y < 25) {
            (true, true) => RED,
            (true, false) => WHITE,
            (false, true) => BLUE,
            (false, false) => BLACK,
        });
    }
    src.save(&p).unwrap();
    // Frame centred at (100,100); rotated 90° CW it covers x 75..125, y 50..150.
    let mut l = photo_layer(fr(50.0, 75.0, 100.0, 50.0), &p, 0.5);
    l.frame.rotation = 90.0;
    let img = render1(200.0, l.clone(), "#00ff00");
    // CW: the left of the image goes to the top, the top of the image goes to the right.
    assert!(
        near(img.get_pixel(112, 75), RED),
        "{:?}",
        img.get_pixel(112, 75)
    );
    assert!(near(img.get_pixel(87, 75), WHITE));
    assert!(near(img.get_pixel(112, 125), BLUE));
    assert!(near(img.get_pixel(87, 125), BLACK));
    // Where the unrotated frame would be, but the rotated one isn't: background.
    assert!(near(img.get_pixel(60, 100), GREEN));
    assert!(near(img.get_pixel(140, 100), GREEN));
    assert!(near(img.get_pixel(100, 45), GREEN));
    // -270 == 90
    l.frame.rotation = -270.0;
    let img2 = render1(200.0, l.clone(), "#00ff00");
    assert!(near(img2.get_pixel(112, 75), RED));
    // 360 == 0: identical to the axis-aligned path.
    l.frame.rotation = 360.0;
    let a = render1(200.0, l.clone(), "#00ff00");
    l.frame.rotation = 0.0;
    let b = render1(200.0, l, "#00ff00");
    assert_eq!(a, b);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rotation_45_stays_inside_rotated_square() {
    let dir = temp_dir("rot45");
    let p = solid(&dir, "red.png", 64, 64, RED);
    let mut l = photo_layer(fr(50.0, 50.0, 100.0, 100.0), &p, 0.5);
    l.frame.rotation = 45.0;
    let img = render1(200.0, l, "#00ff00");
    assert!(near(img.get_pixel(100, 100), RED));
    // Unrotated corner (52,52) is outside the diamond; diamond tip at (100, 100-70.7) inside.
    assert!(near(img.get_pixel(52, 52), GREEN));
    assert!(near(img.get_pixel(100, 33), RED));
    assert!(near(img.get_pixel(100, 25), GREEN));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn radius_corners_show_background() {
    let dir = temp_dir("radius");
    let p = solid(&dir, "red.png", 100, 100, RED);
    let mut l = photo_layer(fr(0.0, 0.0, 100.0, 100.0), &p, 0.5);
    l.style.radius = 30.0;
    let img = render1(100.0, l.clone(), "#00ff00");
    for (x, y) in [(1, 1), (98, 1), (1, 98), (98, 98)] {
        assert!(near(img.get_pixel(x, y), GREEN), "corner {x},{y}");
    }
    for (x, y) in [(50, 50), (50, 1), (1, 50), (98, 50), (50, 98), (20, 20)] {
        assert!(near(img.get_pixel(x, y), RED), "inside {x},{y}");
    }
    // Anti-aliased: a pixel on the arc is a blend, neither pure colour.
    // Arc point at 45°: centre (30,30), r 30 -> (8.79, 8.79).
    let px = img.get_pixel(8, 8);
    assert!(px[0] > 20 && px[1] > 20, "{px:?}");
    // Rotated too.
    l.frame.rotation = 90.0;
    let img = render1(100.0, l, "#00ff00");
    assert!(near(img.get_pixel(2, 2), GREEN));
    assert!(near(img.get_pixel(50, 50), RED));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn border_colour_at_edge() {
    let dir = temp_dir("border");
    let p = solid(&dir, "red.png", 80, 80, RED);
    let mut l = photo_layer(fr(10.0, 10.0, 80.0, 80.0), &p, 0.5);
    l.style.border_width = 5.0;
    l.style.border_color = "#0000ff".into();
    let img = render1(100.0, l.clone(), "#00ff00");
    for (x, y) in [
        (10, 50),
        (12, 50),
        (50, 12),
        (87, 50),
        (50, 89),
        (10, 10),
        (89, 89),
    ] {
        assert!(
            near(img.get_pixel(x, y), BLUE),
            "border {x},{y}: {:?}",
            img.get_pixel(x, y)
        );
    }
    for (x, y) in [(50, 50), (16, 50), (50, 84)] {
        assert!(near(img.get_pixel(x, y), RED), "inside {x},{y}");
    }
    assert!(near(img.get_pixel(5, 50), GREEN));
    assert!(near(img.get_pixel(95, 50), GREEN));
    // With radius: the border follows the rounded corner, corner itself is background.
    l.style.radius = 20.0;
    let img = render1(100.0, l, "#00ff00");
    assert!(near(img.get_pixel(11, 11), GREEN));
    assert!(near(img.get_pixel(12, 50), BLUE));
    // On the 45° diagonal, just inside the arc (centre (30,30), r 20 -> arc at 15.86): border.
    assert!(
        near(img.get_pixel(17, 17), BLUE),
        "{:?}",
        img.get_pixel(17, 17)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn shadow_darkens_offset_region() {
    let dir = temp_dir("shadow");
    let p = solid(&dir, "red.png", 40, 40, RED);
    let mut l = photo_layer(fr(20.0, 20.0, 40.0, 40.0), &p, 0.5);
    let control = render1(100.0, l.clone(), "#ffffff");
    l.style.shadow = Shadow {
        enabled: true,
        color: "#000000".into(),
        opacity: 0.5,
        blur: 4.0,
        offset_x: 20.0,
        offset_y: 20.0,
    };
    let img = render1(100.0, l.clone(), "#ffffff");
    // Inside the offset shadow, outside the photo.
    let (s, c) = (img.get_pixel(70, 70), control.get_pixel(70, 70));
    assert!(near(c, WHITE));
    assert!(s[0] < 150 && s[0] > 100, "shadow {s:?}"); // ~ 50% black over white
    // Photo itself unchanged; far away unchanged.
    assert_eq!(img.get_pixel(40, 40), control.get_pixel(40, 40));
    assert!(near(img.get_pixel(5, 95), WHITE));
    assert!(near(img.get_pixel(95, 5), WHITE));
    // Blurred edge: shadow edge at x=80 is a soft transition.
    let e = img.get_pixel(80, 60)[0];
    assert!(e > 140 && e < 230, "edge {e}");
    // Offset is screen-space: with a 90° rotation the shadow is still to the bottom-right.
    l.frame.rotation = 90.0;
    let rot = render1(100.0, l.clone(), "#ffffff");
    assert!(rot.get_pixel(70, 70)[0] < 150);
    assert!(near(rot.get_pixel(30, 40), RED)); // photo still covers its square
    assert!(near(rot.get_pixel(10, 70), WHITE));
    // Disabled → identical to control.
    l.frame.rotation = 0.0;
    l.style.shadow.enabled = false;
    assert_eq!(render1(100.0, l, "#ffffff"), control);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn opacity_half_blends() {
    let dir = temp_dir("opacity");
    let p = solid(&dir, "red.png", 50, 50, RED);
    let mut l = photo_layer(fr(0.0, 0.0, 100.0, 100.0), &p, 0.5);
    l.style.opacity = 0.5;
    let img = render1(100.0, l.clone(), "#00ff00");
    assert!(
        near_tol(img.get_pixel(50, 50), [128, 127, 0], 2),
        "{:?}",
        img.get_pixel(50, 50)
    );
    l.frame.rotation = 30.0;
    let img = render1(100.0, l.clone(), "#00ff00");
    assert!(
        near_tol(img.get_pixel(50, 50), [128, 127, 0], 2),
        "{:?}",
        img.get_pixel(50, 50)
    );
    l.style.opacity = 0.0;
    let img = render1(100.0, l, "#00ff00");
    assert!(near_tol(img.get_pixel(50, 50), GREEN, 0));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn adjust_matches_ts_formula() {
    let close = |a: [f64; 3], b: [f64; 3]| (0..3).all(|i| (a[i] - b[i]).abs() < 1e-9);
    let adj = |brightness, contrast, saturation, grayscale| Adjust {
        brightness,
        contrast,
        saturation,
        grayscale,
        ..Adjust::default()
    };
    // Expected values computed by hand from applyAdjustPixel in src/model.ts, input (0.6, 0.4, 0.2).
    // brightness 0.2 -> (0.8, 0.6, 0.4); contrast 0.5 (k=1.5) -> (0.95, 0.65, 0.35)
    assert!(close(
        apply_adjust_pixel(0.6, 0.4, 0.2, &adj(0.2, 0.5, 0.0, false)),
        [0.95, 0.65, 0.35]
    ));
    // + saturation -1: all = luma 0.2126*0.95 + 0.7152*0.65 + 0.0722*0.35 = 0.69212
    assert!(close(
        apply_adjust_pixel(0.6, 0.4, 0.2, &adj(0.2, 0.5, -1.0, false)),
        [0.69212; 3]
    ));
    // + saturation 0.5 (s=1.5): r = 0.69212 + 0.25788*1.5 = 1.07894 -> clamp 1; g = 0.62894; b = 0.17894
    assert!(close(
        apply_adjust_pixel(0.6, 0.4, 0.2, &adj(0.2, 0.5, 0.5, false)),
        [1.0, 0.62894, 0.17894]
    ));
    // grayscale only: 0.2126*0.6 + 0.7152*0.4 + 0.0722*0.2 = 0.42808
    assert!(close(
        apply_adjust_pixel(0.6, 0.4, 0.2, &adj(0.0, 0.0, 0.0, true)),
        [0.42808; 3]
    ));
    // brightness clamps: 0.9 + 0.2 = 1.1 -> 1; contrast -1 flattens to 0.5.
    assert!(close(
        apply_adjust_pixel(0.9, 0.1, 0.5, &adj(0.2, 0.0, 0.0, false)),
        [1.0, 0.3, 0.7]
    ));
    assert!(close(
        apply_adjust_pixel(0.9, 0.1, 0.5, &adj(0.0, -1.0, 0.0, false)),
        [0.5; 3]
    ));

    // End to end: (153,102,51) = (0.6,0.4,0.2) -> 0.69212*255 = 176.49 -> 176.
    let dir = temp_dir("adjust");
    let p = solid(&dir, "c.png", 20, 20, [153, 102, 51]);
    let mut l = photo_layer(fr(0.0, 0.0, 20.0, 20.0), &p, 0.5);
    l.adjust = adj(0.2, 0.5, -1.0, true);
    let img = render1(20.0, l.clone(), "#00ff00");
    assert_eq!(img.get_pixel(10, 10).0, [176, 176, 176, 255]);
    // (0.95, 0.65, 0.35)*255 = (242.25, 165.75, 89.25) -> (242, 166, 89)
    l.adjust = adj(0.2, 0.5, 0.0, false);
    let img = render1(20.0, l, "#00ff00");
    assert_eq!(img.get_pixel(10, 10).0, [242, 166, 89, 255]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn flip_x_swaps_sides() {
    let dir = temp_dir("flip");
    let p = halves(&dir);
    let mut l = photo_layer(fr(0.0, 0.0, 200.0, 100.0), &p, 0.5);
    let r = |l: &ExportPhoto| {
        render(
            &req(200.0, 100.0, 200, vec![ExportLayer::Photo(l.clone())]),
            |_, _| {},
        )
        .unwrap()
    };
    let plain = r(&l);
    assert!(near(plain.get_pixel(20, 50), RED));
    assert!(near(plain.get_pixel(180, 50), BLUE));
    l.adjust.flip_x = true;
    let flipped = r(&l);
    assert!(near(flipped.get_pixel(20, 50), BLUE));
    assert!(near(flipped.get_pixel(180, 50), RED));
    // Flip happens before cropping: crop offset 0 on a narrow frame shows the flipped image's left = blue.
    let mut narrow = photo_layer(fr(0.0, 0.0, 50.0, 100.0), &p, 0.0);
    narrow.adjust.flip_x = true;
    let img = render(
        &req(50.0, 100.0, 100, vec![ExportLayer::Photo(narrow)]),
        |_, _| {},
    )
    .unwrap();
    assert!(near(img.get_pixel(25, 50), BLUE));
    // flipY on a top/bottom split.
    let tb = dir.join("tb.png");
    let mut src = RgbImage::new(100, 100);
    for (_, y, px) in src.enumerate_pixels_mut() {
        *px = Rgb(if y < 50 { RED } else { BLUE });
    }
    src.save(&tb).unwrap();
    let mut v = photo_layer(fr(0.0, 0.0, 100.0, 100.0), &tb, 0.5);
    v.adjust.flip_y = true;
    let img = render1(100.0, v, "#00ff00");
    assert!(near(img.get_pixel(50, 10), BLUE));
    assert!(near(img.get_pixel(50, 90), RED));
    let _ = std::fs::remove_dir_all(&dir);
}

fn png_b64(img: &RgbaImage) -> String {
    let mut bytes = std::io::Cursor::new(Vec::new());
    img.write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    base64::engine::general_purpose::STANDARD.encode(bytes.into_inner())
}

#[test]
fn raster_layer_placement_and_alpha() {
    // 20x10 PNG: left half opaque blue, right half red at alpha 128.
    let mut src = RgbaImage::new(20, 10);
    for (x, _, px) in src.enumerate_pixels_mut() {
        *px = if x < 10 {
            Rgba([0, 0, 255, 255])
        } else {
            Rgba([255, 0, 0, 128])
        };
    }
    let layer = |x, y| {
        ExportLayer::Raster(ExportRaster {
            x,
            y,
            w: 20.0,
            h: 10.0,
            png_base64: png_b64(&src),
        })
    };
    // k = 1: no resize, placed at (10,20).
    let img = render(&req(100.0, 100.0, 100, vec![layer(10.0, 20.0)]), |_, _| {}).unwrap();
    assert_eq!(img.get_pixel(10, 20).0, [0, 0, 255, 255]);
    assert_eq!(img.get_pixel(19, 29).0, [0, 0, 255, 255]);
    assert!(
        near_tol(img.get_pixel(25, 25), [128, 127, 0], 1),
        "{:?}",
        img.get_pixel(25, 25)
    );
    assert_eq!(img.get_pixel(9, 25).0, [0, 255, 0, 255]);
    assert_eq!(img.get_pixel(30, 25).0, [0, 255, 0, 255]);
    assert_eq!(img.get_pixel(15, 30).0, [0, 255, 0, 255]);
    // k = 2: resized to 40x20 at (20,40), alpha preserved.
    let img = render(&req(100.0, 100.0, 200, vec![layer(10.0, 20.0)]), |_, _| {}).unwrap();
    assert!(near_tol(img.get_pixel(25, 50), BLUE, 2));
    assert!(
        near_tol(img.get_pixel(52, 50), [128, 127, 0], 3),
        "{:?}",
        img.get_pixel(52, 50)
    );
    assert!(near_tol(img.get_pixel(18, 50), GREEN, 0));
    assert!(near_tol(img.get_pixel(62, 50), GREEN, 0));
    // Partly off-canvas: clipped, no panic; data: prefix tolerated.
    let mut r = req(
        100.0,
        100.0,
        100,
        vec![layer(-5.0, -5.0), layer(95.0, 95.0)],
    );
    if let ExportLayer::Raster(ras) = &mut r.layers[1] {
        ras.png_base64 = format!("data:image/png;base64,{}", ras.png_base64);
    }
    let img = render(&r, |_, _| {}).unwrap();
    assert_eq!(img.get_pixel(0, 0).0, [0, 0, 255, 255]);
    assert_eq!(img.get_pixel(99, 99).0, [0, 0, 255, 255]);
    // Bad data is an error.
    let bad = req(
        10.0,
        10.0,
        10,
        vec![ExportLayer::Raster(ExportRaster {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
            png_base64: "!!!".into(),
        })],
    );
    assert!(render(&bad, |_, _| {}).is_err());
}

#[test]
fn layers_composite_bottom_to_top() {
    let dir = temp_dir("order");
    let a = solid(&dir, "red.png", 10, 10, RED);
    let mut top = RgbaImage::new(10, 10);
    top.pixels_mut().for_each(|p| *p = Rgba([0, 0, 255, 255]));
    let r = req(
        20.0,
        20.0,
        20,
        vec![
            cell(0.0, 0.0, 20.0, 20.0, &a, 0.5),
            ExportLayer::Raster(ExportRaster {
                x: 5.0,
                y: 5.0,
                w: 10.0,
                h: 10.0,
                png_base64: png_b64(&top),
            }),
        ],
    );
    let img = render(&r, |_, _| {}).unwrap();
    assert!(near(img.get_pixel(1, 1), RED));
    assert!(near(img.get_pixel(10, 10), BLUE));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn background_parsing() {
    for t in ["transparent", "TRANSPARENT", "", "  ", "none", "None"] {
        assert_eq!(parse_background(t).unwrap(), None, "{t:?}");
    }
    assert_eq!(parse_background("#102030").unwrap(), Some([16, 32, 48]));
    assert!(parse_background("nope").is_err());
}

/// Red photo on the left half, a half-transparent blue raster on the right, rest empty.
fn transparent_req(dir: &Path) -> ExportRequest {
    let a = solid(dir, "red.png", 10, 10, RED);
    let mut ras = RgbaImage::new(10, 10);
    ras.pixels_mut().for_each(|p| *p = Rgba([0, 0, 255, 128]));
    let mut r = req(
        40.0,
        20.0,
        40,
        vec![
            cell(0.0, 0.0, 10.0, 10.0, &a, 0.5),
            ExportLayer::Raster(ExportRaster {
                x: 20.0,
                y: 0.0,
                w: 10.0,
                h: 10.0,
                png_base64: png_b64(&ras),
            }),
            // half-transparent blue over the opaque red photo
            ExportLayer::Raster(ExportRaster {
                x: 5.0,
                y: 0.0,
                w: 10.0,
                h: 10.0,
                png_base64: png_b64(&ras),
            }),
        ],
    );
    r.background = "transparent".into();
    r
}

#[test]
fn transparent_background_renders_alpha() {
    let dir = temp_dir("transparent");
    let r = transparent_req(&dir);
    let img = render(&r, |_, _| {}).unwrap();
    assert_eq!(
        img.get_pixel(35, 15).0[3],
        0,
        "empty area fully transparent"
    );
    assert_eq!(img.get_pixel(2, 5).0, [255, 0, 0, 255], "photo opaque");
    // Straight-alpha colour kept for the half-transparent raster over nothing.
    let px = img.get_pixel(25, 5).0;
    assert!(
        (px[3] as i32 - 128).abs() <= 1 && px[2] >= 250 && px[0] <= 2,
        "{px:?}"
    );
    // Over the opaque photo the result is opaque and blended.
    let px = img.get_pixel(7, 5).0;
    assert_eq!(px[3], 255);
    assert!(near_tol(img.get_pixel(7, 5), [127, 0, 128], 2), "{px:?}");
    // Raster over nothing next to the photo (x 10..15): half transparent.
    assert!((img.get_pixel(12, 5).0[3] as i32 - 128).abs() <= 1);
    // An opaque colour background is unchanged: alpha 255 everywhere.
    let mut opaque = r.clone();
    opaque.background = "#00ff00".into();
    let o = render(&opaque, |_, _| {}).unwrap();
    assert!(o.pixels().all(|p| p[3] == 255));
    assert_eq!(o.get_pixel(35, 15).0, [0, 255, 0, 255]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn transparent_export_formats() {
    let dir = temp_dir("transparent-out");
    let base = transparent_req(&dir);
    let out = |fmt: ExportFormat, ext: &str| {
        let mut r = base.clone();
        r.format = fmt;
        r.quality = 95;
        r.out_path = dir
            .join(format!("out.{ext}"))
            .to_string_lossy()
            .into_owned();
        export(&r, |_, _| {}).unwrap();
        image::open(&r.out_path).unwrap()
    };
    // PNG keeps alpha.
    {
        let img = out(ExportFormat::Png, "png");
        assert!(img.color().has_alpha(), "png must have alpha");
        let img = img.to_rgba8();
        assert_eq!(img.get_pixel(35, 15).0[3], 0, "png");
        assert_eq!(img.get_pixel(2, 5).0, [255, 0, 0, 255], "png");
        assert!((img.get_pixel(25, 5).0[3] as i32 - 128).abs() <= 1, "png");
    }
    // JPEG flattens onto white.
    let img = out(ExportFormat::Jpeg, "jpg");
    assert!(!img.color().has_alpha());
    let img = img.to_rgba8();
    assert!(
        near(img.get_pixel(35, 15), WHITE),
        "{:?}",
        img.get_pixel(35, 15)
    );
    assert!(near(img.get_pixel(2, 5), RED));
    // 50% blue over white
    assert!(
        near_tol(img.get_pixel(25, 5), [127, 127, 255], 10),
        "{:?}",
        img.get_pixel(25, 5)
    );
    // Opaque background still writes RGB PNGs.
    let mut r = base.clone();
    r.background = "#ffffff".into();
    r.out_path = dir.join("opaque.png").to_string_lossy().into_owned();
    export(&r, |_, _| {}).unwrap();
    assert!(!image::open(&r.out_path).unwrap().color().has_alpha());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn jpeg_quality_honoured() {
    let dir = temp_dir("jpegq");
    let p = dir.join("noise.png");
    let mut src = RgbImage::new(64, 64);
    for (x, y, px) in src.enumerate_pixels_mut() {
        *px = Rgb([
            (x * 37 % 256) as u8,
            (y * 91 % 256) as u8,
            ((x ^ y) * 13 % 256) as u8,
        ]);
    }
    src.save(&p).unwrap();
    let size = |q: u8| {
        let mut r = req(64.0, 64.0, 256, vec![cell(0.0, 0.0, 64.0, 64.0, &p, 0.5)]);
        r.format = ExportFormat::Jpeg;
        r.quality = q;
        r.out_path = dir.join(format!("q{q}.jpg")).to_string_lossy().into_owned();
        export(&r, |_, _| {}).unwrap();
        std::fs::metadata(&r.out_path).unwrap().len()
    };
    assert!(size(20) < size(95));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn request_deserializes_api_shape() {
    // Shape of ExportRequest in src/api.ts (photo + raster layers).
    let json = r##"{"docWidth":3000,"docHeight":2000,"background":"#ffffff","longEdge":1080,
        "format":"png","quality":92,"outPath":"C:/x.png",
        "layers":[
          {"kind":"photo","frame":{"x":10,"y":20,"w":300,"h":200,"rotation":-15.5},"path":"a.jpg",
           "crop":{"zoom":1.5,"offsetX":0.5,"offsetY":0.25},
           "adjust":{"brightness":0.2,"contrast":-0.1,"saturation":0,"grayscale":true,"flipX":true,"flipY":false},
           "style":{"opacity":0.8,"borderWidth":12,"borderColor":"#ff0000","radius":24,
             "shadow":{"enabled":true,"color":"#000000","opacity":0.35,"blur":30,"offsetX":0,"offsetY":12}}},
          {"kind":"raster","x":5,"y":6,"w":7,"h":8,"pngBase64":"iVBORw0KGgo="}
        ]}"##;
    let r: ExportRequest = serde_json::from_str(json).unwrap();
    assert_eq!(r.format, ExportFormat::Png);
    assert_eq!(r.long_edge, 1080);
    assert_eq!(r.layers.len(), 2);
    match &r.layers[0] {
        ExportLayer::Photo(p) => {
            assert_eq!(p.frame.rotation, -15.5);
            assert_eq!(p.crop.offset_y, 0.25);
            assert!(p.adjust.flip_x && p.adjust.grayscale && !p.adjust.flip_y);
            assert_eq!(p.adjust.contrast, -0.1);
            assert_eq!(p.style.border_width, 12.0);
            assert_eq!(p.style.border_color, "#ff0000");
            assert_eq!(p.style.radius, 24.0);
            assert!(p.style.shadow.enabled);
            assert_eq!(p.style.shadow.offset_y, 12.0);
        }
        _ => panic!("expected photo"),
    }
    match &r.layers[1] {
        ExportLayer::Raster(x) => {
            assert_eq!((x.x, x.y, x.w, x.h), (5.0, 6.0, 7.0, 8.0));
            assert_eq!(x.png_base64, "iVBORw0KGgo=");
        }
        _ => panic!("expected raster"),
    }
    let jpg: ExportRequest = serde_json::from_str(
        r##"{"docWidth":1,"docHeight":1,"background":"#000","longEdge":1,"format":"jpeg","quality":1,"outPath":"","layers":[]}"##,
    )
    .unwrap();
    assert_eq!(jpg.format, ExportFormat::Jpeg);
    assert!(serde_json::from_str::<ExportRequest>(r#"{"docWidth":1}"#).is_err());
}

/// Timing of a large export: `cargo test --release large_export_timing -- --ignored --nocapture`.
#[test]
#[ignore]
fn large_export_timing() {
    let dir = temp_dir("large");
    let mut layers = Vec::new();
    for i in 0..10u32 {
        let p = dir.join(format!("p{i}.jpg"));
        let mut img = RgbImage::new(4000, 3000);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgb([
                (x / 16 + i * 20) as u8,
                (y / 12) as u8,
                ((x + y) / 30) as u8,
            ]);
        }
        img.save(&p).unwrap();
        let (col, row) = ((i % 4) as f64, (i / 4) as f64);
        let mut l = photo_layer(
            fr(60.0 + col * 720.0, 60.0 + row * 720.0, 660.0, 495.0),
            &p,
            0.5,
        );
        l.frame.rotation = if i % 2 == 0 { 0.0 } else { 7.0 };
        l.style.radius = 20.0;
        l.style.border_width = 10.0;
        l.style.shadow.enabled = true;
        l.adjust.brightness = 0.05;
        layers.push(ExportLayer::Photo(l));
    }
    let mut r = req(3000.0, 2250.0, 6000, layers);
    r.format = ExportFormat::Jpeg;
    r.out_path = dir.join("out.jpg").to_string_lossy().into_owned();
    let t = std::time::Instant::now();
    let img = render(&r, |_, _| {}).unwrap();
    let t_render = t.elapsed();
    encode_to_file(&img, r.format, 92, None, Path::new(&r.out_path)).unwrap();
    println!(
        "large export {}x{}: render {:?}, total incl. jpeg encode {:?}",
        img.width(),
        img.height(),
        t_render,
        t.elapsed()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------------------------------------------
// v4: contain fit, clipboard
// ---------------------------------------------------------------------------------------------------------------

#[test]
fn placement_contain_matches_ts() {
    let c = Rect {
        x: 10.0,
        y: 20.0,
        w: 100.0,
        h: 100.0,
    };
    let p = photo_placement_fit(c, 200.0, 100.0, CropSpec::default(), PhotoFit::Contain);
    assert_eq!(
        p,
        Rect {
            x: 10.0,
            y: 45.0,
            w: 100.0,
            h: 50.0
        }
    );
    // offsetY 0 puts the letterboxed photo at the top; zoom 2 makes it overflow like cover.
    let crop = CropSpec {
        zoom: 2.0,
        offset_x: 0.5,
        offset_y: 0.0,
    };
    let p = photo_placement_fit(c, 200.0, 100.0, crop, PhotoFit::Contain);
    assert_eq!(
        p,
        Rect {
            x: -40.0,
            y: 20.0,
            w: 200.0,
            h: 100.0
        }
    );
    // Cover stays what photo_placement always returned.
    assert_eq!(
        photo_placement_fit(c, 200.0, 100.0, CropSpec::default(), PhotoFit::Cover),
        photo_placement(c, 200.0, 100.0, CropSpec::default())
    );
}

#[test]
fn contain_leaves_transparent_bars() {
    let dir = temp_dir("contain");
    let p = halves(&dir); // 200x100, red | blue
    let mut l = photo_layer(fr(0.0, 0.0, 100.0, 100.0), &p, 0.5);
    l.fit = PhotoFit::Contain;
    let img = render1(100.0, l.clone(), "transparent");
    // Photo letterboxed to 100x50 at y 25..75: whole image visible (both halves), bars transparent.
    assert!(near(img.get_pixel(10, 50), RED) && img.get_pixel(10, 50)[3] == 255);
    assert!(near(img.get_pixel(90, 50), BLUE));
    for (x, y) in [(50, 5), (50, 20), (50, 80), (50, 95)] {
        assert_eq!(img.get_pixel(x, y)[3], 0, "bar at {x},{y}");
    }
    // Over a colour background the bars show the background.
    let img = render1(100.0, l.clone(), "#00ff00");
    assert!(near(img.get_pixel(50, 10), GREEN));
    assert!(near(img.get_pixel(10, 50), RED));
    // Border still on the frame (around the bars), bars stay transparent inside it.
    let mut b = l.clone();
    b.style.border_width = 4.0;
    b.style.border_color = "#000000".into();
    let img = render1(100.0, b, "transparent");
    assert_eq!(
        img.get_pixel(50, 1).0,
        [0, 0, 0, 255],
        "border over the bar"
    );
    assert_eq!(
        img.get_pixel(1, 50).0,
        [0, 0, 0, 255],
        "border over the photo"
    );
    assert_eq!(img.get_pixel(50, 10)[3], 0, "bar inside the border");
    assert!(near(img.get_pixel(10, 50), RED));
    // Rotated contain with border: still a border ring and a transparent bar.
    let mut r = l.clone();
    r.frame.rotation = 180.0;
    r.style.border_width = 4.0;
    r.style.border_color = "#000000".into();
    let img = render1(100.0, r, "transparent");
    assert!(img.get_pixel(50, 1)[3] > 200 && img.get_pixel(50, 1)[0] < 30);
    assert_eq!(img.get_pixel(50, 12)[3], 0);
    assert!(near(img.get_pixel(10, 50), BLUE), "180° swaps sides");
    // Radius cuts the frame corners.
    let mut rr = l.clone();
    rr.style.radius = 30.0;
    rr.style.border_width = 2.0;
    let img = render1(100.0, rr, "transparent");
    assert_eq!(img.get_pixel(1, 1)[3], 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cover_fit_unchanged() {
    let dir = temp_dir("coverfit");
    let p = halves(&dir);
    let l = photo_layer(fr(0.0, 0.0, 100.0, 100.0), &p, 0.5);
    let img = render1(100.0, l.clone(), "transparent");
    assert!(img.pixels().all(|px| px[3] == 255), "cover fills the frame");
    assert!(near(img.get_pixel(25, 50), RED));
    assert!(near(img.get_pixel(75, 50), BLUE));
    assert!(near(img.get_pixel(25, 2), RED));
    // `fit` absent in JSON = cover.
    let j = r##"{"frame":{"x":0,"y":0,"w":100,"h":100},"path":"a.jpg"}"##;
    assert_eq!(
        serde_json::from_str::<ExportPhoto>(j).unwrap().fit,
        PhotoFit::Cover
    );
    let j = r##"{"frame":{"x":0,"y":0,"w":100,"h":100},"path":"a.jpg","fit":"contain"}"##;
    assert_eq!(
        serde_json::from_str::<ExportPhoto>(j).unwrap().fit,
        PhotoFit::Contain
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn clipboard_export_paths() {
    let dir = temp_dir("clip");
    let a = solid(&dir, "red.png", 10, 10, RED);
    let mut r = req(20.0, 10.0, 40, vec![cell(0.0, 0.0, 10.0, 10.0, &a, 0.5)]);
    r.to_clipboard = true;
    // Clipboard only: nothing written, path "".
    let mut got: Option<(u32, u32, [u8; 4])> = None;
    let res = export_with(
        &r,
        |_, _| {},
        |img| {
            got = Some((img.width(), img.height(), img.get_pixel(5, 5).0));
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(
        res,
        ExportResult {
            path: String::new(),
            width: 40,
            height: 20
        }
    );
    assert_eq!(got, Some((40, 20, [255, 0, 0, 255])));
    // Clipboard + file.
    r.out_path = dir.join("both.png").to_string_lossy().into_owned();
    let mut called = false;
    let res = export_with(
        &r,
        |_, _| {},
        |_| {
            called = true;
            Ok(())
        },
    )
    .unwrap();
    assert!(called);
    assert_eq!(res.path, r.out_path);
    assert_eq!(image::image_dimensions(&r.out_path).unwrap(), (40, 20));
    // Clipboard errors propagate.
    r.out_path = String::new();
    assert!(export_with(&r, |_, _| {}, |_| Err("busy".into())).is_err());
    // Neither file nor clipboard requested: error; file only never touches the clipboard.
    r.to_clipboard = false;
    assert!(export(&r, |_, _| {}).is_err());
    r.out_path = dir.join("file.png").to_string_lossy().into_owned();
    let res = export_with(&r, |_, _| {}, |_| panic!("clipboard must not be used")).unwrap();
    assert_eq!(res.path, r.out_path);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn request_deserializes_v4_fields() {
    // An old `backgroundImage` field (cut in v5) must be tolerated, not rejected (no deny_unknown_fields).
    let json = r##"{"docWidth":100,"docHeight":50,"background":"transparent","longEdge":200,"format":"png",
        "quality":90,"outPath":"","toClipboard":true,
        "backgroundImage":{"path":"C:/bg.jpg","mode":"tile","blur":12.5,"tileSize":300},
        "layers":[{"kind":"photo","frame":{"x":0,"y":0,"w":10,"h":10},"path":"a.jpg","fit":"contain"}]}"##;
    let r: ExportRequest = serde_json::from_str(json).unwrap();
    assert!(r.to_clipboard);
    match &r.layers[0] {
        ExportLayer::Photo(p) => assert_eq!(p.fit, PhotoFit::Contain),
        _ => panic!("expected photo"),
    }
    // Absent / null v4 fields default.
    let r: ExportRequest = serde_json::from_str(
        r##"{"docWidth":1,"docHeight":1,"background":"#000","longEdge":1,"format":"png","quality":1,"outPath":"x.png","layers":[],"backgroundImage":null}"##,
    )
    .unwrap();
    assert!(!r.to_clipboard);
}

#[test]
fn cancel_before_start_leaves_no_file_and_exact_error() {
    let dir = temp_dir("export_cancel_before");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let mut r = req(300.0, 100.0, 600, vec![cell(0.0, 0.0, 140.0, 100.0, &a, 0.5)]);
    r.out_path = dir.join("out.png").to_string_lossy().into_owned();

    let err = export_cancellable(&r, |_, _| {}, || true).unwrap_err();
    assert_eq!(err, "Export cancelled");
    assert!(!Path::new(&r.out_path).exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cancel_midway_leaves_no_file_and_exact_error() {
    let dir = temp_dir("export_cancel_midway");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let b = solid(&dir, "blue.png", 30, 90, BLUE);
    let mut r = req(
        300.0,
        100.0,
        600,
        vec![
            cell(0.0, 0.0, 140.0, 100.0, &a, 0.5),
            cell(160.0, 0.0, 140.0, 100.0, &b, 0.5),
        ],
    );
    r.out_path = dir.join("out.png").to_string_lossy().into_owned();

    // The cancel flag flips true once the first layer has finished (progress called with done>=1),
    // modelling cancel_export() arriving mid-render; the second layer (or the encode step) must see it.
    let flag = AtomicBool::new(false);
    let progress = |done: usize, _total: usize| {
        if done >= 1 {
            flag.store(true, Ordering::SeqCst);
        }
    };
    let is_cancelled = || flag.load(Ordering::SeqCst);

    let err = export_cancellable(&r, progress, is_cancelled).unwrap_err();
    assert_eq!(err, "Export cancelled");
    assert!(!Path::new(&r.out_path).exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn clipboard_untouched_when_cancelled_before_touching_it() {
    let dir = temp_dir("export_cancel_clipboard");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let mut r = req(300.0, 100.0, 600, vec![cell(0.0, 0.0, 140.0, 100.0, &a, 0.5)]);
    r.out_path = String::new();
    r.to_clipboard = true;

    let err = export_with_cancellable(&r, |_, _| {}, |_| panic!("clipboard must not be used"), || {
        true
    })
    .unwrap_err();
    assert_eq!(err, "Export cancelled");
}

#[test]
fn normal_export_after_a_cancelled_one_still_works() {
    let dir = temp_dir("export_cancel_then_ok");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let mut r = req(300.0, 100.0, 600, vec![cell(0.0, 0.0, 140.0, 100.0, &a, 0.5)]);
    r.out_path = dir.join("cancelled.png").to_string_lossy().into_owned();

    let err = export_cancellable(&r, |_, _| {}, || true).unwrap_err();
    assert_eq!(err, "Export cancelled");
    assert!(!Path::new(&r.out_path).exists());

    // Same request, flag cleared (a fresh `is_cancelled` that always reports false, as
    // `export_collage` gets after `cancel::clear()`): export succeeds and the file lands.
    r.out_path = dir.join("ok.png").to_string_lossy().into_owned();
    let res = export_cancellable(&r, |_, _| {}, || false).unwrap();
    assert_eq!(res.path, r.out_path);
    assert!(Path::new(&r.out_path).exists());

    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------------------------------------------
// v7: resolution (ppi) tagged in the output file
// ---------------------------------------------------------------------------------------------------------------

/// First `pHYs` chunk's (x_ppu, y_ppu, unit) and its byte offset, or None when the PNG has no pHYs.
fn png_phys(bytes: &[u8]) -> Option<(u32, u32, u8, usize)> {
    let mut i = 8; // skip the signature
    while i + 8 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[i..i + 4].try_into().unwrap()) as usize;
        let ty = &bytes[i + 4..i + 8];
        if ty == b"pHYs" {
            let d = &bytes[i + 8..i + 8 + len];
            return Some((
                u32::from_be_bytes(d[0..4].try_into().unwrap()),
                u32::from_be_bytes(d[4..8].try_into().unwrap()),
                d[8],
                i,
            ));
        }
        i += 12 + len;
    }
    None
}

/// JFIF density (unit, x, y) from the APP0 segment of a JPEG.
fn jpeg_density(bytes: &[u8]) -> Option<(u8, u16, u16)> {
    let i = bytes
        .windows(5)
        .position(|w| w == b"JFIF\0")
        .filter(|i| i + 12 <= bytes.len())?;
    let d = &bytes[i + 5..];
    Some((
        d[2],
        u16::from_be_bytes([d[3], d[4]]),
        u16::from_be_bytes([d[5], d[6]]),
    ))
}

#[test]
fn png_export_tags_ppi_as_a_phys_chunk_after_ihdr() {
    let dir = temp_dir("ppi_png");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let base = render(
        &req(300.0, 200.0, 600, vec![cell(0.0, 0.0, 300.0, 200.0, &a, 0.5)]),
        |_, _| {},
    )
    .unwrap();

    // Opaque (RGB) and transparent (RGBA) PNGs both get the tag, immediately after IHDR (offset 33).
    for (name, transparent) in [("opaque.png", false), ("alpha.png", true)] {
        let mut img = base.clone();
        if transparent {
            img.put_pixel(0, 0, Rgba([0, 0, 0, 0]));
        }
        let out = dir.join(name);
        encode_to_file(&img, ExportFormat::Png, 90, Some(300.0), &out).unwrap();
        let bytes = std::fs::read(&out).unwrap();
        // 300 dpi = 11811 pixels per metre, unit 1 = metre.
        assert_eq!(png_phys(&bytes), Some((11811, 11811, 1, 33)), "{name}");
        // Still a readable PNG of the right size and colour type.
        let back = image::open(&out).unwrap();
        assert_eq!((back.width(), back.height()), img.dimensions(), "{name}");
        assert_eq!(
            back.color().has_alpha(),
            transparent,
            "{name} colour type unchanged by the injection"
        );
        if transparent {
            assert_eq!(back.to_rgba8().get_pixel(0, 0)[3], 0, "{name}");
        }
    }

    // No ppi -> no pHYs chunk (byte-identical to the old behaviour), and the file still decodes.
    let plain = dir.join("plain.png");
    encode_to_file(&base, ExportFormat::Png, 90, None, &plain).unwrap();
    assert_eq!(png_phys(&std::fs::read(&plain).unwrap()), None);
    assert_eq!(image::open(&plain).unwrap().width(), base.width());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn jpeg_export_tags_ppi_as_jfif_density() {
    let dir = temp_dir("ppi_jpeg");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let img = render(
        &req(300.0, 200.0, 600, vec![cell(0.0, 0.0, 300.0, 200.0, &a, 0.5)]),
        |_, _| {},
    )
    .unwrap();

    let out = dir.join("tagged.jpg");
    encode_to_file(&img, ExportFormat::Jpeg, 92, Some(300.0), &out).unwrap();
    // unit 1 = dots per inch
    assert_eq!(
        jpeg_density(&std::fs::read(&out).unwrap()),
        Some((1, 300, 300))
    );
    assert_eq!(image::open(&out).unwrap().width(), img.width());

    // Rounded to whole dpi, and clamped to the u16 JFIF field.
    let out = dir.join("rounded.jpg");
    encode_to_file(&img, ExportFormat::Jpeg, 92, Some(299.7), &out).unwrap();
    assert_eq!(
        jpeg_density(&std::fs::read(&out).unwrap()),
        Some((1, 300, 300))
    );
    let out = dir.join("huge.jpg");
    encode_to_file(&img, ExportFormat::Jpeg, 92, Some(1e9), &out).unwrap();
    assert_eq!(
        jpeg_density(&std::fs::read(&out).unwrap()),
        Some((1, 65535, 65535))
    );

    // Nonsense or absent values leave the file untagged (JFIF unit 0 = no density information).
    for bad in [Some(0.0), Some(-5.0), Some(f64::NAN), Some(f64::INFINITY), None] {
        let out = dir.join("bad.jpg");
        encode_to_file(&img, ExportFormat::Jpeg, 92, bad, &out).unwrap();
        assert_eq!(
            jpeg_density(&std::fs::read(&out).unwrap()).map(|d| d.0),
            Some(0),
            "{bad:?}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn export_passes_the_requests_ppi_through_to_the_file() {
    let dir = temp_dir("ppi_request");
    let a = solid(&dir, "red.png", 64, 48, RED);
    let mut r = req(300.0, 200.0, 600, vec![cell(0.0, 0.0, 300.0, 200.0, &a, 0.5)]);
    r.ppi = Some(300.0);
    r.out_path = dir.join("out.png").to_string_lossy().into_owned();
    export_with(&r, |_, _| {}, |_| Ok(())).unwrap();
    assert_eq!(
        png_phys(&std::fs::read(&r.out_path).unwrap()).map(|p| p.0),
        Some(11811)
    );

    // ppi is absent in older request JSON (serde default) and must not break deserialisation.
    let mut json = serde_json::to_value(&r)
        .unwrap()
        .as_object()
        .unwrap()
        .clone();
    assert_eq!(json["ppi"], serde_json::json!(300.0));
    json.remove("ppi");
    let back: ExportRequest = serde_json::from_value(serde_json::Value::Object(json)).unwrap();
    assert_eq!(back.ppi, None);

    let _ = std::fs::remove_dir_all(&dir);
}
