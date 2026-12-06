mod db;
mod commands;
mod tts;
mod tts_commands;
mod stt;
mod stt_commands;
mod inference;
mod ollama;
mod inference_commands;
mod llama_backend;
mod gpu_detect;
mod crypto;
mod crypto_commands;
mod anonymization;
mod anonymization_commands;
mod file_parsers;
mod entity_resolver;
mod profiles;
mod tax_knowledge;
mod profile_commands;
mod backend_routing;
mod backend_routing_commands;
mod attribute_extraction;
mod attribute_extraction_commands;
mod rehydration;
mod rehydration_commands;
mod gliner;
mod gliner_commands;
mod embedding;
mod embedding_commands;
mod user_profile;
mod user_profile_commands;
mod form_export;
mod form_export_commands;
mod form_fill;
mod form_fill_commands;
mod support_commands;
mod redaction;
mod redaction_commands;
mod local_memory;
mod local_memory_commands;
mod knowledge_store;
mod knowledge_commands;
mod chunker;
mod orchestration;
mod orchestration_commands;
mod key_rotation;

use commands::DbState;
use tts::PiperTts;
use tts_commands::TtsState;
use stt::WhisperStt;
use stt_commands::SttState;
use inference::LocalInference;
use inference_commands::{InferenceState, LlamaBackendState};
use ollama::OllamaClient;
use llama_backend::LlamaCppBackend;
use crypto::EncryptionKeyManager;
use anonymization::AnonymizationService;
use anonymization_commands::AnonymizationState;
use tax_knowledge::TaxKnowledgeBase;
use backend_routing_commands::BackendRoutingState;
use attribute_extraction::AttributeExtractor;
use attribute_extraction_commands::AttributeExtractionState;
use gliner::GlinerBackend;
use gliner_commands::GlinerState;
use embedding::EmbeddingBackend;
use embedding_commands::EmbeddingState;
use user_profile::UserProfileStore;
use user_profile_commands::UserProfileState;
use local_memory::LocalMemoryStore;
use local_memory_commands::LocalMemoryState;
use knowledge_store::KnowledgeStore;
use knowledge_commands::KnowledgeState;
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, Runtime,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

fn setup_tray<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let show_item = MenuItem::with_id(app, "show", "Show Window", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let _tray = TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .menu(&menu)
        .tooltip("Private Assistant")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "quit" => {
                app.exit(0);
            }
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)?;

    Ok(())
}

