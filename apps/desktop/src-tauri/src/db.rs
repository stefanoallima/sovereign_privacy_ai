use rusqlite::{Connection, Result, params};
use directories::ProjectDirs;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::fs;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Settings {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Conversation {
    pub id: String,
    pub persona_id: String,
    pub model_id: String,
    pub project_id: Option<String>,
    pub title: String,
    pub total_tokens_used: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Message {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    pub model_id: Option<String>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub latency_ms: Option<i64>,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Persona {
    pub id: String,
    pub name: String,
    pub description: String,
    pub system_prompt: String,
    pub voice_id: String,
    pub preferred_model_id: String,
    pub temperature: f64,
    pub max_tokens: i64,
    pub is_built_in: bool,
    pub created_at: String,
    pub updated_at: String,
    // LLM Backend Configuration (Proposal 3: Persona Backend Config)
    pub enable_local_anonymizer: bool,
    pub preferred_backend: String, // 'nebius' | 'ollama' | 'hybrid' | 'normattiva'
    pub anonymization_mode: String, // 'none' | 'optional' | 'required'
    pub local_ollama_model: Option<String>,
    // Smart cloud delegation (orchestration). Optional on the wire: built-in personas in the
    // frontend don't carry these, and a missing field used to fail the whole chat command
    // with "missing field `enable_cloud_delegation`".
    #[serde(default)]
    pub enable_cloud_delegation: bool,
    #[serde(default = "default_cloud_delegation_threshold")]
    pub cloud_delegation_threshold: f64, // 0.0–1.0, default 0.5
}

fn default_cloud_delegation_threshold() -> f64 {
    0.5
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub description: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PersonalContext {
    pub id: String,
    pub name: String,
    pub content: String,
    pub token_count: i64,
    pub is_default: bool,
    pub created_at: String,
    pub updated_at: String,
}

// PII Management structures (Proposal 1: Anonymization)
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PiiMapping {
    pub id: String,
    pub conversation_id: String,
    pub pii_category: String,
    pub pii_value_encrypted: Vec<u8>,
    pub placeholder: String,
    pub is_encrypted: bool,
    pub created_at: String,
}

// Profile Management structures (Proposal 2)
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Household {
    pub id: String,
    pub name: String,
    pub primary_person_id: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Person {
    pub id: String,
    pub household_id: String,
    pub name: String,
    pub relationship: String, // "primary", "spouse", "dependent"
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PiiValue {
    pub id: String,
    pub person_id: String,
    pub category: String,
    pub value_encrypted: Vec<u8>,
    pub source_document: Option<String>,
    pub confidence_score: f32,
    pub is_encrypted: bool,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TaxConcept {
    pub id: String,
    pub term: String,
    pub definition: String,
    pub context: String,
    pub cached_at: String,
}

pub fn get_db_path() -> PathBuf {
    if let Some(proj_dirs) = ProjectDirs::from("com", "privateassistant", "Private Assistant") {
        let data_dir = proj_dirs.data_dir();
        fs::create_dir_all(data_dir).expect("Failed to create data directory");
        data_dir.join("assistant.db")
    } else {
        PathBuf::from("assistant.db")
    }
}

pub fn init_db() -> Result<Connection> {
    let db_path = get_db_path();
    let conn = Connection::open(&db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )?;
    create_schema(&conn)?;
    Ok(conn)
}

/// Apply the full table-creation DDL to the given connection. Used by
/// init_db() at runtime and by tests that open an in-memory connection.
pub fn create_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(r#"
        -- Settings table for app configuration
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        -- Conversations table
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            persona_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            project_id TEXT,
            title TEXT NOT NULL,
            total_tokens_used INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Messages table
        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            model_id TEXT,
            input_tokens INTEGER,
            output_tokens INTEGER,
            latency_ms INTEGER,
            created_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );

        -- Personas table
        CREATE TABLE IF NOT EXISTS personas (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            system_prompt TEXT NOT NULL,
            voice_id TEXT NOT NULL,
            preferred_model_id TEXT NOT NULL,
            temperature REAL DEFAULT 0.7,
            max_tokens INTEGER DEFAULT 2000,
            is_built_in INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            -- LLM Backend Configuration (Proposal 3)
            enable_local_anonymizer INTEGER DEFAULT 0,
            preferred_backend TEXT DEFAULT 'nebius',
            anonymization_mode TEXT DEFAULT 'none',
            local_ollama_model TEXT,
            -- Smart cloud delegation (orchestration)
            enable_cloud_delegation INTEGER DEFAULT 0,
            cloud_delegation_threshold REAL DEFAULT 0.5
        );

        -- Projects table
        CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT,
            color TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Personal contexts table
        CREATE TABLE IF NOT EXISTS personal_contexts (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            content TEXT NOT NULL,
            token_count INTEGER DEFAULT 0,
            is_default INTEGER DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Conversation-Context junction table
        CREATE TABLE IF NOT EXISTS conversation_contexts (
            conversation_id TEXT NOT NULL,
            context_id TEXT NOT NULL,
            PRIMARY KEY (conversation_id, context_id),
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
            FOREIGN KEY (context_id) REFERENCES personal_contexts(id) ON DELETE CASCADE
        );

        -- PII Mappings table (Proposal 1: Anonymization)
        CREATE TABLE IF NOT EXISTS pii_mappings (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            pii_category TEXT NOT NULL,
            pii_value_encrypted BLOB NOT NULL,
            placeholder TEXT NOT NULL,
            is_encrypted INTEGER DEFAULT 1,
            created_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );

        -- Households table (Proposal 2: Profile Management)
        CREATE TABLE IF NOT EXISTS households (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            primary_person_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        -- Persons table (Proposal 2)
        CREATE TABLE IF NOT EXISTS persons (
            id TEXT PRIMARY KEY,
            household_id TEXT NOT NULL,
            name TEXT NOT NULL,
            relationship TEXT DEFAULT 'primary',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
        );

        -- PII Values table (Proposal 2)
        CREATE TABLE IF NOT EXISTS pii_values (
            id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            category TEXT NOT NULL,
            value_encrypted BLOB NOT NULL,
            source_document TEXT,
            confidence_score REAL DEFAULT 1.0,
            is_encrypted INTEGER DEFAULT 1,
            created_at TEXT NOT NULL,
            FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE
        );

        -- Tax Concepts cache table (Proposal 2)
        CREATE TABLE IF NOT EXISTS tax_concepts (
            id TEXT PRIMARY KEY,
            term TEXT NOT NULL UNIQUE,
            definition TEXT NOT NULL,
            context TEXT DEFAULT 'Dutch Tax Code',
            cached_at TEXT NOT NULL
        );

        -- Indexed JSON document collections (StorageAdapter SQLite backend)
        CREATE TABLE IF NOT EXISTS kv_collections (
            collection TEXT NOT NULL,
            id TEXT NOT NULL,
            parent_id TEXT,
            sort_key TEXT,
            deleted INTEGER NOT NULL DEFAULT 0,
            payload TEXT NOT NULL,
            PRIMARY KEY (collection, id)
        );
        CREATE INDEX IF NOT EXISTS idx_kv_col_parent_sort
            ON kv_collections(collection, parent_id, deleted, sort_key);
        CREATE INDEX IF NOT EXISTS idx_kv_col_deleted_sort
            ON kv_collections(collection, deleted, sort_key);

        -- Create indexes for better performance
        CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
        CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id);
        CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pii_mappings_conversation ON pii_mappings(conversation_id);
        CREATE INDEX IF NOT EXISTS idx_persons_household ON persons(household_id);
        CREATE INDEX IF NOT EXISTS idx_pii_values_person ON pii_values(person_id);
        CREATE INDEX IF NOT EXISTS idx_tax_concepts_term ON tax_concepts(term);
    "#)?;

    Ok(())
}

/// Run migrations for new features
/// This handles adding new columns to existing databases without breaking them
pub fn run_migrations(conn: &Connection) -> Result<()> {
    // Migration: Add persona LLM backend configuration columns
    // This is safe to run multiple times (IF NOT EXISTS or PRAGMA table_info check)
    conn.execute_batch(r#"
        -- Add LLM backend config columns to personas if they don't exist
        -- SQLite doesn't have IF NOT EXISTS for columns, so we use a helper
        PRAGMA foreign_keys = OFF;
    "#)?;

    // Check if columns exist by trying to query them (safe approach for SQLite)
    let _column_check = conn.query_row(
        "PRAGMA table_info(personas)",
        [],
        |_| Ok(()),
    );

    // Try to add columns if they don't exist
    // We use conditional logic: if column exists, query won't fail
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN enable_local_anonymizer INTEGER DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN preferred_backend TEXT DEFAULT 'nebius'",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN anonymization_mode TEXT DEFAULT 'none'",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN local_ollama_model TEXT",
        [],
    );

    // Migration: Smart cloud delegation columns
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN enable_cloud_delegation INTEGER DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE personas ADD COLUMN cloud_delegation_threshold REAL DEFAULT 0.5",
        [],
    );

    conn.execute("PRAGMA foreign_keys = ON", [])?;
    Ok(())
}

// Settings operations
pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?")?;
    let mut rows = stmt.query([key])?;

    if let Some(row) = rows.next()? {
        Ok(Some(row.get(0)?))
    } else {
        Ok(None)
    }
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
        params![key, value],
    )?;
    Ok(())
}

// Conversation operations
pub fn create_conversation(conn: &Connection, conv: &Conversation) -> Result<()> {
    conn.execute(
        "INSERT INTO conversations (id, persona_id, model_id, project_id, title, total_tokens_used, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            conv.id,
            conv.persona_id,
            conv.model_id,
            conv.project_id,
            conv.title,
            conv.total_tokens_used,
            conv.created_at,
            conv.updated_at,
        ],
    )?;
    Ok(())
}

pub fn get_conversations(conn: &Connection) -> Result<Vec<Conversation>> {
    let mut stmt = conn.prepare(
        "SELECT id, persona_id, model_id, project_id, title, total_tokens_used, created_at, updated_at
         FROM conversations ORDER BY updated_at DESC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(Conversation {
            id: row.get(0)?,
            persona_id: row.get(1)?,
            model_id: row.get(2)?,
            project_id: row.get(3)?,
            title: row.get(4)?,
            total_tokens_used: row.get(5)?,
            created_at: row.get(6)?,
            updated_at: row.get(7)?,
        })
    })?;

    rows.collect()
}

pub fn delete_conversation(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM conversations WHERE id = ?", [id])?;
    Ok(())
}

// Message operations
pub fn add_message(conn: &Connection, msg: &Message) -> Result<()> {
    conn.execute(
        "INSERT INTO messages (id, conversation_id, role, content, model_id, input_tokens, output_tokens, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            msg.id,
            msg.conversation_id,
            msg.role,
            msg.content,
            msg.model_id,
            msg.input_tokens,
            msg.output_tokens,
            msg.latency_ms,
            msg.created_at,
        ],
    )?;
    Ok(())
}

pub fn get_messages(conn: &Connection, conversation_id: &str) -> Result<Vec<Message>> {
    let mut stmt = conn.prepare(
        "SELECT id, conversation_id, role, content, model_id, input_tokens, output_tokens, latency_ms, created_at
         FROM messages WHERE conversation_id = ? ORDER BY created_at ASC"
    )?;

    let rows = stmt.query_map([conversation_id], |row| {
        Ok(Message {
            id: row.get(0)?,
            conversation_id: row.get(1)?,
            role: row.get(2)?,
            content: row.get(3)?,
            model_id: row.get(4)?,
            input_tokens: row.get(5)?,
            output_tokens: row.get(6)?,
            latency_ms: row.get(7)?,
            created_at: row.get(8)?,
        })
    })?;

    rows.collect()
}

// Persona operations
pub fn create_persona(conn: &Connection, persona: &Persona) -> Result<()> {
    conn.execute(
        "INSERT INTO personas (id, name, description, system_prompt, voice_id, preferred_model_id, temperature, max_tokens, is_built_in, created_at, updated_at, enable_local_anonymizer, preferred_backend, anonymization_mode, local_ollama_model, enable_cloud_delegation, cloud_delegation_threshold)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            persona.id,
            persona.name,
            persona.description,
            persona.system_prompt,
            persona.voice_id,
            persona.preferred_model_id,
            persona.temperature,
            persona.max_tokens,
            persona.is_built_in as i32,
            persona.created_at,
            persona.updated_at,
            persona.enable_local_anonymizer as i32,
            persona.preferred_backend,
            persona.anonymization_mode,
            persona.local_ollama_model,
            persona.enable_cloud_delegation as i32,
            persona.cloud_delegation_threshold,
        ],
    )?;
    Ok(())
}

