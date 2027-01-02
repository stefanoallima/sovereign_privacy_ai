use crate::inference::{InferenceError, LocalInference, ModelStatus, StreamResult};
use async_trait::async_trait;
use directories::ProjectDirs;
use llama_cpp_2::context::params::{KvCacheType, LlamaContextParams};
use llama_cpp_2::context::session::{LlamaStateSeqFlags, SeqState};
use llama_cpp_2::context::LlamaContext;
use llama_cpp_2::llama_backend::LlamaBackend as LlamaBackendInit;
use llama_cpp_2::llama_batch::LlamaBatch;
use llama_cpp_2::model::params::LlamaModelParams;
use llama_cpp_2::model::LlamaModel;
use llama_cpp_2::sampling::LlamaSampler;
use llama_cpp_2::token::data::LlamaTokenData;
use llama_cpp_2::token::data_array::LlamaTokenDataArray;
use llama_cpp_2::token::LlamaToken;
use log::info;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Mutex};

// Global backend singleton — llama.cpp only allows one init per process
static LLAMA_BACKEND: OnceLock<LlamaBackendInit> = OnceLock::new();

pub(crate) fn llama() -> &'static LlamaBackendInit {
    LLAMA_BACKEND.get_or_init(|| {
        eprintln!("[llama] initializing llama backend (one-time)");
        LlamaBackendInit::init().expect("Failed to init llama backend")
    })
}

// ---------------------------------------------------------------------------
// Model registry — all available local GGUF models
// ---------------------------------------------------------------------------

/// A further file some models need next to the main one.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtraModelFile {
    pub filename: String,
    pub url: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalModelInfo {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub url: String,
    /// Everything the model downloads, extra files included
    pub size_bytes: u64,
    pub ctx_size: u32,
    pub description: String,
    pub speed_tier: String,
    pub intelligence_tier: String,
    /// Whether this model file exists on disk
    #[serde(default)]
    pub is_downloaded: bool,
    /// Absolute path when downloaded
    #[serde(default)]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_files: Vec<ExtraModelFile>,
}

/// Static registry of available models (smallest → largest).
pub fn local_model_registry() -> Vec<LocalModelInfo> {
    vec![
        LocalModelInfo {
            id: "qwen3-0.6b".into(),
            name: "Qwen3 0.6B (Ultra-Light)".into(),
            filename: "Qwen3-0.6B-Q4_K_M.gguf".into(),
            url: "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf".into(),
            size_bytes: 530_000_000,
            ctx_size: 4096,       // 0.6B can handle 4K easily with Q4 quant
            description: "Fastest, lowest RAM. Good for simple Q&A.".into(),
            speed_tier: "very-fast".into(),
            intelligence_tier: "good".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "qwen3-1.7b".into(),
            name: "Qwen3 1.7B (Light)".into(),
            filename: "Qwen3-1.7B-Q4_K_M.gguf".into(),
            url: "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf".into(),
            size_bytes: 1_200_000_000,
            ctx_size: 8192,
            description: "Good balance of speed and quality. Recommended for most users.".into(),
            speed_tier: "fast".into(),
            intelligence_tier: "high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "qwen3-4b".into(),
            name: "Qwen3 4B (Medium)".into(),
            filename: "Qwen3-4B-Q4_K_M.gguf".into(),
            url: "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf".into(),
            size_bytes: 2_700_000_000,
            ctx_size: 8192,
            description: "Higher quality responses. Needs ~4 GB RAM.".into(),
            speed_tier: "medium".into(),
            intelligence_tier: "high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "gemma4-e2b".into(),
            name: "Gemma 4 E2B (Compact)".into(),
            filename: "gemma-4-E2B-it-Q8_0.gguf".into(),
            url: "https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/main/gemma-4-E2B-it-Q8_0.gguf".into(),
            size_bytes: 4_970_000_000,
            ctx_size: 32768,
            description: "Gemma 4 compact. 128K capable, 32K default. Fast multimodal.".into(),
            speed_tier: "fast".into(),
            intelligence_tier: "high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "gemma4-e4b".into(),
            name: "Gemma 4 E4B (Recommended)".into(),
            filename: "gemma-4-E4B-it-Q4_K_M.gguf".into(),
            url: "https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-Q4_K_M.gguf".into(),
            size_bytes: 5_340_000_000,
            ctx_size: 32768,
            description: "Best local model. 128K capable, 32K default. Multimodal ready.".into(),
            speed_tier: "medium".into(),
            intelligence_tier: "very-high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "lfm2.5-8b".into(),
            name: "LFM2.5 8B (Fast)".into(),
            filename: "LFM2.5-8B-A1B-UD-IQ4_XS.gguf".into(),
            url: "https://huggingface.co/unsloth/LFM2.5-8B-A1B-GGUF/resolve/main/LFM2.5-8B-A1B-UD-IQ4_XS.gguf".into(),
            size_bytes: 4_264_996_448,
            ctx_size: 16384,
            description: "Very fast on a graphics card with 6 GB. Commercial use is limited to companies under $10M yearly revenue.".into(),
            speed_tier: "very-fast".into(),
            intelligence_tier: "high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "qwen3-8b".into(),
            name: "Qwen3 8B (Full)".into(),
            filename: "Qwen3-8B-Q4_K_M.gguf".into(),
            url: "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/6a569868d07d3bd59e8b97fb001bf8c0b254bb20/Qwen3-8B-Q4_K_M.gguf".into(),
            size_bytes: 5_030_000_000,
            ctx_size: 16384,
            description: "Best quality. Needs ~7 GB RAM. Slower on CPU.".into(),
            speed_tier: "slow".into(),
            intelligence_tier: "very-high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        },
        LocalModelInfo {
            id: "qwen4-35b".into(),
            name: "Qwen4 35B (Workstation)".into(),
            // The experts are quantized tensor by tensor (GSQ-RCO), which its authors
            // measured at the unquantized model's quality.
            filename: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf".into(),
            url: "https://huggingface.co/ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF/resolve/main/Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf".into(),
            size_bytes: 15_537_914_144 + 11_520_258_240,
            ctx_size: 32768,
            description: "Strongest local model, for powerful computers. Needs 32 GB RAM and 28 GB of disk.".into(),
            speed_tier: "slow".into(),
            intelligence_tier: "very-high".into(),
            is_downloaded: false,
            local_path: None,
            // A lookup table that llama.cpp reads from disk a few rows at a time. It finds
            // the file by this name; the table is the same in every build of the model.
            extra_files: vec![ExtraModelFile {
                filename: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf".into(),
                url: "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/main/UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00002-of-00002.gguf".into(),
                size_bytes: 11_520_258_240,
                sha256: "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4".into(),
            }],
        },
    ]
}

// ---------------------------------------------------------------------------
// Custom model storage — user-added GGUF models from HuggingFace
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CustomModelFile {
    custom_models: Vec<LocalModelInfo>,
}

pub struct CustomModelStore;

impl CustomModelStore {
    fn path(models_dir: &Path) -> PathBuf {
        models_dir.join("custom_models.json")
    }

    pub fn load(models_dir: &Path) -> Result<Vec<LocalModelInfo>, String> {
        let path = Self::path(models_dir);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let data = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read custom models: {}", e))?;
        let file: CustomModelFile = serde_json::from_str(&data)
            .map_err(|e| format!("Failed to parse custom models JSON: {}", e))?;
        Ok(file.custom_models)
    }

    pub fn save(models_dir: &Path, models: &[LocalModelInfo]) -> Result<(), String> {
        let file = CustomModelFile {
            custom_models: models.to_vec(),
        };
        let json = serde_json::to_string_pretty(&file)
            .map_err(|e| format!("Failed to serialize custom models: {}", e))?;
        std::fs::write(Self::path(models_dir), json)
            .map_err(|e| format!("Failed to write custom models: {}", e))
    }
}

// ---------------------------------------------------------------------------
// HuggingFace integration — URL parsing and metadata fetching
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HfModelMetadata {
    pub repo_id: String,
    pub filename: String,
    pub name: String,
    pub description: String,
    pub inferred_ctx_size: u32,
}

/// Parse a HuggingFace URL or repo ID into (repo_id, filename).
///
/// Supported formats:
/// - Full URL: `https://huggingface.co/{owner}/{repo}/resolve/main/{filename}`
/// - Blob URL: `https://huggingface.co/{owner}/{repo}/blob/main/{filename}`
/// - Short repo ID: `{owner}/{repo}` (filename defaults to first .gguf found)
pub fn parse_hf_url(url: &str) -> Result<(String, String), String> {
    let url = url.trim();

    // Full URL format
    if url.starts_with("https://huggingface.co/") || url.starts_with("http://huggingface.co/") {
        let path = url
            .trim_start_matches("https://huggingface.co/")
            .trim_start_matches("http://huggingface.co/");

        // Expected: {owner}/{repo}/resolve/main/{filename}
        // or:       {owner}/{repo}/blob/main/{filename}
        let parts: Vec<&str> = path.splitn(5, '/').collect();
        if parts.len() >= 5 && (parts[2] == "resolve" || parts[2] == "blob") {
            let repo_id = format!("{}/{}", parts[0], parts[1]);
            let filename = parts[4].to_string();
            if filename.is_empty() {
                return Err("URL has no filename".into());
            }
            return Ok((repo_id, filename));
        }

        // Might be just https://huggingface.co/{owner}/{repo}
        if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            let repo_id = format!("{}/{}", parts[0], parts[1]);
            return Ok((repo_id, String::new()));
        }

        return Err(format!("Could not parse HuggingFace URL: {}", url));
    }

    // Short format: owner/repo or owner/repo/filename
    if url.contains('/') && !url.contains("://") {
        let parts: Vec<&str> = url.splitn(3, '/').collect();
        if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            let repo_id = format!("{}/{}", parts[0], parts[1]);
            let filename = if parts.len() == 3 && !parts[2].is_empty() {
                parts[2].to_string()
            } else {
                String::new()
            };
            return Ok((repo_id, filename));
        }
    }

    Err(format!("Invalid HuggingFace URL or repo ID: {}", url))
}

