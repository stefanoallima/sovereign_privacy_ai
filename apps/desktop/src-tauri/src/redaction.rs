use crate::gliner::DetectedEntity;
use regex::{Regex, RegexSet};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedactTerm {
    pub label: String,
    pub value: String,
    pub replacement: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedactResult {
    pub text: String,
    pub mappings: HashMap<String, String>,
    pub redaction_count: usize,
}

struct CompiledTerm {
    regex: Regex,
    value: String,
    replacement: String,
}

struct CompiledRedactor {
    regex_set: Option<RegexSet>,
    terms: Vec<CompiledTerm>,
}

const REDACTOR_CACHE_CAP: usize = 8;
static REDACTOR_CACHE: OnceLock<Mutex<Vec<(u64, Arc<CompiledRedactor>)>>> = OnceLock::new();

fn build_whitespace_flexible_pattern(value: &str) -> String {
    value
        .split_whitespace()
        .map(regex::escape)
        .collect::<Vec<_>>()
        .join(r"\s+")
}

impl CompiledRedactor {
    fn compile(sorted_terms: &[&RedactTerm]) -> Self {
        let mut patterns = Vec::with_capacity(sorted_terms.len());
        let mut terms = Vec::with_capacity(sorted_terms.len());

        for term in sorted_terms {
            let pattern = build_whitespace_flexible_pattern(&term.value);
            if pattern.is_empty() {
                continue;
            }
            // A detected "Jan" must not turn "January" into "[PERSON_NAME_1]uary".
            let short_word = term.value.chars().count() <= 3
                && term.value.chars().all(char::is_alphanumeric);
            let full_pattern = if short_word {
                format!(r"(?i)\b{}\b", pattern)
            } else {
                format!("(?i){}", pattern)
            };
            if let Ok(re) = Regex::new(&full_pattern) {
                patterns.push(full_pattern);
                terms.push(CompiledTerm {
                    regex: re,
                    value: term.value.clone(),
                    replacement: term.replacement.clone(),
                });
            }
        }

        let regex_set = if patterns.is_empty() {
            None
        } else {
            RegexSet::new(&patterns).ok()
        };

        Self { regex_set, terms }
    }

    fn redact(&self, text: &str) -> RedactResult {
        if self.terms.is_empty() || text.is_empty() {
            return RedactResult {
                text: text.to_string(),
                mappings: HashMap::new(),
                redaction_count: 0,
            };
        }

        // Stage 1: O(n) multi-pattern prefilter across all terms at once.
        let matched_indices: Vec<usize> = match &self.regex_set {
            Some(set) => {
                let matches = set.matches(text);
                if !matches.matched_any() {
                    return RedactResult {
                        text: text.to_string(),
                        mappings: HashMap::new(),
                        redaction_count: 0,
                    };
                }
                matches.iter().collect()
            }
            None => (0..self.terms.len()).collect(),
        };

        let mut redacted = text.to_string();
        let mut mappings = HashMap::new();
        let mut total_matches: usize = 0;

        // Stage 2: Apply matched terms in strictly descending value-length order
        // (preserving longest-match precedence, e.g. "John Smith" before "John").
        for idx in matched_indices {
            let term = &self.terms[idx];
            let mut count = 0usize;
            let replaced = term.regex.replace_all(&redacted, |_: &regex::Captures| {
                count += 1;
                term.replacement.as_str()
            });
            if count > 0 {
                mappings.insert(term.replacement.clone(), term.value.clone());
                redacted = replaced.into_owned();
                total_matches += count;
            }
        }

        RedactResult {
            text: redacted,
            mappings,
            redaction_count: total_matches,
        }
    }
}

fn get_or_compile_redactor(terms: &[RedactTerm]) -> Arc<CompiledRedactor> {
    // Sort by descending value length to prevent short matches corrupting longer ones.
    let mut sorted_terms: Vec<&RedactTerm> =
        terms.iter().filter(|t| t.value.len() >= 2).collect();
    sorted_terms.sort_by(|a, b| b.value.len().cmp(&a.value.len()));

    if sorted_terms.is_empty() {
        return Arc::new(CompiledRedactor {
            regex_set: None,
            terms: Vec::new(),
        });
    }

    let mut hasher = DefaultHasher::new();
    sorted_terms.len().hash(&mut hasher);
    for t in &sorted_terms {
        t.value.hash(&mut hasher);
        t.replacement.hash(&mut hasher);
    }
    let key = hasher.finish();

    let cache = REDACTOR_CACHE.get_or_init(|| Mutex::new(Vec::with_capacity(REDACTOR_CACHE_CAP)));
    if let Ok(mut guard) = cache.lock() {
        if let Some(pos) = guard.iter().position(|(k, _)| *k == key) {
            let entry = guard.remove(pos);
            let arc = entry.1.clone();
            guard.insert(0, entry);
            return arc;
        }
    }

    let compiled = Arc::new(CompiledRedactor::compile(&sorted_terms));
    if let Ok(mut guard) = cache.lock() {
        if !guard.iter().any(|(k, _)| *k == key) {
            if guard.len() >= REDACTOR_CACHE_CAP {
                guard.pop();
            }
            guard.insert(0, (key, compiled.clone()));
        }
    }
    compiled
}

pub fn redact_text(text: &str, terms: &[RedactTerm]) -> RedactResult {
    get_or_compile_redactor(terms).redact(text)
}

pub fn rehydrate_text(redacted: &str, mappings: &HashMap<String, String>) -> String {
    let mut result = redacted.to_string();
    for (placeholder, original) in mappings {
        result = result.replace(placeholder, original);
    }
    result
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedactMessagesResult {
    pub messages: Vec<String>,
    pub mappings: HashMap<String, String>,
    pub redaction_count: usize,
}

/// Redact PII from EVERY message in a conversation, not just the latest one,
/// merging all placeholder→value mappings so the response can be rehydrated.
///
/// This closes the privacy leak where only the current user message was
/// anonymized while conversation history was sent to the cloud in cleartext.
pub fn redact_messages(messages: &[String], terms: &[RedactTerm]) -> RedactMessagesResult {
    let redactor = get_or_compile_redactor(terms);
    let mut out_messages = Vec::with_capacity(messages.len());
    let mut mappings: HashMap<String, String> = HashMap::new();
    let mut redaction_count = 0usize;

    for msg in messages {
        let result = redactor.redact(msg);
        redaction_count += result.redaction_count;
        // Same terms across messages → consistent placeholder→value mapping.
        mappings.extend(result.mappings);
        out_messages.push(result.text);
    }

    RedactMessagesResult {
        messages: out_messages,
        mappings,
        redaction_count,
    }
}

/// Normalize a GLiNER label to an uppercase token prefix (e.g. "person name" -> "PERSON_NAME").
fn normalize_token_label(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    for ch in label.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
        } else if (ch == ' ' || ch == '-' || ch == '_') && !out.ends_with('_') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "PII".to_string()
    } else {
        trimmed
    }
}

