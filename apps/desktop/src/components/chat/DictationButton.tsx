import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square } from "lucide-react";
import {
  cancelRecording,
  getSttStatus,
  installStt,
  startRecording,
  stopRecording,
  transcribe,
  type SttStatus,
} from "@/services/stt";

const MAX_SECONDS = 300;

type Phase = "idle" | "consent" | "installing" | "recording" | "transcribing";

/**
 * Speak instead of typing. The text goes into the input box, never straight to
 * send, so the user can check it first. Hidden where dictation isn't available.
 */
export function DictationButton({
  onText,
  disabled,
}: {
  onText: (text: string) => void;
  disabled?: boolean;
}) {
  const [status, setStatus] = useState<SttStatus | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const starting = useRef(false);

  useEffect(() => {
    void getSttStatus().then(setStatus);
    return cancelRecording; // never leave the microphone on
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const start = async () => {
    if (starting.current) return;
    starting.current = true;
    setNotice(null);
    try {
      await startRecording();
      setSeconds(0);
      setPhase("recording");
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      setNotice(
        name === "NotAllowedError"
          ? "Microphone access is blocked. Allow it in Windows Settings → Privacy → Microphone."
          : name === "NotFoundError"
            ? "No microphone found."
            : "Couldn't start the microphone."
      );
      setPhase("idle");
    } finally {
      starting.current = false;
    }
  };

  const finish = useCallback(async () => {
    setPhase("transcribing");
    try {
      const audio = await stopRecording();
      const text = audio ? await transcribe(audio) : "";
      if (text) onText(text);
      else setNotice("Nothing was heard. Check your microphone and try again.");
    } catch (error) {
      setNotice(String(error instanceof Error ? error.message : error));
    }
    setPhase("idle");
  }, [onText]);

  useEffect(() => {
    if (phase !== "recording") return;
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  useEffect(() => {
    if (phase === "recording" && seconds >= MAX_SECONDS) void finish();
  }, [phase, seconds, finish]);

  const install = async () => {
    setPercent(0);
    setPhase("installing");
    try {
      await installStt(setPercent);
      setStatus((s) => s && { ...s, installed: true });
      setNotice("Dictation is ready. Click the microphone to start.");
    } catch (error) {
      setNotice(String(error instanceof Error ? error.message : error));
    }
    setPhase("idle");
  };

  if (!status?.supported) return null;

  const busy = phase === "installing" || phase === "transcribing";
  const label =
    phase === "recording"
      ? "Stop dictation"
      : phase === "transcribing"
        ? "Writing down what you said"
        : phase === "installing"
          ? `Downloading dictation, ${percent}%`
          : "Dictate (stays on your device)";

  return (
    <div className="relative flex items-center gap-1.5">
      {(phase === "recording" || phase === "installing") && (
        <span className="text-[11px] tabular-nums text-[hsl(var(--muted-foreground))]">
          {phase === "installing"
            ? `${percent}%`
            : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}
        </span>
      )}
      <button
        type="button"
        data-testid="dictate"
        aria-label={label}
        title={label}
        disabled={busy || (disabled && phase !== "recording")}
        onClick={() => {
          if (phase === "recording") void finish();
          else if (!status.installed) setPhase(phase === "consent" ? "idle" : "consent");
          else void start();
        }}
        className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors disabled:opacity-50 ${
          phase === "recording"
            ? "bg-red-500 text-white"
            : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--secondary))] hover:text-[hsl(var(--foreground))]"
        }`}
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : phase === "recording" ? (
          <Square className="h-3.5 w-3.5 fill-current" />
        ) : (
          <Mic className="h-4 w-4" />
        )}
      </button>

      {(phase === "consent" || notice) && (
        <div className="absolute bottom-12 right-0 z-20 w-72 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs shadow-lg">
          {phase === "consent" ? (
            <>
              <p>
                Dictation runs on your device, so your voice is never uploaded. It needs a one-time
                download of {Math.round(status.downloadBytes / 1e6)} MB.
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPhase("idle")}
                  className="rounded-lg px-3 py-1.5 hover:bg-[hsl(var(--secondary))]"
                >
                  Not now
                </button>
                <button
                  type="button"
                  data-testid="dictate-install"
                  onClick={() => void install()}
                  className="rounded-lg bg-[hsl(var(--primary))] px-3 py-1.5 text-[hsl(var(--primary-foreground))]"
                >
                  Download
                </button>
              </div>
            </>
          ) : (
            <p role="status">{notice}</p>
          )}
        </div>
      )}
    </div>
  );
}
