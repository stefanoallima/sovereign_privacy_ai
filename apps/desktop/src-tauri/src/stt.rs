//! Local speech-to-text with whisper.cpp.
//!
//! The engine and model are downloaded once, when the user asks for it, and
//! checked against pinned SHA-256 hashes. Audio is transcribed on this machine
//! and deleted straight after; neither audio nor text is ever logged.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use directories::ProjectDirs;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Download {
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
}

/// whisper.cpp publishes no command-line build for macOS, so this is Windows only.
const ENGINE: Download = Download {
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip",
    sha256: "49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a",
    bytes: 8_194_445,
};

/// Multilingual. On a 6-core laptop CPU, 8 s of speech takes about 4 s. The next
/// size up (small) makes fewer mistakes outside English but takes about 12 s.
const MODEL: Download = Download {
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
    sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
    bytes: 59_707_625,
};

const SAMPLE_RATE: usize = 16_000;
/// Peak level (of 32767) below which a recording counts as silence. Whisper
/// invents words such as "you" when given silence.
const SILENCE_PEAK: u16 = 300;

pub const SUPPORTED: bool = cfg!(all(target_os = "windows", target_arch = "x86_64"));
pub const DOWNLOAD_BYTES: u64 = ENGINE.bytes + MODEL.bytes;

pub struct Paths {
    engine_dir: PathBuf,
    model: PathBuf,
}

impl Paths {
    pub fn new() -> Result<Self, String> {
        let dirs = ProjectDirs::from("com", "private-assistant", "PrivateAssistant")
            .ok_or("Could not find the app data folder")?;
        Ok(Self::in_dir(dirs.data_dir()))
    }

    fn in_dir(data: &Path) -> Self {
        Self {
            engine_dir: data.join("whisper").join("v1.9.2"),
            model: data.join("whisper-models").join("ggml-base-q5_1.bin"),
        }
    }

    fn cli(&self) -> PathBuf {
        self.engine_dir.join("whisper-cli.exe")
    }

    pub fn installed(&self) -> bool {
        self.cli().exists() && self.model.exists()
    }
}

/// Download to `dest`, which only appears once complete and verified.
async fn fetch(
    item: &Download,
    dest: &Path,
    mut progress: impl FnMut(u64),
) -> Result<(), String> {
    let parent = dest.parent().ok_or("Bad download path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let response = reqwest::get(item.url)
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Download failed: {e}"))?;

    // Removed automatically if anything below fails.
    let mut part = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Download interrupted: {e}"))?;
        hash.update(&chunk);
        part.write_all(&chunk).map_err(|e| e.to_string())?;
        progress(chunk.len() as u64);
    }
    if hex::encode(hash.finalize()) != item.sha256 {
        return Err("The downloaded file is damaged or was changed. Please try again.".into());
    }
    part.persist(dest).map_err(|e| e.to_string())?;
    Ok(())
}

/// Unpack only what is needed: the command-line tool and its libraries.
fn extract_engine(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let parent = dest.parent().ok_or("Bad install path")?;
    let staging = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        // Keep only the file name, so an entry can't be written elsewhere.
        let Some(name) = entry
            .enclosed_name()
            .and_then(|p| p.file_name().map(|n| n.to_owned()))
        else {
            continue;
        };
        let lower = name.to_string_lossy().to_lowercase();
        if lower == "whisper-cli.exe" || lower.ends_with(".dll") {
            let mut out = File::create(staging.path().join(&name)).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
    }
    if dest.exists() {
        fs::remove_dir_all(dest).map_err(|e| e.to_string())?;
    }
    fs::rename(staging.keep(), dest).map_err(|e| e.to_string())
}

/// Install whatever is missing. `progress` gets the total bytes done so far.
pub async fn install(paths: &Paths, progress: impl Fn(u64)) -> Result<(), String> {
    if !SUPPORTED {
        return Err("Dictation is only available on Windows for now.".into());
    }
    let mut done = 0;
    if paths.cli().exists() {
        done += ENGINE.bytes;
    } else {
        let zip = paths.engine_dir.with_extension("zip");
        fetch(&ENGINE, &zip, |n| {
            done += n;
            progress(done);
        })
        .await?;
        let result = extract_engine(&zip, &paths.engine_dir);
        let _ = fs::remove_file(&zip);
        result?;
    }
    if !paths.model.exists() {
        fetch(&MODEL, &paths.model, |n| {
            done += n;
            progress(done);
        })
        .await?;
    }
    Ok(())
}

/// Length in seconds and peak level of a 16-bit WAV.
fn measure(wav: &[u8]) -> Result<(f32, u16), String> {
    let reader =
        hound::WavReader::new(std::io::Cursor::new(wav)).map_err(|_| "Invalid recording")?;
    let rate = reader.spec().sample_rate as f32;
    let (mut count, mut peak) = (0usize, 0u16);
    for s in reader.into_samples::<i16>() {
        peak = peak.max(s.map_err(|_| "Invalid recording")?.unsigned_abs());
        count += 1;
    }
    Ok((count as f32 / rate, peak))
}

