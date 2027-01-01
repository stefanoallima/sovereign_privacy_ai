import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Lock, Send, ShieldCheck, Zap } from "lucide-react";
import { useSettingsStore } from "@/stores";
import { getEffectiveMode, isDeviceOnly } from "@/services/chat-routing";
import { BRAND } from "@/config/branding";
import { BRAND_DEFAULTS } from "@/config/defaults";
import type { PrivacyStatus } from "@/hooks/usePrivacyChat";
import type { FileAttachment, Persona } from "@/types";
import { AttachmentButton } from "./AttachmentButton";
import { DictationButton } from "./DictationButton";

export interface ChatComposerHandle {
  setInput: (value: string) => void;
}

interface ChatComposerProps {
  onSend: (message: string, mentionedPersonaIds: string[]) => Promise<void> | void;
  onOpenAttachmentDialog: () => void;
  hasPendingAttachment: boolean;
  onAttachmentSelected: (att: FileAttachment) => void;
  onAttachmentError: (msg: string) => void;
  isLoading: boolean;
  hasPendingReview: boolean;
  activePrivacyMode: "local" | "hybrid" | "cloud";
  onPrivacyModeSelect: (mode: "local" | "hybrid" | "cloud") => void;
  privacyStatus: PrivacyStatus;
  customTermsCount: number;
  personas: Persona[];
  visiblePersonas: Persona[];
  currentPersona: Persona | undefined;
}

function getPrivacyIcon(p: Persona): string {
  return { local: "🔒", hybrid: "🔐", cloud: "⚡" }[getEffectiveMode("cloud", p)];
}

/**
 * Isolated chat input + mention menu + privacy-mode pill bar.
 * Owns `input` state so keystrokes never re-render the message list.
 */