/// Allocate collision-free `[{NORM_LABEL}_{N}]` replacement terms for newly detected
/// entities not already covered by `existing_terms`.
pub fn assign_new_terms_for_entities(
    existing_terms: &[RedactTerm],
    entities: &[DetectedEntity],
) -> Vec<RedactTerm> {
    let mut known_values: HashSet<String> = existing_terms
        .iter()
        .map(|t| t.value.trim().to_lowercase())
        .filter(|v| !v.is_empty())
        .collect();
    let mut used_replacements: HashSet<String> = existing_terms
        .iter()
        .map(|t| t.replacement.clone())
        .collect();

    let mut max_index_by_label: HashMap<String, usize> = HashMap::new();
    for term in existing_terms {
        let norm = normalize_token_label(&term.label);
        let prefix = format!("[{}_", norm);
        if let Some(rest) = term.replacement.strip_prefix(&prefix) {
            if let Some(num_str) = rest.strip_suffix(']') {
                if let Ok(num) = num_str.parse::<usize>() {
                    let entry = max_index_by_label.entry(norm).or_insert(0);
                    *entry = (*entry).max(num);
                }
            }
        }
    }

    let mut new_terms = Vec::new();
    for entity in entities {
        let trimmed = entity.text.trim();
        if trimmed.len() < 2 {
            continue;
        }
        let key = trimmed.to_lowercase();
        if !known_values.insert(key) {
            continue;
        }

        let norm = normalize_token_label(&entity.label);
        let next_idx = max_index_by_label.entry(norm.clone()).or_insert(0);
        let replacement = loop {
            *next_idx += 1;
            let candidate = format!("[{}_{}]", norm, *next_idx);
            if used_replacements.insert(candidate.clone()) {
                break candidate;
            }
        };

        new_terms.push(RedactTerm {
            label: entity.label.clone(),
            value: trimmed.to_string(),
            replacement,
        });
    }

    new_terms
}

