import { useEffect } from "react";
import { useChatStore } from "@/stores";
import { MessageBubble, type BackendPrivacyMode } from "./MessageBubble";

interface StreamingMessageBubbleProps {
  personaName?: string;
  personaIcon?: string;
  personaBackendMode?: BackendPrivacyMode;
  onStreamingTick?: () => void;
}

/**
 * Isolated subscriber for live `streamingContent` and `isLoading` so token
 * updates never re-render `ChatWindow` or completed `MessageBubble`s.
 */
export function StreamingMessageBubble({
  personaName,
  personaIcon,
  personaBackendMode,
  onStreamingTick,
}: StreamingMessageBubbleProps) {
  const streamingContent = useChatStore((s) => s.streamingContent);
  const isLoading = useChatStore((s) => s.isLoading);

  useEffect(() => {
    if (streamingContent || isLoading) {
      onStreamingTick?.();
    }
  }, [streamingContent, isLoading, onStreamingTick]);

  if (streamingContent) {
    return (
      <div className="animate-fade-in">
        <MessageBubble
          role="assistant"
          content={streamingContent.replace(/<think>[\s\S]*?<\/think>/gi, "")}
          isStreaming
          personaName={personaName}
          personaIcon={personaIcon}
          personaBackendMode={personaBackendMode}
        />
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex gap-4 px-4 py-3 animate-fade-in">
        <div className="h-10 w-10 rounded-full bg-gradient-to-br from-[hsl(var(--secondary))] to-[hsl(var(--muted))] flex items-center justify-center text-lg">
          {personaIcon || "🤖"}
        </div>
        <div className="flex items-center gap-1.5 pt-3">
          <div
            className="h-2 w-2 bg-[hsl(var(--primary))] rounded-full animate-bounce"
            style={{ animationDelay: "0ms" }}
          />
          <div
            className="h-2 w-2 bg-[hsl(var(--primary))] rounded-full animate-bounce"
            style={{ animationDelay: "150ms" }}
          />
          <div
            className="h-2 w-2 bg-[hsl(var(--primary))] rounded-full animate-bounce"
            style={{ animationDelay: "300ms" }}
          />
        </div>
      </div>
    );
  }

  return null;
}
