/**
 * Dictation. Audio is recorded here and transcribed by Parakeet on this
 * machine. There is deliberately no fallback to the browser's speech
 * recognition, because that can send audio to a third party.
 */

import { Channel, invoke } from "@tauri-apps/api/core";

export interface SttStatus {
  /** False where there is no engine for this system (macOS for now). */
  supported: boolean;
  installed: boolean;
  /** Still to download: less if another app already has the model. */
  downloadBytes: number;
}

export async function getSttStatus(): Promise<SttStatus | null> {
  try {
    return await invoke<SttStatus | null>("stt_get_status");
  } catch {
    return null;
  }
}

/** Download the engine and model. Call only after the user agreed to it. */
export async function installStt(onPercent: (percent: number) => void): Promise<void> {
  const onProgress = new Channel<number>();
  onProgress.onmessage = onPercent;
  await invoke("stt_install", { onProgress });
}

/** Empty string if nothing was said. */
export const transcribe = (audioBase64: string) =>
  invoke<string>("stt_transcribe", { audioBase64 });

// ---- Recording ----

let audioContext: AudioContext | null = null;
let mediaStream: MediaStream | null = null;
let scriptProcessor: ScriptProcessorNode | null = null;
let audioSamples: Float32Array[] = [];

/** Start recording from the microphone. Throws if access is refused. */
export async function startRecording(): Promise<void> {
  cleanup();
  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  try {
    // The model needs 16 kHz; the browser resamples the microphone for us.
    audioContext = new AudioContext({ sampleRate: 16000 });
    const source = audioContext.createMediaStreamSource(mediaStream);
    scriptProcessor = audioContext.createScriptProcessor(4096, 1, 1);
    scriptProcessor.onaudioprocess = (event) => {
      audioSamples.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    source.connect(scriptProcessor);
    scriptProcessor.connect(audioContext.destination);
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Stop and return the recording as base64 WAV, or null if there is none. */
export async function stopRecording(): Promise<string | null> {
  const samples = new Float32Array(audioSamples.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const chunk of audioSamples) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }
  const sampleRate = audioContext?.sampleRate ?? 16000;
  cleanup();
  if (samples.length === 0) return null;
  return blobToBase64(new Blob([encodeWav(samples, sampleRate)], { type: "audio/wav" }));
}

/** Stop and throw the recording away. */
export const cancelRecording = () => cleanup();

/**
 * Cleanup audio resources
 */
function cleanup() {
  if (scriptProcessor) {
    scriptProcessor.disconnect();
    scriptProcessor = null;
  }
  if (audioContext) {
    void audioContext.close();
    audioContext = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach(track => track.stop());
    mediaStream = null;
  }
  audioSamples = [];
}

/**
 * Encode samples as WAV
 */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  // WAV header
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true); // Subchunk1Size
  view.setUint16(20, 1, true); // AudioFormat (PCM)
  view.setUint16(22, 1, true); // NumChannels
  view.setUint32(24, sampleRate, true); // SampleRate
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeString(view, 36, "data");
  view.setUint32(40, samples.length * 2, true);

  // Convert float samples to 16-bit PCM
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}

function writeString(view: DataView, offset: number, string: string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

/**
 * Convert blob to base64
 */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = (reader.result as string).split(",")[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
