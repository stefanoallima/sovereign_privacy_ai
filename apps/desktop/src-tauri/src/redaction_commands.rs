use crate::gliner::{DetectedEntity, GlinerBackend};
use crate::gliner_commands::GlinerState;
use crate::pii_patterns::detect_structured_pii;
use crate::redaction::{
    assign_new_terms_for_entities, drop_overlapping_entities, gliner_windows, redact_messages,
    redact_text, rehydrate_text, RedactMessagesResult, RedactResult, RedactTerm,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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
    /// True only if the neural detector scanned ALL of the requested text.
    /// The UI must not claim protection when this is false.
    pub gliner_ran: bool,
}

/// Single-IPC preparation for cloud-bound messages: runs GLiNER entity detection
/// on `scan_indices` (or the single `run_gliner_on_index`), allocates new replacement terms,
/// and redacts all conversation messages in one blocking call.
#[tauri::command]
pub async fn prepare_redacted_payload(
    messages: Vec<String>,
    terms: Vec<RedactTerm>,
    run_gliner_on_index: Option<usize>,
    confidence_threshold: Option<f32>,
    enabled_labels: Option<Vec<String>>,
    use_cache: Option<bool>,
    scan_indices: Option<Vec<usize>>,
    gliner_state: State<'_, GlinerState>,
) -> Result<PreparedRedactedPayload, String> {
    let backend = gliner_state.0.lock().await.clone();
    // Texts are scanned one by one, so unchanged history comes from the cache.
    let scan = scan_indices.unwrap_or_else(|| run_gliner_on_index.into_iter().collect());
    build_redacted_payload(
        messages,
        terms,
        scan,
        confidence_threshold,
        enabled_labels,
        use_cache.unwrap_or(true),
        backend,
    )
    .await
}

/// Upper bound on model runs per send (about 280,000 characters).
const MAX_WINDOWS: usize = 48;

pub(crate) async fn build_redacted_payload(
    messages: Vec<String>,
    terms: Vec<RedactTerm>,
    scan: Vec<usize>,
    confidence_threshold: Option<f32>,
    enabled_labels: Option<Vec<String>>,
    use_cache: bool,
    backend: Option<GlinerBackend>,
) -> Result<PreparedRedactedPayload, String> {
    let mut gliner_ran = !scan.is_empty() && scan.iter().all(|&i| i < messages.len());
    let mut model_entities: Vec<DetectedEntity> = Vec::new();
    let mut windows_left = MAX_WINDOWS;

    'texts: for text in scan.iter().filter_map(|&i| messages.get(i)) {
        if text.trim().is_empty() {
            continue;
        }
        let Some(backend) = backend.as_ref() else {
            gliner_ran = false;
            break;
        };
        let windows = gliner_windows(text, 6000, 256, windows_left);
        windows_left -= windows.len();
        // Too much text to scan it all: say so rather than imply full coverage.
        if !windows.last().is_some_and(|(offset, w)| offset + w.len() >= text.len()) {
            gliner_ran = false;
        }
        let mut in_text: Vec<DetectedEntity> = Vec::new();
        for (offset, window) in windows {
            match backend
                .detect_pii(window, confidence_threshold, enabled_labels.clone(), use_cache)
                .await
            {
                Ok(found) => in_text.extend(found.into_iter().map(|mut e| {
                    e.start += offset;
                    e.end += offset;
                    e
                })),
                Err(e) => {
                    // The other texts would fail the same way (no model, no runtime).
                    log::warn!("PII detection did not run: {}", e);
                    gliner_ran = false;
                    break 'texts;
                }
            }
        }
        model_entities.extend(drop_overlapping_entities(in_text));
    }

    // Emails, IBANs and the like are matched by shape in every message. They go
    // first: a complete address must win over a fragment the model picked out.
    let mut structured: Vec<DetectedEntity> =
        messages.iter().flat_map(|m| detect_structured_pii(m)).collect();
    structured.append(&mut model_entities);
    let detected_entities = structured;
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
        gliner_ran,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn without_a_detector_it_says_so_but_still_hides_structured_data() {
        let out = build_redacted_payload(
            vec!["write to ana@example.com".into(), "hi".into()],
            vec![],
            vec![0, 1],
            None,
            None,
            true,
            None,
        )
        .await
        .unwrap();
        assert!(!out.gliner_ran);
        assert!(!out.messages[0].contains("ana@example.com"));
        assert_eq!(out.new_terms.len(), 1);
    }
}
