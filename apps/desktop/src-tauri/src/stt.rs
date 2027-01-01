//! Local speech-to-text with Parakeet Ultra, run by transcribe.cpp.
//!
//! The engine and model are downloaded once, when the user asks for it, and
//! checked against pinned SHA-256 hashes. A copy of the model that another app
//! (such as Handy) put in the Hugging Face cache is used as is. Audio is
//! transcribed in memory on this machine; neither audio nor text is ever logged.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use directories::{BaseDirs, ProjectDirs};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::Mutex;

struct Download {
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
}

const ENGINE: Download = Download {
    url: "https://github.com/handy-computer/transcribe.cpp/releases/download/v0.6.0/transcribe-native-0.6.0-windows-x86_64-cpu-vulkan.tar.gz",
    sha256: "d30604227513b5b6545544940806379b5d4e2349efd47265d4db6611cdab453f",
    bytes: 18_044_508,
};

/// 25 European languages, detected automatically.
const MODEL: Download = Download {
    url: "https://huggingface.co/handy-computer/parakeet-ultra-gguf/resolve/39eeb55181f0d354fd934f06e92fd8d5037fed8e/parakeet-ultra-Q8_0.gguf",
    sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59",
    bytes: 740_363_168,
};

const SAMPLE_RATE: u32 = 16_000;
/// Peak level (of 32767) below which a recording counts as silence.
const SILENCE_PEAK: u16 = 300;

/// Only the Windows build of the engine has been tried.
pub const SUPPORTED: bool = cfg!(all(target_os = "windows", target_arch = "x86_64"));

pub struct Paths {
    engine_dir: PathBuf,
    model: PathBuf,
    /// Where the Hugging Face cache would hold the same file.
    shared_model: Option<PathBuf>,
}

/// Cached files are named after their SHA-256, so the name identifies the model.
fn hugging_face_copy() -> Option<PathBuf> {
    let hub = std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HF_HOME").map(|h| PathBuf::from(h).join("hub")))
        .or_else(|| Some(BaseDirs::new()?.home_dir().join(".cache/huggingface/hub")))?;
    Some(
        hub.join("models--handy-computer--parakeet-ultra-gguf")
            .join("blobs")
            .join(MODEL.sha256),
    )
}

impl Paths {
    pub fn new() -> Result<Self, String> {
        let dirs = ProjectDirs::from("com", "private-assistant", "PrivateAssistant")
            .ok_or("Could not find the app data folder")?;
        Ok(Self::in_dir(dirs.data_dir(), hugging_face_copy()))
    }

    fn in_dir(data: &Path, shared_model: Option<PathBuf>) -> Self {
        let dir = data.join("dictation");
        Self {
            engine_dir: dir.join("transcribe-0.6.0"),
            model: dir.join("parakeet-ultra-Q8_0.gguf"),
            shared_model,
        }
    }

    fn library(&self) -> PathBuf {
        self.engine_dir.join("transcribe.dll")
    }

    fn model(&self) -> Option<&Path> {
        [Some(&self.model), self.shared_model.as_ref()]
            .into_iter()
            .flatten()
            .find(|p| p.metadata().is_ok_and(|m| m.len() == MODEL.bytes))
            .map(PathBuf::as_path)
    }

    /// What still has to be downloaded. Zero when dictation is ready.
    pub fn missing_bytes(&self) -> u64 {
        let engine = if self.library().exists() { 0 } else { ENGINE.bytes };
        let model = if self.model().is_some() { 0 } else { MODEL.bytes };
        engine + model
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

/// Unpack the libraries, without the large GPU one: on the CPU dictation is
/// already faster than speech, and preparing the GPU can take a minute.
fn extract_engine(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(archive).map_err(|e| e.to_string())?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(file));
    let parent = dest.parent().ok_or("Bad install path")?;
    let staging = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        // Keep only the file name, so an entry can't be written elsewhere.
        let path = entry.path().map_err(|e| e.to_string())?;
        let Some(name) = path.file_name().map(|n| n.to_owned()) else {
            continue;
        };
        let lower = name.to_string_lossy().to_lowercase();
        if lower.ends_with(".dll") && !lower.contains("vulkan") {
            let mut out = File::create(staging.path().join(&name)).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
    }
    if dest.exists() {
        fs::remove_dir_all(dest).map_err(|e| e.to_string())?;
    }
    fs::rename(staging.keep(), dest).map_err(|e| e.to_string())
}

/// Install whatever is missing. `progress` gets the bytes downloaded so far.
pub async fn install(paths: &Paths, progress: impl Fn(u64)) -> Result<(), String> {
    if !SUPPORTED {
        return Err("Dictation is only available on Windows for now.".into());
    }
    let mut done = 0;
    if !paths.library().exists() {
        let archive = paths.engine_dir.with_extension("tar.gz");
        fetch(&ENGINE, &archive, |n| {
            done += n;
            progress(done);
        })
        .await?;
        let result = extract_engine(&archive, &paths.engine_dir);
        let _ = fs::remove_file(&archive);
        result?;
    }
    if paths.model().is_none() {
        fetch(&MODEL, &paths.model, |n| {
            done += n;
            progress(done);
        })
        .await?;
    }
    Ok(())
}

/// Samples of a 16 kHz mono WAV, or none if it is too short or silent.
fn read_speech(wav: &[u8]) -> Result<Vec<f32>, String> {
    let reader =
        hound::WavReader::new(std::io::Cursor::new(wav)).map_err(|_| "Invalid recording")?;
    let spec = reader.spec();
    if spec.sample_rate != SAMPLE_RATE || spec.channels != 1 {
        return Err("Unsupported recording format".into());
    }
    let samples = reader
        .into_samples::<i16>()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "Invalid recording")?;
    let peak = samples.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
    if peak < SILENCE_PEAK || samples.len() < SAMPLE_RATE as usize * 3 / 10 {
        return Ok(Vec::new());
    }
    Ok(samples.iter().map(|&s| f32::from(s) / 32768.0).collect())
}