export const ChatComposer = forwardRef<ChatComposerHandle, ChatComposerProps>(
  function ChatComposer(
    {
      onSend,
      onOpenAttachmentDialog,
      hasPendingAttachment,
      onAttachmentSelected,
      onAttachmentError,
      isLoading,
      hasPendingReview,
      activePrivacyMode,
      onPrivacyModeSelect,
      privacyStatus,
      customTermsCount,
      personas,
      visiblePersonas,
      currentPersona,
    },
    ref
  ) {
    const [input, setInput] = useState("");
    const [showMentionMenu, setShowMentionMenu] = useState(false);
    const [mentionQuery, setMentionQuery] = useState("");
    const [mentionIndex, setMentionIndex] = useState(0);
    const [cursorPosition, setCursorPosition] = useState(0);
    const [mentionedPersonas, setMentionedPersonas] = useState<string[]>([]);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const insertDictation = useCallback((text: string) => {
      setInput((cur) => (cur && !/\s$/.test(cur) ? `${cur} ${text}` : cur + text));
      textareaRef.current?.focus();
    }, []);

    const localModeModel = useSettingsStore((s) => s.settings.localModeModel);
    const hybridModeModel = useSettingsStore((s) => s.settings.hybridModeModel);
    const cloudModeModel = useSettingsStore((s) => s.settings.cloudModeModel);

    useImperativeHandle(ref, () => ({
      setInput: (value: string) => setInput(value),
    }));

    const filteredPersonas = useMemo(() => {
      if (!showMentionMenu) return [];
      const specialMentions = [
        {
          id: "_here",
          name: "here",
          icon: "📍",
          description: "All active personas in this thread",
          isSpecial: true,
        },
        {
          id: "_all",
          name: "all",
          icon: "📢",
          description: "All available personas",
          isSpecial: true,
        },
      ];
      const q = mentionQuery.toLowerCase();
      return [
        ...visiblePersonas.filter(
          (p) =>
            p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)
        ),
        ...specialMentions.filter((s) => s.name.toLowerCase().includes(q)),
      ];
    }, [showMentionMenu, mentionQuery, visiblePersonas]);

    const parseMentionsFromInput = useCallback(
      (text: string): string[] => {
        const mentionRegex = /@(\w+(?:\s+\w+)?)/g;
        const mentions: string[] = [];
        let match;

        while ((match = mentionRegex.exec(text)) !== null) {
          const mentionName = match[1].toLowerCase();

          if (mentionName === "here") {
            if (currentPersona) mentions.push(currentPersona.id);
          } else if (mentionName === "all") {
            personas.forEach((p) => mentions.push(p.id));
          } else {
            const matchedPersona = personas.find(
              (p) =>
                p.name.toLowerCase() === mentionName ||
                p.name.toLowerCase().startsWith(mentionName)
            );
            if (matchedPersona && !mentions.includes(matchedPersona.id)) {
              mentions.push(matchedPersona.id);
            }
          }
        }

        return mentions;
      },
      [currentPersona, personas]
    );

    // Update mentioned personas when input changes (debounced to avoid lag)
    useEffect(() => {
      if (!input.includes("@")) {
        if (mentionedPersonas.length > 0) setMentionedPersonas([]);
        return;
      }
      const timer = setTimeout(() => {
        setMentionedPersonas(parseMentionsFromInput(input));
      }, 300);
      return () => clearTimeout(timer);
    }, [input, mentionedPersonas.length, parseMentionsFromInput]);

    // Auto-resize textarea
    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
    }, [input]);

    // Listen for canvas:template-prompt events from CanvasPanel
    useEffect(() => {
      const handler = (e: CustomEvent<{ prompt: string }>) => {
        setInput(e.detail.prompt);
      };
      window.addEventListener("canvas:template-prompt", handler as EventListener);
      return () =>
        window.removeEventListener(
          "canvas:template-prompt",
          handler as EventListener
        );
    }, []);

    const handleInputChange = useCallback(
      (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        const newValue = e.target.value;
        setInput(newValue);

        if (newValue.trim() === "/fill") {
          onOpenAttachmentDialog();
          return;
        }

        const cursorPos = e.target.selectionStart;
        if (!newValue.includes("@")) {
          setShowMentionMenu(false);
          return;
        }

        setCursorPosition(cursorPos);
        const textBeforeCursor = newValue.substring(0, cursorPos);
        const lastAtRateIndex = textBeforeCursor.lastIndexOf("@");

        if (lastAtRateIndex !== -1) {
          const isStartOrSpace =
            lastAtRateIndex === 0 ||
            textBeforeCursor[lastAtRateIndex - 1] === " ";

          if (isStartOrSpace) {
            const query = textBeforeCursor.substring(lastAtRateIndex + 1);
            if (!query.includes(" ")) {
              setMentionQuery(query);
              setShowMentionMenu(true);
              setMentionIndex(0);
              return;
            }
          }
        }

        setShowMentionMenu(false);
      },
      [onOpenAttachmentDialog]
    );

    const selectMention = useCallback(
      (selectedItem: { name: string }) => {
        if (!textareaRef.current) return;

        const textBeforeCursor = input.substring(0, cursorPosition);
        const lastAtRateIndex = textBeforeCursor.lastIndexOf("@");
        const prefix = input.substring(0, lastAtRateIndex);
        const suffix = input.substring(cursorPosition);
        const mentionText = selectedItem.name;
        const newInput = `${prefix}@${mentionText} ${suffix}`;
        setInput(newInput);
        setShowMentionMenu(false);

        setTimeout(() => {
          if (textareaRef.current) {
            const newCursorPos = lastAtRateIndex + mentionText.length + 2;
            textareaRef.current.focus();
            textareaRef.current.setSelectionRange(newCursorPos, newCursorPos);
          }
        }, 0);
      },
      [input, cursorPosition]
    );

    const triggerSend = useCallback(async () => {
      if ((!input.trim() && !hasPendingAttachment) || isLoading) return;

      const fillMatch = input.trim().match(/^\/fill\s*(.*)/);
      if (fillMatch && !hasPendingAttachment) {
        const remainingText = fillMatch[1]?.trim() || "";
        setInput(remainingText);
        onOpenAttachmentDialog();
        return;
      }

      const raw = input.trim();
      const targets = [...mentionedPersonas];
      setInput("");
      setMentionedPersonas([]);
      await onSend(raw, targets);
    }, [
      input,
      hasPendingAttachment,
      isLoading,
      mentionedPersonas,
      onOpenAttachmentDialog,
      onSend,
    ]);

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent) => {
        if (showMentionMenu && filteredPersonas.length > 0) {
          if (e.key === "ArrowUp") {
            e.preventDefault();
            setMentionIndex((prev) =>
              prev > 0 ? prev - 1 : filteredPersonas.length - 1
            );
            return;
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setMentionIndex((prev) =>
              prev < filteredPersonas.length - 1 ? prev + 1 : 0
            );
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            selectMention(filteredPersonas[mentionIndex]);
            return;
          }
          if (e.key === "Escape") {
            setShowMentionMenu(false);
            return;
          }
        }

        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          void triggerSend();
        }
      },
      [showMentionMenu, filteredPersonas, mentionIndex, selectMention, triggerSend]
    );

    const pillItems = useMemo(() => {
      const storeState = useSettingsStore.getState();
      const localM = storeState.ollamaModels.find(
        (m) => m.apiModelId === localModeModel
      );
      const hybridM = storeState.getModelById(hybridModeModel);
      const cloudM = storeState.getModelById(cloudModeModel);

      return [
        {
          mode: "local" as const,
          icon: Lock,
          label: "Local",
          activeCls:
            "border-green-600/40 bg-green-500/12 text-green-700 dark:text-green-400 dark:border-green-500/40 privacy-pill-active",
          modelLabel:
            localM?.name?.replace(/^Qwen3(?:\.\d+)?\s*/, "") || localModeModel,
        },
        {
          mode: "hybrid" as const,
          icon: ShieldCheck,
          label: "Hybrid",
          activeCls:
            "border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] privacy-pill-active",
          modelLabel:
            hybridM?.name?.replace(/^Qwen3\s*/, "") || hybridModeModel,
        },
        {
          mode: "cloud" as const,
          icon: Zap,
          label: "Cloud",
          activeCls:
            "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400 dark:border-amber-500/40 privacy-pill-active",
          modelLabel:
            cloudM?.name?.replace(/^Qwen3\s*/, "") || cloudModeModel,
        },
      ];
    }, [localModeModel, hybridModeModel, cloudModeModel]);
    // The legal build talks to one cloud service only, so there is nothing to choose.
    const visiblePills = BRAND_DEFAULTS[BRAND].hideOllama ? [] : pillItems;

    return (
      <>
        {/* Floating Input Box */}
        <div
          className={`relative border border-[hsl(var(--border))] bg-[hsl(var(--surface-2))] rounded-2xl focus-within:border-[hsl(var(--ring)/0.4)] focus-within:ring-2 focus-within:ring-[hsl(var(--ring)/0.08)] focus-within:shadow-[var(--shadow-md)] shadow-[var(--shadow)] ${hasPendingReview ? "opacity-40 pointer-events-none" : ""}`}
        >
          {/* Mentioned Personas Bar */}
          {mentionedPersonas.length > 0 && (
            <div className="absolute -top-10 left-0 right-0 flex items-center gap-2 px-4">
              <span className="text-xs text-[hsl(var(--muted-foreground))]">
                Sending to:
              </span>
              <div className="flex items-center gap-1 flex-wrap">
                {mentionedPersonas.map((id) => {
                  const p = personas.find((persona) => persona.id === id);
                  if (!p) return null;
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-xs font-medium"
                    >
                      <span>{p.icon}</span>
                      <span>{p.name}</span>
                      <span className="opacity-60">{getPrivacyIcon(p)}</span>
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {/* Mention Menu */}
          {showMentionMenu && filteredPersonas.length > 0 && (
            <div className="absolute bottom-full left-0 mb-2 w-72 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl overflow-hidden animate-slide-up z-20">
              <div className="px-3 py-2 border-b border-[hsl(var(--border)/0.5)] bg-[hsl(var(--secondary)/0.3)]">
                <span className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
                  Mention a persona
                </span>
              </div>
              <div className="p-1 max-h-64 overflow-y-auto">
                {filteredPersonas.map((p: { id: string; name: string; icon: string; description: string; isSpecial?: boolean }, i) => (
                  <button
                    key={p.id}
                    onClick={() => selectMention(p)}
                    className={`w-full text-left px-3 py-2.5 rounded-lg text-sm flex items-center gap-3 transition-colors ${
                      i === mentionIndex
                        ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                        : "hover:bg-[hsl(var(--secondary))] text-[hsl(var(--foreground))]"
                    }`}
                  >
                    <span className="text-lg">{p.icon}</span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium truncate">{p.name}</span>
                        {!p.isSpecial && (
                          <span className="text-xs opacity-60">
                            {getPrivacyIcon(p as Persona)}
                          </span>
                        )}
                      </div>
                      <p className="text-xs opacity-60 truncate">
                        {p.description}
                      </p>
                    </div>
                    {i === mentionIndex && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[hsl(var(--secondary))] opacity-70">
                        ↵
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Privacy Mode Pills */}
          <div
            className="absolute -top-4 left-4 z-10 flex items-center gap-1.5"
            data-tour="model-selector"
          >
            {visiblePills.map(({ mode, icon: Icon, label, activeCls, modelLabel }) => {
              const isActive = activePrivacyMode === mode;
              // The advisor sets the minimum; a less private mode would do nothing.
              const unavailable =
                !!currentPersona && getEffectiveMode(mode, currentPersona) !== mode;
              return (
                <button
                  key={mode}
                  onClick={() => onPrivacyModeSelect(mode)}
                  disabled={unavailable}
                  aria-pressed={isActive}
                  data-testid={`privacy-pill-${mode}`}
                  className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold shadow-sm active:scale-[0.97] ${
                    isActive
                      ? activeCls
                      : unavailable
                        ? "border-[hsl(var(--border)/0.3)] bg-[hsl(var(--card)/0.5)] text-[hsl(var(--muted-foreground)/0.4)] cursor-not-allowed"
                        : "border-[hsl(var(--border)/0.5)] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:border-[hsl(var(--ring)/0.4)] hover:shadow-md"
                  }`}
                  title={
                    unavailable
                      ? isDeviceOnly(currentPersona)
                        ? `${currentPersona?.name} only runs on your device`
                        : `${currentPersona?.name} always removes personal data before the cloud`
                      : mode === "local"
                      ? "All processing on your device — maximum privacy"
                      : mode === "hybrid"
                        ? "PII redacted locally, then sent to cloud LLM"
                        : "Sent to the cloud API without a review step — fastest"
                  }
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span className="leading-none">{label}</span>
                  <span className="text-[10px] opacity-50 leading-none font-medium">
                    {modelLabel}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-col">
            <textarea
              ref={textareaRef}
              data-tour="chat-input"
              data-testid="chat-input"
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              placeholder="Message your assistant... (Type @ to mention)"
              className="w-full max-h-48 bg-transparent px-5 py-5 pt-6 text-sm focus:outline-none resize-none placeholder:text-[hsl(var(--muted-foreground)/0.4)]"
              rows={1}
              style={{ minHeight: "64px" }}
            />

            <div className="flex items-center justify-between px-4 pb-4">
              <div className="flex items-center gap-2">
                {privacyStatus.mode === "idle" && (
                  <div
                    className="hidden sm:flex items-center gap-1.5 flex-wrap"
                    data-tour="privacy-badge"
                  >
                    {customTermsCount > 0 && (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-pink-500/10 text-pink-500"
                        title={`${customTermsCount} custom redaction term${customTermsCount !== 1 ? "s" : ""} will be applied before cloud sends`}
                      >
                        <svg
                          width="10"
                          height="10"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                        </svg>
                        <span>{customTermsCount}</span>
                      </span>
                    )}

                    <span className="text-[10px] text-[hsl(var(--muted-foreground)/0.3)]">
                      Shift+Enter new line
                    </span>
                  </div>
                )}

                {privacyStatus.mode !== "idle" && (
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium transition-all ${
                      privacyStatus.mode === "processing"
                        ? "bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] animate-pulse"
                        : privacyStatus.mode === "pending_review"
                          ? "bg-amber-500/10 text-amber-400 animate-pulse"
                          : privacyStatus.mode === "local"
                            ? "bg-green-500/10 text-green-400"
                            : privacyStatus.mode === "attributes_only"
                              ? "bg-green-500/10 text-green-400"
                              : privacyStatus.mode === "anonymized"
                                ? "bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))]"
                                : privacyStatus.mode === "blocked"
                                  ? "bg-red-500/10 text-red-400"
                                  : "bg-yellow-500/10 text-yellow-400"
                    }`}
                    title={privacyStatus.explanation}
                  >
                    <span>{privacyStatus.icon}</span>
                    <span>{privacyStatus.label}</span>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <AttachmentButton
                  onFileSelected={onAttachmentSelected}
                  onError={onAttachmentError}
                  disabled={isLoading}
                />
                <DictationButton onText={insertDictation} disabled={isLoading} />

                <button
                  onClick={() => void triggerSend()}
                  data-testid="chat-send"
                  aria-label="Send"
                  disabled={
                    (!input.trim() && !hasPendingAttachment) || isLoading
                  }
                  className={`flex items-center justify-center h-10 w-10 rounded-xl ${
                    input.trim() || hasPendingAttachment
                      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-md shadow-[hsl(var(--primary)/0.25)] hover:shadow-lg hover:shadow-[hsl(var(--primary)/0.3)] active:scale-93 active:shadow-sm"
                      : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground)/0.4)] cursor-not-allowed"
                  }`}
                >
                  <Send className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <p className="mt-4 text-center text-[11px] text-[hsl(var(--muted-foreground)/0.5)]">
          {activePrivacyMode === "local"
            ? isDeviceOnly(currentPersona)
              ? `🔒 ${currentPersona?.name} runs only on your device`
              : "🔒 Local — all data stays on your machine"
            : activePrivacyMode === "hybrid"
              ? "🛡️ Hybrid — personal data removed here, then sent to the cloud"
              : "⚡ Cloud — sent to your cloud AI provider"}
          {customTermsCount > 0 && (
            <span className="text-pink-500">
              {" "}
              · {customTermsCount} custom redaction
              {customTermsCount !== 1 ? "s" : ""} active
            </span>
          )}
          {" · "}AI can make mistakes. Please verify important information.
        </p>
      </>
    );
  }
);
