use serde::Serialize;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct ShareTextPayload {
    text: String,
}

#[cfg(target_os = "android")]
pub struct ShareHandle<R: Runtime>(PluginHandle<R>);

/// Opens WhatsApp (or the Android share sheet) with the given text.
#[tauri::command]
async fn share_text<R: Runtime>(app: AppHandle<R>, text: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<ShareHandle<R>>();
        handle
            .0
            .run_mobile_plugin::<serde_json::Value>("shareText", ShareTextPayload { text })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, text);
        Err("share_text is only available on Android".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct ShareFilePayload {
    text: String,
    file_path: String,
    file_name: String,
}

/// Opens WhatsApp (or the share sheet) with a file attached.
#[tauri::command]
async fn share_file<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    file_path: String,
    file_name: String,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<ShareHandle<R>>();
        handle
            .0
            .run_mobile_plugin::<serde_json::Value>("shareFile", ShareFilePayload { text, file_path, file_name })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, text, file_path, file_name);
        Err("share_file is only available on Android".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct ShareFilesPayload {
    title: String,
    file_paths: Vec<String>,
    file_names: Vec<String>,
}

/// Shares files through the Android system share sheet (no WhatsApp preference).
#[tauri::command]
async fn share_files<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    file_paths: Vec<String>,
    file_names: Vec<String>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<ShareHandle<R>>();
        handle
            .0
            .run_mobile_plugin::<serde_json::Value>("shareFiles", ShareFilesPayload { title, file_paths, file_names })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, file_paths, file_names);
        Err("share_files is only available on Android".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct OpenFilePayload {
    title: String,
    file_path: String,
    file_name: String,
    mime: String,
}

/// Opens a saved file in a viewer app (chooser). Back from the viewer returns to the app.
#[tauri::command]
async fn open_file<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    file_path: String,
    file_name: String,
    mime: String,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<ShareHandle<R>>();
        handle
            .0
            .run_mobile_plugin::<serde_json::Value>("openFile", OpenFilePayload { title, file_path, file_name, mime })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, file_path, file_name, mime);
        Err("open_file is only available on Android".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct SaveToDownloadsPayload {
    file_path: String,
    file_name: String,
    mime: String,
    folder: String,
    overwrite: bool,
}

/// Copies a file into the public Downloads folder. Resolves to { displayPath }.
#[tauri::command]
async fn save_to_downloads<R: Runtime>(
    app: AppHandle<R>,
    file_path: String,
    file_name: String,
    mime: String,
    folder: String,
    overwrite: Option<bool>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<ShareHandle<R>>();
        handle
            .0
            .run_mobile_plugin::<serde_json::Value>(
                "saveToDownloads",
                SaveToDownloadsPayload { file_path, file_name, mime, folder, overwrite: overwrite.unwrap_or(false) },
            )
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, file_path, file_name, mime, folder, overwrite);
        Err("save_to_downloads is only available on Android".into())
    }
}

/// Registers the share-text plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("share-text")
        .invoke_handler(tauri::generate_handler![share_text, share_file, share_files, open_file, save_to_downloads])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin("com.smartaccountant.sharetext", "SharePlugin")?;
                app.manage(ShareHandle(handle));
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, api);
            }
            Ok(())
        })
        .build()
}