pub fn get_personas(conn: &Connection) -> Result<Vec<Persona>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, description, system_prompt, voice_id, preferred_model_id, temperature, max_tokens, is_built_in, created_at, updated_at, enable_local_anonymizer, preferred_backend, anonymization_mode, local_ollama_model, enable_cloud_delegation, cloud_delegation_threshold
         FROM personas ORDER BY is_built_in DESC, name ASC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(Persona {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            system_prompt: row.get(3)?,
            voice_id: row.get(4)?,
            preferred_model_id: row.get(5)?,
            temperature: row.get(6)?,
            max_tokens: row.get(7)?,
            is_built_in: row.get::<_, i32>(8)? != 0,
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
            enable_local_anonymizer: row.get::<_, i32>(11)? != 0,
            preferred_backend: row.get(12)?,
            anonymization_mode: row.get(13)?,
            local_ollama_model: row.get(14)?,
            enable_cloud_delegation: row.get::<_, i32>(15).unwrap_or(0) != 0,
            cloud_delegation_threshold: row.get::<_, f64>(16).unwrap_or(0.5),
        })
    })?;

    rows.collect()
}

pub fn delete_persona(conn: &Connection, id: &str) -> Result<()> {
    // Don't delete built-in personas
    conn.execute("DELETE FROM personas WHERE id = ? AND is_built_in = 0", [id])?;
    Ok(())
}