/// Split `text` into overlapping UTF-8 char-boundary windows capped at `max_windows`.
pub fn gliner_windows(
    text: &str,
    window_size: usize,
    overlap: usize,
    max_windows: usize,
) -> Vec<(usize, &str)> {
    if text.is_empty() || max_windows == 0 || window_size == 0 {
        return Vec::new();
    }
    if text.len() <= window_size {
        return vec![(0, text)];
    }

    let mut boundaries: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
    boundaries.push(text.len());
    let total_chars = boundaries.len() - 1;
    let step_chars = window_size.saturating_sub(overlap).max(1);

    let mut windows = Vec::new();
    let mut start_char = 0usize;
    while start_char < total_chars && windows.len() < max_windows {
        let end_char = (start_char + window_size).min(total_chars);
        let start_byte = boundaries[start_char];
        let end_byte = boundaries[end_char];
        windows.push((start_byte, &text[start_byte..end_byte]));
        if end_char >= total_chars {
            break;
        }
        start_char += step_chars;
    }
    windows
}

/// Keep non-overlapping entities sorted by start offset, preferring longer spans.
pub fn drop_overlapping_entities(mut entities: Vec<DetectedEntity>) -> Vec<DetectedEntity> {
    entities.sort_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then_with(|| (b.end.saturating_sub(b.start)).cmp(&(a.end.saturating_sub(a.start))))
    });
    let mut kept = Vec::with_capacity(entities.len());
    let mut last_end = 0usize;
    for entity in entities {
        if entity.start >= last_end {
            last_end = entity.end;
            kept.push(entity);
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_basic() {
        let terms = vec![RedactTerm {
            label: "name".into(),
            value: "Alice".into(),
            replacement: "[NAME]".into(),
        }];
        let result = redact_text("Hello Alice, welcome back.", &terms);
        assert_eq!(result.text, "Hello [NAME], welcome back.");
        assert_eq!(result.mappings.get("[NAME]"), Some(&"Alice".to_string()));
        assert_eq!(result.redaction_count, 1);
    }

    #[test]
    fn short_values_match_whole_words_only() {
        let terms = vec![RedactTerm {
            label: "person name".into(),
            value: "Jan".into(),
            replacement: "[PERSON_NAME_1]".into(),
        }];
        let result = redact_text("jan's plan for January", &terms);
        assert_eq!(result.text, "[PERSON_NAME_1]'s plan for January");
    }

    #[test]
    fn test_case_insensitive() {
        let terms = vec![RedactTerm {
            label: "city".into(),
            value: "Amsterdam".into(),
            replacement: "[CITY]".into(),
        }];
        let result = redact_text("I live in amsterdam and love Amsterdam.", &terms);
        assert_eq!(result.text, "I live in [CITY] and love [CITY].");
        assert_eq!(result.redaction_count, 2);
    }

    #[test]
    fn test_empty_terms() {
        let result = redact_text("No redaction here.", &[]);
        assert_eq!(result.text, "No redaction here.");
        assert!(result.mappings.is_empty());
        assert_eq!(result.redaction_count, 0);
    }

    #[test]
    fn test_skip_short_values() {
        let terms = vec![
            RedactTerm {
                label: "city".into(),
                value: "X".into(),
                replacement: "[CITY]".into(),
            },
            RedactTerm {
                label: "name".into(),
                value: "Bob".into(),
                replacement: "[NAME]".into(),
            },
        ];
        let result = redact_text("Go to X Bob", &terms);
        assert_eq!(result.text, "Go to X [NAME]");
        assert_eq!(result.mappings.len(), 1);
        assert_eq!(result.redaction_count, 1);
    }

    #[test]
    fn test_rehydrate() {
        let terms = vec![RedactTerm {
            label: "email".into(),
            value: "user@example.com".into(),
            replacement: "[EMAIL]".into(),
        }];
        let result = redact_text("Email: user@example.com", &terms);
        let rehydrated = rehydrate_text(&result.text, &result.mappings);
        assert_eq!(rehydrated, "Email: user@example.com");
    }

    #[test]
    fn test_special_chars() {
        let terms = vec![RedactTerm {
            label: "email".into(),
            value: "john.doe+test@mail.nl".into(),
            replacement: "[EMAIL]".into(),
        }];
        let result = redact_text("Send to john.doe+test@mail.nl please.", &terms);
        assert_eq!(result.text, "Send to [EMAIL] please.");
        assert_eq!(
            result.mappings.get("[EMAIL]"),
            Some(&"john.doe+test@mail.nl".to_string())
        );
        assert_eq!(result.redaction_count, 1);
    }

    #[test]
    fn test_multiple_terms_count() {
        let terms = vec![
            RedactTerm {
                label: "name".into(),
                value: "Jan".into(),
                replacement: "[NAME]".into(),
            },
            RedactTerm {
                label: "city".into(),
                value: "Utrecht".into(),
                replacement: "[CITY]".into(),
            },
        ];
        let result = redact_text("Jan lives in Utrecht. Jan loves Utrecht.", &terms);
        assert_eq!(result.text, "[NAME] lives in [CITY]. [NAME] loves [CITY].");
        assert_eq!(result.redaction_count, 4);
        assert_eq!(result.mappings.len(), 2);
    }

    #[test]
    fn test_redact_substring_ordering() {
        let terms = vec![
            RedactTerm {
                label: "Name".into(),
                value: "Jane".into(),
                replacement: "nam2xxxx".into(),
            },
            RedactTerm {
                label: "Name".into(),
                value: "Jan".into(),
                replacement: "nam1xxx".into(),
            },
        ];
        let result = redact_text("Jan and Jane went home.", &terms);
        // "Jane" should be matched first (longer), then "Jan"
        assert!(result.text.contains("nam2xxxx"), "Jane should be replaced: {}", result.text);
        assert!(result.text.contains("nam1xxx"), "Jan should be replaced: {}", result.text);
        assert!(!result.text.contains("Jan"), "Raw Jan should be gone: {}", result.text);
    }

    #[test]
    fn test_redact_messages_covers_entire_conversation_not_just_last() {
        // Regression guard for the privacy leak: previously only the current
        // message was anonymized while conversation history was sent to the
        // cloud in cleartext. redact_messages must scrub EVERY message.
        let terms = vec![
            RedactTerm {
                label: "name".into(),
                value: "Alice".into(),
                replacement: "[NAME_1]".into(),
            },
            RedactTerm {
                label: "email".into(),
                value: "alice@example.com".into(),
                replacement: "[EMAIL_1]".into(),
            },
        ];
        let messages = vec![
            "My name is Alice".to_string(),                  // earlier history turn
            "You can reach me at alice@example.com".to_string(), // earlier history turn
            "What are my options?".to_string(),              // current message (no PII)
        ];

        let result = redact_messages(&messages, &terms);

        // Every message redacted — not just the last one.
        assert_eq!(result.messages[0], "My name is [NAME_1]");
        assert_eq!(result.messages[1], "You can reach me at [EMAIL_1]");
        assert_eq!(result.messages[2], "What are my options?");

        // No raw PII survives in ANY cloud-bound message.
        for m in &result.messages {
            assert!(!m.contains("Alice"), "raw name leaked: {m}");
            assert!(!m.contains("alice@example.com"), "raw email leaked: {m}");
        }

        // Merged mappings cover all turns and round-trip via rehydrate_text.
        assert_eq!(result.mappings.get("[NAME_1]"), Some(&"Alice".to_string()));
        assert_eq!(
            result.mappings.get("[EMAIL_1]"),
            Some(&"alice@example.com".to_string())
        );
        assert_eq!(result.redaction_count, 2);
    }

    #[test]
    fn test_redact_matches_internal_whitespace_variants() {
        // PDF-extracted legal documents routinely produce irregular spacing.
        // The SAME registered value must still be redacted — with the SAME
        // token — whether the text has one space or several between words,
        // otherwise the cloud model sees two different people.
        let terms = vec![RedactTerm {
            label: "Name".into(),
            value: "Mario Rossi".into(),
            replacement: "nam_1______".into(),
        }];
        let result = redact_text("Cliente: Mario  Rossi; ancora Mario Rossi.", &terms);
        assert!(
            !result.text.contains("Mario"),
            "raw name (incl. double-spaced) leaked: {}",
            result.text
        );
        assert_eq!(
            result.text.matches("nam_1______").count(),
            2,
            "both spacing variants must map to the same token: {}",
            result.text
        );
        assert_eq!(result.redaction_count, 2);
    }

    #[test]
    fn test_redact_matches_across_line_break() {
        // A name split across a line break (very common in extracted PDFs)
        // must still match the registered single-space value.
        let terms = vec![RedactTerm {
            label: "Name".into(),
            value: "Mario Rossi".into(),
            replacement: "nam_1______".into(),
        }];
        let result = redact_text("Egregio\nMario\nRossi,", &terms);
        assert!(!result.text.contains("Rossi"), "raw name leaked: {}", result.text);
        assert_eq!(result.redaction_count, 1);
    }

    #[test]
    fn test_longest_match_precedence_no_false_shorter_mapping() {
        let terms = vec![
            RedactTerm {
                label: "Name".into(),
                value: "John".into(),
                replacement: "[NAME_SHORT]".into(),
            },
            RedactTerm {
                label: "Name".into(),
                value: "John Smith".into(),
                replacement: "[NAME_FULL]".into(),
            },
        ];
        let result = redact_text("Dear John Smith, welcome.", &terms);
        assert_eq!(result.text, "Dear [NAME_FULL], welcome.");
        assert_eq!(result.redaction_count, 1);
        assert_eq!(result.mappings.get("[NAME_FULL]"), Some(&"John Smith".to_string()));
        assert!(!result.mappings.contains_key("[NAME_SHORT]"));
    }

    #[test]
    fn test_cached_redactor_consistency_across_repeated_calls() {
        let terms = vec![
            RedactTerm {
                label: "Name".into(),
                value: "Elena Bianchi".into(),
                replacement: "[NAME_1]".into(),
            },
            RedactTerm {
                label: "City".into(),
                value: "Milano".into(),
                replacement: "[CITY_1]".into(),
            },
        ];
        let msgs = vec![
            "Elena Bianchi lives in Milano.".to_string(),
            "No PII in this turn.".to_string(),
            "Back to Elena  Bianchi.".to_string(),
        ];
        let r1 = redact_messages(&msgs, &terms);
        let r2 = redact_messages(&msgs, &terms);
        assert_eq!(r1.messages, r2.messages);
        assert_eq!(r1.mappings, r2.mappings);
        assert_eq!(r1.redaction_count, 3);
        assert_eq!(r2.redaction_count, 3);
    }

    #[test]
    fn test_assign_new_terms_for_entities_no_collisions() {
        let existing = vec![RedactTerm {
            label: "person".into(),
            value: "Alice".into(),
            replacement: "[PERSON_1]".into(),
        }];
        let entities = vec![
            DetectedEntity {
                text: "Alice".into(),
                label: "person".into(),
                confidence: 0.9,
                start: 0,
                end: 5,
            },
            DetectedEntity {
                text: "Bob".into(),
                label: "person".into(),
                confidence: 0.85,
                start: 10,
                end: 13,
            },
            DetectedEntity {
                text: "bob".into(), // duplicate value differing only in case
                label: "person".into(),
                confidence: 0.8,
                start: 20,
                end: 23,
            },
            DetectedEntity {
                text: "Amsterdam".into(),
                label: "city".into(),
                confidence: 0.88,
                start: 30,
                end: 39,
            },
        ];

        let added = assign_new_terms_for_entities(&existing, &entities);
        assert_eq!(added.len(), 2);
        assert_eq!(added[0].value, "Bob");
        assert_eq!(added[0].replacement, "[PERSON_2]");
        assert_eq!(added[1].value, "Amsterdam");
        assert_eq!(added[1].replacement, "[CITY_1]");
    }

    #[test]
    fn test_gliner_windows_multibyte_utf8_safe() {
        let sample = "€ café 😀 ".repeat(15);
        let windows = gliner_windows(&sample, 20, 5, 48);
        assert!(windows.len() > 1);
        for (offset, chunk) in windows {
            assert!(sample.is_char_boundary(offset));
            assert!(!chunk.is_empty());
        }
    }

    #[test]
    fn test_drop_overlapping_entities_prefers_longer() {
        let entities = vec![
            DetectedEntity {
                text: "John".into(),
                label: "person".into(),
                confidence: 0.8,
                start: 5,
                end: 9,
            },
            DetectedEntity {
                text: "John Smith".into(),
                label: "person".into(),
                confidence: 0.95,
                start: 5,
                end: 15,
            },
            DetectedEntity {
                text: "Utrecht".into(),
                label: "city".into(),
                confidence: 0.9,
                start: 20,
                end: 27,
            },
        ];

        let kept = drop_overlapping_entities(entities);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].text, "John Smith");
        assert_eq!(kept[1].text, "Utrecht");
    }
}