//! Installed font family enumeration. Tauri-free (run via `spawn_blocking` by the `list_fonts`
//! command) and cached for the process lifetime since scanning system font directories is slow
//! and the result never changes while the app runs.

use std::sync::OnceLock;

static CACHE: OnceLock<Vec<String>> = OnceLock::new();

/// Installed font FAMILY names: unique, sorted case-insensitively, no network access.
pub fn list_fonts() -> Vec<String> {
    CACHE.get_or_init(scan_system_fonts).clone()
}

fn scan_system_fonts() -> Vec<String> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();

    let mut names: Vec<String> = db
        .faces()
        .flat_map(|face| face.families.iter().map(|(name, _lang)| name.clone()))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_sorted_deduped_nonempty_list() {
        let fonts = list_fonts();
        assert!(!fonts.is_empty(), "expected at least one system font");

        let mut sorted = fonts.clone();
        sorted.sort_by_key(|n| n.to_lowercase());
        assert_eq!(fonts, sorted, "list must be sorted case-insensitively");

        let mut seen = std::collections::HashSet::new();
        for name in &fonts {
            let key = name.to_lowercase();
            assert!(seen.insert(key), "duplicate family name: {name}");
        }
    }

    #[test]
    fn caches_result_across_calls() {
        let a = list_fonts();
        let b = list_fonts();
        assert_eq!(a, b);
    }
}