pub fn update_persona(conn: &Connection, persona: &Persona) -> Result<()> {
    conn.execute(
        "UPDATE personas SET name = ?, description = ?, system_prompt = ?, voice_id = ?, preferred_model_id = ?, temperature = ?, max_tokens = ?, enable_local_anonymizer = ?, preferred_backend = ?, anonymization_mode = ?, local_ollama_model = ?, enable_cloud_delegation = ?, cloud_delegation_threshold = ?, updated_at = ? WHERE id = ?",
        params![
            persona.name,
            persona.description,
            persona.system_prompt,
            persona.voice_id,
            persona.preferred_model_id,
            persona.temperature,
            persona.max_tokens,
            persona.enable_local_anonymizer as i32,
            persona.preferred_backend,
            persona.anonymization_mode,
            persona.local_ollama_model,
            persona.enable_cloud_delegation as i32,
            persona.cloud_delegation_threshold,
            persona.updated_at,
            persona.id,
        ],
    )?;
    Ok(())
}

// Project operations
pub fn create_project(conn: &Connection, project: &Project) -> Result<()> {
    conn.execute(
        "INSERT INTO projects (id, name, description, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
        params![
            project.id,
            project.name,
            project.description,
            project.color,
            project.created_at,
            project.updated_at,
        ],
    )?;
    Ok(())
}

