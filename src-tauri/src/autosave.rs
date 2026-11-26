//! Crash-recovery autosave: one JSON snapshot in the app data dir, written atomically (temp file + rename).
//!
//! Stored shape (what `load_autosave` returns): `{ "project": <Project>, "savedAt": <ms since epoch>, ... }`.
//! Extra fields sent by the frontend (e.g. `projectPath`) are kept as-is.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{Map, Value};

pub const FILE_NAME: &str = "autosave.tych.json";

pub fn autosave_path(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Normalise the command input into the stored envelope:
/// - an object with a `project` key (frontend `AutosaveData {savedAt, projectPath, project}`) is kept, `savedAt`
///   is filled with "now" unless it is already a number;
/// - anything else is treated as the bare project: `{ project, savedAt: now }`.
pub fn envelope(input: Value) -> Value {
    let mut obj = match input {
        Value::Object(m) if m.contains_key("project") => m,
        project => {
            let mut m = Map::new();
            m.insert("project".into(), project);
            m
        }
    };
    if !obj.get("savedAt").is_some_and(Value::is_number) {
        obj.insert("savedAt".into(), Value::from(now_ms()));
    }
    Value::Object(obj)
}

/// Write the snapshot atomically: a crash mid-write leaves the previous snapshot intact.
pub fn write_autosave(dir: &Path, input: Value) -> Result<(), String> {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let data = serde_json::to_vec(&envelope(input))
        .map_err(|e| format!("Cannot serialise autosave: {e}"))?;
    let target = autosave_path(dir);
    let tmp = dir.join(format!(
        "{FILE_NAME}.{}-{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let res = (|| {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&data)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, &target)
    })();
    res.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Cannot write autosave {}: {e}", target.display())
    })
}

/// The stored snapshot, or None when there is none (or it is unreadable / corrupt — never fatal on startup).
pub fn read_autosave(dir: &Path) -> Option<Value> {
    let bytes = std::fs::read(autosave_path(dir)).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    (v.is_object() && v.get("project").is_some()).then_some(v)
}

/// Remove the snapshot (missing file is fine).
pub fn clear_autosave(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(autosave_path(dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Cannot remove autosave: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::tests::temp_dir;
    use serde_json::json;

    #[test]
    fn autosave_roundtrip_and_clear() {
        let dir = temp_dir("autosave").join("nested"); // created on demand
        assert_eq!(read_autosave(&dir), None);
        let before = now_ms();
        write_autosave(&dir, json!({"version": 3, "items": [1, 2]})).unwrap();
        let v = read_autosave(&dir).unwrap();
        assert_eq!(v["project"], json!({"version": 3, "items": [1, 2]}));
        let at = v["savedAt"].as_u64().unwrap();
        assert!(at >= before && at <= now_ms());
        // Overwrite replaces atomically; no temp files left behind.
        write_autosave(&dir, json!({"version": 3, "items": []})).unwrap();
        assert_eq!(read_autosave(&dir).unwrap()["project"]["items"], json!([]));
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![FILE_NAME.to_string()]);
        clear_autosave(&dir).unwrap();
        assert_eq!(read_autosave(&dir), None);
        clear_autosave(&dir).unwrap(); // idempotent
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn autosave_keeps_frontend_envelope() {
        let dir = temp_dir("autosave-env");
        let data =
            json!({"savedAt": 1234, "projectPath": "C:/a.tych.json", "project": {"version": 3}});
        write_autosave(&dir, data.clone()).unwrap();
        assert_eq!(read_autosave(&dir).unwrap(), data);
        // Non-numeric savedAt is replaced by "now".
        let e = envelope(json!({"savedAt": "x", "project": {}}));
        assert!(e["savedAt"].is_u64());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_autosave_reads_as_none() {
        let dir = temp_dir("autosave-bad");
        std::fs::write(autosave_path(&dir), b"{not json").unwrap();
        assert_eq!(read_autosave(&dir), None);
        std::fs::write(autosave_path(&dir), b"[1,2]").unwrap();
        assert_eq!(read_autosave(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