/// The parts of transcribe.h (v0.6.0) used here. Parameter structs are always
/// passed as NULL, which means the defaults.
struct Engine {
    status_text: unsafe extern "C" fn(c_int) -> *const c_char,
    load_model: unsafe extern "C" fn(*const c_char, *const c_void, *mut *mut c_void) -> c_int,
    free_model: unsafe extern "C" fn(*mut c_void),
    open_session: unsafe extern "C" fn(*mut c_void, *const c_void, *mut *mut c_void) -> c_int,
    free_session: unsafe extern "C" fn(*mut c_void),
    run: unsafe extern "C" fn(*mut c_void, *const f32, c_int, *const c_void) -> c_int,
    text: unsafe extern "C" fn(*const c_void) -> *const c_char,
    _library: libloading::Library,
}

/// Loaded once: the library can't be initialised twice. The lock also makes sure
/// that only one transcription runs at a time.
static LOADED: Mutex<Option<Engine>> = Mutex::new(None);

impl Engine {
    #[cfg(target_os = "windows")]
    fn load(paths: &Paths) -> Result<Self, String> {
        use libloading::os::windows::{
            Library, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
        };
        let failed = |e: libloading::Error| format!("Could not start dictation: {e}");
        // Look next to the library and next to this app, where a copy of the
        // Visual C++ runtime is installed for PCs that lack it.
        let flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS;
        // SAFETY: the archive was verified on download, and the signatures below
        // match the header of this exact version.
        unsafe {
            let library: libloading::Library =
                Library::load_with_flags(paths.library(), flags).map_err(failed)?.into();
            let init: unsafe extern "C" fn(*const c_char) -> c_int =
                *library.get(b"transcribe_init_backends\0").map_err(failed)?;
            let engine = Self {
                status_text: *library.get(b"transcribe_status_string\0").map_err(failed)?,
                load_model: *library.get(b"transcribe_model_load_file\0").map_err(failed)?,
                free_model: *library.get(b"transcribe_model_free\0").map_err(failed)?,
                open_session: *library.get(b"transcribe_session_init\0").map_err(failed)?,
                free_session: *library.get(b"transcribe_session_free\0").map_err(failed)?,
                run: *library.get(b"transcribe_run\0").map_err(failed)?,
                text: *library.get(b"transcribe_full_text\0").map_err(failed)?,
                _library: library,
            };
            engine.check(init(c_path(&paths.engine_dir)?.as_ptr()))?;
            Ok(engine)
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn load(_: &Paths) -> Result<Self, String> {
        Err("Dictation is only available on Windows for now.".into())
    }

    fn check(&self, status: c_int) -> Result<(), String> {
        if status == 0 {
            return Ok(());
        }
        // SAFETY: returns a static string for every value.
        let reason = unsafe { CStr::from_ptr((self.status_text)(status)) };
        Err(format!("Dictation failed: {}", reason.to_string_lossy()))
    }

    /// The model is loaded for each recording, which takes about a second, so it
    /// doesn't hold 700 MB of memory in between.
    fn transcribe(&self, model_path: &Path, samples: &[f32]) -> Result<String, String> {
        /// Calls the matching free function, also on errors.
        struct Handle(*mut c_void, unsafe extern "C" fn(*mut c_void));
        impl Drop for Handle {
            fn drop(&mut self) {
                // SAFETY: created by the library and freed once. NULL is allowed.
                unsafe { (self.1)(self.0) }
            }
        }
        let path = c_path(model_path)?;
        let count = c_int::try_from(samples.len()).map_err(|_| "The recording is too long")?;
        // SAFETY: pointers are valid for each call, the session is dropped before
        // its model, and the text is copied before the session is freed.
        unsafe {
            let mut model = Handle(null_mut(), self.free_model);
            self.check((self.load_model)(path.as_ptr(), null(), &mut model.0))?;
            let mut session = Handle(null_mut(), self.free_session);
            self.check((self.open_session)(model.0, null(), &mut session.0))?;
            self.check((self.run)(session.0, samples.as_ptr(), count, null()))?;
            let text = (self.text)(session.0);
            if text.is_null() {
                return Ok(String::new());
            }
            Ok(CStr::from_ptr(text).to_string_lossy().trim().to_owned())
        }
    }
}

fn c_path(path: &Path) -> Result<CString, String> {
    let text = path.to_str().ok_or("Unsupported folder name")?;
    CString::new(text).map_err(|e| e.to_string())
}

/// Transcribe a base64 WAV. Blocking. Empty if nothing was said.
pub fn transcribe(paths: &Paths, audio_base64: &str) -> Result<String, String> {
    let model = match paths.model() {
        Some(model) if paths.library().exists() => model,
        _ => return Err("Dictation is not installed yet.".into()),
    };
    let wav = BASE64
        .decode(audio_base64)
        .map_err(|_| "Invalid recording")?;
    let samples = read_speech(&wav)?;
    if samples.is_empty() {
        return Ok(String::new());
    }
    let mut loaded = LOADED.lock().unwrap_or_else(|e| e.into_inner());
    if loaded.is_none() {
        *loaded = Some(Engine::load(paths)?);
    }
    loaded
        .as_ref()
        .ok_or("Could not start dictation")?
        .transcribe(model, &samples)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(samples: &[i16]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: SAMPLE_RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::new(&mut buf, spec).unwrap();
        samples.iter().for_each(|s| w.write_sample(*s).unwrap());
        w.finalize().unwrap();
        buf.into_inner()
    }

    #[test]
    fn reads_speech_but_not_silence() {
        let mut samples = vec![0i16; SAMPLE_RATE as usize];
        assert!(read_speech(&wav(&samples)).unwrap().is_empty());
        samples[5] = -16384;
        let speech = read_speech(&wav(&samples)).unwrap();
        assert_eq!((speech.len(), speech[5]), (samples.len(), -0.5));
        assert!(read_speech(&wav(&samples[..1000])).unwrap().is_empty());
        assert!(read_speech(b"not a wav").is_err());
    }

    #[test]
    fn uses_a_model_another_app_already_downloaded() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let paths = Paths::in_dir(root.path(), Some(shared.clone()));
        assert_eq!(paths.missing_bytes(), ENGINE.bytes + MODEL.bytes);

        let file = File::create(&shared).unwrap();
        file.set_len(1000).unwrap(); // an unfinished download
        assert_eq!(paths.model(), None);
        file.set_len(MODEL.bytes).unwrap();
        assert_eq!(paths.model(), Some(shared.as_path()));
        assert_eq!(paths.missing_bytes(), ENGINE.bytes);
    }

    #[test]
    fn extracts_only_needed_files_inside_the_target() {
        let root = tempfile::tempdir().unwrap();
        let archive = root.path().join("e.tar.gz");
        let gz = flate2::write::GzEncoder::new(
            File::create(&archive).unwrap(),
            flate2::Compression::fast(),
        );
        let mut tar = tar::Builder::new(gz);
        for name in ["a/transcribe.dll", "a/ggml-vulkan.dll", "a/contract.json", "xx/evil.dll"] {
            let mut header = tar::Header::new_gnu();
            header.set_size(1);
            header.set_path(name).unwrap();
            if name.starts_with("xx") {
                // The crate refuses to write "..", so put it in by hand.
                header.as_mut_bytes()[..2].copy_from_slice(b"..");
            }
            header.set_cksum();
            tar.append(&header, &b"x"[..]).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
        let dest = root.path().join("v1");
        extract_engine(&archive, &dest).unwrap();
        let mut names: Vec<_> = fs::read_dir(&dest)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["evil.dll", "transcribe.dll"]);
        assert!(!root.path().join("evil.dll").exists());
    }

    /// Downloads the engine (18 MB), and the model (740 MB) unless the Hugging Face
    /// cache has it. Set STT_TEST_WAV_DIR to a folder with en-US.wav and it-IT.wav,
    /// 16 kHz mono recordings that mention "contract" and "l'affitto".
    #[tokio::test]
    #[ignore]
    async fn installs_and_transcribes_for_real() {
        let wavs = PathBuf::from(std::env::var("STT_TEST_WAV_DIR").unwrap());
        // Kept afterwards: Windows can't delete a library that is in use.
        let root = tempfile::tempdir().unwrap().keep();
        let paths = Paths::in_dir(&root, hugging_face_copy());
        let missing = paths.missing_bytes();
        assert!(missing >= ENGINE.bytes);
        let last = std::sync::atomic::AtomicU64::new(0);
        install(&paths, |n| last.store(n, std::sync::atomic::Ordering::Relaxed))
            .await
            .unwrap();
        assert_eq!(last.into_inner(), missing);
        assert_eq!(paths.missing_bytes(), 0);

        for (file, word) in [("en-US.wav", "contract"), ("it-IT.wav", "l'affitto")] {
            let audio = BASE64.encode(fs::read(wavs.join(file)).unwrap());
            let start = std::time::Instant::now();
            let text = transcribe(&paths, &audio).unwrap();
            println!("{file}: {:?} {text}", start.elapsed());
            assert!(text.to_lowercase().contains(word), "{text}");
        }
        let silence = BASE64.encode(wav(&vec![0; SAMPLE_RATE as usize * 2]));
        assert_eq!(transcribe(&paths, &silence).unwrap(), "");
    }
}
