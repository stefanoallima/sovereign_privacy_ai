use crate::llama_backend::llama;
use llama_cpp_2::{list_llama_ggml_backend_devices, LlamaBackendDeviceType};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// The GPU local models run on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpuInfo {
    /// Whether this build of the app can use the GPU.
    pub available: bool,
    /// Also set for an NVIDIA card that this build cannot use.
    pub name: String,
    pub vram_mb: u64,
    pub backend: String, // "cuda", "metal", "vulkan", "cpu"
}

static CACHED_GPU: OnceLock<GpuInfo> = OnceLock::new();

/// Detect available GPU acceleration (cached once per process).
///
/// Asks llama.cpp, so a GPU counts only if models can really run on it.
pub fn detect_gpu() -> GpuInfo {
    CACHED_GPU.get_or_init(detect_gpu_uncached).clone()
}

fn detect_gpu_uncached() -> GpuInfo {
    let device = list_llama_ggml_backend_devices(llama())
        .into_iter()
        .filter(|d| {
            matches!(
                d.device_type,
                LlamaBackendDeviceType::Gpu | LlamaBackendDeviceType::IntegratedGpu
            )
        })
        .max_by_key(|d| d.memory_total);

    match device {
        Some(d) => GpuInfo {
            available: true,
            name: d.description,
            vram_mb: d.memory_total as u64 / (1024 * 1024),
            backend: match d.backend.as_str() {
                "MTL" => "metal".into(),
                other => other.to_lowercase(),
            },
        },
        None => {
            let (name, vram_mb) = nvidia_card().unwrap_or(("None".into(), 0));
            GpuInfo {
                available: false,
                name,
                vram_mb,
                backend: "cpu".into(),
            }
        }
    }
}

/// Name and memory (MB) of the first NVIDIA card, whether or not this build can use it.
fn nvidia_card() -> Option<(String, u64)> {
    // PATH may not include nvidia-smi when started from the desktop.
    ["nvidia-smi", "C:\\Windows\\System32\\nvidia-smi.exe"]
        .iter()
        .find_map(|path| {
            let mut cmd = std::process::Command::new(path);
            cmd.args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
            // No console window flash.
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let out = cmd.output().ok().filter(|o| o.status.success())?;
            parse_nvidia_smi(&String::from_utf8_lossy(&out.stdout))
        })
}

fn parse_nvidia_smi(out: &str) -> Option<(String, u64)> {
    let (name, vram) = out.lines().find(|l| !l.trim().is_empty())?.split_once(',')?;
    Some((name.trim().to_string(), vram.trim().parse().unwrap_or(0)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gpu_counts_only_if_this_build_can_use_it() {
        let info = detect_gpu();
        println!("{info:?}");
        assert_eq!(info.available, info.backend != "cpu");
        assert!(!info.available || llama().supports_gpu_offload());
        assert!(!info.name.is_empty());
    }

    #[test]
    fn reads_the_first_nvidia_card() {
        let out = "\nNVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 3060, 12288\n";
        assert_eq!(
            parse_nvidia_smi(out),
            Some(("NVIDIA GeForce RTX 4090".to_string(), 24564))
        );
        assert_eq!(parse_nvidia_smi(""), None);
    }
}
