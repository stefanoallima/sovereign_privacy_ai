use serde::{Serialize, Deserialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpuInfo {
    pub available: bool,
    pub name: String,
    pub vram_mb: u64,
    pub backend: String, // "cuda", "metal", "vulkan", "cpu"
}

static CACHED_GPU: OnceLock<GpuInfo> = OnceLock::new();

/// Detect available GPU acceleration (cached once per process).
pub fn detect_gpu() -> GpuInfo {
    CACHED_GPU.get_or_init(detect_gpu_uncached).clone()
}

fn detect_gpu_uncached() -> GpuInfo {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        if let Some(info) = detect_apple_silicon() {
            return info;
        }
    }

    // Try nvidia-smi from common paths (PATH may not include it in Tauri context)
    let nvidia_smi_paths = [
        "nvidia-smi",
        "C:\\Windows\\System32\\nvidia-smi.exe",
        "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
    ];

    for smi_path in &nvidia_smi_paths {
        if let Some(info) = try_nvidia_smi(smi_path) {
            return info;
        }
    }

    if cfg!(feature = "vulkan") {
        return GpuInfo {
            available: true,
            name: "Vulkan GPU".into(),
            vram_mb: 4096,
            backend: "vulkan".into(),
        };
    }

    GpuInfo {
        available: false,
        name: "None".into(),
        vram_mb: 0,
        backend: "cpu".into(),
    }
}

/// Cap Apple Silicon GPU offload budget to 60% of unified RAM so macOS retains memory headroom.
fn apple_silicon_vram_budget_mb(total_ram_mb: u64) -> u64 {
    (total_ram_mb * 60) / 100
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn detect_apple_silicon() -> Option<GpuInfo> {
    let brand_out = std::process::Command::new("sysctl")
        .args(["-n", "machdep.cpu.brand_string"])
        .output()
        .ok();
    let name = brand_out
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Apple Silicon".to_string());

    let mem_out = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()?;
    if !mem_out.status.success() {
        return None;
    }
    let total_bytes = String::from_utf8_lossy(&mem_out.stdout)
        .trim()
        .parse::<u64>()
        .ok()?;
    let total_ram_mb = total_bytes / (1024 * 1024);

    Some(GpuInfo {
        available: true,
        name,
        vram_mb: apple_silicon_vram_budget_mb(total_ram_mb),
        backend: "metal".to_string(),
    })
}

fn parse_nvidia_smi_line(line: &str) -> Option<GpuInfo> {
    let (name, vram) = line.split_once(',')?;
    let vram_mb = vram.trim().parse::<u64>().unwrap_or(0);
    Some(GpuInfo {
        available: true,
        name: name.trim().to_string(),
        vram_mb,
        backend: "cuda".to_string(),
    })
}

fn try_nvidia_smi(path: &str) -> Option<GpuInfo> {
    let mut cmd = std::process::Command::new(path);
    cmd.args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);

    // Prevent console window flash when probing nvidia-smi from a GUI process on Windows.
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    match cmd.output() {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let first_line = stdout.lines().find(|l| !l.trim().is_empty())?;
            parse_nvidia_smi_line(first_line)
        }
        _ => None,
    }
}