pub fn get_projects(conn: &Connection) -> Result<Vec<Project>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, description, color, created_at, updated_at
         FROM projects ORDER BY name ASC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(Project {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            color: row.get(3)?,
            created_at: row.get(4)?,
            updated_at: row.get(5)?,
        })
    })?;

    rows.collect()
}

pub fn delete_project(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM projects WHERE id = ?", [id])?;
    Ok(())
}

// Personal context operations
pub fn create_context(conn: &Connection, ctx: &PersonalContext) -> Result<()> {
    conn.execute(
        "INSERT INTO personal_contexts (id, name, content, token_count, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
        params![
            ctx.id,
            ctx.name,
            ctx.content,
            ctx.token_count,
            ctx.is_default as i32,
            ctx.created_at,
            ctx.updated_at,
        ],
    )?;
    Ok(())
}

pub fn get_contexts(conn: &Connection) -> Result<Vec<PersonalContext>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, content, token_count, is_default, created_at, updated_at
         FROM personal_contexts ORDER BY name ASC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(PersonalContext {
            id: row.get(0)?,
            name: row.get(1)?,
            content: row.get(2)?,
            token_count: row.get(3)?,
            is_default: row.get::<_, i32>(4)? != 0,
            created_at: row.get(5)?,
            updated_at: row.get(6)?,
        })
    })?;

    rows.collect()
}

pub fn delete_context(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM personal_contexts WHERE id = ?", [id])?;
    Ok(())
}

// PII Mapping operations (Proposal 1)
pub fn store_pii_mapping(conn: &Connection, mapping: &PiiMapping) -> Result<()> {
    conn.execute(
        "INSERT INTO pii_mappings (id, conversation_id, pii_category, pii_value_encrypted, placeholder, is_encrypted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
        params![
            mapping.id,
            mapping.conversation_id,
            mapping.pii_category,
            mapping.pii_value_encrypted.as_slice(),
            mapping.placeholder,
            mapping.is_encrypted as i32,
            mapping.created_at,
        ],
    )?;
    Ok(())
}

