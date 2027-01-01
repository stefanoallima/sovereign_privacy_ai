import { useVoiceStore } from "@/stores";
import { useVoice } from "@/hooks/useVoice";
import { Loader2, Square, Volume2 } from "lucide-react";

export function SpeakButton({ text }: { text: string }) {
  const { isSpeaking } = useVoiceStore();
  const { isPreparing, speak, cancelSpeech } = useVoice();

  const handleClick = async () => {
    if (isSpeaking) {
      cancelSpeech();
    } else {
      await speak(text);
    }
  };

  return (
    <button
      onClick={() => void handleClick()}
      disabled={isPreparing}
      className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
        isSpeaking
          ? "text-[hsl(var(--primary))] bg-[hsl(var(--accent))]"
          : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
      }`}
      title={isSpeaking ? "Stop speaking" : "Read aloud (downloads a voice the first time)"}
    >
      {isPreparing ? (
        <>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>Downloading voice…</span>
        </>
      ) : isSpeaking ? (
        <>
          <Square className="h-3.5 w-3.5 fill-current" />
          <span>Stop</span>
        </>
      ) : (
        <>
          <Volume2 className="h-3.5 w-3.5" />
          <span>Listen</span>
        </>
      )}
    </button>
  );
}
