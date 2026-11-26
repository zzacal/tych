//! Project file save/load with relative asset paths.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

fn absolute(p: &Path) -> PathBuf {
    std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Lexically remove `.` and `..` components.
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn comp_eq(a: &Component, b: &Component) -> bool {
    let (a, b) = (
        a.as_os_str().to_string_lossy(),
        b.as_os_str().to_string_lossy(),
    );
    if cfg!(windows) {
        a.replace('/', "\\")
            .eq_ignore_ascii_case(&b.replace('/', "\\"))
    } else {
        a == b
    }
}

/// `target` relative to directory `base`, forward slashes. None if on different roots/drives.
pub fn relative_path(target: &Path, base: &Path) -> Option<String> {
    let t = normalize(&absolute(target));
    let b = normalize(&absolute(base));
    let tc: Vec<Component> = t.components().collect();
    let bc: Vec<Component> = b.components().collect();
    // Must share the root (drive / prefix).
    let roots = |v: &Vec<Component>| {
        v.iter()
            .take_while(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
            .count()
    };
    let (rt, rb) = (roots(&tc), roots(&bc));
    if rt != rb || !tc[..rt].iter().zip(&bc[..rb]).all(|(a, b)| comp_eq(a, b)) {
        return None;
    }
    let mut i = rt;
    while i < tc.len() && i < bc.len() && comp_eq(&tc[i], &bc[i]) {
        i += 1;
    }
    let mut parts: Vec<String> = std::iter::repeat_n("..".to_string(), bc.len() - i).collect();
    parts.extend(
        tc[i..]
            .iter()
            .map(|c| c.as_os_str().to_string_lossy().into_owned()),
    );
    Some(if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    })
}

fn project_dir(path: &Path) -> PathBuf {
    absolute(path)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default()
}

/// Fill `assets[].rel` relative to the project file's directory. Unknown fields preserved.
pub fn prepare_for_save(project: &mut Value, project_path: &Path) {
    let dir = project_dir(project_path);
    if let Some(assets) = project.get_mut("assets").and_then(Value::as_array_mut) {
        for asset in assets.iter_mut().filter_map(Value::as_object_mut) {
            let Some(p) = asset.get("path").and_then(Value::as_str) else {
                continue;
            };
            if p.is_empty() {
                continue;
            }
            match relative_path(Path::new(p), &dir) {
                Some(rel) => {
                    asset.insert("rel".into(), Value::String(rel));
                }
                None => {
                    asset.remove("rel");
                }
            }
        }
    }
}

pub fn save_project(path: &str, mut project: Value) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("No project path given".into());
    }
    if !project.is_object() {
        return Err("Project must be a JSON object".into());
    }
    let p = Path::new(path);
    prepare_for_save(&mut project, p);
    let text = serde_json::to_string_pretty(&project)
        .map_err(|e| format!("Cannot serialise project: {e}"))?;
    if let Some(dir) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Cannot create folder {}: {e}", dir.display()))?;
    }
    // Write to a temp file then rename, so a failed write never truncates an existing project.
    let tmp = p.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, text + "\n").map_err(|e| format!("Cannot write {}: {e}", p.display()))?;
    std::fs::rename(&tmp, p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Cannot write {}: {e}", p.display())
    })
}

/// Resolve each asset: keep `path` if it exists, else `rel` against the project dir, else `missing: true`.
pub fn resolve_assets(project: &mut Value, project_path: &Path) {
    let dir = project_dir(project_path);
    let Some(assets) = project.get_mut("assets").and_then(Value::as_array_mut) else {
        return;
    };
    for asset in assets.iter_mut().filter_map(Value::as_object_mut) {
        let path = asset.get("path").and_then(Value::as_str).unwrap_or("");
        if !path.is_empty() && Path::new(path).is_file() {
            asset.remove("missing");
            continue;
        }
        let resolved = asset
            .get("rel")
            .and_then(Value::as_str)
            .filter(|r| !r.is_empty())
            .map(|r| normalize(&dir.join(r)))
            .filter(|p| p.is_file());
        match resolved {
            Some(p) => {
                asset.insert(
                    "path".into(),
                    Value::String(p.to_string_lossy().into_owned()),
                );
                asset.remove("missing");
            }
            None => {
                asset.insert("missing".into(), Value::Bool(true));
            }
        }
    }
}

