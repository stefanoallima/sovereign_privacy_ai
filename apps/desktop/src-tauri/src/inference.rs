use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum InferenceError {
    #[error("Model not found: {0}")]
    ModelNotFound(String),
    #[error("Model loading failed: {0}")]
    ModelLoadFailed(String),
    #[error("Inference failed: {0}")]
    InferenceFailed(String),
    #[error("Download failed: {0}")]
    DownloadFailed(String),
    #[error("Checksum mismatch")]
    ChecksumMismatch,
}

impl serde::Serialize for InferenceError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// Model status reported to frontend
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelStatus {
    pub is_downloaded: bool,
    pub is_loaded: bool,
    pub download_progress: u8,
    pub model_name: String,
    pub model_size_bytes: u64,
    /// Number of model layers offloaded to GPU (0 = CPU-only)
    pub gpu_layers: u32,
    /// Whether GPU acceleration is enabled by the user
    pub gpu_enabled: bool,
    /// Last generation speed in tokens/second (0.0 if no generation yet)
    pub last_gen_speed_tps: f32,
}

/// Streaming event emitted to frontend via Tauri Channel during local generation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum StreamEvent {
    Token {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        full_text: String,
        tokens_generated: usize,
        speed_tps: f32,
        cancelled: bool,
    },
    Error {
        message: String,
    },
}

/// Result metadata returned from a streaming generation run.
#[derive(Debug, Clone)]
pub struct StreamResult {
    pub full_text: String,
    pub tokens_generated: usize,
    pub speed_tps: f32,
    pub cancelled: bool,
}

/// Unified trait for local inference backends (llama.cpp or Ollama)
#[async_trait]
pub trait LocalInference: Send + Sync {
    /// Check if the backend is ready to serve requests
    async fn is_available(&self) -> bool;

    /// Generate text from a prompt using optional model name
    async fn generate(&self, prompt: &str, model: &str) -> Result<String, InferenceError>;

    /// Stream generated text chunks through `on_token` with cooperative cancellation.
    /// Default implementation delegates to `generate` so non-streaming backends (e.g. Ollama)
    /// compile and behave gracefully without changes.
    async fn generate_stream(
        &self,
        prompt: &str,
        model: &str,
        cancel: Arc<AtomicBool>,
        mut on_token: Box<dyn FnMut(String) + Send>,
    ) -> Result<StreamResult, InferenceError> {
        if cancel.load(Ordering::Relaxed) {
            return Ok(StreamResult {
                full_text: String::new(),
                tokens_generated: 0,
                speed_tps: 0.0,
                cancelled: true,
            });
        }
        let full_text = self.generate(prompt, model).await?;
        if !full_text.is_empty() {
            on_token(full_text.clone());
        }
        Ok(StreamResult {
            full_text,
            tokens_generated: 0,
            speed_tps: 0.0,
            cancelled: false,
        })
    }

    /// Request cooperative cancellation of the currently active generation, if any.
    fn cancel_generation(&self) {}

    /// Generate JSON-constrained output from a prompt
    async fn generate_json(&self, prompt: &str) -> Result<String, InferenceError>;

    /// Generate JSON-constrained output with a hard cap on generation tokens.
    /// Used for structured extraction where the output is bounded (e.g. PII tables).
    /// Default implementation ignores the cap and delegates to `generate_json`.
    async fn generate_json_short(&self, prompt: &str, _max_tokens: usize) -> Result<String, InferenceError> {
        self.generate_json(prompt).await
    }

    /// Generate JSON that matches a JSON schema. The embedded engine cannot break the
    /// schema; other backends only see the prompt, so callers must still parse carefully.
    async fn generate_json_schema(
        &self,
        prompt: &str,
        _schema: &str,
        max_tokens: usize,
    ) -> Result<String, InferenceError> {
        self.generate_json_short(prompt, max_tokens).await
    }

    /// Ensure a model is downloaded and ready
    async fn ensure_model(&self, model_name: &str) -> Result<(), InferenceError>;

    /// Get the default model name for this backend
    fn default_model(&self) -> &str;

    /// Get current model status (download progress, loaded state, etc.)
    async fn get_model_status(&self) -> ModelStatus;

    /// Pre-load the model into memory without running inference.
    /// Called eagerly on startup so the first user message doesn't incur the load delay.
    /// Default implementation is a no-op (safe for Ollama backend).
    async fn preload(&self) -> Result<(), InferenceError> {
        Ok(())
    }
}