pub fn get_pii_mappings_for_conversation(conn: &Connection, conversation_id: &str) -> Result<Vec<PiiMapping>> {
    let mut stmt = conn.prepare(
        "SELECT id, conversation_id, pii_category, pii_value_encrypted, placeholder, is_encrypted, created_at
         FROM pii_mappings WHERE conversation_id = ?"
    )?;

    let rows = stmt.query_map([conversation_id], |row| {
        Ok(PiiMapping {
            id: row.get(0)?,
            conversation_id: row.get(1)?,
            pii_category: row.get(2)?,
            pii_value_encrypted: row.get(3)?,
            placeholder: row.get(4)?,
            is_encrypted: row.get::<_, i32>(5)? != 0,
            created_at: row.get(6)?,
        })
    })?;

    rows.collect()
}

pub fn clear_conversation_pii(conn: &Connection, conversation_id: &str) -> Result<()> {
    conn.execute("DELETE FROM pii_mappings WHERE conversation_id = ?", [conversation_id])?;
    Ok(())
}

// Household operations (Proposal 2)
pub fn create_household(conn: &Connection, household: &Household) -> Result<()> {
    conn.execute(
        "INSERT INTO households (id, name, primary_person_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)",
        params![
            household.id,
            household.name,
            household.primary_person_id,
            household.created_at,
            household.updated_at,
        ],
    )?;
    Ok(())
}

pub fn get_households(conn: &Connection) -> Result<Vec<Household>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, primary_person_id, created_at, updated_at
         FROM households ORDER BY created_at DESC"
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(Household {
            id: row.get(0)?,
            name: row.get(1)?,
            primary_person_id: row.get(2)?,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;

    rows.collect()
}

// Person operations (Proposal 2)
pub fn create_person(conn: &Connection, person: &Person) -> Result<()> {
    conn.execute(
        "INSERT INTO persons (id, household_id, name, relationship, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
        params![
            person.id,
            person.household_id,
            person.name,
            person.relationship,
            person.created_at,
            person.updated_at,
        ],
    )?;
    Ok(())
}

pub fn get_persons_in_household(conn: &Connection, household_id: &str) -> Result<Vec<Person>> {
    let mut stmt = conn.prepare(
        "SELECT id, household_id, name, relationship, created_at, updated_at
         FROM persons WHERE household_id = ? ORDER BY created_at ASC"
    )?;

    let rows = stmt.query_map([household_id], |row| {
        Ok(Person {
            id: row.get(0)?,
            household_id: row.get(1)?,
            name: row.get(2)?,
            relationship: row.get(3)?,
            created_at: row.get(4)?,
            updated_at: row.get(5)?,
        })
    })?;

    rows.collect()
}

// PII Value operations (Proposal 2)
pub fn add_pii_value(conn: &Connection, pii_value: &PiiValue) -> Result<()> {
    conn.execute(
        "INSERT INTO pii_values (id, person_id, category, value_encrypted, source_document, confidence_score, is_encrypted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            pii_value.id,
            pii_value.person_id,
            pii_value.category,
            pii_value.value_encrypted.as_slice(),
            pii_value.source_document,
            pii_value.confidence_score,
            pii_value.is_encrypted as i32,
            pii_value.created_at,
        ],
    )?;
    Ok(())
}

pub fn get_pii_values_for_person(conn: &Connection, person_id: &str) -> Result<Vec<PiiValue>> {
    let mut stmt = conn.prepare(
        "SELECT id, person_id, category, value_encrypted, source_document, confidence_score, is_encrypted, created_at
         FROM pii_values WHERE person_id = ?"
    )?;

    let rows = stmt.query_map([person_id], |row| {
        Ok(PiiValue {
            id: row.get(0)?,
            person_id: row.get(1)?,
            category: row.get(2)?,
            value_encrypted: row.get(3)?,
            source_document: row.get(4)?,
            confidence_score: row.get(5)?,
            is_encrypted: row.get::<_, i32>(6)? != 0,
            created_at: row.get(7)?,
        })
    })?;

    rows.collect()
}

