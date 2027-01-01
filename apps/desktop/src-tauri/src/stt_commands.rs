//! Tauri commands for dictation (see stt.rs)

use crate::stt;
use tauri::ipc::Channel;
use tokio::sync::Mutex;

/// One install at a time, so two clicks don't download twice.
static INSTALLING: Mutex<()> = Mutex::const_new(());

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SttStatus {
    supported: bool,
    installed: bool,
    download_bytes: u64,
}

#[tauri::command]
pub fn stt_get_status() -> Result<SttStatus, String> {
    Ok(SttStatus {
        supported: stt::SUPPORTED,
        installed: stt::SUPPORTED && stt::Paths::new()?.installed(),
        download_bytes: stt::DOWNLOAD_BYTES,
    })
}

/// Download the engine and model. Call only after the user agreed to it.
#[tauri::command]
pub async fn stt_install(on_progress: Channel<u64>) -> Result<(), String> {
    let _guard = INSTALLING.lock().await;
    let last_percent = std::sync::atomic::AtomicU64::new(u64::MAX);
    stt::install(&stt::Paths::new()?, |done| {
        let percent = done * 100 / stt::DOWNLOAD_BYTES;
        if last_percent.swap(percent, std::sync::atomic::Ordering::Relaxed) != percent {
            let _ = on_progress.send(percent);
        }
    })
    .await
}

/// Transcribe a base64 encoded WAV on this machine.
#[tauri::command]
pub async fn stt_transcribe(audio_base64: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || stt::transcribe(&stt::Paths::new()?, &audio_base64))
        .await
        .map_err(|e| e.to_string())?
}
