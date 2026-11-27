mod autosave;
mod cancel;
mod export;
mod fonts;
mod imaging;
mod launch;
mod project;

// Tauri glue is excluded from `cfg(test)` builds: linking the webview/dialog stack into the unit
// test exe makes it import comctl32 v6 APIs (TaskDialogIndirect) without the manifest that
// tauri-build embeds only into bins -> STATUS_ENTRYPOINT_NOT_FOUND. All logic lives in the
// Tauri-free modules above and is tested there.
#[cfg(not(test))]
mod commands {
    use tauri::{Emitter, Manager};

    fn join_err(e: impl std::fmt::Display) -> String {
        format!("Background task failed: {e}")
    }

    #[tauri::command]
    pub async fn import_images(
        paths: Vec<String>,
    ) -> Result<Vec<crate::imaging::ImportResult>, String> {
        tauri::async_runtime::spawn_blocking(move || crate::imaging::import_images(paths))
            .await
            .map_err(join_err)
    }

    #[tauri::command]
    pub async fn get_preview(
        app: tauri::AppHandle,
        path: String,
        max_edge: u32,
    ) -> Result<tauri::ipc::Response, String> {
        let cache = app.path().app_cache_dir().ok().map(|d| d.join("previews"));
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            crate::imaging::get_preview_cached(
                cache.as_deref(),
                std::path::Path::new(&path),
                max_edge,
            )
        })
        .await
        .map_err(join_err)??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    #[tauri::command]
    pub async fn export_collage(
        app: tauri::AppHandle,
        req: crate::export::ExportRequest,
    ) -> Result<crate::export::ExportResult, String> {
        crate::cancel::clear();
        tauri::async_runtime::spawn_blocking(move || {
            crate::export::export_cancellable(
                &req,
                |done, total| {
                    let _ = app.emit("export-progress", crate::export::Progress { done, total });
                },
                crate::cancel::is_cancelled,
            )
        })
        .await
        .map_err(join_err)?
    }

    /// Request cancellation of the `export_collage` call currently in progress (no-op if none).
    #[tauri::command]
    pub fn cancel_export() {
        crate::cancel::request();
    }

    /// Installed font FAMILY names: unique, sorted case-insensitively, no network.
    #[tauri::command]
    pub async fn list_fonts() -> Vec<String> {
        tauri::async_runtime::spawn_blocking(crate::fonts::list_fonts)
            .await
            .unwrap_or_default()
    }

    /// First CLI argument that is an existing `.tych`/`.json` file, else null.
    #[tauri::command]
    pub fn launch_file() -> Option<String> {
        crate::launch::find_launch_file(std::env::args().skip(1))
    }

    #[tauri::command]
    pub async fn save_project(path: String, project: serde_json::Value) -> Result<(), String> {
        tauri::async_runtime::spawn_blocking(move || crate::project::save_project(&path, project))
            .await
            .map_err(join_err)?
    }

    fn autosave_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
        app.path()
            .app_data_dir()
            .map_err(|e| format!("No app data folder: {e}"))
    }

    /// `autosave({ data })` with the frontend's `AutosaveData {savedAt, projectPath, project}`, or
    /// `autosave({ project })` with a bare project. Writes app_data_dir/autosave.tych.json atomically.
    #[tauri::command]
    pub async fn autosave(
        app: tauri::AppHandle,
        data: Option<serde_json::Value>,
        project: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let input = data
            .or(project)
            .ok_or_else(|| "autosave: missing `data` or `project`".to_string())?;
        let dir = autosave_dir(&app)?;
        tauri::async_runtime::spawn_blocking(move || crate::autosave::write_autosave(&dir, input))
            .await
            .map_err(join_err)?
    }

    /// `{ project, savedAt, ... }` or null.
    #[tauri::command]
    pub async fn load_autosave(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
        let dir = autosave_dir(&app)?;
        tauri::async_runtime::spawn_blocking(move || crate::autosave::read_autosave(&dir))
            .await
            .map_err(join_err)
    }

    #[tauri::command]
    pub async fn clear_autosave(app: tauri::AppHandle) -> Result<(), String> {
        let dir = autosave_dir(&app)?;
        tauri::async_runtime::spawn_blocking(move || crate::autosave::clear_autosave(&dir))
            .await
            .map_err(join_err)?
    }

    #[tauri::command]
    pub async fn load_project(path: String) -> Result<serde_json::Value, String> {
        tauri::async_runtime::spawn_blocking(move || crate::project::load_project(&path))
            .await
            .map_err(join_err)?
    }
}

#[cfg(not(test))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::import_images,
            commands::get_preview,
            commands::export_collage,
            commands::cancel_export,
            commands::list_fonts,
            commands::launch_file,
            commands::save_project,
            commands::load_project,
            commands::autosave,
            commands::load_autosave,
            commands::clear_autosave
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
