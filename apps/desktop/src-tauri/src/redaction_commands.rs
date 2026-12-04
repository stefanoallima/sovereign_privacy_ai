use crate::gliner::DetectedEntity;
use crate::gliner_commands::GlinerState;
use crate::redaction::{
    assign_new_terms_for_entities, drop_overlapping_entities, gliner_windows, redact_messages,
    redact_text, rehydrate_text, RedactMessagesResult, RedactResult, RedactTerm,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use tauri::State;

#[tauri::command]
pub async fn redact_text_command(
    text: String,
    terms: Vec<RedactTerm>,
) -> Result<RedactResult, String> {
    tokio::task::spawn_blocking(move || redact_text(&text, &terms))
        .await
        .map_err(|e| format!("Redaction task failed: {}", e))
}

/// Redact PII from an entire conversation (every message), not just the latest.
/// Returns the redacted messages plus a merged placeholder→value map so the
/// cloud response can be rehydrated locally. Closes the history-leak gap.
#[tauri::command]
pub async fn redact_messages_command(
    messages: Vec<String>,
    terms: Vec<RedactTerm>,
) -> Result<RedactMessagesResult, String> {
    tokio::task::spawn_blocking(move || redact_messages(&messages, &terms))
        .await
        .map_err(|e| format!("Batch redaction task failed: {}", e))
}

#[tauri::command]
pub async fn rehydrate_text_command(
    text: String,
    mappings: HashMap<String, String>,
) -> Result<String, String> {
    Ok(rehydrate_text(&text, &mappings))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedRedactedPayload {
    pub messages: Vec<String>,
    pub mappings: HashMap<String, String>,
    pub redaction_count: usize,
    pub detected_entities: Vec<DetectedEntity>,
    pub new_terms: Vec<RedactTerm>,
}

/// Single-IPC preparation for cloud-bound messages: runs optional windowed GLiNER
/// entity detection on the target message index, allocates new replacement terms,
/// and redacts all conversation messages in one blocking call.
#[tauri::command]
pub async fn prepare_redacted_payload(
    messages: Vec<String>,
    terms: Vec<RedactTerm>,
    run_gliner_on_index: Option<usize>,
    confidence_threshold: Option<f32>,
    enabled_labels: Option<Vec<String>>,
    use_cache: Option<bool>,
    gliner_state: State<'_, GlinerState>,
) -> Result<PreparedRedactedPayload, String> {
    let mut raw_entities: Vec<DetectedEntity> = Vec::new();
    let mut seen: HashSet<(usize, usize, String)> = HashSet::new();

    if let Some(idx) = run_gliner_on_index {
        if idx < messages.len() && !messages[idx].trim().is_empty() {
            let backend = {
                let guard = gliner_state.0.lock().await;
                guard.clone()
            };
            if let Some(backend) = backend {
                let use_cache_flag = use_cache.unwrap_or(true);
                let windows: Vec<(usize, String)> = gliner_windows(&messages[idx], 6000, 256, 48)
                    .into_iter()
                    .map(|(offset, chunk)| (offset, chunk.to_string()))
                    .collect();

                for (offset, chunk) in windows {
                    if let Ok(found) = backend
                        .detect_pii(
                            &chunk,
                            confidence_threshold,
                            enabled_labels.clone(),
                            use_cache_flag,
                        )
                        .await
                    {
                        for ent in found {
                            let abs_start = offset + ent.start;
                            let abs_end = offset + ent.end;
                            if seen.insert((abs_start, abs_end, ent.text.clone())) {
                                raw_entities.push(DetectedEntity {
                                    text: ent.text,
                                    label: ent.label,
                                    confidence: ent.confidence,
                                    start: abs_start,
                                    end: abs_end,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    let detected_entities = drop_overlapping_entities(raw_entities);
    let new_terms = assign_new_terms_for_entities(&terms, &detected_entities);
    let mut all_terms = Vec::with_capacity(terms.len() + new_terms.len());
    all_terms.extend(terms);
    all_terms.extend(new_terms.clone());

    let res = tokio::task::spawn_blocking(move || redact_messages(&messages, &all_terms))
        .await
        .map_err(|e| format!("Prepare redacted payload task failed: {}", e))?;

    Ok(PreparedRedactedPayload {
        messages: res.messages,
        mappings: res.mappings,
        redaction_count: res.redaction_count,
        detected_entities,
        new_terms,
    })
}