// Tax Concepts operations (Proposal 2)
pub fn cache_tax_concept(conn: &Connection, concept: &TaxConcept) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO tax_concepts (id, term, definition, context, cached_at)
         VALUES (?, ?, ?, ?, ?)",
        params![
            concept.id,
            concept.term,
            concept.definition,
            concept.context,
            concept.cached_at,
        ],
    )?;
    Ok(())
}

pub fn get_tax_concept(conn: &Connection, term: &str) -> Result<Option<TaxConcept>> {
    let mut stmt = conn.prepare(
        "SELECT id, term, definition, context, cached_at
         FROM tax_concepts WHERE term = ?"
    )?;

    let mut rows = stmt.query([term])?;

    if let Some(row) = rows.next()? {
        Ok(Some(TaxConcept {
            id: row.get(0)?,
            term: row.get(1)?,
            definition: row.get(2)?,
            context: row.get(3)?,
            cached_at: row.get(4)?,
        }))
    } else {
        Ok(None)
    }
}


// ===========================================================================
// Key-rotation helpers (Proposal: keychain-custody_01)
// Thin SQL wrappers used by the KeyRotator. Kept here so SQL stays out of the
// rotation module.
// ===========================================================================

/// (id, value_encrypted) for every row in pii_values.
pub fn iter_pii_values(conn: &Connection) -> Result<Vec<(String, Vec<u8>)>> {
    let mut stmt = conn.prepare("SELECT id, value_encrypted FROM pii_values WHERE is_encrypted = 1")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?)))?;
    rows.collect()
}

pub fn update_pii_value_blob(conn: &Connection, id: &str, new_blob: &[u8]) -> Result<()> {
    conn.execute(
        "UPDATE pii_values SET value_encrypted = ? WHERE id = ?",
        params![new_blob, id],
    )?;
    Ok(())
}

/// (id, pii_value_encrypted) for every row in pii_mappings.
pub fn iter_pii_mappings(conn: &Connection) -> Result<Vec<(String, Vec<u8>)>> {
    let mut stmt = conn.prepare("SELECT id, pii_value_encrypted FROM pii_mappings WHERE is_encrypted = 1")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?)))?;
    rows.collect()
}

pub fn update_pii_mapping_blob(conn: &Connection, id: &str, new_blob: &[u8]) -> Result<()> {
    conn.execute(
        "UPDATE pii_mappings SET pii_value_encrypted = ? WHERE id = ?",
        params![new_blob, id],
    )?;
    Ok(())
}

