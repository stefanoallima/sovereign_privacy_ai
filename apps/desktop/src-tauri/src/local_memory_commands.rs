use tauri::State;
use tokio::sync::Mutex;
use crate::local_memory::{LocalMemoryStore, Memory};

pub struct LocalMemoryState {
    pub store: LocalMemoryStore,
}

#[tauri::command]
pub async fn add_memory(
    text: String,
    conversation_id: Option<String>,
    role: String,
    state: State<'_, Mutex<LocalMemoryState>>,
) -> Result<i64, String> {
    let store = state.lock().await.store.clone();
    tokio::task::spawn_blocking(move || store.add_memory(&text, conversation_id.as_deref(), &role))
        .await
        .map_err(|e| format!("Memory task failed: {}", e))?
}

#[tauri::command]
pub async fn search_memories(
    query: String,
    top_k: Option<usize>,
    state: State<'_, Mutex<LocalMemoryState>>,
) -> Result<Vec<Memory>, String> {
    let store = state.lock().await.store.clone();
    tokio::task::spawn_blocking(move || store.search_memories(&query, top_k.unwrap_or(5)))
        .await
        .map_err(|e| format!("Memory search task failed: {}", e))?
}

#[tauri::command]
pub async fn recent_memories(
    limit: Option<usize>,
    state: State<'_, Mutex<LocalMemoryState>>,
) -> Result<Vec<Memory>, String> {
    let store = state.lock().await.store.clone();
    tokio::task::spawn_blocking(move || store.recent_memories(limit.unwrap_or(10)))
        .await
        .map_err(|e| format!("Memory task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_conversation_memories(
    conversation_id: String,
    state: State<'_, Mutex<LocalMemoryState>>,
) -> Result<usize, String> {
    let store = state.lock().await.store.clone();
    tokio::task::spawn_blocking(move || store.delete_memories_by_conversation(&conversation_id))
        .await
        .map_err(|e| format!("Memory task failed: {}", e))?
}

#[tauri::command]
pub async fn get_memory_count(
    state: State<'_, Mutex<LocalMemoryState>>,
) -> Result<usize, String> {
    let store = state.lock().await.store.clone();
    tokio::task::spawn_blocking(move || store.memory_count())
        .await
        .map_err(|e| format!("Memory task failed: {}", e))?
}