/// Calculate how many layers to offload to GPU based on model size and available VRAM.
/// Returns 0 if no GPU or insufficient VRAM.
pub fn recommended_gpu_layers(gpu: &GpuInfo, model_size_bytes: u64) -> u32 {
    if !gpu.available || gpu.vram_mb == 0 {
        return 0;
    }

    // Reserve 512MB for OS/display, use the rest for the model
    let available_vram_mb = gpu.vram_mb.saturating_sub(512);
    let model_size_mb = model_size_bytes / (1024 * 1024);

    if model_size_mb == 0 {
        return 0;
    }

    // Rough heuristic: if model fits in VRAM, offload all layers (use 999 = all)
    // If partial fit, offload proportionally
    // GGUF Q4_K_M model VRAM usage is roughly 60-70% of file size
    let estimated_vram_usage_mb = (model_size_mb as f64 * 0.65) as u64;

    if estimated_vram_usage_mb <= available_vram_mb {
        // Full offload
        999 // llama.cpp treats large values as "all layers"
    } else {
        // Partial offload. Each layer needs its full share of the file, so a large
        // model must not be planned with the optimistic estimate above.
        let ratio = available_vram_mb as f64 / model_size_mb as f64;
        let layers = (ratio * 35.0) as u32; // ~35 layers for typical model
        layers.max(1) // At least 1 layer on GPU
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_far_larger_than_the_gpu_still_fits() {
        let gpu = GpuInfo {
            available: true,
            vram_mb: 6144,
            name: "RTX 2060".into(),
            backend: "cuda".into(),
        };
        let size: u64 = 37_308_182_816;
        let layers = recommended_gpu_layers(&gpu, size) as u64;
        assert!(layers > 0 && layers * (size / 41) < 6144 * 1024 * 1024);
    }

    #[test]
    fn test_detect_gpu_returns_info() {
        let info = detect_gpu();
        // Just verify it doesn't panic and returns valid structure
        assert!(!info.backend.is_empty());
    }

    #[test]
    fn test_detect_gpu_is_cached() {
        let first = detect_gpu();
        let second = detect_gpu();
        assert_eq!(first.available, second.available);
        assert_eq!(first.name, second.name);
        assert_eq!(first.vram_mb, second.vram_mb);
        assert_eq!(first.backend, second.backend);
    }

    #[test]
    fn test_apple_silicon_vram_budget_and_layers() {
        let budget = apple_silicon_vram_budget_mb(16384);
        assert_eq!(budget, 9830);
        assert_eq!(apple_silicon_vram_budget_mb(0), 0);

        let gpu = GpuInfo {
            available: true,
            name: "Apple M3 Pro".into(),
            vram_mb: budget,
            backend: "metal".into(),
        };
        assert_eq!(recommended_gpu_layers(&gpu, 5_000_000_000), 999);
    }

    #[test]
    fn test_parse_nvidia_smi_multiline() {
        let multi = "NVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 3060, 12288\n";
        let first_line = multi.lines().find(|l| !l.trim().is_empty()).unwrap();
        let info = parse_nvidia_smi_line(first_line).unwrap();
        assert!(info.available);
        assert_eq!(info.name, "NVIDIA GeForce RTX 4090");
        assert_eq!(info.vram_mb, 24564);
        assert_eq!(info.backend, "cuda");
    }

    #[test]
    fn test_recommended_gpu_layers_no_gpu() {
        let gpu = GpuInfo {
            available: false,
            name: "None".into(),
            vram_mb: 0,
            backend: "cpu".into(),
        };
        assert_eq!(recommended_gpu_layers(&gpu, 5_000_000_000), 0);
    }

    #[test]
    fn test_recommended_gpu_layers_full_offload() {
        let gpu = GpuInfo {
            available: true,
            name: "RTX 4090".into(),
            vram_mb: 24576,
            backend: "cuda".into(),
        };
        // 5GB model, 24GB VRAM → full offload
        assert_eq!(recommended_gpu_layers(&gpu, 5_000_000_000), 999);
    }

    #[test]
    fn test_recommended_gpu_layers_partial_offload() {
        let gpu = GpuInfo {
            available: true,
            name: "RTX 2060".into(),
            vram_mb: 6144,
            backend: "cuda".into(),
        };
        // 14GB model → partial offload on 6GB GPU (65% of 14GB = 9.1GB > 5.6GB available)
        let layers = recommended_gpu_layers(&gpu, 14_000_000_000);
        assert!(layers > 0);
        assert!(layers < 999);
    }

    #[test]
    fn test_recommended_gpu_layers_zero_model_size() {
        let gpu = GpuInfo {
            available: true,
            name: "RTX 2060".into(),
            vram_mb: 6144,
            backend: "cuda".into(),
        };
        assert_eq!(recommended_gpu_layers(&gpu, 0), 0);
    }
}