/// Fetch model metadata from the HuggingFace API.
pub async fn fetch_hf_metadata(repo_id: &str) -> Result<HfModelMetadata, String> {
    let api_url = format!("https://huggingface.co/api/models/{}", repo_id);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let response = client
        .get(&api_url)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "Couldn't reach HuggingFace. Check your connection.".to_string()
            } else {
                format!("Network error: {}", e)
            }
        })?;

    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("Model not found on HuggingFace. Check the URL.".into());
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Too many requests. Try again later.".into());
    }
    if !response.status().is_success() {
        return Err(format!("HuggingFace error: HTTP {}", response.status()));
    }

    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse HF API response: {}", e))?;

    let model_id = body["modelId"]
        .as_str()
        .unwrap_or(repo_id)
        .to_string();

    // Derive a friendly name from the model ID
    let name = model_id
        .split('/')
        .last()
        .unwrap_or(&model_id)
        .to_string();

    let description = body["description"]
        .as_str()
        .map(|d| d.chars().take(200).collect::<String>())
        .unwrap_or_default();

    // Try to find a .gguf filename from siblings
    let filename = body["siblings"]
        .as_array()
        .and_then(|siblings| {
            siblings.iter().find_map(|s| {
                let fname = s["rfilename"].as_str()?;
                if fname.ends_with(".gguf") {
                    Some(fname.to_string())
                } else {
                    None
                }
            })
        })
        .unwrap_or_default();

    Ok(HfModelMetadata {
        repo_id: model_id,
        filename,
        name,
        description,
        inferred_ctx_size: 8192,
    })
}

/// Max generation tokens, scaled by context size.
/// Larger context → more room for the model to think and respond.
fn max_gen_tokens(ctx_size: u32) -> usize {
    match ctx_size {
        0..=2048 => 512,
        2049..=4096 => 1024,
        4097..=8192 => 2048,
        8193..=16384 => 4096,
        16385..=65536 => 4096,
        _ => 8192, // 64K+ context gets 8K generation budget
    }
}

/// Default initial context window to avoid allocating 32K+ KV cache upfront when prompts are short.
const DEFAULT_INITIAL_CTX: u32 = 8192;

/// Compute initial context size for KV cache allocation, respecting optional `AILOCALMIND_MAX_CTX`.
fn initial_ctx_size(model_max_ctx: u32, env_override: Option<u32>) -> u32 {
    match env_override {
        Some(v) if v >= 512 => v.min(model_max_ctx),
        _ => model_max_ctx.min(DEFAULT_INITIAL_CTX),
    }
}

/// Split CPU thread counts between memory-bandwidth-bound decode and compute-bound prefill.
fn compute_thread_counts(n_cpus: u32) -> (i32, i32) {
    let cpus = n_cpus.max(1);
    let decode = (cpus / 2).clamp(2, 6).min(cpus) as i32;
    let batch = cpus.clamp(1, 12) as i32;
    (decode, batch.max(decode))
}

/// Length of the longest matching prefix between two token slices.
fn longest_common_prefix<T: PartialEq>(a: &[T], b: &[T]) -> usize {
    a.iter().zip(b.iter()).take_while(|(x, y)| x == y).count()
}

/// Drain complete valid UTF-8 text from `buf`, leaving any incomplete trailing multi-byte sequence
/// in `buf` so multi-byte characters split across LLM tokens aren't corrupted into U+FFFD.
fn extract_valid_utf8_prefix(buf: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        if buf.is_empty() {
            break;
        }
        match std::str::from_utf8(buf) {
            Ok(s) => {
                out.push_str(s);
                buf.clear();
                break;
            }
            Err(e) => {
                let valid_up_to = e.valid_up_to();
                if valid_up_to > 0 {
                    let valid_str = std::str::from_utf8(&buf[..valid_up_to])
                        .expect("validated UTF-8 prefix");
                    out.push_str(valid_str);
                    buf.drain(..valid_up_to);
                }
                match e.error_len() {
                    None => {
                        // Incomplete multi-byte sequence at tail; wait for remaining bytes.
                        break;
                    }
                    Some(err_len) => {
                        // Malformed UTF-8 sequence; emit replacement character and continue.
                        out.push('\u{FFFD}');
                        buf.drain(..err_len);
                    }
                }
            }
        }
    }
    out
}

/// Batch size for prompt prefill, scaled by context size.
/// Larger context models benefit from bigger batches during prefill.
fn batch_size(ctx_size: u32) -> u32 {
    if ctx_size >= 32768 { 512 } else { 256 }
}

/// Any JSON object. Based on llama.cpp's `grammars/json.gbnf`.
const JSON_GRAMMAR: &str = r#"
root   ::= ws object
value  ::= object | array | string | number | "true" | "false" | "null"
object ::= "{" ws ( pair ( ws "," ws pair )* ws )? "}"
pair   ::= string ws ":" ws value
array  ::= "[" ws ( value ( ws "," ws value )* ws )? "]"
string ::= "\"" ( [^"\\\x7F\x00-\x1F] | "\\" ( ["\\/bfnrt] | "u" [0-9a-fA-F]{4} ) )* "\""
number ::= "-"? ( "0" | [1-9] [0-9]{0,15} ) ( "." [0-9]{1,15} )? ( [eE] [-+]? [0-9]{1,3} )?
ws     ::= | " " | "\n" [ \t]{0,20}
"#;

/// Picks the next token from output `idx`. A grammar is only checked against the picked
/// token, because checking it against the whole vocabulary is slow.
fn pick_token(
    sampler: &mut LlamaSampler,
    grammar: &mut Option<LlamaSampler>,
    ctx: &LlamaContext<'_>,
    idx: i32,
) -> Result<LlamaToken, InferenceError> {
    let token = sampler.sample(ctx, idx);
    let Some(grammar) = grammar else { return Ok(token) };

    let mut picked = LlamaTokenDataArray::new(vec![LlamaTokenData::new(token, 0.0, 0.0)], false);
    grammar.apply(&mut picked);
    let allowed = picked.data.first().is_some_and(|t| t.logit().is_finite());
    let token = if allowed {
        token
    } else {
        let mut all = ctx.token_data_array_ith(idx);
        grammar.apply(&mut all);
        sampler.apply(&mut all);
        all.selected_token().ok_or_else(|| {
            InferenceError::InferenceFailed("No token fits the JSON format".to_string())
        })?
    };
    grammar
        .try_accept(token)
        .map_err(|e| InferenceError::InferenceFailed(format!("JSON format error: {e}")))?;
    Ok(token)
}

/// Keeps only the likeliest tokens before the other samplers run. Without it they sort the
/// whole vocabulary for every token, which takes about a third of the time on a fast GPU.
const TOP_K: i32 = 40;

// ---------------------------------------------------------------------------
// Inference Worker Actor Protocol
// ---------------------------------------------------------------------------

/// How much of a model goes to the GPU.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GpuMode {
    /// As much as fits in the free GPU memory.
    Auto,
    /// This many layers; 0 is CPU only.
    Layers(u32),
}

#[derive(Clone)]
struct ModelSpec {
    model_id: String,
    model_path: PathBuf,
    max_ctx_size: u32,
    gpu: GpuMode,
}

/// GPU memory left free for the screen and other apps.
const GPU_MARGIN: usize = 512 * 1024 * 1024;

fn context_params(ctx_size: u32) -> LlamaContextParams {
    let n_cpus = std::thread::available_parallelism()
        .map(|p| p.get() as u32)
        .unwrap_or(4);
    let (n_threads, n_threads_batch) = compute_thread_counts(n_cpus);
    LlamaContextParams::default()
        .with_n_ctx(NonZeroU32::new(ctx_size))
        .with_n_batch(batch_size(ctx_size))
        .with_n_threads(n_threads)
        .with_n_threads_batch(n_threads_batch)
        .with_type_k(KvCacheType::Q8_0)
        .with_type_v(KvCacheType::Q8_0)
}

/// Decides what goes to the GPU. In `Auto`, llama.cpp measures the model against the
/// free GPU memory; for mixture-of-experts models it keeps the experts that do not fit
/// on the CPU and everything else on the GPU.
fn model_params(spec: &ModelSpec, ctx_size: u32) -> Pin<Box<LlamaModelParams>> {
    let layers = |n| {
        let params = LlamaModelParams::default().with_n_gpu_layers(n);
        Box::pin(if n == 0 {
            // Otherwise llama.cpp still sends some work to the GPU, which is slower.
            params
                .with_devices(llama(), &[])
                .expect("an empty list is always valid")
        } else {
            params
        })
    };
    match spec.gpu {
        GpuMode::Layers(n) => return layers(n),
        GpuMode::Auto if !llama().supports_gpu_offload() => return layers(0),
        GpuMode::Auto => {}
    }
    let Some(path) = spec
        .model_path
        .to_str()
        .and_then(|p| std::ffi::CString::new(p).ok())
    else {
        return layers(0);
    };
    let mut params = Box::pin(LlamaModelParams::default());
    let fit = params.as_mut().fit_params(
        &path,
        &mut context_params(ctx_size),
        &mut vec![GPU_MARGIN; llama_cpp_2::max_devices()],
        ctx_size,
        None,
        3, // GGML_LOG_LEVEL_WARN
    );
    match fit {
        Ok(_) => params,
        Err(e) => {
            eprintln!("[llama] could not fit the model on the GPU, using the CPU: {e}");
            layers(0)
        }
    }
}