// ===========================================================================
// Indexed JSON collection store (StorageAdapter backend & Dexie migration)
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvRecord {
    pub collection: String,
    pub id: String,
    pub parent_id: Option<String>,
    pub sort_key: Option<String>,
    #[serde(default)]
    pub deleted: bool,
    pub payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvImportSummary {
    pub counts: BTreeMap<String, usize>,
    pub total: usize,
    pub checksum: String,
}

/// Deterministic 64-bit FNV-1a checksum over sorted, deduplicated `(collection, id)` pairs.
/// Mirrors `computeBundleChecksum` in TypeScript byte-for-byte.
pub fn kv_bundle_checksum(keys: &[(String, String)]) -> String {
    let mut sorted: Vec<(&str, &str)> = keys
        .iter()
        .map(|(c, id)| (c.as_str(), id.as_str()))
        .collect();
    sorted.sort_unstable();
    sorted.dedup();

    let mut hash: u64 = 0xcbf29ce484222325;
    for (col, id) in sorted {
        for b in col.as_bytes() {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= b':' as u64;
        hash = hash.wrapping_mul(0x100000001b3);
        for b in id.as_bytes() {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash ^= b'\n' as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

pub fn kv_list(
    conn: &Connection,
    collection: &str,
    parent_id: Option<&str>,
    include_deleted: bool,
) -> Result<Vec<String>> {
    let mut out = Vec::new();
    match (parent_id, include_deleted) {
        (Some(pid), true) => {
            let mut stmt = conn.prepare_cached(
                "SELECT payload FROM kv_collections
                 WHERE collection = ?1 AND parent_id = ?2
                 ORDER BY sort_key ASC, id ASC",
            )?;
            let rows = stmt.query_map(params![collection, pid], |row| row.get::<_, String>(0))?;
            for r in rows {
                out.push(r?);
            }
        }
        (Some(pid), false) => {
            let mut stmt = conn.prepare_cached(
                "SELECT payload FROM kv_collections
                 WHERE collection = ?1 AND parent_id = ?2 AND deleted = 0
                 ORDER BY sort_key ASC, id ASC",
            )?;
            let rows = stmt.query_map(params![collection, pid], |row| row.get::<_, String>(0))?;
            for r in rows {
                out.push(r?);
            }
        }
        (None, true) => {
            let mut stmt = conn.prepare_cached(
                "SELECT payload FROM kv_collections
                 WHERE collection = ?1
                 ORDER BY sort_key ASC, id ASC",
            )?;
            let rows = stmt.query_map(params![collection], |row| row.get::<_, String>(0))?;
            for r in rows {
                out.push(r?);
            }
        }
        (None, false) => {
            let mut stmt = conn.prepare_cached(
                "SELECT payload FROM kv_collections
                 WHERE collection = ?1 AND deleted = 0
                 ORDER BY sort_key ASC, id ASC",
            )?;
            let rows = stmt.query_map(params![collection], |row| row.get::<_, String>(0))?;
            for r in rows {
                out.push(r?);
            }
        }
    }
    Ok(out)
}

pub fn kv_get(conn: &Connection, collection: &str, id: &str) -> Result<Option<String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT payload FROM kv_collections WHERE collection = ?1 AND id = ?2",
    )?;
    let mut rows = stmt.query(params![collection, id])?;
    if let Some(row) = rows.next()? {
        Ok(Some(row.get(0)?))
    } else {
        Ok(None)
    }
}

pub fn kv_put(conn: &Connection, record: &KvRecord) -> Result<()> {
    conn.prepare_cached(
        "INSERT OR REPLACE INTO kv_collections (collection, id, parent_id, sort_key, deleted, payload)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?
    .execute(params![
        record.collection,
        record.id,
        record.parent_id,
        record.sort_key,
        if record.deleted { 1i64 } else { 0i64 },
        record.payload,
    ])?;
    Ok(())
}

pub fn kv_delete(conn: &Connection, collection: &str, id: &str) -> Result<()> {
    conn.prepare_cached(
        "DELETE FROM kv_collections WHERE collection = ?1 AND id = ?2",
    )?
    .execute(params![collection, id])?;
    Ok(())
}

pub fn kv_delete_by_parent(conn: &Connection, collection: &str, parent_id: &str) -> Result<usize> {
    let affected = conn
        .prepare_cached("DELETE FROM kv_collections WHERE collection = ?1 AND parent_id = ?2")?
        .execute(params![collection, parent_id])?;
    Ok(affected)
}

pub fn kv_import_bundle(conn: &mut Connection, records: &[KvRecord]) -> Result<KvImportSummary> {
    {
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO kv_collections (collection, id, parent_id, sort_key, deleted, payload)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for rec in records {
                stmt.execute(params![
                    rec.collection,
                    rec.id,
                    rec.parent_id,
                    rec.sort_key,
                    if rec.deleted { 1i64 } else { 0i64 },
                    rec.payload,
                ])?;
            }
        }
        tx.commit()?;
    }

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut verified_keys: Vec<(String, String)> = Vec::with_capacity(records.len());
    let mut seen: HashSet<(&str, &str)> = HashSet::with_capacity(records.len());

    {
        let mut check_stmt = conn.prepare_cached(
            "SELECT 1 FROM kv_collections WHERE collection = ?1 AND id = ?2",
        )?;
        for rec in records {
            if !seen.insert((rec.collection.as_str(), rec.id.as_str())) {
                continue;
            }
            if check_stmt.exists(params![rec.collection, rec.id])? {
                *counts.entry(rec.collection.clone()).or_insert(0) += 1;
                verified_keys.push((rec.collection.clone(), rec.id.clone()));
            }
        }
    }

    let checksum = kv_bundle_checksum(&verified_keys);
    let total = verified_keys.len();
    Ok(KvImportSummary {
        counts,
        total,
        checksum,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_kv_collections_crud_and_ordering() {
        let conn = Connection::open_in_memory().unwrap();
        create_schema(&conn).unwrap();

        let rec_b = KvRecord {
            collection: "messages".into(),
            id: "m2".into(),
            parent_id: Some("c1".into()),
            sort_key: Some("2026-01-01T00:00:02Z".into()),
            deleted: false,
            payload: r#"{"id":"m2"}"#.into(),
        };
        let rec_a = KvRecord {
            collection: "messages".into(),
            id: "m1".into(),
            parent_id: Some("c1".into()),
            sort_key: Some("2026-01-01T00:00:01Z".into()),
            deleted: false,
            payload: r#"{"id":"m1"}"#.into(),
        };
        let rec_del = KvRecord {
            collection: "messages".into(),
            id: "m3".into(),
            parent_id: Some("c1".into()),
            sort_key: Some("2026-01-01T00:00:03Z".into()),
            deleted: true,
            payload: r#"{"id":"m3"}"#.into(),
        };
        let rec_other = KvRecord {
            collection: "messages".into(),
            id: "m4".into(),
            parent_id: Some("c2".into()),
            sort_key: Some("2026-01-01T00:00:00Z".into()),
            deleted: false,
            payload: r#"{"id":"m4"}"#.into(),
        };

        kv_put(&conn, &rec_b).unwrap();
        kv_put(&conn, &rec_a).unwrap();
        kv_put(&conn, &rec_del).unwrap();
        kv_put(&conn, &rec_other).unwrap();

        let c1_active = kv_list(&conn, "messages", Some("c1"), false).unwrap();
        assert_eq!(c1_active, vec![r#"{"id":"m1"}"#, r#"{"id":"m2"}"#]);

        let c1_all = kv_list(&conn, "messages", Some("c1"), true).unwrap();
        assert_eq!(c1_all.len(), 3);

        assert_eq!(
            kv_get(&conn, "messages", "m1").unwrap(),
            Some(r#"{"id":"m1"}"#.into())
        );

        let removed = kv_delete_by_parent(&conn, "messages", "c1").unwrap();
        assert_eq!(removed, 3);
        assert!(kv_list(&conn, "messages", Some("c1"), true).unwrap().is_empty());
        assert_eq!(kv_list(&conn, "messages", Some("c2"), false).unwrap().len(), 1);

        kv_delete(&conn, "messages", "m4").unwrap();
        assert_eq!(kv_get(&conn, "messages", "m4").unwrap(), None);
    }

    #[test]
    fn test_kv_import_bundle_idempotent_and_checksum() {
        let mut conn = Connection::open_in_memory().unwrap();
        create_schema(&conn).unwrap();

        let records = vec![
            KvRecord {
                collection: "conversations".into(),
                id: "c1".into(),
                parent_id: None,
                sort_key: Some("2026-01-01T00:00:00Z".into()),
                deleted: false,
                payload: r#"{"id":"c1","title":"Initial"}"#.into(),
            },
            KvRecord {
                collection: "messages".into(),
                id: "m1".into(),
                parent_id: Some("c1".into()),
                sort_key: Some("2026-01-01T00:00:01Z".into()),
                deleted: false,
                payload: r#"{"id":"m1"}"#.into(),
            },
            KvRecord {
                collection: "projects".into(),
                id: "p1".into(),
                parent_id: None,
                sort_key: Some("2026-01-01T00:00:00Z".into()),
                deleted: false,
                payload: r#"{"id":"p1"}"#.into(),
            },
        ];

        let summary = kv_import_bundle(&mut conn, &records).unwrap();
        assert_eq!(summary.total, 3);
        assert_eq!(summary.counts.get("conversations"), Some(&1));
        assert_eq!(summary.counts.get("messages"), Some(&1));
        assert_eq!(summary.counts.get("projects"), Some(&1));

        let expected = kv_bundle_checksum(&[
            ("projects".into(), "p1".into()),
            ("conversations".into(), "c1".into()),
            ("messages".into(), "m1".into()),
        ]);
        assert_eq!(summary.checksum, expected);

        // Mutate c1 in SQLite, then re-import older bundle — INSERT OR IGNORE must preserve mutation
        kv_put(
            &conn,
            &KvRecord {
                collection: "conversations".into(),
                id: "c1".into(),
                parent_id: None,
                sort_key: Some("2026-01-01T00:00:02Z".into()),
                deleted: false,
                payload: r#"{"id":"c1","title":"Updated in SQLite"}"#.into(),
            },
        )
        .unwrap();

        let rerun = kv_import_bundle(&mut conn, &records).unwrap();
        assert_eq!(rerun.checksum, expected);
        assert_eq!(
            kv_get(&conn, "conversations", "c1").unwrap(),
            Some(r#"{"id":"c1","title":"Updated in SQLite"}"#.into())
        );
    }
}
