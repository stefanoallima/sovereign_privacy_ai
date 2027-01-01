import { useCallback, useState } from "react";
import { useVoiceStore } from "@/stores";
import * as ttsService from "@/services/tts";

// Clean text for TTS - remove thinking blocks and other non-speech content
const cleanTextForSpeech = (text: string): string => {
  let cleaned = text;

  // Remove <think>...</think> blocks (Qwen thinking format)
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '');

  // Remove <thinking>...</thinking> blocks
  cleaned = cleaned.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');

  // Remove [thinking]...[/thinking] blocks
  cleaned = cleaned.replace(/\[thinking\][\s\S]*?\[\/thinking\]/gi, '');

  // Remove **Thinking:** or **Reasoning:** sections until next header or end
  cleaned = cleaned.replace(/\*\*(?:Thinking|Reasoning|Analysis|Let me think):\*\*[\s\S]*?(?=\*\*[A-Z]|\n\n[A-Z]|$)/gi, '');

  // Remove lines starting with "Thinking:" or "Let me think"
  cleaned = cleaned.replace(/^(?:Thinking|Let me think|Hmm|Let's see)[:\.].*$/gim, '');

  // Collapse multiple newlines
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  return cleaned.trim();
};

/** Read text aloud. The voice is downloaded the first time it is used, not before. */
export function useVoice() {
  const [isPreparing, setIsPreparing] = useState(false);
  const { voiceOutputEnabled, setVoiceState, startSpeaking, stopSpeaking } = useVoiceStore();

  const speak = useCallback(
    async (text: string): Promise<void> => {
      const cleaned = cleanTextForSpeech(text);
      if (!voiceOutputEnabled || !cleaned) return;

      const status = await ttsService.getTtsStatus();
      if (status && !(status.piper_installed && status.voice_installed)) {
        setIsPreparing(true);
        await ttsService.initializeTts();
        setIsPreparing(false);
      }

      await ttsService.stopSpeaking();
      startSpeaking();
      setVoiceState("speaking");
      try {
        await ttsService.speak(cleaned);
      } finally {
        stopSpeaking();
        setVoiceState("idle");
      }
    },
    [voiceOutputEnabled, startSpeaking, stopSpeaking, setVoiceState]
  );

  const cancelSpeech = useCallback(async () => {
    await ttsService.stopSpeaking();
    stopSpeaking();
    setVoiceState("idle");
  }, [stopSpeaking, setVoiceState]);

  return { isPreparing, speak, cancelSpeech };
}