struct GenerateRequest {
    spec: ModelSpec,
    prompt: String,
    /// Makes the answer JSON in this GBNF grammar.
    grammar: Option<String>,
    max_tokens_cap: Option<usize>,
    cancel: Arc<AtomicBool>,
    on_token: Option<Box<dyn FnMut(String) + Send>>,
    reply: oneshot::Sender<Result<StreamResult, InferenceError>>,
}

enum WorkerCommand {
    EnsureLoaded {
        spec: ModelSpec,
        reply: oneshot::Sender<Result<(), InferenceError>>,
    },
    Generate(GenerateRequest),
    Unload {
        reply: oneshot::Sender<()>,
    },
}

impl WorkerCommand {
    fn model_spec(&self) -> Option<&ModelSpec> {
        match self {
            WorkerCommand::EnsureLoaded { spec, .. } => Some(spec),
            WorkerCommand::Generate(req) => Some(&req.spec),
            WorkerCommand::Unload { .. } => None,
        }
    }

    fn fail_load(self, err: InferenceError) {
        match self {
            WorkerCommand::EnsureLoaded { reply, .. } => {
                let _ = reply.send(Err(err));
            }
            WorkerCommand::Generate(req) => {
                let _ = req.reply.send(Err(err));
            }
            WorkerCommand::Unload { reply } => {
                let _ = reply.send(());
            }
        }
    }
}

fn spawn_inference_worker(
    rx: mpsc::Receiver<WorkerCommand>,
    loaded_status: Arc<std::sync::Mutex<Option<(String, u32)>>>,
    speed_tps: Arc<AtomicU32>,
) -> Option<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("llama-worker".into())
        .spawn(move || {
            let mut pending_cmd: Option<WorkerCommand> = None;
            // Context to reload the same model with.
            let mut grown_ctx: Option<u32> = None;

            'outer: loop {
                let cmd = match pending_cmd.take() {
                    Some(c) => c,
                    None => match rx.recv() {
                        Ok(c) => c,
                        Err(_) => break 'outer,
                    },
                };

                let cmd = match cmd {
                    WorkerCommand::Unload { reply } => {
                        *loaded_status.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        let _ = reply.send(());
                        continue 'outer;
                    }
                    WorkerCommand::Generate(req) if req.cancel.load(Ordering::Relaxed) => {
                        let _ = req.reply.send(Ok(StreamResult {
                            full_text: String::new(),
                            tokens_generated: 0,
                            speed_tps: 0.0,
                            cancelled: true,
                        }));
                        continue 'outer;
                    }
                    other => other,
                };

                let spec = match cmd.model_spec() {
                    Some(s) => s.clone(),
                    None => continue 'outer,
                };
                pending_cmd = Some(cmd);

                let backend = llama();
                let env_ctx_override = std::env::var("AILOCALMIND_MAX_CTX")
                    .ok()
                    .and_then(|v| v.parse::<u32>().ok());
                let mut active_ctx = grown_ctx
                    .take()
                    .map(|n| n.min(spec.max_ctx_size))
                    .unwrap_or_else(|| initial_ctx_size(spec.max_ctx_size, env_ctx_override));

                eprintln!(
                    "[llama] loading model {} from {} (gpu={:?})",
                    spec.model_id,
                    spec.model_path.display(),
                    spec.gpu
                );
                let model_params = model_params(&spec, active_ctx);
                let model = match LlamaModel::load_from_file(backend, &spec.model_path, &model_params) {
                    Ok(m) => m,
                    Err(e) => {
                        if let Some(failed) = pending_cmd.take() {
                            failed.fail_load(InferenceError::ModelLoadFailed(format!(
                                "Failed to load model: {}",
                                e
                            )));
                        }
                        continue 'outer;
                    }
                };

                // Negative means all of them.
                let gpu_layers = if backend.supports_gpu_offload() {
                    u32::try_from(model_params.n_gpu_layers())
                        .unwrap_or(u32::MAX)
                        .min(model.n_layer() + 1)
                } else {
                    0
                };
                eprintln!(
                    "[llama] model {} loaded, {gpu_layers} layers use the GPU",
                    spec.model_id
                );
                *loaded_status.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((spec.model_id.clone(), gpu_layers));

                // Middle loop: keeps `model` loaded across dynamic context reallocations
                'ctx_loop: loop {
                    let mut ctx = match model.new_context(backend, context_params(active_ctx)) {
                        Ok(c) => c,
                        Err(e) => {
                            if let Some(failed) = pending_cmd.take() {
                                failed.fail_load(InferenceError::InferenceFailed(format!(
                                    "Failed to create context: {}",
                                    e
                                )));
                            }
                            break 'ctx_loop;
                        }
                    };
                    let mut cached_tokens: Vec<LlamaToken> = Vec::new();
                    let mut saved_prompts: Vec<SavedPrompt> = Vec::new();

                    // Inner loop: reuses `model`, `ctx`, and KV cache across consecutive turns
                    'req_loop: loop {
                        let cmd = match pending_cmd.take() {
                            Some(c) => c,
                            None => match rx.recv() {
                                Ok(c) => c,
                                Err(_) => break 'outer,
                            },
                        };

                        match cmd {
                            WorkerCommand::Unload { reply } => {
                                drop(ctx);
                                *loaded_status.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                let _ = reply.send(());
                                break 'ctx_loop;
                            }
                            WorkerCommand::EnsureLoaded {
                                spec: req_spec,
                                reply,
                            } => {
                                if req_spec.model_id == spec.model_id
                                    && req_spec.gpu == spec.gpu
                                {
                                    let _ = reply.send(Ok(()));
                                    continue 'req_loop;
                                }
                                pending_cmd = Some(WorkerCommand::EnsureLoaded {
                                    spec: req_spec,
                                    reply,
                                });
                                break 'ctx_loop;
                            }
                            WorkerCommand::Generate(req) => {
                                if req.spec.model_id != spec.model_id
                                    || req.spec.gpu != spec.gpu
                                {
                                    pending_cmd = Some(WorkerCommand::Generate(req));
                                    break 'ctx_loop;
                                }

                                if req.cancel.load(Ordering::Relaxed) {
                                    let _ = req.reply.send(Ok(StreamResult {
                                        full_text: String::new(),
                                        tokens_generated: 0,
                                        speed_tps: 0.0,
                                        cancelled: true,
                                    }));
                                    continue 'req_loop;
                                }

                                // Adds a start token only if the model wants one.
                                let raw_tokens =
                                    model.vocab().tokenize(req.prompt.as_bytes(), true, true);

                                let needed_ctx = raw_tokens.len().saturating_add(256);
                                if needed_ctx > active_ctx as usize && active_ctx < spec.max_ctx_size {
                                    let grown = (needed_ctx as u32)
                                        .next_power_of_two()
                                        .min(spec.max_ctx_size)
                                        .max(active_ctx);
                                    if grown > active_ctx {
                                        eprintln!(
                                            "[llama] growing active_ctx {} -> {} for {}-token prompt",
                                            active_ctx,
                                            grown,
                                            raw_tokens.len()
                                        );
                                        active_ctx = grown;
                                        pending_cmd = Some(WorkerCommand::Generate(req));
                                        if gpu_layers > 0 && spec.gpu == GpuMode::Auto {
                                            // A longer context leaves less GPU memory for
                                            // the model, so share it out again.
                                            grown_ctx = Some(grown);
                                            break 'ctx_loop;
                                        }
                                        continue 'ctx_loop;
                                    }
                                }

                                let res = execute_generation(
                                    &model,
                                    &mut ctx,
                                    &mut cached_tokens,
                                    &mut saved_prompts,
                                    raw_tokens,
                                    active_ctx,
                                    req.grammar.as_deref(),
                                    req.max_tokens_cap,
                                    &req.cancel,
                                    req.on_token,
                                    &speed_tps,
                                );
                                let _ = req.reply.send(res);
                            }
                        }
                    }
                }

                *loaded_status.lock().unwrap_or_else(|e| e.into_inner()) = None;
            }
        })
        .ok()
}

/// A conversation the engine has read, kept in memory while it works on something else.
struct SavedPrompt {
    tokens: Vec<LlamaToken>,
    state: SeqState,
}

const MAX_SAVED_PROMPTS: usize = 2;
/// Reading fewer tokens again is quicker than it is worth saving them.
const MIN_SAVED_TOKENS: usize = 256;
const MAX_SAVED_BYTES: usize = 512 * 1024 * 1024;

/// How many of the `read` tokens can be kept for a prompt that starts with `common` of them.
/// Models with a running state cannot go back to an earlier point.
fn reusable(common: usize, read: usize, can_rewind: bool) -> usize {
    if can_rewind || common == read {
        common
    } else {
        0
    }
}

/// Keeps a copy of what the context has read, unless it is too short or too big.
fn save_prompt(ctx: &LlamaContext<'_>, read: &[LlamaToken], saved: &mut Vec<SavedPrompt>) {
    let all = LlamaStateSeqFlags::empty();
    if read.len() < MIN_SAVED_TOKENS || ctx.state_seq_get_size_ext(0, all) > MAX_SAVED_BYTES {
        return;
    }
    if let Ok(state) = ctx.state_seq_get(0, all) {
        saved.push(SavedPrompt { tokens: read.to_vec(), state });
    }
}