fn setup_global_shortcuts<R: Runtime>(app: &tauri::App<R>) -> Result<(), Box<dyn std::error::Error>> {
    // Register Ctrl+Space for voice recording
    let shortcut = Shortcut::new(Some(Modifiers::CONTROL), Code::Space);

    app.handle().plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, shortcut_event, event| {
                if shortcut_event == &shortcut {
                    match event.state {
                        ShortcutState::Pressed => {
                            // Emit event to frontend to start recording
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.emit("voice-shortcut-pressed", ());
                            }
                        }
                        ShortcutState::Released => {
                            // Emit event to frontend to stop recording
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.emit("voice-shortcut-released", ());
                            }
                        }
                    }
                }
            })
            .build(),
    )?;

    // Register the shortcut
    app.global_shortcut().register(shortcut)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize database
    let conn = db::init_db().expect("Failed to initialize database");

    // Run migrations
    db::run_migrations(&conn).expect("Failed to run database migrations");

    // Initialize TTS (non-fatal — voice features degrade gracefully if this fails)
    let tts = PiperTts::new()
        .map_err(|e| eprintln!("[startup] TTS unavailable: {e}"))
        .ok();

    // Initialize STT (non-fatal — voice features degrade gracefully if this fails)
    let stt = WhisperStt::new()
        .map_err(|e| eprintln!("[startup] STT unavailable: {e}"))
        .ok();

    // Initialize inference backend
    // Use AILOCALMIND_USE_OLLAMA=1 env var to fall back to Ollama (for development)
    let (inference, llama_backend_opt): (Arc<dyn LocalInference>, Option<Arc<LlamaCppBackend>>) =
        if std::env::var("AILOCALMIND_USE_OLLAMA").unwrap_or_default() == "1" {
            eprintln!("Using Ollama backend (AILOCALMIND_USE_OLLAMA=1)");
            (Arc::new(OllamaClient::new(None, None)), None)
        } else {
            match LlamaCppBackend::new() {
                Ok(backend) => {
                    eprintln!("Using embedded llama.cpp backend");
                    let arc = Arc::new(backend);
                    (arc.clone() as Arc<dyn LocalInference>, Some(arc))
                }
                Err(e) => {
                    eprintln!("Failed to initialize llama.cpp backend: {}, falling back to Ollama", e);
                    (Arc::new(OllamaClient::new(None, None)), None)
                }
            }
        };
    let llama_backend_state = LlamaBackendState(Arc::new(tokio::sync::Mutex::new(llama_backend_opt)));

    // Initialize encryption key manager (panics with actionable message if
    // OS keychain is unavailable and the dev fallback env var is not set).
    let encryption_key = EncryptionKeyManager::new()
        .unwrap_or_else(|e| {
            eprintln!("Failed to initialize encryption key manager: {}", e);
            eprintln!("PII encryption will not be available.");
            panic!("Critical: encryption key manager failed: {e}");
        });
    let encryption_key: Arc<std::sync::Mutex<EncryptionKeyManager>> =
        Arc::new(std::sync::Mutex::new(encryption_key));

    // Determine the data dir up-front; both UserProfileState and the
    // pending-swap recovery need it.
    let profile_data_dir = directories::ProjectDirs::from("", "", "PrivateAssistant")
        .map(|d| d.data_dir().to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("."));

    // Recover any in-flight key swap from a previous crash. No-op when no
    // pending marker is present.
    if let Err(e) = key_rotation::KeyRotator::recover_pending_swap(&profile_data_dir, &encryption_key) {
        eprintln!("[startup] Pending key-swap recovery failed: {e}");
        eprintln!("[startup] The vault may be in a half-rotated state. Investigate the .key_pending_swap marker.");
    }

    // Initialize user profile store sharing the SAME Arc<Mutex<…>> so that
    // rotation immediately propagates to user_profile_commands.
    let user_profile_state = UserProfileState {
        store: UserProfileStore::new(&profile_data_dir),
        key_manager: encryption_key.clone(),
    };

    // Initialize local memory store (FTS5-backed conversation memory)
    let local_memory_state = LocalMemoryState {
        store: LocalMemoryStore::new(&profile_data_dir)
            .unwrap_or_else(|e| {
                eprintln!("Failed to initialize local memory store: {}", e);
                panic!("Critical: local memory store failed");
            }),
    };

    // Initialize knowledge store (RAG knowledge base storage)
    let knowledge_state = KnowledgeState {
        store: KnowledgeStore::new(&profile_data_dir)
            .unwrap_or_else(|e| {
                eprintln!("Failed to initialize knowledge store: {}", e);
                panic!("Critical: knowledge store failed");
            }),
    };

    // Initialize anonymization service (with the encryption key so PII values
    // in mappings are encrypted at rest — F-02)
    let anonymization = AnonymizationService::new()
        .unwrap_or_else(|e| {
            eprintln!("Failed to initialize anonymization service: {}", e);
            panic!("Critical: anonymization service failed");
        })
        .with_key_manager(encryption_key.clone());

    // Initialize tax knowledge base (load from disk overlay if present, fall back to embedded)
    let tax_catalog_path = profile_data_dir.join("tax_catalog.json");
    let tax_knowledge = TaxKnowledgeBase::new_with_overlay(&tax_catalog_path);

    // Initialize GLiNER backend for PII detection (non-fatal — PII shield degrades gracefully)
    let gliner_backend = GlinerBackend::new()
        .map_err(|e| eprintln!("[startup] GLiNER unavailable: {e}"))
        .ok();
    let gliner_state = GlinerState(Arc::new(tokio::sync::Mutex::new(gliner_backend)));

    // Initialize embedding backend for local ONNX text embeddings (non-fatal)
    let embedding_backend = EmbeddingBackend::new()
        .map_err(|e| eprintln!("[startup] Embedding backend unavailable: {e}"))
        .ok();
    let embedding_state = EmbeddingState(Arc::new(tokio::sync::Mutex::new(embedding_backend)));

    // Initialize backend routing state (shares inference backend)
    let backend_routing = BackendRoutingState {
        inference: inference.clone(),
    };

    // Initialize attribute extraction state (shares inference backend)
    let attribute_extraction = AttributeExtractionState {
        inference: inference.clone(),
        extractor: AttributeExtractor::new(),
    };

    // Wrap inference in state for Tauri commands
    let inference_state = InferenceState(Arc::new(tokio::sync::Mutex::new(inference)));

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(DbState(Arc::new(Mutex::new(conn))))
        .manage(TtsState(Mutex::new(tts)))
        .manage(SttState(Mutex::new(stt)))
        .manage(inference_state)
        .manage(llama_backend_state)
        .manage(encryption_key.clone())
        .manage(AnonymizationState(Mutex::new(anonymization)))
        .manage(Mutex::new(tax_knowledge))
        .manage(tokio::sync::Mutex::new(backend_routing))
        .manage(tokio::sync::Mutex::new(attribute_extraction))
        .manage(gliner_state)
        .manage(embedding_state)
        .manage(tokio::sync::Mutex::new(user_profile_state))
        .manage(tokio::sync::Mutex::new(local_memory_state))
        .manage(tokio::sync::Mutex::new(knowledge_state))
        .invoke_handler(tauri::generate_handler![
            // Crypto (at-rest encryption for JS-persisted stores)
            crypto_commands::encrypt_string,
            crypto_commands::decrypt_string,
            // Settings
            commands::get_setting,
            commands::set_setting,
            // Conversations
            commands::create_conversation,
            commands::get_conversations,
            commands::delete_conversation,
            // Messages
            commands::add_message,
            commands::get_messages,
            // Personas
            commands::create_persona,
            commands::get_personas,
            commands::delete_persona,
            // Projects
            commands::create_project,
            commands::get_projects,
            commands::delete_project,
            // Contexts
            commands::create_context,
            commands::get_contexts,
            commands::delete_context,
            // Utility
            commands::get_db_path,
            // Indexed JSON collection store (StorageAdapter)
            commands::storage_list,
            commands::storage_get,
            commands::storage_put,
            commands::storage_delete,
            commands::storage_delete_by_parent,
            commands::storage_import_bundle,
            // TTS
            tts_commands::tts_get_status,
            tts_commands::tts_initialize,
            tts_commands::tts_speak,
            tts_commands::tts_stop,
            tts_commands::tts_is_speaking,
            tts_commands::tts_set_voice,
            tts_commands::tts_download_voice,
            // STT
            stt_commands::stt_get_status,
            stt_commands::stt_initialize,
            stt_commands::stt_transcribe,
            stt_commands::stt_is_transcribing,
            stt_commands::stt_set_config,
            stt_commands::stt_download_model,
            // Inference (backward-compatible command names + new commands)
            inference_commands::ollama_is_available,
            inference_commands::extract_pii_from_document,
            inference_commands::extract_pii_dynamic,
            inference_commands::ollama_generate,
            inference_commands::local_generate_stream,
            inference_commands::cancel_local_generation,
            inference_commands::ollama_pull_model,
            inference_commands::ollama_initialize,
            inference_commands::get_model_status,
            inference_commands::download_default_model,
            // Multi-model management
            inference_commands::list_local_models,
            inference_commands::download_local_model,
            inference_commands::delete_local_model,
            inference_commands::set_active_local_model,
            inference_commands::get_active_local_model,
            inference_commands::get_local_download_progress,
            inference_commands::get_local_models_dir,
            inference_commands::get_gpu_info,
            inference_commands::set_gpu_enabled,
            inference_commands::is_gpu_enabled,
            // Custom model management (HuggingFace GGUF)
            inference_commands::fetch_hf_model_metadata,
            inference_commands::add_custom_model,
            inference_commands::remove_custom_model,
            // Anonymization
            anonymization_commands::anonymize_text,
            anonymization_commands::deanonymize_text,
            anonymization_commands::validate_anonymization,
            // File Parsers & Profile Management
            profile_commands::parse_document,
            profile_commands::find_person_matches,
            profile_commands::should_create_new_person_command,
            profile_commands::mask_pii_for_display,
            // Tax Knowledge
            profile_commands::analyze_accountant_request,
            profile_commands::get_tax_concept,
            profile_commands::list_tax_concepts,
            profile_commands::build_tax_grounding,
            // Backend Routing
            backend_routing_commands::make_backend_routing_decision,
            backend_routing_commands::validate_persona_backend_config,
            backend_routing_commands::check_ollama_availability,
            backend_routing_commands::get_available_ollama_models,
            // Attribute Extraction (Privacy-First)
            attribute_extraction_commands::extract_tax_attributes,
            attribute_extraction_commands::generate_privacy_safe_prompt,
            attribute_extraction_commands::process_chat_with_privacy,
            attribute_extraction_commands::extract_question,
            // Re-hydration (Template Filling)
            rehydration_commands::analyze_template_command,
            rehydration_commands::rehydrate_template_command,
            rehydration_commands::build_template_prompt_command,
            rehydration_commands::get_placeholder_types,
            // GLiNER PII Detection
            gliner_commands::list_gliner_models,
            gliner_commands::download_gliner_model,
            gliner_commands::get_gliner_download_progress,
            gliner_commands::delete_gliner_model,
            gliner_commands::get_gliner_models_dir,
            gliner_commands::detect_pii_with_gliner,
            gliner_commands::clear_gliner_cache,
            // Embedding Models (local ONNX text embeddings)
            embedding_commands::list_embedding_models,
            embedding_commands::get_embedding_models_dir,
            // User Profile (encrypted PII storage)
            user_profile_commands::save_user_profile,
            user_profile_commands::backup_redaction_terms,
            user_profile_commands::restore_redaction_terms,
            user_profile_commands::load_user_profile,
            // Support
            support_commands::submit_support_issue,
            // Form Export (DOCX template filling & generation)
            form_export_commands::export_filled_docx,
            form_export_commands::generate_new_docx,
            // Form Fill (LLM-powered field extraction & profile matching)
            form_fill_commands::extract_form_fields,
            form_fill_commands::match_form_fields_to_profile,
            form_fill_commands::compose_reasoning_field,
            // Redaction
            redaction_commands::redact_text_command,
            redaction_commands::redact_messages_command,
            redaction_commands::rehydrate_text_command,
            redaction_commands::prepare_redacted_payload,
            // Local Memory (FTS5 search)
            local_memory_commands::add_memory,
            local_memory_commands::search_memories,
            local_memory_commands::recent_memories,
            local_memory_commands::delete_conversation_memories,
            local_memory_commands::get_memory_count,
            // Knowledge Base (RAG)
            knowledge_commands::ingest_document,
            knowledge_commands::create_knowledge_base,
            knowledge_commands::list_knowledge_bases,
            knowledge_commands::delete_knowledge_base,
            knowledge_commands::list_kb_documents,
            knowledge_commands::delete_kb_document,
            knowledge_commands::search_knowledge,
            // Orchestration (smart cloud delegation)
            orchestration_commands::orchestrated_generate,
            orchestration_commands::check_response_uncertainty,
            // Encryption / key custody (keychain-backed master key + rotation + BYOK)
            crypto_commands::get_encryption_status,
            crypto_commands::rotate_encryption_key,
            crypto_commands::import_encryption_key,
            crypto_commands::export_encryption_key,
        ])
        .setup(|app| {
            // Point ort to the bundled ONNX Runtime so GLiNER works on user machines
            // that don't have onnxruntime installed system-wide.
            #[cfg(target_os = "macos")]
            let ort_filename = "libonnxruntime.dylib";
            #[cfg(target_os = "windows")]
            let ort_filename = "onnxruntime.dll";
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            let ort_filename = "libonnxruntime.so";

            let ort_lib = app
                .path()
                .resource_dir()
                .ok()
                .map(|dir| dir.join(ort_filename))
                .filter(|p| p.exists())
                .or_else(|| {
                    std::env::current_exe()
                        .ok()
                        .and_then(|p| p.parent().map(|d| d.join(ort_filename)))
                        .filter(|p| p.exists())
                });

            if let Some(ort_lib) = ort_lib {
                std::env::set_var("ORT_DYLIB_PATH", &ort_lib);
                eprintln!("[startup] ONNX Runtime: {}", ort_lib.display());
            }

            // Set up system tray
            setup_tray(app)?;

            // Set up global shortcuts
            if let Err(e) = setup_global_shortcuts(app) {
                eprintln!("Failed to setup global shortcuts: {}", e);
            }

            // Eagerly warm up the local model in the background if it is already downloaded.
            // Delayed briefly so initial WebView boot isn't starved of disk I/O, and
            // opt-out via AILOCALMIND_SKIP_PRELOAD=1.
            if std::env::var("AILOCALMIND_SKIP_PRELOAD").as_deref() != Ok("1") {
                let inference_state = app.state::<InferenceState>();
                let inf_arc = inference_state.0.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    // Briefly lock just to clone the inner Arc, then release immediately
                    let inference = {
                        let guard = inf_arc.lock().await;
                        guard.clone()
                    };
                    if inference.is_available().await {
                        eprintln!("[startup] Local model found — warming up in background…");
                        if let Err(e) = inference.preload().await {
                            eprintln!("[startup] Model warm-up failed: {}", e);
                        } else {
                            eprintln!("[startup] Local model warm-up complete ✓");
                        }
                    }
                });
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
