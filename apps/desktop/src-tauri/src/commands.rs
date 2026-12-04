use crate::db::{self, Conversation, Message, Persona, Project, PersonalContext};
use rusqlite::Connection;
use std::sync::{Arc, Mutex};
use tauri::State;

pub struct DbState(pub Arc<Mutex<Connection>>);

// Error handling
#[derive(Debug, thiserror::Error)]
pub enum CommandError {
    #[error("Database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("Lock error")]
    Lock,
    #[error("Task join error: {0}")]
    Join(String),
}

impl serde::Serialize for CommandError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

type Result<T> = std::result::Result<T, CommandError>;

async fn run_db<T, F>(state: State<'_, DbState>, f: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> std::result::Result<T, rusqlite::Error> + Send + 'static,
{
    let db = state.0.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.lock().map_err(|_| CommandError::Lock)?;
        f(&conn).map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::Join(e.to_string()))?
}

async fn run_db_mut<T, F>(state: State<'_, DbState>, f: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&mut Connection) -> std::result::Result<T, rusqlite::Error> + Send + 'static,
{
    let db = state.0.clone();
    tokio::task::spawn_blocking(move || {
        let mut conn = db.lock().map_err(|_| CommandError::Lock)?;
        f(&mut conn).map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::Join(e.to_string()))?
}

// Settings commands
#[tauri::command]
pub async fn get_setting(state: State<'_, DbState>, key: String) -> Result<Option<String>> {
    run_db(state, move |conn| db::get_setting(conn, &key)).await
}

#[tauri::command]
pub async fn set_setting(state: State<'_, DbState>, key: String, value: String) -> Result<()> {
    run_db(state, move |conn| db::set_setting(conn, &key, &value)).await
}

// Conversation commands
#[tauri::command]
pub async fn create_conversation(state: State<'_, DbState>, conversation: Conversation) -> Result<()> {
    run_db(state, move |conn| db::create_conversation(conn, &conversation)).await
}

#[tauri::command]
pub async fn get_conversations(state: State<'_, DbState>) -> Result<Vec<Conversation>> {
    run_db(state, |conn| db::get_conversations(conn)).await
}

#[tauri::command]
pub async fn delete_conversation(state: State<'_, DbState>, id: String) -> Result<()> {
    run_db(state, move |conn| db::delete_conversation(conn, &id)).await
}

// Message commands
#[tauri::command]
pub async fn add_message(state: State<'_, DbState>, message: Message) -> Result<()> {
    run_db(state, move |conn| db::add_message(conn, &message)).await
}

#[tauri::command]
pub async fn get_messages(state: State<'_, DbState>, conversation_id: String) -> Result<Vec<Message>> {
    run_db(state, move |conn| db::get_messages(conn, &conversation_id)).await
}

// Persona commands
#[tauri::command]
pub async fn create_persona(state: State<'_, DbState>, persona: Persona) -> Result<()> {
    run_db(state, move |conn| db::create_persona(conn, &persona)).await
}

#[tauri::command]
pub async fn get_personas(state: State<'_, DbState>) -> Result<Vec<Persona>> {
    run_db(state, |conn| db::get_personas(conn)).await
}

#[tauri::command]
pub async fn delete_persona(state: State<'_, DbState>, id: String) -> Result<()> {
    run_db(state, move |conn| db::delete_persona(conn, &id)).await
}

// Project commands
#[tauri::command]
pub async fn create_project(state: State<'_, DbState>, project: Project) -> Result<()> {
    run_db(state, move |conn| db::create_project(conn, &project)).await
}

#[tauri::command]
pub async fn get_projects(state: State<'_, DbState>) -> Result<Vec<Project>> {
    run_db(state, |conn| db::get_projects(conn)).await
}

#[tauri::command]
pub async fn delete_project(state: State<'_, DbState>, id: String) -> Result<()> {
    run_db(state, move |conn| db::delete_project(conn, &id)).await
}

// Context commands
#[tauri::command]
pub async fn create_context(state: State<'_, DbState>, context: PersonalContext) -> Result<()> {
    run_db(state, move |conn| db::create_context(conn, &context)).await
}

#[tauri::command]
pub async fn get_contexts(state: State<'_, DbState>) -> Result<Vec<PersonalContext>> {
    run_db(state, |conn| db::get_contexts(conn)).await
}

#[tauri::command]
pub async fn delete_context(state: State<'_, DbState>, id: String) -> Result<()> {
    run_db(state, move |conn| db::delete_context(conn, &id)).await
}

// Utility commands
#[tauri::command]
pub fn get_db_path() -> String {
    db::get_db_path().to_string_lossy().to_string()
}

// Indexed JSON collection commands (StorageAdapter SQLite backend)
#[tauri::command]
pub async fn storage_list(
    state: State<'_, DbState>,
    collection: String,
    parent_id: Option<String>,
    include_deleted: Option<bool>,
) -> Result<Vec<String>> {
    run_db(state, move |conn| {
        db::kv_list(
            conn,
            &collection,
            parent_id.as_deref(),
            include_deleted.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
pub async fn storage_get(
    state: State<'_, DbState>,
    collection: String,
    id: String,
) -> Result<Option<String>> {
    run_db(state, move |conn| db::kv_get(conn, &collection, &id)).await
}

#[tauri::command]
pub async fn storage_put(state: State<'_, DbState>, record: db::KvRecord) -> Result<()> {
    run_db(state, move |conn| db::kv_put(conn, &record)).await
}

#[tauri::command]
pub async fn storage_delete(
    state: State<'_, DbState>,
    collection: String,
    id: String,
) -> Result<()> {
    run_db(state, move |conn| db::kv_delete(conn, &collection, &id)).await
}

#[tauri::command]
pub async fn storage_delete_by_parent(
    state: State<'_, DbState>,
    collection: String,
    parent_id: String,
) -> Result<usize> {
    run_db(state, move |conn| {
        db::kv_delete_by_parent(conn, &collection, &parent_id)
    })
    .await
}

#[tauri::command]
pub async fn storage_import_bundle(
    state: State<'_, DbState>,
    records: Vec<db::KvRecord>,
) -> Result<db::KvImportSummary> {
    run_db_mut(state, move |conn| db::kv_import_bundle(conn, &records)).await
}
