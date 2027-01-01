use directories::ProjectDirs;
use gliner::model::pipeline::span::SpanMode;
use gliner::model::input::text::TextInput;
use gliner::model::params::Parameters;
use gliner::model::GLiNER;
use log::info;
use orp::params::RuntimeParameters;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

const ENTITY_CACHE_CAP: usize = 256;

// ---------------------------------------------------------------------------
// Model Registry
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlinerModelInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub languages: String,
    pub size_bytes: u64,
    pub repo: String,
    /// Files to download from HuggingFace (relative to repo root)
    pub files: Vec<GlinerModelFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlinerModelFile {
    pub remote_path: String,
    pub local_name: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlinerModelInfoWithStatus {
    #[serde(flatten)]
    pub info: GlinerModelInfo,
    pub is_downloaded: bool,
    pub local_path: Option<String>,
    pub source_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedEntity {
    pub text: String,
    pub label: String,
    pub confidence: f32,
    pub start: usize,
    pub end: usize,
}

/// Static registry of available GLiNER models.
pub fn available_models() -> Vec<GlinerModelInfo> {
    vec![
        GlinerModelInfo {
            id: "gliner-small".into(),
            name: "GLiNER Small v2.1".into(),
            description: "English - Fast - DeBERTa backbone".into(),
            languages: "English".into(),
            size_bytes: 611_000_000,
            repo: "onnx-community/gliner_small-v2.1".into(),
            files: vec![
                GlinerModelFile {
                    remote_path: "onnx/model.onnx".into(),
                    local_name: "model.onnx".into(),
                    size_bytes: 611_000_000,
                },
                GlinerModelFile {
                    remote_path: "tokenizer.json".into(),
                    local_name: "tokenizer.json".into(),
                    size_bytes: 2_000_000,
                },
                GlinerModelFile {
                    remote_path: "gliner_config.json".into(),
                    local_name: "gliner_config.json".into(),
                    size_bytes: 1_000,
                },
            ],
        },
        GlinerModelInfo {
            id: "gliner-multi".into(),
            name: "GLiNER Multi v2.1".into(),
            description: "20+ languages - Balanced - DeBERTa backbone".into(),
            languages: "20+ languages".into(),
            size_bytes: 1_160_000_000,
            repo: "onnx-community/gliner_multi-v2.1".into(),
            files: vec![
                GlinerModelFile {
                    remote_path: "onnx/model.onnx".into(),
                    local_name: "model.onnx".into(),
                    size_bytes: 1_160_000_000,
                },
                GlinerModelFile {
                    remote_path: "tokenizer.json".into(),
                    local_name: "tokenizer.json".into(),
                    size_bytes: 2_000_000,
                },
                GlinerModelFile {
                    remote_path: "gliner_config.json".into(),
                    local_name: "gliner_config.json".into(),
                    size_bytes: 1_000,
                },
            ],
        },
        GlinerModelInfo {
            id: "gliner-large".into(),
            name: "GLiNER Large v2.1".into(),
            description: "English - Best accuracy - DeBERTa backbone".into(),
            languages: "English".into(),
            size_bytes: 1_780_000_000,
            repo: "onnx-community/gliner_large-v2.1".into(),
            files: vec![
                GlinerModelFile {
                    remote_path: "onnx/model.onnx".into(),
                    local_name: "model.onnx".into(),
                    size_bytes: 1_780_000_000,
                },
                GlinerModelFile {
                    remote_path: "tokenizer.json".into(),
                    local_name: "tokenizer.json".into(),
                    size_bytes: 2_000_000,
                },
                GlinerModelFile {
                    remote_path: "gliner_config.json".into(),
                    local_name: "gliner_config.json".into(),
                    size_bytes: 1_000,
                },
            ],
        },
        GlinerModelInfo {
            id: "gliner-large-q8".into(),
            name: "GLiNER Large v2.1 (int8)".into(),
            description: "English - Quantized - 50% smaller".into(),
            languages: "English".into(),
            size_bytes: 653_000_000,
            repo: "onnx-community/gliner_large-v2.1".into(),
            files: vec![
                GlinerModelFile {
                    remote_path: "onnx/model_quantized.onnx".into(),
                    local_name: "model.onnx".into(),
                    size_bytes: 653_000_000,
                },
                GlinerModelFile {
                    remote_path: "tokenizer.json".into(),
                    local_name: "tokenizer.json".into(),
                    size_bytes: 2_000_000,
                },
                GlinerModelFile {
                    remote_path: "gliner_config.json".into(),
                    local_name: "gliner_config.json".into(),
                    size_bytes: 1_000,
                },
            ],
        },
    ]
}

/// PII labels used for zero-shot NER detection.
const PII_LABELS: &[&str] = &[
    "person name",
    "phone number",
    "email address",
    "physical address",
    "bank account",
    "social security number",
    "date of birth",
    "passport number",
    "credit card number",
    "tax identification number",
    "income amount",
    "salary",
    "medical condition",
];

/// GLiNER silently ignores everything past 512 words, so longer text has to be
/// fed to it in pieces. 300 leaves headroom for words that split into subwords.
const MODEL_WINDOW_WORDS: usize = 300;
const MODEL_OVERLAP_WORDS: usize = 30;

/// Split `text` into overlapping windows of at most `max_words` model words,
/// returned with their byte offset. Uses the model's own definition of a word.
fn word_windows(text: &str, max_words: usize, overlap: usize) -> Vec<(usize, &str)> {
    static WORD: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let word = WORD.get_or_init(|| regex::Regex::new(r"\w+(?:[-_]\w+)*|\S").expect("static pattern"));
    let words: Vec<(usize, usize)> = word.find_iter(text).map(|m| (m.start(), m.end())).collect();
    let mut out = Vec::new();
    let mut first = 0;
    while first < words.len() {
        let last = (first + max_words).min(words.len());
        out.push((words[first].0, &text[words[first].0..words[last - 1].1]));
        if last == words.len() {
            break;
        }
        first = last - overlap;
    }
    out
}

/// JavaScript indexes strings in UTF-16 units; positions here are UTF-8 bytes.
pub fn to_utf16_positions(text: &str, mut entities: Vec<DetectedEntity>) -> Vec<DetectedEntity> {
    let units = |byte: usize| text.get(..byte).map_or(byte, |s| s.encode_utf16().count());
    for e in &mut entities {
        (e.start, e.end) = (units(e.start), units(e.end));
    }
    entities
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct GlinerBackend {
    models_dir: PathBuf,
    download_progress: Arc<AtomicU8>,
    loaded_model: Arc<Mutex<Option<LoadedGliner>>>,
    loaded_model_id: Arc<Mutex<Option<String>>>,
    /// In-memory-only LRU cache for non-incognito GLiNER spans.
    entity_cache: Arc<std::sync::Mutex<Vec<([u8; 32], Vec<DetectedEntity>)>>>,
}

struct LoadedGliner {
    model: GLiNER<SpanMode>,
}

// GLiNER + ort are internally thread-safe behind their own synchronization.
unsafe impl Send for LoadedGliner {}
unsafe impl Sync for LoadedGliner {}

impl GlinerBackend {
    pub fn new() -> Result<Self, String> {
        let project_dirs = ProjectDirs::from("com", "private-assistant", "PrivateAssistant")
            .ok_or("Could not find project directories")?;

        let models_dir = project_dirs.data_dir().join("gliner-models");
        std::fs::create_dir_all(&models_dir)
            .map_err(|e| format!("Failed to create gliner-models directory: {}", e))?;

        info!("GlinerBackend initialized, models_dir={}", models_dir.display());

        Ok(GlinerBackend {
            models_dir,
            download_progress: Arc::new(AtomicU8::new(0)),
            loaded_model: Arc::new(Mutex::new(None)),
            loaded_model_id: Arc::new(Mutex::new(None)),
            entity_cache: Arc::new(std::sync::Mutex::new(Vec::with_capacity(ENTITY_CACHE_CAP))),
        })
    }

    pub fn models_dir(&self) -> &PathBuf {
        &self.models_dir
    }

    fn model_dir(&self, model_id: &str) -> PathBuf {
        self.models_dir.join(model_id)
    }

    fn is_model_downloaded(&self, model_id: &str) -> bool {
        let dir = self.model_dir(model_id);
        let onnx = dir.join("model.onnx");
        let tokenizer = dir.join("tokenizer.json");
        onnx.exists()
            && tokenizer.exists()
            && onnx.metadata().map(|m| m.len() > 1_000).unwrap_or(false)
    }

    /// List all available models with their download status.
    pub fn list_models(&self) -> Vec<GlinerModelInfoWithStatus> {
        available_models()
            .into_iter()
            .map(|info| {
                let downloaded = self.is_model_downloaded(&info.id);
                let local_path = if downloaded {
                    Some(self.model_dir(&info.id).to_string_lossy().to_string())
                } else {
                    None
                };
                let source_url = format!("https://huggingface.co/{}", info.repo);
                GlinerModelInfoWithStatus {
                    info,
                    is_downloaded: downloaded,
                    local_path,
                    source_url,
                }
            })
            .collect()
    }

    /// Download a GLiNER model from HuggingFace.
    pub async fn download_model(&self, model_id: &str) -> Result<(), String> {
        let registry = available_models();
        let model_info = registry
            .iter()
            .find(|m| m.id == model_id)
            .ok_or_else(|| format!("Unknown model: {}", model_id))?
            .clone();

        let model_dir = self.model_dir(model_id);
        std::fs::create_dir_all(&model_dir)
            .map_err(|e| format!("Failed to create model directory: {}", e))?;

        self.download_progress.store(0, Ordering::Relaxed);

        let progress = self.download_progress.clone();
        let mut completed_bytes: u64 = 0;

        for (i, file) in model_info.files.iter().enumerate() {
            let url = format!(
                "https://huggingface.co/{}/resolve/main/{}",
                model_info.repo, file.remote_path
            );
            let dest = model_dir.join(&file.local_name);
            let file_size = file.size_bytes;
            let remaining_estimated_bytes: u64 = model_info.files[i + 1..]
                .iter()
                .map(|f| f.size_bytes)
                .sum();
            let progress = progress.clone();

            info!("Downloading {} from {}", file.local_name, url);

            let url_clone = url.clone();
            let dest_clone = dest.clone();

            let result = tokio::task::spawn_blocking(move || -> Result<u64, String> {
                let client = reqwest::blocking::Client::builder()
                    .timeout(std::time::Duration::from_secs(7200))
                    .build()
                    .map_err(|e| format!("HTTP client error: {}", e))?;

                let response = client
                    .get(&url_clone)
                    .send()
                    .map_err(|e| format!("Download request failed: {}", e))?;

                if !response.status().is_success() {
                    return Err(format!("HTTP {} from {}", response.status(), url_clone));
                }

                let total = response.content_length().unwrap_or(file_size);
                let mut downloaded: u64 = 0;

                let temp_path = dest_clone.with_extension("downloading");
                let mut out = std::fs::File::create(&temp_path)
                    .map_err(|e| format!("Failed to create temp file: {}", e))?;

                let mut reader = std::io::BufReader::new(response);
                let mut buf = [0u8; 65536];

                loop {
                    use std::io::Read;
                    let n = reader
                        .read(&mut buf)
                        .map_err(|e| format!("Read error: {}", e))?;
                    if n == 0 {
                        break;
                    }
                    use std::io::Write;
                    out.write_all(&buf[..n])
                        .map_err(|e| format!("Write error: {}", e))?;
                    downloaded += n as u64;

                    let overall_total = (completed_bytes
                        + total.max(downloaded)
                        + remaining_estimated_bytes)
                        .max(1);
                    let overall_pct = (((completed_bytes + downloaded) as f64
                        / overall_total as f64)
                        * 99.0)
                        .clamp(0.0, 99.0) as u8;
                    progress.store(overall_pct, Ordering::Relaxed);
                }

                std::fs::rename(&temp_path, &dest_clone)
                    .map_err(|e| format!("Failed to rename temp file: {}", e))?;

                Ok(downloaded)
            })
            .await
            .map_err(|e| format!("Task join error: {}", e));

            match result {
                Ok(Ok(file_bytes)) => {
                    completed_bytes += file_bytes;
                }
                Ok(Err(e)) => {
                    self.download_progress.store(0, Ordering::Relaxed);
                    return Err(e);
                }
                Err(e) => {
                    self.download_progress.store(0, Ordering::Relaxed);
                    return Err(e);
                }
            }
        }

        self.download_progress.store(100, Ordering::Relaxed);
        info!("GLiNER model {} download complete", model_id);
        Ok(())
    }

    /// Get current download progress (0-100).
    pub fn get_download_progress(&self) -> u8 {
        self.download_progress.load(Ordering::Relaxed)
    }

    /// Clear all cached entity detections (e.g., on profile switch or model change).
    pub fn clear_cache(&self) {
        if let Ok(mut cache) = self.entity_cache.lock() {
            cache.clear();
        }
    }

    /// Delete a downloaded model.
    pub fn delete_model(&self, model_id: &str) -> Result<(), String> {
        self.clear_cache();
        // Unload if this model is currently loaded
        {
            let rt = tokio::runtime::Handle::current();
            let mut id_guard = rt.block_on(self.loaded_model_id.lock());
            if id_guard.as_deref() == Some(model_id) {
                let mut model_guard = rt.block_on(self.loaded_model.lock());
                *model_guard = None;
                *id_guard = None;
                info!("Unloaded GLiNER model {} before deletion", model_id);
            }
        }

        let dir = self.model_dir(model_id);
        if dir.exists() {
            std::fs::remove_dir_all(&dir)
                .map_err(|e| format!("Failed to delete model directory: {}", e))?;
            info!("Deleted GLiNER model: {}", model_id);
        }
        Ok(())
    }

    /// Load a model into memory for inference.
    async fn load_model(&self, model_id: &str) -> Result<(), String> {
        // Check if already loaded
        {
            let id_guard = self.loaded_model_id.lock().await;
            if id_guard.as_deref() == Some(model_id) {
                return Ok(());
            }
        }

        if !self.is_model_downloaded(model_id) {
            return Err(format!("Model {} is not downloaded", model_id));
        }

        let model_dir = self.model_dir(model_id);
        let tokenizer_path = model_dir.join("tokenizer.json");
        let onnx_path = model_dir.join("model.onnx");

        let model_id_owned = model_id.to_string();
        let loaded_model = self.loaded_model.clone();
        let loaded_model_id = self.loaded_model_id.clone();
        self.clear_cache();

        info!("Loading GLiNER model {} from {}", model_id, model_dir.display());

        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let tokenizer_str = tokenizer_path.to_string_lossy().to_string();
            let onnx_str = onnx_path.to_string_lossy().to_string();
            let ort_threads = std::thread::available_parallelism()
                .map(|n| (n.get() / 2).clamp(2, 8))
                .unwrap_or(4);

            let model = GLiNER::<SpanMode>::new(
                Parameters::default(),
                RuntimeParameters::default().with_threads(ort_threads),
                &tokenizer_str,
                &onnx_str,
            )
            .map_err(|e| format!("Failed to load GLiNER model: {}", e))?;

            let rt = tokio::runtime::Handle::current();
            let mut guard = rt.block_on(loaded_model.lock());
            *guard = Some(LoadedGliner { model });

            let mut id_guard = rt.block_on(loaded_model_id.lock());
            *id_guard = Some(model_id_owned.clone());

            info!("GLiNER model {} loaded successfully", model_id_owned);
            Ok(())
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))?
    }

    /// Find the first downloaded model (prefer small for speed).
    fn first_downloaded_model_id(&self) -> Option<String> {
        let preference = ["gliner-small", "gliner-large-q8", "gliner-multi", "gliner-large"];
        for id in preference {
            if self.is_model_downloaded(id) {
                return Some(id.to_string());
            }
        }
        None
    }

    fn compute_cache_key(
        model_id: &str,
        threshold: f32,
        enabled_labels: Option<&[String]>,
        text: &str,
    ) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(model_id.as_bytes());
        hasher.update(b"\0");
        hasher.update(threshold.to_bits().to_le_bytes());
        hasher.update(b"\0");
        if let Some(labels) = enabled_labels {
            let mut sorted: Vec<&str> = labels.iter().map(|s| s.as_str()).collect();
            sorted.sort_unstable();
            for l in sorted {
                hasher.update(l.as_bytes());
                hasher.update(b",");
            }
        } else {
            hasher.update(b"*");
        }
        hasher.update(b"\0");
        hasher.update(text.as_bytes());
        hasher.finalize().into()
    }

    fn cache_get(&self, key: &[u8; 32]) -> Option<Vec<DetectedEntity>> {
        let mut guard = self.entity_cache.lock().ok()?;
        let pos = guard.iter().position(|(k, _)| k == key)?;
        let entry = guard.remove(pos);
        let entities = entry.1.clone();
        guard.insert(0, entry);
        Some(entities)
    }

    fn cache_insert(&self, key: [u8; 32], entities: Vec<DetectedEntity>) {
        if let Ok(mut guard) = self.entity_cache.lock() {
            if let Some(pos) = guard.iter().position(|(k, _)| *k == key) {
                guard.remove(pos);
            } else if guard.len() >= ENTITY_CACHE_CAP {
                guard.pop();
            }
            guard.insert(0, (key, entities));
        }
    }

    /// Detect PII entities in text using GLiNER zero-shot NER.
    pub async fn detect_pii(
        &self,
        text: &str,
        confidence_threshold: Option<f32>,
        enabled_labels: Option<Vec<String>>,
        use_cache: bool,
    ) -> Result<Vec<DetectedEntity>, String> {
        let model_id = self
            .first_downloaded_model_id()
            .ok_or("No GLiNER model downloaded. Please download one in Settings.")?;

        let threshold = confidence_threshold.unwrap_or(0.4_f32);
        let cache_key = if use_cache {
            let key = Self::compute_cache_key(
                &model_id,
                threshold,
                enabled_labels.as_deref(),
                text,
            );
            if let Some(cached) = self.cache_get(&key) {
                return Ok(cached);
            }
            Some(key)
        } else {
            None
        };

        self.load_model(&model_id).await?;

        let text_owned = text.to_string();
        let loaded_model = self.loaded_model.clone();

        let entities = tokio::task::spawn_blocking(move || -> Result<Vec<DetectedEntity>, String> {
            let rt = tokio::runtime::Handle::current();
            let guard = rt.block_on(loaded_model.lock());
            let loaded = guard
                .as_ref()
                .ok_or("GLiNER model not loaded")?;

            let mut entities: Vec<DetectedEntity> = Vec::new();
            for (offset, window) in word_windows(&text_owned, MODEL_WINDOW_WORDS, MODEL_OVERLAP_WORDS) {
                let input = TextInput::from_str(&[window], PII_LABELS)
                    .map_err(|e| format!("Failed to create TextInput: {}", e))?;

                let output = loaded
                    .model
                    .inference(input)
                    .map_err(|e| format!("GLiNER inference failed: {}", e))?;

                for span in output.spans.into_iter().flatten() {
                    let confidence = span.probability() as f32;
                    if confidence < threshold {
                        continue;
                    }
                    let label = span.class().to_string();
                    if let Some(ref labels) = enabled_labels {
                        if !labels.is_empty() && !labels.contains(&label) {
                            continue;
                        }
                    }
                    let (start, end) = (offset + span.offsets().0, offset + span.offsets().1);
                    // Neighbouring windows overlap, so both can report the same span.
                    if entities.iter().any(|e| e.start == start && e.end == end) {
                        continue;
                    }
                    entities.push(DetectedEntity {
                        text: span.text().to_string(),
                        label,
                        confidence,
                        start,
                        end,
                    });
                }
            }

            Ok(entities)
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))??;

        if let Some(key) = cache_key {
            self.cache_insert(key, entities.clone());
        }

        Ok(entities)
    }

    /// Get the absolute path to the models directory (for "Open Folder").
    pub fn get_models_directory(&self) -> String {
        self.models_dir.to_string_lossy().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_available_models_registry() {
        let models = available_models();
        assert_eq!(models.len(), 4);
        assert_eq!(models[0].id, "gliner-small");
        assert_eq!(models[1].id, "gliner-multi");
        assert_eq!(models[2].id, "gliner-large");
        assert_eq!(models[3].id, "gliner-large-q8");
    }

    #[test]
    fn word_windows_cover_every_word_and_overlap() {
        let text = (0..1000).map(|i| format!("wé{i}")).collect::<Vec<_>>().join(" ");
        let windows = word_windows(&text, 300, 30);
        for (offset, w) in &windows {
            assert!(w.split(' ').count() <= 300);
            assert_eq!(&text[*offset..*offset + w.len()], *w);
        }
        for i in 0..1000 {
            let needle = format!("wé{i}");
            assert!(windows.iter().any(|(_, w)| w.split(' ').any(|x| x == needle)), "{needle}");
        }
        assert_eq!(word_windows("short text", 300, 30), vec![(0, "short text")]);
        assert!(word_windows("  ", 300, 30).is_empty());
    }

    #[test]
    fn utf16_positions_match_javascript_indexing() {
        let text = "è 😀 Ana";
        let start = text.find("Ana").unwrap();
        let e = DetectedEntity { text: "Ana".into(), label: "person name".into(), confidence: 1.0, start, end: start + 3 };
        let out = to_utf16_positions(text, vec![e]);
        assert_eq!((out[0].start, out[0].end), (5, 8));
    }

    #[test]
    fn test_pii_labels() {
        assert!(PII_LABELS.len() >= 10);
        assert!(PII_LABELS.contains(&"person name"));
        assert!(PII_LABELS.contains(&"email address"));
    }

    #[test]
    fn test_backend_creation() {
        let backend = GlinerBackend::new();
        assert!(backend.is_ok());
        let backend = backend.unwrap();
        assert!(backend.models_dir().exists());
    }

    #[test]
    fn test_list_models_returns_all() {
        let backend = GlinerBackend::new().unwrap();
        let models = backend.list_models();
        assert_eq!(models.len(), 4);
        for m in &models {
            assert!(m.source_url.starts_with("https://huggingface.co/"));
        }
    }

    #[test]
    fn test_cache_key_sensitivity_and_label_order_invariance() {
        let k1 = GlinerBackend::compute_cache_key("gliner-small", 0.4, None, "hello");
        let k2 = GlinerBackend::compute_cache_key("gliner-multi", 0.4, None, "hello");
        let k3 = GlinerBackend::compute_cache_key("gliner-small", 0.6, None, "hello");
        let k4 = GlinerBackend::compute_cache_key("gliner-small", 0.4, None, "world");
        let labels_a = vec!["person name".to_string(), "email address".to_string()];
        let labels_b = vec!["email address".to_string(), "person name".to_string()];
        let k5 = GlinerBackend::compute_cache_key("gliner-small", 0.4, Some(&labels_a), "hello");
        let k6 = GlinerBackend::compute_cache_key("gliner-small", 0.4, Some(&labels_b), "hello");

        assert_ne!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, k4);
        assert_ne!(k1, k5);
        assert_eq!(k5, k6);
    }

    #[test]
    fn test_entity_cache_eviction_and_clear() {
        let backend = GlinerBackend::new().unwrap();
        for i in 0..(ENTITY_CACHE_CAP + 20) {
            let key = GlinerBackend::compute_cache_key("gliner-small", 0.4, None, &format!("msg-{i}"));
            backend.cache_insert(key, vec![]);
        }
        {
            let guard = backend.entity_cache.lock().unwrap();
            assert_eq!(guard.len(), ENTITY_CACHE_CAP);
        }
        // Oldest entry ("msg-0") was evicted
        let oldest = GlinerBackend::compute_cache_key("gliner-small", 0.4, None, "msg-0");
        assert!(backend.cache_get(&oldest).is_none());

        // Clear removes everything
        backend.clear_cache();
        let guard = backend.entity_cache.lock().unwrap();
        assert!(guard.is_empty());
    }
}