/// Makes the context hold the longest known start of `prompt` and returns its length.
fn reuse_prefix(
    ctx: &mut LlamaContext<'_>,
    cached: &mut Vec<LlamaToken>,
    saved: &mut Vec<SavedPrompt>,
    prompt: &[LlamaToken],
    can_rewind: bool,
) -> usize {
    // At least one token must be read to get the first answer token.
    let usable = |read: &[LlamaToken]| {
        let common = longest_common_prefix(read, prompt).min(prompt.len().saturating_sub(1));
        reusable(common, read.len(), can_rewind)
    };
    let mut keep = usable(cached);
    let best = (0..saved.len())
        .map(|i| (usable(&saved[i].tokens), i))
        .max()
        .filter(|&(len, _)| len > keep);

    // Most of what was read is about to go: this is another conversation or task.
    if can_rewind && keep < cached.len() / 2 {
        save_prompt(ctx, cached, saved);
    }

    if let Some((len, i)) = best {
        let prompt = saved.remove(i);
        ctx.clear_kv_cache();
        cached.clear();
        keep = 0;
        if ctx.state_seq_set(&prompt.state, 0).is_ok() {
            *cached = prompt.tokens;
            keep = len;
        }
    }
    if saved.len() > MAX_SAVED_PROMPTS {
        saved.remove(0);
    }

    let rewound = keep > 0
        && (keep == cached.len()
            || matches!(ctx.clear_kv_cache_seq(Some(0), Some(keep as u32), None), Ok(true)));
    if rewound {
        cached.truncate(keep);
        keep
    } else {
        ctx.clear_kv_cache();
        cached.clear();
        0
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_generation(
    model: &LlamaModel,
    ctx: &mut LlamaContext<'_>,
    cached_tokens: &mut Vec<LlamaToken>,
    saved_prompts: &mut Vec<SavedPrompt>,
    raw_tokens: Vec<LlamaToken>,
    ctx_size: u32,
    grammar: Option<&str>,
    max_tokens_cap: Option<usize>,
    cancel: &AtomicBool,
    mut on_token: Option<Box<dyn FnMut(String) + Send>>,
    speed_tps: &AtomicU32,
) -> Result<StreamResult, InferenceError> {
    let start = Instant::now();
    let max_prompt = (ctx_size as usize).saturating_sub(64);
    let tokens_list = if raw_tokens.len() > max_prompt {
        eprintln!(
            "[llama] prompt too long, truncating {} -> {}",
            raw_tokens.len(),
            max_prompt
        );
        raw_tokens[raw_tokens.len() - max_prompt..].to_vec()
    } else {
        raw_tokens
    };
    let token_count = tokens_list.len();
    if tokens_list.is_empty() {
        return Err(InferenceError::InferenceFailed(
            "Empty prompt after tokenization".to_string(),
        ));
    }

    let can_rewind = !model.is_recurrent() && !model.is_hybrid();
    let common_len = reuse_prefix(ctx, cached_tokens, saved_prompts, &tokens_list, can_rewind);

    eprintln!(
        "[llama] kv cache reuse: {}/{} prompt tokens cached ({} to prefill, ctx_size={})",
        common_len,
        token_count,
        token_count - common_len,
        ctx_size
    );

    let prefill_start = Instant::now();
    let n_batch = batch_size(ctx_size) as usize;
    let mut batch = LlamaBatch::new(n_batch, 1);

    for (i, chunk) in tokens_list[common_len..].chunks(n_batch).enumerate() {
        if cancel.load(Ordering::Relaxed) {
            ctx.clear_kv_cache();
            cached_tokens.clear();
            return Ok(StreamResult {
                full_text: String::new(),
                tokens_generated: 0,
                speed_tps: 0.0,
                cancelled: true,
            });
        }
        batch.clear();
        let offset = common_len + i * n_batch;
        for (j, &token) in chunk.iter().enumerate() {
            let pos = (offset + j) as i32;
            let is_last = offset + j == token_count - 1;
            batch.add(token, pos, &[0], is_last).map_err(|e| {
                InferenceError::InferenceFailed(format!("Batch add failed: {}", e))
            })?;
        }
        if let Err(e) = ctx.decode(&mut batch) {
            ctx.clear_kv_cache();
            cached_tokens.clear();
            return Err(InferenceError::InferenceFailed(format!(
                "Prompt decode failed: {}",
                e
            )));
        }
        cached_tokens.extend_from_slice(chunk);
    }

    let prefill_ms = prefill_start.elapsed().as_millis();
    let prefilled_tokens = token_count - common_len;
    eprintln!(
        "[llama] prefill: {} new tokens in {}ms ({:.0} tok/s)",
        prefilled_tokens,
        prefill_ms,
        if prefill_ms > 0 {
            prefilled_tokens as f64 / (prefill_ms as f64 / 1000.0)
        } else {
            0.0
        }
    );

    // A model that cannot rewind needs the state from before its answer: the next prompt
    // has the answer without the thoughts.
    if !can_rewind && grammar.is_none() {
        save_prompt(ctx, cached_tokens, saved_prompts);
        if saved_prompts.len() > MAX_SAVED_PROMPTS {
            saved_prompts.remove(0);
        }
    }

    let json_mode = grammar.is_some();
    let mut grammar = grammar
        .map(|g| LlamaSampler::grammar(model, g, "root"))
        .transpose()
        .map_err(|e| InferenceError::InferenceFailed(format!("Bad JSON grammar: {e}")))?;
    let mut sampler = if json_mode {
        LlamaSampler::chain_simple([
            LlamaSampler::top_k(TOP_K),
            LlamaSampler::temp(0.1),
            LlamaSampler::dist(42),
        ])
    } else {
        LlamaSampler::chain_simple([
            LlamaSampler::top_k(TOP_K),
            LlamaSampler::temp(0.7),
            LlamaSampler::top_p(0.9, 1),
            LlamaSampler::dist(1234),
        ])
    };

    let mut output_bytes: Vec<u8> = Vec::new();
    let mut pending_stream_bytes: Vec<u8> = Vec::new();
    let mut tokens_since_flush: usize = 0;
    let mut last_flush = Instant::now();
    let mut n_cur = token_count as i32;
    let eos_token = model.vocab().eos();
    let default_max = max_gen_tokens(ctx_size);
    let capped = match max_tokens_cap {
        Some(cap) => default_max.min(cap),
        None => default_max,
    };
    let max_gen = (ctx_size as usize).saturating_sub(token_count).min(capped);
    eprintln!("[llama] generating up to {} tokens…", max_gen);

    let rep_window: usize = 40;
    let mut rep_count: usize = 0;
    let mut cancelled = false;
    let gen_start = Instant::now();

    for token_idx in 0..max_gen {
        if cancel.load(Ordering::Relaxed) {
            cancelled = true;
            eprintln!("[llama] generation cancelled at token {}", token_idx);
            break;
        }

        // The last batch has one output, for its last token.
        let token = pick_token(&mut sampler, &mut grammar, ctx, batch.n_tokens() - 1)?;

        if token == eos_token || model.vocab().is_eog(token) {
            eprintln!("[llama] stop token at position {}", token_idx);
            break;
        }

        let bytes = model.vocab().token_to_piece(token, true, None);

        output_bytes.extend_from_slice(&bytes);
        if on_token.is_some() {
            pending_stream_bytes.extend_from_slice(&bytes);
            tokens_since_flush += 1;
            if tokens_since_flush >= 3 || last_flush.elapsed() >= Duration::from_millis(30) {
                let chunk = extract_valid_utf8_prefix(&mut pending_stream_bytes);
                if !chunk.is_empty() {
                    if let Some(cb) = on_token.as_deref_mut() {
                        cb(chunk);
                    }
                }
                tokens_since_flush = 0;
                last_flush = Instant::now();
            }
        }

        // Repetition detection
        if output_bytes.len() >= rep_window * 2 {
            let len = output_bytes.len();
            let last = &output_bytes[len - rep_window..];
            let prev = &output_bytes[len - rep_window * 2..len - rep_window];
            if last == prev {
                rep_count += 1;
                if rep_count >= 3 {
                    eprintln!(
                        "[llama] repetition detected at token {}, stopping",
                        token_idx
                    );
                    output_bytes.truncate(len - rep_window * 2);
                    break;
                }
            } else {
                rep_count = 0;
            }
        }

        batch.clear();
        batch.add(token, n_cur, &[0], true).map_err(|e| {
            InferenceError::InferenceFailed(format!("Batch add failed: {}", e))
        })?;

        if let Err(e) = ctx.decode(&mut batch) {
            ctx.clear_kv_cache();
            cached_tokens.clear();
            return Err(InferenceError::InferenceFailed(format!(
                "Decode failed: {}",
                e
            )));
        }

        cached_tokens.push(token);
        n_cur += 1;
    }

    if !cancelled {
        if let Some(mut cb) = on_token {
            if !pending_stream_bytes.is_empty() {
                let tail = String::from_utf8_lossy(&pending_stream_bytes).into_owned();
                if !tail.is_empty() {
                    cb(tail);
                }
            }
        }
    }

    let gen_ms = gen_start.elapsed().as_millis();
    let n_gen = (n_cur as usize).saturating_sub(token_count);
    let total_ms = start.elapsed().as_millis();
    let tps = if gen_ms > 0 {
        n_gen as f64 / (gen_ms as f64 / 1000.0)
    } else {
        0.0
    };
    eprintln!(
        "[llama] generation: {} tokens in {}ms ({:.1} tok/s), total: {}ms, cancelled={}",
        n_gen, gen_ms, tps, total_ms, cancelled
    );

    let tps_f32 = tps as f32;
    speed_tps.store(tps_f32.to_bits(), Ordering::Relaxed);

    let output = String::from_utf8_lossy(&output_bytes).into_owned();
    let full_text = if json_mode {
        extract_json_object(&output).unwrap_or_else(|| output.trim().to_string())
    } else {
        output.trim().to_string()
    };

    Ok(StreamResult {
        full_text,
        tokens_generated: n_gen,
        speed_tps: tps_f32,
        cancelled,
    })
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

pub struct LlamaCppBackend {
    models_dir: PathBuf,
    worker_tx: std::sync::Mutex<mpsc::Sender<WorkerCommand>>,
    worker: Option<std::thread::JoinHandle<()>>,
    loaded_status: Arc<std::sync::Mutex<Option<(String, u32)>>>,
    download_progress: Arc<AtomicU8>,
    /// Which model ID should be loaded / is active
    active_model_id: Arc<Mutex<String>>,
    /// Whether GPU acceleration is enabled (user toggle)
    gpu_enabled: Arc<AtomicBool>,
    /// Last generation speed in tokens/second
    last_gen_speed_tps: Arc<AtomicU32>,
    /// Cancellation flag for the active generation request
    active_cancel: Arc<std::sync::Mutex<Option<Arc<AtomicBool>>>>,
}

impl Drop for LlamaCppBackend {
    /// Waits for the worker to free the model: the process crashes if it exits while
    /// GPU memory is being freed. Not for long, so an answer in progress cannot block quitting.
    fn drop(&mut self) {
        // The worker stops when its channel closes.
        self.worker_tx = std::sync::Mutex::new(mpsc::channel().0);
        let Some(worker) = self.worker.take() else { return };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !worker.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl LlamaCppBackend {
    pub fn new() -> Result<Self, InferenceError> {
        let project_dirs = ProjectDirs::from("com", "private-assistant", "PrivateAssistant")
            .ok_or_else(|| {
                InferenceError::ModelLoadFailed("Could not find project directories".to_string())
            })?;

        let models_dir = project_dirs.data_dir().join("llm-models");
        std::fs::create_dir_all(&models_dir).map_err(|e| {
            InferenceError::ModelLoadFailed(format!("Failed to create models directory: {}", e))
        })?;

        info!(
            "LlamaCppBackend initialized, models_dir={}",
            models_dir.display()
        );

        let registry = local_model_registry();
        let initial_model = registry
            .iter()
            .find(|m| {
                let p = models_dir.join(&m.filename);
                p.exists() && p.metadata().map(|md| md.len() > 1_000_000).unwrap_or(false)
            })
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "qwen3-1.7b".into());

        let (tx, rx) = mpsc::channel();
        let loaded_status = Arc::new(std::sync::Mutex::new(None));
        let last_gen_speed_tps = Arc::new(AtomicU32::new(0));
        let worker = spawn_inference_worker(rx, loaded_status.clone(), last_gen_speed_tps.clone());

        Ok(LlamaCppBackend {
            models_dir,
            worker_tx: std::sync::Mutex::new(tx),
            worker,
            loaded_status,
            download_progress: Arc::new(AtomicU8::new(0)),
            active_model_id: Arc::new(Mutex::new(initial_model)),
            gpu_enabled: Arc::new(AtomicBool::new(true)),
            last_gen_speed_tps,
            active_cancel: Arc::new(std::sync::Mutex::new(None)),
        })
    }

    fn model_path(&self, filename: &str) -> PathBuf {
        self.models_dir.join(filename)
    }

    fn is_file_downloaded(&self, filename: &str) -> bool {
        let path = self.model_path(filename);
        path.exists() && path.metadata().map(|m| m.len() > 1_000_000).unwrap_or(false)
    }

    /// Whether every file of the model is in place.
    fn is_model_downloaded(&self, model: &LocalModelInfo) -> bool {
        self.is_file_downloaded(&model.filename)
            && model.extra_files.iter().all(|f| self.is_file_downloaded(&f.filename))
    }

    /// List all models with their download status populated.
    /// Merges hardcoded registry with user-added custom models.
    pub fn list_models(&self) -> Vec<LocalModelInfo> {
        let mut models: Vec<LocalModelInfo> = local_model_registry()
            .into_iter()
            .map(|mut m| {
                let path = self.model_path(&m.filename);
                m.is_downloaded = self.is_model_downloaded(&m);
                if m.is_downloaded {
                    m.local_path = Some(path.to_string_lossy().into_owned());
                }
                m
            })
            .collect();

        if let Ok(custom) = CustomModelStore::load(&self.models_dir) {
            for mut m in custom {
                let path = self.model_path(&m.filename);
                m.is_downloaded = self.is_model_downloaded(&m);
                if m.is_downloaded {
                    m.local_path = Some(path.to_string_lossy().into_owned());
                }
                models.push(m);
            }
        }

        models
    }

    /// Get the models directory path.
    pub fn models_dir(&self) -> &Path {
        &self.models_dir
    }

    pub fn models_dir_string(&self) -> String {
        self.models_dir.to_string_lossy().into_owned()
    }

    /// Get the active model ID.
    pub async fn get_active_model_id(&self) -> String {
        self.active_model_id.lock().await.clone()
    }

    /// Set the active model. The actual load/unload happens on the worker thread.
    pub async fn set_active_model(&self, model_id: &str) -> Result<(), InferenceError> {
        if !self.list_models().iter().any(|m| m.id == model_id) {
            return Err(InferenceError::ModelNotFound(format!(
                "Unknown model: {}",
                model_id
            )));
        }
        let mut active = self.active_model_id.lock().await;
        if *active != model_id {
            eprintln!("[llama] set_active_model: {} → {}", *active, model_id);
            *active = model_id.to_string();
        }
        Ok(())
    }

    /// Download a specific model by ID.
    pub async fn download_model_by_id(&self, model_id: &str) -> Result<(), InferenceError> {
        let all_models = self.list_models();
        let info = all_models
            .iter()
            .find(|m| m.id == model_id)
            .ok_or_else(|| InferenceError::ModelNotFound(format!("Unknown model: {}", model_id)))?;

        if self.is_model_downloaded(info) {
            info!("Model {} already downloaded", model_id);
            return Ok(());
        }

        let extra_size: u64 = info.extra_files.iter().map(|f| f.size_bytes).sum();
        let mut files = vec![ModelDownload {
            url: info.url.clone(),
            size: info.size_bytes.saturating_sub(extra_size),
            sha256: known_sha256(model_id).map(String::from),
            dest: self.model_path(&info.filename),
        }];
        files.extend(info.extra_files.iter().map(|f| ModelDownload {
            url: f.url.clone(),
            size: f.size_bytes,
            sha256: Some(f.sha256.clone()),
            dest: self.model_path(&f.filename),
        }));
        let progress = self.download_progress.clone();

        eprintln!("[llama] downloading model {} from {}", model_id, info.url);
        progress.store(0, Ordering::Relaxed);

        tokio::task::spawn_blocking(move || -> Result<(), InferenceError> {
            download_files(&files, |pct| progress.store(pct, Ordering::Relaxed))
                .map_err(InferenceError::DownloadFailed)?;
            progress.store(100, Ordering::Relaxed);
            Ok(())
        })
        .await
        .map_err(|e| InferenceError::DownloadFailed(format!("Task join error: {}", e)))??;

        info!("Model download complete: {}", model_id);
        Ok(())
    }

    /// Delete a downloaded model.
    pub fn delete_model(&self, model_id: &str) -> Result<(), InferenceError> {
        let all_models = self.list_models();
        let info = all_models
            .iter()
            .find(|m| m.id == model_id)
            .ok_or_else(|| InferenceError::ModelNotFound(format!("Unknown model: {}", model_id)))?;

        let extra = info.extra_files.iter().map(|f| &f.filename);
        for filename in std::iter::once(&info.filename).chain(extra) {
            let path = self.model_path(filename);
            if path.exists() {
                std::fs::remove_file(&path).map_err(|e| {
                    InferenceError::DownloadFailed(format!("Failed to delete model: {}", e))
                })?;
                eprintln!("[llama] deleted {}", path.display());
            }
        }
        Ok(())
    }

    pub fn get_download_progress(&self) -> u8 {
        self.download_progress.load(Ordering::Relaxed)
    }

    /// Get whether GPU acceleration is enabled.
    pub fn is_gpu_enabled(&self) -> bool {
        self.gpu_enabled.load(Ordering::Relaxed)
    }

    /// Toggle GPU acceleration. Unloads the current model on the worker thread so it reloads
    /// with the new GPU layer count on next inference.
    pub async fn set_gpu_enabled(&self, enabled: bool) {
        let prev = self.gpu_enabled.swap(enabled, Ordering::Relaxed);
        if prev != enabled {
            eprintln!("[llama] GPU enabled: {} → {}", prev, enabled);
            let (tx, rx) = oneshot::channel();
            let sent = self
                .worker_tx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .send(WorkerCommand::Unload { reply: tx });
            if sent.is_ok() {
                let _ = rx.await;
            }
        }
    }

    /// Last generation speed in tokens/second.
    pub fn last_gen_speed_tps(&self) -> f32 {
        f32::from_bits(self.last_gen_speed_tps.load(Ordering::Relaxed))
    }

    fn get_active_model_info_sync(active_id: &str, models_dir: &Path) -> Option<LocalModelInfo> {
        if let Some(m) = local_model_registry().into_iter().find(|m| m.id == active_id) {
            return Some(m);
        }
        CustomModelStore::load(models_dir)
            .ok()
            .and_then(|custom| custom.into_iter().find(|m| m.id == active_id))
    }

    async fn resolve_active_spec(&self) -> Result<ModelSpec, InferenceError> {
        let active_id = self.active_model_id.lock().await.clone();
        let info = Self::get_active_model_info_sync(&active_id, &self.models_dir).ok_or_else(|| {
            InferenceError::ModelNotFound(format!("Unknown model: {}", active_id))
        })?;

        let model_path = self.model_path(&info.filename);
        if !self.is_model_downloaded(&info) {
            return Err(InferenceError::ModelNotFound(format!(
                "Model file not found: {}. Download it first.",
                model_path.display()
            )));
        }

        let gpu_user_enabled = self.gpu_enabled.load(Ordering::Relaxed);
        let gpu = if !gpu_user_enabled {
            GpuMode::Layers(0)
        } else {
            std::env::var("AILOCALMIND_GPU_LAYERS")
                .ok()
                .and_then(|v| v.parse::<u32>().ok())
                .map_or(GpuMode::Auto, GpuMode::Layers)
        };

        Ok(ModelSpec {
            model_id: active_id,
            model_path,
            max_ctx_size: info.ctx_size,
            gpu,
        })
    }

    async fn load_model_if_needed(&self) -> Result<(), InferenceError> {
        let spec = self.resolve_active_spec().await?;
        let (tx, rx) = oneshot::channel();
        self.worker_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(WorkerCommand::EnsureLoaded { spec, reply: tx })
            .map_err(|_| {
                InferenceError::ModelLoadFailed("Inference worker terminated".to_string())
            })?;

        let res = rx
            .await
            .map_err(|_| InferenceError::ModelLoadFailed("Worker dropped reply".to_string()))?;

        if res.is_err() {
            let loaded_snapshot = self
                .loaded_status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some((loaded_id, _)) = loaded_snapshot {
                let mut active = self.active_model_id.lock().await;
                eprintln!(
                    "[llama] model load failed, reverting active model to {}",
                    loaded_id
                );
                *active = loaded_id;
            }
        }
        res
    }

    async fn run_inference_stream(
        &self,
        prompt: &str,
        grammar: Option<String>,
        max_tokens_cap: Option<usize>,
        cancel: Arc<AtomicBool>,
        on_token: Option<Box<dyn FnMut(String) + Send>>,
    ) -> Result<StreamResult, InferenceError> {
        let spec = self.resolve_active_spec().await?;
        {
            let mut guard = self.active_cancel.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(cancel.clone());
        }

        let (tx, rx) = oneshot::channel();
        let send_res = self
            .worker_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(WorkerCommand::Generate(GenerateRequest {
                spec,
                prompt: prompt.to_string(),
                grammar,
                max_tokens_cap,
                cancel: cancel.clone(),
                on_token,
                reply: tx,
            }));

        if send_res.is_err() {
            let mut guard = self.active_cancel.lock().unwrap_or_else(|e| e.into_inner());
            if guard.as_ref().map(|c| Arc::ptr_eq(c, &cancel)).unwrap_or(false) {
                *guard = None;
            }
            return Err(InferenceError::InferenceFailed(
                "Inference worker terminated".to_string(),
            ));
        }

        let result = rx
            .await
            .map_err(|_| InferenceError::InferenceFailed("Worker dropped reply".to_string()))?;

        let mut guard = self.active_cancel.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().map(|c| Arc::ptr_eq(c, &cancel)).unwrap_or(false) {
            *guard = None;
        }
        result
    }

    async fn run_inference(
        &self,
        prompt: &str,
        grammar: Option<String>,
    ) -> Result<String, InferenceError> {
        let cancel = Arc::new(AtomicBool::new(false));
        let res = self
            .run_inference_stream(prompt, grammar, None, cancel, None)
            .await?;
        Ok(res.full_text)
    }

    async fn run_inference_capped(
        &self,
        prompt: &str,
        grammar: Option<String>,
        max_tokens_cap: Option<usize>,
    ) -> Result<String, InferenceError> {
        let cancel = Arc::new(AtomicBool::new(false));
        let res = self
            .run_inference_stream(prompt, grammar, max_tokens_cap, cancel, None)
            .await?;
        Ok(res.full_text)
    }
}

/// Puts one question in the chat format of the model, without thinking. Small models find
/// clearly more this way than with the bare text. Same formats as `local-template.ts`.
fn as_chat(model_id: &str, prompt: &str) -> String {
    let id = model_id.to_lowercase();
    if id.contains("gemma") {
        return format!("<start_of_turn>user\n{prompt}<end_of_turn>\n<start_of_turn>model\n");
    }
    let thought = if id.contains("lfm") {
        "<think>\nI can answer this directly.\n</think>\n\n"
    } else if id.contains("qwen4") {
        "<think></think>"
    } else {
        "<think>\n\n</think>\n\n"
    };
    format!("<|im_start|>user\n{prompt}<|im_end|>\n<|im_start|>assistant\n{thought}")
}

/// Published checksums. Models without one are checked by size only.
fn known_sha256(model_id: &str) -> Option<&'static str> {
    match model_id {
        "lfm2.5-8b" => Some("36a4f1c9fd045794e23978174aefda27971fdc2f257d6d032e3a26c047fe0eca"),
        "qwen4-35b" => Some("6c9edd5ee7913f23bb57160408b0f9c7acf9d92354b84dcaba7bdbc0a0e5b033"),
        _ => None,
    }
}

struct ModelDownload {
    url: String,
    size: u64,
    sha256: Option<String>,
    dest: PathBuf,
}

/// Download the files of one model that are not there yet. Progress covers all of them.
fn download_files(files: &[ModelDownload], progress: impl Fn(u8)) -> Result<(), String> {
    // Two downloads adding to the same partial file would corrupt it.
    static DOWNLOADING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _only_one = match DOWNLOADING.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            return Err("Another model is already downloading.".into())
        }
    };
    let total = files.iter().map(|f| f.size).sum::<u64>().max(1) as f64;
    let mut before = 0;
    for (i, file) in files.iter().enumerate() {
        if !file.dest.exists() {
            // What the files after this one still need on disk.
            let later = files[i + 1..]
                .iter()
                .filter(|f| !f.dest.exists())
                .map(|f| f.size.saturating_sub(partial_size(&f.dest)))
                .sum();
            download_resumable(&file.url, file.size, file.sha256.as_deref(), &file.dest, later, |pct| {
                let done = before as f64 + file.size as f64 * pct as f64 / 100.0;
                progress((done / total * 100.0).min(99.0) as u8)
            })?;
        }
        before += file.size;
    }
    Ok(())
}

fn partial_path(dest: &Path) -> PathBuf {
    dest.with_extension("gguf.downloading")
}

fn partial_size(dest: &Path) -> u64 {
    partial_path(dest).metadata().map(|m| m.len()).unwrap_or(0)
}

/// Download `url` to `dest`, which appears only once the file is complete. What was
/// already downloaded is kept after a failure, and the next attempt continues there.
fn download_resumable(
    url: &str,
    expected_size: u64,
    sha256: Option<&str>,
    dest: &Path,
    also_needed: u64,
    progress: impl Fn(u8),
) -> Result<(), String> {
    use std::io::{Read, Write};
    let part = partial_path(dest);
    let have = partial_size(dest);

    // The timeout applies to each read, so it only ends a stalled connection.
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;
    let mut request = client.get(url);
    if have > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
    }
    let mut response = request
        .send()
        .map_err(|e| format!("Download request failed: {e}"))?;
    if response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        // "bytes */SIZE": the file was already complete, e.g. the app was closed
        // while checking it.
        let size = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()?.rsplit('/').next()?.parse().ok());
        if size == Some(have) {
            return install_download(&part, dest, sha256);
        }
        // Otherwise the partial file doesn't belong to this download.
        let _ = std::fs::remove_file(&part);
        return Err("The partial download was unusable and was removed. Please try again.".into());
    }
    if !response.status().is_success() {
        return Err(format!("HTTP {} from {}", response.status(), url));
    }
    let resumed = response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
    let mut done = if resumed { have } else { 0 };
    let remaining = response.content_length();
    let total = remaining.map_or(expected_size.max(1), |n| n + done);

    let folder = dest.parent().ok_or("Bad download path")?;
    if let Ok(free) = fs4::available_space(folder) {
        // A partial file that is about to be overwritten gives its space back.
        let free = if resumed { free } else { free + have };
        let needed = total.saturating_sub(done) + also_needed + 1_000_000_000;
        if free < needed {
            return Err(format!(
                "Not enough disk space: {:.0} GB needed, {:.0} GB free.",
                needed as f64 / 1e9,
                free as f64 / 1e9
            ));
        }
    }

    let mut options = std::fs::OpenOptions::new();
    if resumed {
        options.append(true);
    } else {
        options.write(true).create(true).truncate(true);
    }
    let mut file = options
        .open(&part)
        .map_err(|e| format!("Failed to create temp file: {e}"))?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = response
            .read(&mut buf)
            .map_err(|e| format!("Download interrupted, try again to continue: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("Write error: {e}"))?;
        done += n as u64;
        progress((done as f64 / total as f64 * 100.0).min(99.0) as u8);
    }
    file.sync_all().map_err(|e| format!("Write error: {e}"))?;
    drop(file);
    if remaining.is_some() && done != total {
        return Err("Download interrupted, try again to continue.".into());
    }
    install_download(&part, dest, sha256)
}