/// Whisper always processes a 30 s window (1500 steps, 50 per second). Shrinking
/// it to the recording, with some margin, makes short dictation 2-3x faster.
fn audio_context(seconds: f32) -> usize {
    let steps = (seconds * 50.0).ceil() as usize + 128;
    steps.div_ceil(64).saturating_mul(64).clamp(384, 1500)
}

/// Transcribe a base64 WAV. Blocking. Empty if nothing was said.
pub fn transcribe(paths: &Paths, audio_base64: &str) -> Result<String, String> {
    if !paths.installed() {
        return Err("Dictation is not installed yet.".into());
    }
    let wav = BASE64
        .decode(audio_base64)
        .map_err(|_| "Invalid recording")?;
    let (seconds, peak) = measure(&wav)?;
    if peak < SILENCE_PEAK || seconds < 0.3 {
        return Ok(String::new());
    }

    // Deleted when `dir` goes out of scope, also on error.
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let input = dir.path().join("speech.wav");
    fs::write(&input, &wav).map_err(|e| e.to_string())?;

    let threads = std::thread::available_parallelism()
        .map_or(4, |n| n.get() / 2)
        .clamp(2, 8);
    let mut cmd = Command::new(paths.cli());
    cmd.arg("-m")
        .arg(&paths.model)
        .arg("-f")
        .arg(&input)
        .args(["-l", "auto", "-nt", "-np", "-sns", "-bs", "1", "-bo", "1"])
        .args(["-t", &threads.to_string()])
        .args(["-ac", &audio_context(seconds).to_string()])
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        // whisper.cpp needs the Visual C++ runtime. Not every PC has it, but a copy
        // is installed next to this app.
        if let Some(dir) = std::env::current_exe().ok().as_deref().and_then(Path::parent) {
            let mut path = dir.as_os_str().to_owned();
            path.push(";");
            path.push(std::env::var_os("PATH").unwrap_or_default());
            cmd.env("PATH", path);
        }
    }
    let output = cmd
        .output()
        .map_err(|e| format!("Could not start dictation: {e}"))?;
    if !output.status.success() {
        return Err(format!("Dictation failed ({})", output.status));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(samples: &[i16]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: SAMPLE_RATE as u32,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::new(&mut buf, spec).unwrap();
        samples.iter().for_each(|s| w.write_sample(*s).unwrap());
        w.finalize().unwrap();
        buf.into_inner()
    }

    #[test]
    fn measures_length_and_peak() {
        let mut samples = vec![0i16; SAMPLE_RATE * 2];
        samples[5] = -1200;
        assert_eq!(measure(&wav(&samples)).unwrap(), (2.0, 1200));
        assert!(measure(b"not a wav").is_err());
    }

    #[test]
    fn audio_context_fits_the_recording() {
        assert_eq!(audio_context(1.0), 384);
        assert_eq!(audio_context(8.0), 576);
        assert_eq!(audio_context(29.0), 1500);
        assert_eq!(audio_context(300.0), 1500);
    }

    #[test]
    fn extracts_only_needed_files_inside_the_target() {
        let root = tempfile::tempdir().unwrap();
        let zip_path = root.path().join("e.zip");
        let mut z = zip::ZipWriter::new(File::create(&zip_path).unwrap());
        let opts = zip::write::SimpleFileOptions::default();
        for name in [
            "Release/whisper-cli.exe",
            "Release/whisper.dll",
            "Release/server.exe",
            "../evil.dll",
        ] {
            z.start_file(name, opts).unwrap();
            z.write_all(b"x").unwrap();
        }
        z.finish().unwrap();
        let dest = root.path().join("v1");
        extract_engine(&zip_path, &dest).unwrap();
        let mut names: Vec<_> = fs::read_dir(&dest)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["whisper-cli.exe", "whisper.dll"]);
        assert!(!root.path().join("evil.dll").exists());
    }

    /// Downloads about 68 MB. Set STT_TEST_WAV_DIR to a folder with en-US.wav and
    /// it-IT.wav, 16 kHz mono recordings that mention "contract"/"proprietario".
    #[tokio::test]
    #[ignore]
    async fn installs_and_transcribes_for_real() {
        let wavs = PathBuf::from(std::env::var("STT_TEST_WAV_DIR").unwrap());
        let root = tempfile::tempdir().unwrap();
        let paths = Paths::in_dir(root.path());
        assert!(!paths.installed());
        let last = std::sync::atomic::AtomicU64::new(0);
        install(&paths, |n| last.store(n, std::sync::atomic::Ordering::Relaxed))
            .await
            .unwrap();
        assert!(paths.installed());
        assert_eq!(last.into_inner(), DOWNLOAD_BYTES);

        for (file, word) in [("en-US.wav", "contract"), ("it-IT.wav", "proprietario")] {
            let audio = BASE64.encode(fs::read(wavs.join(file)).unwrap());
            let start = std::time::Instant::now();
            let text = transcribe(&paths, &audio).unwrap();
            println!("{file}: {:?} {text}", start.elapsed());
            assert!(text.to_lowercase().contains(word), "{text}");
        }
        let silence = BASE64.encode(wav(&vec![0; SAMPLE_RATE * 2]));
        assert_eq!(transcribe(&paths, &silence).unwrap(), "");
    }
}