pub fn load_project(path: &str) -> Result<Value, String> {
    let p = Path::new(path);
    let text =
        std::fs::read_to_string(p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    let mut project: Value = serde_json::from_str(&text)
        .map_err(|e| format!("{} is not a valid project file: {e}", p.display()))?;
    if !project.is_object() {
        return Err(format!("{} is not a valid project file", p.display()));
    }
    resolve_assets(&mut project, p);
    Ok(project)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::tests::temp_dir;
    use serde_json::json;

    #[test]
    fn relative_paths() {
        let base = temp_dir("rel");
        let t = base.join("photos").join("a.jpg");
        assert_eq!(relative_path(&t, &base).unwrap(), "photos/a.jpg");
        let up = base.parent().unwrap().join("x").join("b.png");
        assert_eq!(
            relative_path(&up, &base.join("sub")).unwrap(),
            "../../x/b.png"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_load_round_trip() {
        let root = temp_dir("proj");
        let photos = root.join("photos");
        std::fs::create_dir_all(&photos).unwrap();
        let a = photos.join("a.jpg");
        let b = root.join("b.png");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"y").unwrap();
        let proj_dir = root.join("projects");
        let proj = proj_dir.join("my.tych.json");
        let project = json!({
            "version": 1,
            "custom": {"keep": true},
            "assets": [
                {"id": "a1", "path": a.to_string_lossy(), "name": "a.jpg", "width": 1, "height": 1, "extra": 42},
                {"id": "a2", "path": b.to_string_lossy(), "name": "b.png", "width": 1, "height": 1},
                {"id": "a3", "path": root.join("gone.jpg").to_string_lossy(), "name": "gone.jpg", "width": 1, "height": 1}
            ],
            "items": [{"id": "i1", "assetId": "a1", "crop": {"zoom": 1, "offsetX": 0.5, "offsetY": 0.5}}]
        });
        save_project(proj.to_str().unwrap(), project).unwrap();
        let text = std::fs::read_to_string(&proj).unwrap();
        assert!(text.contains("\n  \"")); // pretty
        let saved: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(saved["assets"][0]["rel"], "../photos/a.jpg");
        assert_eq!(saved["assets"][1]["rel"], "../b.png");
        assert_eq!(saved["assets"][0]["extra"], 42);
        assert_eq!(saved["custom"]["keep"], true);

        // Load in place: absolute paths still valid.
        let loaded = load_project(proj.to_str().unwrap()).unwrap();
        assert_eq!(loaded["assets"][0]["path"], a.to_string_lossy().as_ref());
        assert!(loaded["assets"][0].get("missing").is_none());
        assert_eq!(loaded["assets"][2]["missing"], true);
        assert_eq!(loaded["items"][0]["assetId"], "a1");

        // Move the whole tree: absolute paths break, rel resolves.
        let moved = temp_dir("proj-moved");
        let new_root = moved.join("tree");
        std::fs::rename(&root, &new_root).unwrap();
        let new_proj = new_root.join("projects").join("my.tych.json");
        let loaded = load_project(new_proj.to_str().unwrap()).unwrap();
        let pa = PathBuf::from(loaded["assets"][0]["path"].as_str().unwrap());
        assert!(pa.is_file());
        assert_eq!(
            pa,
            normalize(&absolute(&new_root.join("photos").join("a.jpg")))
        );
        assert!(loaded["assets"][0].get("missing").is_none());
        assert!(PathBuf::from(loaded["assets"][1]["path"].as_str().unwrap()).is_file());
        assert_eq!(loaded["assets"][2]["missing"], true);
        assert_eq!(loaded["custom"]["keep"], true);

        // Delete a file: missing flag set.
        std::fs::remove_file(new_root.join("b.png")).unwrap();
        let loaded = load_project(new_proj.to_str().unwrap()).unwrap();
        assert_eq!(loaded["assets"][1]["missing"], true);
        let _ = std::fs::remove_dir_all(&moved);
    }

    #[test]
    fn load_errors() {
        let dir = temp_dir("bad");
        let p = dir.join("bad.json");
        std::fs::write(&p, "not json").unwrap();
        assert!(load_project(p.to_str().unwrap()).is_err());
        assert!(load_project(dir.join("none.json").to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
