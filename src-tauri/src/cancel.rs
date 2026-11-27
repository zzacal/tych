//! Shared export-cancellation flag. Tauri-free so it is unit-testable; the Tauri command layer
//! (`cancel_export`) just calls `request()`, and `export_collage` clears it on start and polls
//! `is_cancelled()`. Kept process-wide (a single export runs at a time) rather than per-request,
//! which matches the fixed `cancel_export() -> ()` signature (no export id to target).

use std::sync::atomic::{AtomicBool, Ordering};

static CANCEL: AtomicBool = AtomicBool::new(false);

/// The exact error string `export_collage` must return when cancelled.
pub const CANCELLED_ERR: &str = "Export cancelled";

/// Clear the flag; called when an export starts.
pub fn clear() {
    CANCEL.store(false, Ordering::SeqCst);
}

/// Request cancellation of any export in progress (no-op if none).
pub fn request() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// Whether cancellation has been requested since the last `clear()`.
pub fn is_cancelled() -> bool {
    CANCEL.load(Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_request_is_cancelled_roundtrip() {
        clear();
        assert!(!is_cancelled());
        request();
        assert!(is_cancelled());
        clear();
        assert!(!is_cancelled());
    }
}