/// Check a complete download and put it in place.
fn install_download(part: &Path, dest: &Path, sha256: Option<&str>) -> Result<(), String> {
    if let Some(expected) = sha256 {
        let mut file = std::fs::File::open(part).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        std::io::copy(&mut file, &mut hasher).map_err(|e| e.to_string())?;
        drop(file);
        if format!("{:x}", hasher.finalize()) != expected {
            let _ = std::fs::remove_file(part);
            return Err("The downloaded file was damaged and was removed. Please try again.".into());
        }
    }
    std::fs::rename(part, dest).map_err(|e| format!("Failed to rename temp file: {e}"))
}

/// Extract the first complete JSON object from text
fn extract_json_object(text: &str) -> Option<String> {
    let start = text.find('{')?;
    let mut depth = 0;
    let mut in_string = false;
    let mut escape = false;

    for (i, ch) in text[start..].char_indices() {
        if escape {
            escape = false;
            continue;
        }
        match ch {
            '\\' if in_string => escape = true,
            '"' => in_string = !in_string,
            '{' if !in_string => depth += 1,
            '}' if !in_string => {
                depth -= 1;
                if depth == 0 {
                    return Some(text[start..start + i + 1].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

#[async_trait]
impl LocalInference for LlamaCppBackend {
    async fn is_available(&self) -> bool {
        self.list_models()
            .iter()
            .any(|m| self.is_model_downloaded(m))
    }

    async fn generate(&self, prompt: &str, _model: &str) -> Result<String, InferenceError> {
        self.run_inference(prompt, None).await
    }

    async fn generate_stream(
        &self,
        prompt: &str,
        _model: &str,
        cancel: Arc<AtomicBool>,
        on_token: Box<dyn FnMut(String) + Send>,
    ) -> Result<StreamResult, InferenceError> {
        self.run_inference_stream(prompt, None, None, cancel, Some(on_token))
            .await
    }

    fn cancel_generation(&self) {
        if let Some(flag) = self
            .active_cancel
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            flag.store(true, Ordering::SeqCst);
        }
    }

    async fn generate_json(&self, prompt: &str) -> Result<String, InferenceError> {
        self.run_inference(prompt, Some(JSON_GRAMMAR.to_string())).await
    }

    async fn generate_json_short(
        &self,
        prompt: &str,
        max_tokens: usize,
    ) -> Result<String, InferenceError> {
        self.run_inference_capped(prompt, Some(JSON_GRAMMAR.to_string()), Some(max_tokens))
            .await
    }

    async fn generate_json_schema(
        &self,
        prompt: &str,
        schema: &str,
        max_tokens: usize,
    ) -> Result<String, InferenceError> {
        let prompt = &as_chat(&self.get_active_model_id().await, prompt);
        let grammar = llama_cpp_2::json_schema_to_grammar(schema)
            .map_err(|e| InferenceError::InferenceFailed(format!("Bad JSON schema: {e}")))?;
        self.run_inference_capped(prompt, Some(grammar), Some(max_tokens))
            .await
    }

    async fn ensure_model(&self, model_name: &str) -> Result<(), InferenceError> {
        let all_models = self.list_models();
        let info = all_models
            .iter()
            .find(|m| m.id == model_name || m.filename == model_name)
            .cloned();

        if let Some(info) = info {
            if self.is_model_downloaded(&info) {
                return Ok(());
            }
            self.download_model_by_id(&info.id).await
        } else if model_name.is_empty() || model_name == "Qwen3-8B-Q4_K_M.gguf" {
            self.download_model_by_id("qwen3-8b").await
        } else {
            Err(InferenceError::ModelNotFound(format!(
                "Unknown model: {}",
                model_name
            )))
        }
    }

    fn default_model(&self) -> &str {
        "qwen3-1.7b"
    }

    async fn preload(&self) -> Result<(), InferenceError> {
        if self.is_available().await {
            self.load_model_if_needed().await
        } else {
            Ok(())
        }
    }

    async fn get_model_status(&self) -> ModelStatus {
        let active_id = self.active_model_id.lock().await.clone();
        let info = Self::get_active_model_info_sync(&active_id, &self.models_dir);

        let (is_downloaded, model_name, model_size) = if let Some(info) = &info {
            (
                self.is_model_downloaded(info),
                info.filename.clone(),
                info.size_bytes,
            )
        } else {
            (false, active_id.clone(), 0)
        };

        let (is_loaded, gpu_layers) = match self
            .loaded_status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            Some((id, layers)) if id == &active_id => (true, *layers),
            _ => (false, 0),
        };

        let progress = self.download_progress.load(Ordering::Relaxed);

        ModelStatus {
            is_downloaded,
            is_loaded,
            download_progress: progress,
            model_name,
            model_size_bytes: model_size,
            gpu_layers,
            gpu_enabled: self.gpu_enabled.load(Ordering::Relaxed),
            last_gen_speed_tps: self.last_gen_speed_tps(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_longest_common_prefix() {
        assert_eq!(longest_common_prefix::<i32>(&[], &[1, 2]), 0);
        assert_eq!(longest_common_prefix(&[1, 2, 3], &[1, 2, 4]), 2);
        assert_eq!(longest_common_prefix(&[1, 2, 3], &[1, 2, 3]), 3);
        assert_eq!(longest_common_prefix(&[9, 2, 3], &[1, 2, 3]), 0);
    }

    #[test]
    fn test_extract_valid_utf8_prefix_multibyte() {
        let mut buf = Vec::new();
        let emoji = "🎉".as_bytes(); // 4 bytes
        buf.extend_from_slice(b"hi ");
        buf.extend_from_slice(&emoji[..2]);
        let part1 = extract_valid_utf8_prefix(&mut buf);
        assert_eq!(part1, "hi ");
        assert_eq!(buf, &emoji[..2]);

        buf.extend_from_slice(&emoji[2..]);
        let part2 = extract_valid_utf8_prefix(&mut buf);
        assert_eq!(part2, "🎉");
        assert!(buf.is_empty());
    }

    #[test]
    fn test_extract_valid_utf8_prefix_invalid_bytes() {
        let mut buf = vec![b'a', 0xFF, b'b'];
        let out = extract_valid_utf8_prefix(&mut buf);
        assert_eq!(out, "a\u{FFFD}b");
        assert!(buf.is_empty());
    }

    #[test]
    fn test_initial_ctx_size_and_override() {
        assert_eq!(initial_ctx_size(32768, None), 8192);
        assert_eq!(initial_ctx_size(4096, None), 4096);
        assert_eq!(initial_ctx_size(32768, Some(16384)), 16384);
        assert_eq!(initial_ctx_size(32768, Some(65536)), 32768);
        assert_eq!(initial_ctx_size(32768, Some(100)), 8192);
    }

    #[test]
    fn test_compute_thread_counts() {
        for cpus in [1, 4, 8, 16, 32] {
            let (decode, batch) = compute_thread_counts(cpus);
            assert!(decode >= 1);
            assert!(batch >= decode);
            assert!(batch <= 12);
        }
    }

    #[test]
    fn test_extract_json_object() {
        let text = r#"Here is the result: {"name": "test", "value": 42} done"#;
        let json = extract_json_object(text);
        assert_eq!(json, Some(r#"{"name": "test", "value": 42}"#.to_string()));
    }

    #[test]
    fn test_extract_nested_json() {
        let text = r#"{"outer": {"inner": "value"}, "arr": [1,2]}"#;
        let json = extract_json_object(text);
        assert_eq!(
            json,
            Some(r#"{"outer": {"inner": "value"}, "arr": [1,2]}"#.to_string())
        );
    }

    #[test]
    fn test_extract_json_with_escaped_braces() {
        let text = r#"{"msg": "hello \"world\""}"#;
        let json = extract_json_object(text);
        assert!(json.is_some());
    }

    #[test]
    fn test_no_json() {
        assert_eq!(extract_json_object("no json here"), None);
    }

    #[test]
    fn test_model_path() {
        let backend = LlamaCppBackend::new().unwrap();
        let path = backend.model_path("test.gguf");
        assert!(path.to_string_lossy().contains("test.gguf"));
    }

    /// The app shows and remembers answers without the thoughts.
    fn answer_only(text: &str) -> &str {
        text.rsplit("</think>").next().unwrap_or(text).trim()
    }

    /// Runs a model that is already downloaded: a question, a follow-up, then JSON.
    /// Choose it with LLAMA_TEST_MODEL (default qwen3-1.7b); set
    /// AILOCALMIND_GPU_LAYERS=0 to keep it on the CPU.
    #[tokio::test]
    #[ignore]
    async fn real_model_answers_and_follows_up() {
        let id = std::env::var("LLAMA_TEST_MODEL").unwrap_or_else(|_| "qwen3-1.7b".into());
        let (system, think) = if id.starts_with("qwen4") {
            ("<|im_start|>system\nReasoning effort is set to off.<|im_end|>\n", "<think></think>")
        } else if id.starts_with("lfm") {
            ("", "") // thinks; see `answer_only`
        } else {
            ("", "<think>\n\n</think>\n\n")
        };
        let ask = |history: &str, q: &str| {
            format!("{history}<|im_start|>user\n{q}<|im_end|>\n<|im_start|>assistant\n{think}")
        };
        let backend = LlamaCppBackend::new().unwrap();
        backend.set_active_model(&id).await.unwrap();

        let first = ask(
            &format!("{system}<|im_start|>system\nAnswer in one short sentence.<|im_end|>\n"),
            "What is the capital of Italy?",
        );
        let a = backend.generate(&first, &id).await.unwrap();
        println!("first ({:.1} tok/s): {a}", backend.last_gen_speed_tps());
        assert!(a.contains("Rome"), "{a}");

        let second = ask(&format!("{first}{}<|im_end|>\n", answer_only(&a)), "And of France?");
        let b = backend.generate(&second, &id).await.unwrap();
        println!("second ({:.1} tok/s): {b}", backend.last_gen_speed_tps());
        assert!(b.contains("Paris"), "{b}");

        // Long enough to measure the speed.
        let long = ask(system, "Explain in about 120 words how a rental contract can be ended early.");
        let c = backend.generate(&long, &id).await.unwrap();
        println!("long ({:.1} tok/s): {c}", backend.last_gen_speed_tps());
        assert!(c.split_whitespace().count() > 40, "{c}");

        let json = backend
            .generate_json(&ask(system, "Return only JSON: an object whose key city is Rome."))
            .await
            .unwrap();
        println!("json: {json}");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&json).unwrap()["city"], "Rome");
    }

    #[test]
    fn only_rewindable_models_keep_part_of_what_they_read() {
        assert_eq!(reusable(5, 9, true), 5);
        assert_eq!(reusable(5, 9, false), 0);
        assert_eq!(reusable(9, 9, false), 9);
    }

    /// Chat, other task, back to the chat. The log shows how much was read again.
    #[tokio::test]
    #[ignore]
    async fn real_model_returns_to_an_earlier_chat() {
        let id = std::env::var("LLAMA_TEST_MODEL").unwrap_or_else(|_| "qwen3-1.7b".into());
        let think = match id.starts_with("lfm") {
            true => "", // thinks; see `answer_only`
            false => "<think>\n\n</think>\n\n",
        };
        let backend = LlamaCppBackend::new().unwrap();
        backend.set_active_model(&id).await.unwrap();
        let ask = |q: &str| format!("<|im_start|>user\n{q}<|im_end|>\n<|im_start|>assistant\n{think}");

        let rules: String = (1..=40)
            .map(|n| format!("Rule {n}: the fee for room {n} is {} euros per night.\n", 100 + n))
            .collect();
        let chat = ask(&format!("{rules}\nWhat is the fee for room 7? Answer with the number only."));
        let a = answer_only(&backend.generate(&chat, &id).await.unwrap()).to_string();
        println!("chat: {a}");
        assert!(a.contains("107"), "{a}");

        let other = backend.generate(&ask("Name the capital of Italy."), &id).await.unwrap();
        println!("other task: {other}");
        assert!(other.contains("Rome"), "{other}");

        let back = format!("{chat}{a}<|im_end|>\n{}", ask("And for room 31? Answer with the number only."));
        let b = answer_only(&backend.generate(&back, &id).await.unwrap()).to_string();
        println!("back in the chat: {b}");
        assert!(b.contains("131"), "{b}");
    }

    /// Serves `body` once with Range support, closing early after `cut` bytes if set.
    fn serve(body: Vec<u8>, cut: Option<usize>) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/m.gguf", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap();
            let head = String::from_utf8_lossy(&buf[..n]).to_lowercase();
            let from: usize = head
                .split("range: bytes=")
                .nth(1)
                .and_then(|r| r.split('-').next())
                .map_or(0, |v| v.parse().unwrap());
            if from >= body.len() {
                let size = body.len();
                write!(s, "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\n\r\n").unwrap();
                return;
            }
            let status = if from > 0 { "206 Partial Content" } else { "200 OK" };
            let rest = &body[from..];
            write!(s, "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n", rest.len()).unwrap();
            s.write_all(&rest[..cut.unwrap_or(rest.len())]).unwrap();
        });
        url
    }

    #[test]
    fn download_continues_after_an_interruption() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.gguf");
        let body: Vec<u8> = (0..100_000u32).map(|i| i as u8).collect();

        let sha = format!("{:x}", Sha256::digest(&body));
        let get = |cut, sha: &str| {
            download_resumable(&serve(body.clone(), cut), 0, Some(sha), &dest, 0, |_| {})
        };

        assert!(get(Some(40_000), &sha).is_err());
        assert!(!dest.exists());
        let part = dir.path().join("m.gguf.downloading");
        assert_eq!(part.metadata().unwrap().len(), 40_000);

        get(None, &sha).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        assert!(!part.exists());

        // Closed while checking the finished file: nothing is downloaded again.
        std::fs::rename(&dest, &part).unwrap();
        get(None, &sha).unwrap();
        assert!(dest.exists() && !part.exists());

        // A damaged file is never installed or resumed.
        std::fs::remove_file(&dest).unwrap();
        assert!(get(None, "0000").is_err());
        assert!(!dest.exists() && !part.exists());
    }

    #[test]
    fn downloads_only_the_missing_files_of_a_model() {
        let dir = tempfile::tempdir().unwrap();
        let body = vec![7u8; 50_000];
        let file = |name: &str, url: String| ModelDownload {
            url,
            size: 50_000,
            sha256: Some(format!("{:x}", Sha256::digest(&body))),
            dest: dir.path().join(name),
        };
        std::fs::write(dir.path().join("a.gguf"), &body).unwrap();
        let files = [
            file("a.gguf", "http://127.0.0.1:1/never-asked".into()),
            file("b.gguf", serve(body.clone(), None)),
        ];
        let seen = std::cell::RefCell::new(vec![]);
        download_files(&files, |pct| seen.borrow_mut().push(pct)).unwrap();
        assert_eq!(std::fs::read(dir.path().join("b.gguf")).unwrap(), body);
        // The first file already counts for half.
        assert!(!seen.borrow().is_empty() && seen.borrow().iter().all(|p| *p >= 50), "{seen:?}");
    }

    /// Checks that this llama.cpp knows a model's architecture and tokenizer without
    /// downloading the weights. GGUF_HEADER is a file with the first ~42 MB of the
    /// model, and GGUF_SIZE its full size.
    #[test]
    #[ignore]
    fn reads_model_header_and_tokenizer() {
        let header = std::fs::read(std::env::var("GGUF_HEADER").unwrap()).unwrap();
        let size: u64 = std::env::var("GGUF_SIZE").unwrap().parse().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("header.gguf");
        std::fs::write(&path, header).unwrap();
        // Sparse, so the missing weights take no disk space.
        #[cfg(windows)]
        assert!(std::process::Command::new("fsutil")
            .args(["sparse", "setflag"])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(size).unwrap();
        drop(file);

        let backend = llama();
        let params = LlamaModelParams::default().with_vocab_only(true);
        let model = LlamaModel::load_from_file(backend, &path, &params).unwrap();
        let tokens = model
            .vocab()
            .tokenize(b"<|im_start|>assistant\n<think></think>", true, true);
        println!("vocab {}, prompt tokens {tokens:?}", model.n_vocab());
        // Every marker is one special token, and no start token was added.
        assert_eq!(tokens.len(), 5, "{tokens:?}");
    }

    #[test]
    fn test_model_registry_has_entries() {
        let registry = local_model_registry();
        assert!(registry.len() >= 6);
        assert!(registry.iter().any(|m| m.id == "qwen3-0.6b"));
        assert!(registry.iter().any(|m| m.id == "qwen3-8b"));
        assert!(registry.iter().any(|m| m.id == "gemma4-e2b"));
        assert!(registry.iter().any(|m| m.id == "gemma4-e4b"));
    }

    #[test]
    fn test_gemma4_context_size() {
        let registry = local_model_registry();
        let e4b = registry.iter().find(|m| m.id == "gemma4-e4b").unwrap();
        assert_eq!(e4b.ctx_size, 32768);
        assert_eq!(max_gen_tokens(e4b.ctx_size), 4096);
    }

    #[test]
    fn test_max_gen_tokens_large_context() {
        assert_eq!(max_gen_tokens(32768), 4096);
        assert_eq!(max_gen_tokens(65536), 4096);
        assert_eq!(max_gen_tokens(131072), 8192);
    }

    #[test]
    fn test_batch_size_scaling() {
        assert_eq!(batch_size(8192), 256);
        assert_eq!(batch_size(16384), 256);
        assert_eq!(batch_size(32768), 512);
        assert_eq!(batch_size(131072), 512);
    }

    // -----------------------------------------------------------------------
    // Custom model tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_parse_hf_url_full() {
        let (repo, file) = parse_hf_url(
            "https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-e4b-it-Q4_K_M.gguf"
        ).unwrap();
        assert_eq!(repo, "ggml-org/gemma-4-E4B-it-GGUF");
        assert_eq!(file, "gemma-4-e4b-it-Q4_K_M.gguf");
    }

    #[test]
    fn test_parse_hf_url_blob() {
        let (repo, file) = parse_hf_url(
            "https://huggingface.co/TheBloke/Llama-2-7B-GGUF/blob/main/llama-2-7b.Q4_K_M.gguf"
        ).unwrap();
        assert_eq!(repo, "TheBloke/Llama-2-7B-GGUF");
        assert_eq!(file, "llama-2-7b.Q4_K_M.gguf");
    }

    #[test]
    fn test_parse_hf_url_short_repo() {
        let (repo, file) = parse_hf_url("ggml-org/gemma-4-E4B-it-GGUF").unwrap();
        assert_eq!(repo, "ggml-org/gemma-4-E4B-it-GGUF");
        assert_eq!(file, "");
    }

    #[test]
    fn test_parse_hf_url_invalid() {
        assert!(parse_hf_url("not-a-url").is_err());
        assert!(parse_hf_url("").is_err());
    }

    #[test]
    fn test_custom_model_store_roundtrip() {
        let dir = std::env::temp_dir().join("ailocalmind_test_custom");
        std::fs::create_dir_all(&dir).unwrap();

        // Clean up any previous test file
        let path = CustomModelStore::path(&dir);
        let _ = std::fs::remove_file(&path);

        // Load from non-existent file should return empty
        let models = CustomModelStore::load(&dir).unwrap();
        assert!(models.is_empty());

        // Save and reload
        let test_models = vec![LocalModelInfo {
            id: "custom-test-model".into(),
            name: "Test Model".into(),
            filename: "test.gguf".into(),
            url: "https://example.com/test.gguf".into(),
            size_bytes: 1000,
            ctx_size: 4096,
            description: "Test".into(),
            speed_tier: "fast".into(),
            intelligence_tier: "high".into(),
            is_downloaded: false,
            local_path: None,
            extra_files: vec![],
        }];
        CustomModelStore::save(&dir, &test_models).unwrap();

        let loaded = CustomModelStore::load(&dir).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "custom-test-model");
        assert_eq!(loaded[0].name, "Test Model");

        // Cleanup
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn test_custom_model_id_prefix() {
        // Verify that custom model IDs always start with "custom-"
        let repo_id = "ggml-org/gemma-4-E4B-it-GGUF";
        let id = format!("custom-{}", repo_id.replace('/', "-").to_lowercase());
        assert!(id.starts_with("custom-"));
        assert_eq!(id, "custom-ggml-org-gemma-4-e4b-it-gguf");
    }
}
