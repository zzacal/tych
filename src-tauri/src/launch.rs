//! Startup CLI-argument parsing for `launch_file` (double-clicking a `.tych`/`.json` project file
//! with the OS file association re-launches the app with its path as an argument). Tauri-free and
//! testable with temp files; the command just forwards `std::env::args().skip(1)`.

use std::path::Path;

/// First argument (already excluding the executable path) that is an existing file whose name
/// ends with `.tych` or `.json` (case-insensitive), returned as an absolute path string.
pub fn find_launch_file<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args {
        let s = arg.as_ref();
        let lower = s.to_lowercase();
        if (lower.ends_with(".tych") || lower.ends_with(".json")) && Path::new(s).is_file() {
            return Some(to_absolute_string(s));
        }
    }
    None
}

fn to_absolute_string(s: &str) -> String {
    match std::fs::canonicalize(s) {
        Ok(p) => {
            let text = p.to_string_lossy().into_owned();
            // Strip the Windows "verbatim" `\\?\` prefix canonicalize() adds so the string stays a
            // normal absolute path.
            text.strip_prefix(r"\\?\")
                .map(str::to_string)
                .unwrap_or(text)
        }
        Err(_) => s.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp_file(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tych-launch-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, b"{}").unwrap();
        path
    }

    #[test]
    fn finds_tych_file() {
        let path = tmp_file("project.tych");
        let found = find_launch_file([path.to_string_lossy().into_owned()]).unwrap();
        assert!(Path::new(&found).is_absolute());
        assert_eq!(Path::new(&found).file_name(), path.file_name());
    }

    #[test]
    fn finds_json_file_case_insensitive() {
        let path = tmp_file("project.JSON");
        let found = find_launch_file([path.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(Path::new(&found).file_name(), path.file_name());
    }

    #[test]
    fn skips_non_matching_and_missing_args() {
        let path = tmp_file("project2.tych");
        let args = vec![
            "--flag".to_string(),
            "C:\\does\\not\\exist.tych".to_string(),
            "notes.txt".to_string(),
            path.to_string_lossy().into_owned(),
        ];
        let found = find_launch_file(args).unwrap();
        assert_eq!(Path::new(&found).file_name(), path.file_name());
    }

    #[test]
    fn none_when_no_file_argument() {
        assert_eq!(find_launch_file(["--flag", "notes.txt"]), None);
    }

    #[test]
    fn none_for_empty_args() {
        assert_eq!(find_launch_file(Vec::<String>::new()), None);
    }
}