/// Runs the real ONNX model. Needs a downloaded GLiNER model and ONNX Runtime:
/// `ORT_DYLIB_PATH=<onnxruntime lib> cargo test real_model -- --ignored --nocapture`
#[cfg(test)]
mod real_model_tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a downloaded GLiNER model"]
    async fn real_model_reports_character_positions() {
        let backend = GlinerBackend::new().expect("backend");
        let text = "Yesterday I met Giulia Bianchi, who lives in Rome. Her email is giulia.bianchi@example.com and her colleague is Peter van Dijk.";
        let found = backend.detect_pii(text, None, None, false).await.expect("detect");
        for e in &found {
            println!("{:?} {} {}..{}", e.text, e.label, e.start, e.end);
        }
        assert!(found.len() >= 2, "expected several entities");
        for name in ["Giulia Bianchi", "Peter van Dijk"] {
            assert!(found.iter().any(|e| e.text == name), "missed {name}");
        }
        for e in &found {
            assert_eq!(text.get(e.start..e.end), Some(e.text.as_str()), "wrong position");
        }
    }

    /// The whole desktop path: several people, a long document with a name near
    /// the end, and an email the model itself overlooks.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a downloaded GLiNER model"]
    async fn real_model_redacts_everything_in_a_long_payload() {
        let backend = GlinerBackend::new().expect("backend");
        let filler = "The parties shall act in good faith and comply with the terms of this agreement. ".repeat(68);
        let message = format!(
            "I am Giulia Bianchi and my lawyer is Peter van Dijk. {filler} Signed by Marta Kowalska, marta.k@example.com."
        );
        let history = "Earlier I told you that Marta Kowalska owes me money.".to_string();
        let t = std::time::Instant::now();
        let out = crate::redaction_commands::build_redacted_payload(
            vec![history, message], vec![], vec![0, 1], None, None, false, Some(backend),
        )
        .await
        .expect("payload");
        println!("{} chars in {:?}: {:?}", out.messages[1].len(), t.elapsed(), out.mappings);
        assert!(out.gliner_ran);
        for name in ["Giulia Bianchi", "Peter van Dijk", "Marta Kowalska", "marta.k@example.com"] {
            assert!(out.messages.iter().all(|m| !m.contains(name)), "leaked {name}");
        }
    }
}
