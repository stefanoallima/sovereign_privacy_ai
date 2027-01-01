/**
 * Privacy-Aware Chat Hook
 *
 * Drop-in enhancement for useChat that adds privacy-first processing:
 * - Automatic routing based on persona configuration
 * - Attribute extraction for privacy-first mode
 * - Blocking when privacy requirements can't be met
 * - Privacy status indicators
 */

import { useCallback, useRef, useState } from "react";
import { useChatStore, useSettingsStore, usePersonasStore } from "@/stores";
import { getCloudClient } from "@/services/nebius";
import { getMem0Client } from "@/services/mem0";
import { previewPrivacyProcessing } from "@/services/privacy-chat-service";
import { getTaxGroundingContext } from "@/services/tax-grounding-service";
import { withoutCurrentMessage, withoutLocalTurns } from "@/services/chat-history";
import type { GlinerEntity } from "@/services/cloud-redaction";
import {
  buildCloudPayload,
  messageText,
  OPTIONAL_SECTIONS,
  shareableCanvasDocs,
  toChatMessages,
  withMessage,
  withoutSections,
  type CloudPayload,
  type SectionKind,
} from "@/services/cloud-payload";
import {
  allowsBackgroundCloud,
  allowsCloudDelegation,
  getEffectiveMode,
  isDeviceOnly,
  needsReview,
  requiresDetection,
  type EffectiveMode,
} from "@/services/chat-routing";
import {
  processChatWithPrivacy,
  type ProcessedChatRequest,
} from "@/services/attribute-extraction-service";
import {
  makeBackendRoutingDecision,
  type BackendDecision,
} from "@/services/backend-routing-service";
import { Channel, invoke } from "@tauri-apps/api/core";

type LocalStreamEvent =
  | { event: "token"; data: { text: string } }
  | {
      event: "done";
      data: {
        fullText: string;
        tokensGenerated: number;
        speedTps: number;
        cancelled: boolean;
      };
    }
  | { event: "error"; data: { message: string } };

/** Strip complete or currently-streaming <think> blocks from local model output. */
function stripStreamingThinkTags(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<think>[\s\S]*$/g, "")
    .replace(/^<\/think>/, "")
    .trimStart();
}
import type { Persona, FileAttachment, NormattivaExtension, RateLimitInfo } from "@/types";
import { perfMark, perfMeasure, perfSpan } from "@/utils/perf";
import {
  computeSafeStreamingDisplay,
  createThrottledUpdater,
  rehydrateFull,
  type ThrottledUpdater,
} from "@/utils/stream-rehydration";

/**
 * Pick the right cloud client for a persona + model. Defaults to Nebius
 * for backward compatibility (no persona override = today's behavior).
 * Used by every call site that previously hard-coded `getNebiusClient`.
 */
function pickCloudClient(
  targetPersona: { preferred_backend?: string } | null | undefined,
  model: { provider?: string; apiModelId?: string } | null | undefined,
  settings: {
    nebiusApiKey: string;
    nebiusApiEndpoint: string;
    normattivaApiKey: string;
    normattivaApiEndpoint: string;
  }
) {
  if (
    targetPersona?.preferred_backend === "normattiva" ||
    model?.provider === "normattiva"
  ) {
    return getCloudClient(
      "normattiva",
      settings.normattivaApiKey,
      settings.normattivaApiEndpoint
    );
  }
  return getCloudClient(
    "nebius",
    settings.nebiusApiKey,
    settings.nebiusApiEndpoint
  );
}

type DetectedEntity = GlinerEntity;

export interface PrivacyStatus {
  /** Current privacy mode */
  mode:
    | "idle"
    | "processing"
    | "attributes_only"
    | "anonymized"
    | "direct"
    | "blocked"
    | "local"
    | "pending_review";
  /** Icon for display */
  icon: string;
  /** Short label */
  label: string;
  /** Detailed explanation */
  explanation: string;
  /** Number of attributes extracted (if applicable) */
  attributesCount?: number;
  /** Whether a fallback occurred */
  hadFallback: boolean;
}

export interface PendingReview {
  originalMessage: string;
  /** Exactly what will be sent if the user approves. */
  payload: CloudPayload;
  processed: ProcessedChatRequest;
  targetPersona: any;
  model: any;
}

const SUMMARY_INTERVAL = 5; // generate a summary every N assistant messages

async function maybeGenerateProjectSummary(
  conversationId: string,
  settings: {
    nebiusApiKey: string;
    nebiusApiEndpoint: string;
    normattivaApiKey: string;
    normattivaApiEndpoint: string;
  },
  model: { apiModelId?: string; provider?: string } | undefined,
  persona: Parameters<typeof pickCloudClient>[0]
) {
  if (!model?.apiModelId || model.provider === "ollama") return;
  try {
    const { useChatStore } = await import("@/stores/chat");
    const { useCanvasStore } = await import("@/stores/canvas");
    const chatState = useChatStore.getState();
    const conversation = chatState.conversations.find(
      (c) => c.id === conversationId
    );
    if (!conversation) return;

    // Count only assistant messages
    const allMessages = chatState.messages[conversationId] ?? [];
    const assistantCount = allMessages.filter(
      (m) => m.role === "assistant"
    ).length;
    if (assistantCount === 0 || assistantCount % SUMMARY_INTERVAL !== 0) return;

    // Gather all conversation text (last 20 messages max to keep prompt small)
    const recent = withoutLocalTurns(allMessages).shareable.slice(-20);
    if (recent.length === 0) return;
    const transcript = recent
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
      .join("\n\n");

    // Also include existing canvas docs as context
    const canvasState = useCanvasStore.getState();
    const { docs: allDocs } = await shareableCanvasDocs(conversation);
    const docsContext =
      allDocs.length > 0
        ? `\n\nExisting project documents:\n${allDocs.map((d) => `## ${d.title}\n${d.content}`).join("\n\n")}`
        : "";

    // Redact the transcript + documents through the one registry before they
    // reach the cloud — consistent tokens, no raw PII in the summary prompt.
    const { redactForCloud, rehydrateFromCloud } = await import(
      "@/services/cloud-redaction"
    );
    const tRes = await redactForCloud(transcript);
    const dRes = await redactForCloud(docsContext);
    // No one reviews this request, so without detection it is not sent.
    if (!tRes.detectionRan || !dRes.detectionRan) return;
    const summaryMappings = new Map<string, string>([
      ...tRes.mappings,
      ...dRes.mappings,
    ]);

    const client = pickCloudClient(persona, model, settings);

    const summaryPrompt = `You are a project secretary. Based on the conversation transcript below, write a concise project minutes document in Markdown. Include:
- Key decisions made
- Action items or next steps
- Important facts or agreements
- Open questions

Keep it brief and structured. Use ## headings. Do NOT include filler text.${dRes.redacted}

---
Transcript:
${tRes.redacted}`;

    const stream = client.streamChatCompletion({
      model: model.apiModelId,
      messages: [{ role: "user", content: summaryPrompt }],
      temperature: 0.3,
      max_tokens: 1024,
    });

    let summaryContent = "";
    for await (const chunk of stream) {
      summaryContent += chunk;
    }

    if (!summaryContent.trim()) return;

    const now = new Date();
    const dateStr = now.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    const title = `Project Minutes — ${dateStr} (msg ${assistantCount})`;

    await canvasState.createDocument({
      title,
      // Rehydrate locally: the stored summary keeps the real values; only
      // tokens ever went to the cloud.
      content: rehydrateFromCloud(summaryContent.trim(), summaryMappings),
      conversationId,
      projectId: conversation.projectId,
    });
  } catch (e) {
    // Non-critical — log and continue
    console.warn("[summary] Failed to generate project summary:", e);
  }
}

export function usePrivacyChat() {
  const abortControllerRef = useRef<AbortController | null>(null);
  const [privacyStatus, setPrivacyStatus] = useState<PrivacyStatus>({
    mode: "idle",
    icon: "⚡",
    label: "Ready",
    explanation: "Waiting for message",
    hadFallback: false,
  });
  const [pendingReview, setPendingReview] = useState<PendingReview | null>(
    null
  );
  const [lastDetectedEntities, setLastDetectedEntities] = useState<
    DetectedEntity[]
  >([]);

  const currentConversationId = useChatStore((s) => s.currentConversationId);
  const getCurrentConversation = useChatStore((s) => s.getCurrentConversation);
  const getCurrentMessages = useChatStore((s) => s.getCurrentMessages);
  const addMessage = useChatStore((s) => s.addMessage);
  const updateConversationPersona = useChatStore(
    (s) => s.updateConversationPersona
  );
  const updateConversationSummary = useChatStore(
    (s) => s.updateConversationSummary
  );
  const updateStreamingContent = useChatStore((s) => s.updateStreamingContent);
  const finalizeStreaming = useChatStore((s) => s.finalizeStreaming);
  const setLoading = useChatStore((s) => s.setLoading);
  const contexts = useChatStore((s) => s.contexts);
  const deleteMessage = useChatStore((s) => s.deleteMessage);

  const settings = useSettingsStore((s) => s.settings);
  const resolveModel = useSettingsStore((s) => s.resolveModel);
  const getEnabledModels = useSettingsStore((s) => s.getEnabledModels);
  const isAirplaneModeActive = useSettingsStore((s) => s.isAirplaneModeActive);
  const getSelectedPersona = usePersonasStore((s) => s.getSelectedPersona);
  const personas = usePersonasStore((s) => s.personas);

  /**
   * Check privacy status for a persona before sending
   * Use this to show users what will happen
   */
  const checkPrivacyStatus = useCallback(
    async (persona: any): Promise<BackendDecision> => {
      return makeBackendRoutingDecision(persona);
    },
    []
  );

  /**
   * Preview what privacy processing would happen for a message
   */
  const previewMessage = useCallback(async (content: string, persona: any) => {
    return previewPrivacyProcessing(content, persona);
  }, []);

  /**
   * Send a single message to one persona. `getEffectiveMode` decides where it may
   * go; everything bound for the cloud goes through `sendToCloud`.
   */
  const sendSingleMessage = useCallback(
    async (content: string, targetPersona: any, model: any) => {
      const mode = getEffectiveMode(settings.privacyMode, targetPersona, model);
      setPrivacyStatus({
        mode: "processing",
        icon: "⏳",
        label: "Processing",
        explanation:
          mode === "local" ? "Processing locally..." : "Checking for personal data...",
        hadFallback: false,
      });
      if (mode === "local") {
        await sendLocalOnly(content, targetPersona, model);
      } else {
        await sendToCloud(content, targetPersona, modelForPersona(targetPersona, model), mode);
      }
    },
    [
      settings.privacyMode,
      settings,
      resolveModel,
      getCurrentConversation,
      getCurrentMessages,
      contexts,
      currentConversationId,
      updateStreamingContent,
      finalizeStreaming,
      setLoading,
      addMessage,
    ]
  );

  /**
   * Send a message with privacy-first processing
   * Accepts optional mentionedPersonaIds for multi-persona routing
   */
  const sendMessage = useCallback(
    async (
      content: string,
      mentionedPersonaIds?: string[],
      attachments?: FileAttachment[]
    ) => {
      if (!currentConversationId || !content.trim()) return;

      const conversation = getCurrentConversation();
      if (!conversation) return;

      // If multiple personas mentioned, use multi-persona flow
      if (mentionedPersonaIds && mentionedPersonaIds.length > 1) {
        return sendMultiPersonaMessage(
          content,
          mentionedPersonaIds,
          attachments
        );
      }

      // Determine target persona
      let targetPersona =
        mentionedPersonaIds?.length === 1
          ? personas.find((p) => p.id === mentionedPersonaIds[0])
          : getSelectedPersona();

      // Prefer conversation-specific model (set via context panel), fall back to global default, then first enabled model
      const model = resolveModel(conversation.modelId);

      // Check for @mention to switch persona
      if (
        !targetPersona ||
        (content.trim().startsWith("@") && !mentionedPersonaIds)
      ) {
        const sortedPersonas = [...personas].sort(
          (a, b) => b.name.length - a.name.length
        );
        for (const p of sortedPersonas) {
          if (content.toLowerCase().startsWith(`@${p.name.toLowerCase()}`)) {
            targetPersona = p;
            if (conversation.personaId !== p.id) {
              updateConversationPersona(currentConversationId, p.id);
            }
            break;
          }
        }
      }

      if (!targetPersona) {
        targetPersona = getSelectedPersona();
      }

      // Sync conversation persona when the user switches via the context panel
      if (targetPersona && conversation.personaId !== targetPersona.id) {
        updateConversationPersona(currentConversationId, targetPersona.id);
      }

      // Add user message
      addMessage(currentConversationId, {
        conversationId: currentConversationId,
        role: "user",
        content: content.trim(),
        personaId: targetPersona?.id,
        attachments,
        privacyLevel:
          getEffectiveMode(settings.privacyMode, targetPersona, model) === "local"
            ? "local-only"
            : undefined,
      });

      setLoading(true);
      updateStreamingContent("");

      await sendSingleMessage(content, targetPersona, model);
    },
    [
      currentConversationId,
      getCurrentConversation,
      getSelectedPersona,
      resolveModel,
      settings,
      personas,
      addMessage,
      updateConversationPersona,
      updateStreamingContent,
      setLoading,
      isAirplaneModeActive,
      sendSingleMessage,
    ]
  );

  /**
   * Send message to multiple personas sequentially with privacy processing
   */
  const sendMultiPersonaMessage = useCallback(
    async (
      content: string,
      targetPersonaIds: string[],
      attachments?: FileAttachment[]
    ) => {
      if (!currentConversationId || !content.trim()) return;

      const conversation = getCurrentConversation();
      if (!conversation) return;

      const targetPersonas = targetPersonaIds
        .map((id) => personas.find((p) => p.id === id))
        .filter((p): p is Persona => p !== undefined);

      if (targetPersonas.length === 0) return;

      // Add user message
      addMessage(currentConversationId, {
        conversationId: currentConversationId,
        role: "user",
        content: content.trim(),
        personaId: targetPersonas[0]?.id,
        attachments,
        // With a mixed group the question itself does go to the cloud.
        privacyLevel: targetPersonas.every(
          (p) =>
            getEffectiveMode(
              settings.privacyMode,
              p,
              resolveModel(conversation.modelId)
            ) === "local"
        )
          ? "local-only"
          : undefined,
      });

      setLoading(true);

      // Send to each persona sequentially through privacy pipeline
      for (const targetPersona of targetPersonas) {
        updateStreamingContent("");
        const model = resolveModel(conversation.modelId);
        await sendSingleMessage(content, targetPersona, model);
      }

      setLoading(false);
    },
    [
      currentConversationId,
      getCurrentConversation,
      personas,
      settings,
      addMessage,
      setLoading,
      updateStreamingContent,
      resolveModel,
      isAirplaneModeActive,
      sendSingleMessage,
    ]
  );

  // ---- Token budget helpers for local inference ----

  /** Rough token estimate for Qwen tokenizer (~3.5 chars per token) */
  const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

  /** ChatML overhead per message: <|im_start|>role\n...<|im_end|>\n ≈ 6 tokens */
  const CHATML_OVERHEAD = 6;

  /** Context sizes per model (must match Rust registry) */
  const MODEL_CTX: Record<string, number> = {
    "qwen3-0.6b": 4096,
    "qwen3-1.7b": 8192,
    "qwen3-4b": 8192,
    "qwen3.5-4b": 16384,
    "qwen3-8b": 16384,
    "gemma4-e2b": 32768,
    "gemma4-e4b": 32768,
  };
  const MAX_GEN: Record<string, number> = {
    "qwen3-0.6b": 1024,
    "qwen3-1.7b": 2048,
    "qwen3-4b": 2048,
    "qwen3.5-4b": 4096,
    "qwen3-8b": 4096,
    "gemma4-e2b": 4096,
    "gemma4-e4b": 4096,
  };

  /** Whether a model uses Gemma-style chat template vs ChatML */
  const isGemmaModel = (modelId: string) => modelId.startsWith("gemma");

  /** Build a short system prompt from the persona */
  function buildSystemPrompt(persona: any): string {
    const name = persona?.name?.toLowerCase() || "";
    if (name.includes("tax"))
      return "You are a tax advisor. Give concise, accurate answers.";
    if (name.includes("legal"))
      return "You are a legal advisor. Give concise, accurate answers.";
    if (name.includes("health"))
      return "You are a health advisor. Give concise, accurate answers.";
    if (name.includes("finance"))
      return "You are a financial advisor. Give concise, accurate answers.";
    if (persona?.systemPrompt) {
      const first = persona.systemPrompt.split(/[.!?\n]/)[0];
      if (first && first.length < 200) return first.trim() + ".";
    }
    return "You are a helpful assistant. Be concise.";
  }

  /** Build a token-budgeted ChatML prompt for local inference */
  function buildLocalPrompt(params: {
    systemMsg: string;
    summary?: string;
    documentContent?: string;
    history: Array<{ role: string; content: string }>;
    userMessage: string;
    modelId: string;
  }): string {
    const ctxSize = MODEL_CTX[params.modelId] ?? 2048;
    const genReserve = MAX_GEN[params.modelId] ?? 384;
    let budget = ctxSize - genReserve;

    // Priority 1: Keep system prompt static across turns for KV prefix cache reuse
    const sysContent = params.systemMsg;
    const sysTokens = estimateTokens(sysContent) + CHATML_OVERHEAD;
    budget -= sysTokens;

    // Priority 2: Current user message (always full)
    const userTokens = estimateTokens(params.userMessage) + CHATML_OVERHEAD;
    budget -= userTokens;

    // Priority 3: Active documents (up to 50% of remaining budget)
    let docBlock = "";
    if (params.documentContent && budget > 100) {
      const docBudget = Math.floor(budget * 0.5);
      const docChars = Math.floor(docBudget * 3.5);
      docBlock =
        params.documentContent.length > docChars
          ? params.documentContent.slice(0, docChars) + "…"
          : params.documentContent;
      budget -= estimateTokens(docBlock) + CHATML_OVERHEAD;
    }

    // Chat template helpers — Gemma uses <start_of_turn>/<end_of_turn>,
    // Qwen/default uses ChatML <|im_start|>/<|im_end|>
    const gemma = isGemmaModel(params.modelId);
    const wrapMsg = (role: string, content: string) =>
      gemma
        ? `<start_of_turn>${role}\n${content}<end_of_turn>\n`
        : `<|im_start|>${role}\n${content}<|im_end|>\n`;
    const thinkDirective = gemma ? "" : " /no_think";

    // Priority 3.5: Rolling summary placed after static system prompt + docs
    // so summary refreshes never bust the token-0 KV prefix cache.
    let summaryBlock = "";
    if (params.summary && budget > 80) {
      summaryBlock = gemma
        ? `<start_of_turn>user\n[Conversation summary so far]: ${params.summary}<end_of_turn>\n<start_of_turn>model\nUnderstood.<end_of_turn>\n`
        : `<|im_start|>system\nConversation summary so far: ${params.summary}<|im_end|>\n`;
      budget -= estimateTokens(summaryBlock);
    }

    // Priority 4: Recent history (fill remaining, newest first)
    const historyBlocks: string[] = [];
    const reversedHistory = [...params.history].reverse();
    for (const msg of reversedHistory) {
      if (msg.content.startsWith("**Airplane Mode Error**")) continue;
      const msgTokens = estimateTokens(msg.content) + CHATML_OVERHEAD;
      if (msgTokens > budget) {
        const availChars = Math.floor((budget - CHATML_OVERHEAD) * 3.5);
        if (availChars > 50) {
          historyBlocks.unshift(
            wrapMsg(msg.role, msg.content.slice(0, availChars) + "…")
          );
        }
        break;
      }
      historyBlocks.unshift(wrapMsg(msg.role, msg.content));
      budget -= msgTokens;
    }

    // Assemble prompt: static system prompt + reference docs + summary + recent history + user turn
    let prompt = wrapMsg(gemma ? "user" : "system", sysContent);
    if (docBlock) {
      prompt += wrapMsg("user", `[Reference document]\n${docBlock}`);
    }
    if (summaryBlock) {
      prompt += summaryBlock;
    }
    prompt += historyBlocks.join("");
    prompt += wrapMsg("user", `${params.userMessage}${thinkDirective}`);
    prompt += gemma ? `<start_of_turn>model\n` : `<|im_start|>assistant\n`;

    return prompt;
  }

  /** Trigger a rolling summary when conversation grows beyond threshold */
  async function maybeUpdateSummary(
    conversationId: string,
    messages: Array<{ role: string; content: string }>,
    modelId: string
  ) {
    // Count assistant messages — summarize every 4
    const assistantCount = messages.filter(
      (m) => m.role === "assistant"
    ).length;
    if (assistantCount < 4 || assistantCount % 4 !== 0) return;

    const { invoke } = await import("@tauri-apps/api/core");

    // Take last 8 messages for summarization
    const recentMsgs = messages.slice(-8);
    const transcript = recentMsgs
      .map((m) => `${m.role}: ${m.content.slice(0, 200)}`)
      .join("\n");

    const gemma = isGemmaModel(modelId);
    const summaryPrompt = gemma
      ? `<start_of_turn>user\nSummarize this conversation in 2-3 sentences. Focus on key topics discussed, decisions made, and the user's situation. Be factual and concise.\n\n${transcript}<end_of_turn>\n<start_of_turn>model\n`
      : `<|im_start|>system\nSummarize this conversation in 2-3 sentences. Focus on key topics discussed, decisions made, and the user's situation. Be factual and concise. /no_think<|im_end|>\n` +
        `<|im_start|>user\n${transcript}<|im_end|>\n` +
        `<|im_start|>assistant\n`;

    try {
      const summary = await invoke<string>("ollama_generate", {
        prompt: summaryPrompt,
        model: modelId,
      });
      const cleaned = summary
        .replace(/<think>[\s\S]*?<\/think>/g, "")
        .replace(/<\/?think>/g, "")
        .trim();
      if (cleaned && cleaned.length > 10) {
        await updateConversationSummary(conversationId, cleaned);
        console.log(
          `[summary] updated (${cleaned.length} chars): ${cleaned.slice(0, 80)}…`
        );
      }
    } catch (err) {
      console.warn("[summary] generation failed (non-fatal):", err);
    }
  }

  /**
   * Send locally only (Airplane Mode) - no cloud requests
   */
  const sendLocalOnly = async (
    content: string,
    targetPersona: any,
    passedModel: any
  ) => {
    const startTime = Date.now();
    const t0 = performance.now();
    const endPreSend = perfSpan("chat:pre-send:local");

    setPrivacyStatus({
      mode: "local",
      icon: "✈️",
      label: "Airplane Mode",
      explanation: "All processing on your machine - no cloud requests",
      hadFallback: false,
    });

    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    let throttledStream: ThrottledUpdater | null = null;

    try {
      console.log(
        `[sendLocalOnly] checking availability… t=${(performance.now() - t0).toFixed(0)}ms`
      );
      const isAvailable = await invoke<boolean>("ollama_is_available");
      if (!isAvailable) {
        throw new Error(
          `${
            isDeviceOnly(targetPersona)
              ? `${targetPersona.name} only runs on your device, so your message was not sent anywhere. It needs a local AI model, and none is downloaded yet.`
              : "No local AI model has been downloaded yet, so your message was not sent anywhere."
          }\n\nTo fix this:\n1. Open Settings (gear icon)\n2. Go to the Models tab\n3. Download a local model\n\nAfter that it works fully offline.`
        );
      }

      const localModelId =
        passedModel?.provider === "ollama"
          ? passedModel.apiModelId
          : settings.localModeModel;

      // Switch the active model in the Rust backend
      console.log(
        `[sendLocalOnly] setting active model: ${localModelId} t=${(performance.now() - t0).toFixed(0)}ms`
      );
      await invoke("set_active_local_model", { modelId: localModelId }).catch(
        (e: unknown) => {
          console.warn(
            "[sendLocalOnly] set_active_local_model failed (will use default):",
            e
          );
        }
      );

      // Gather context for token-budgeted prompt
      const conversation = getCurrentConversation();
      const history = withoutCurrentMessage(getCurrentMessages(), content);
      const activeContexts = contexts.filter((ctx) =>
        conversation?.activeContextIds?.includes(ctx.id)
      );
      const documentContent =
        activeContexts.length > 0
          ? activeContexts
              .map((ctx) => `## ${ctx.name}\n${ctx.content}`)
              .join("\n\n")
          : undefined;


      // --- RAG Knowledge Base Retrieval ---
      let ragDocumentContent = documentContent;
      const localPersonaKbIds = targetPersona?.knowledgeBaseIds || [];
      if (localPersonaKbIds.length > 0) {
        try {
          const kbChunks = await invoke<Array<{
            text: string;
            doc_id: string;
            kb_id: string;
            relevance_score: number | null;
          }>>("search_knowledge", {
            query: content.trim(),
            kbIds: localPersonaKbIds,
            topK: 5,
          });

          if (kbChunks.length > 0) {
            const kbContext = kbChunks
              .map((chunk, i) => "[Source " + (i + 1) + "] " + chunk.text)
              .join("\n\n");
            const kbSection = "## Knowledge Base Context\n" + kbContext;
            ragDocumentContent = ragDocumentContent
              ? ragDocumentContent + "\n\n" + kbSection
              : kbSection;
            console.log("[RAG] Retrieved " + kbChunks.length + " chunks for local inference");
          }
        } catch (err) {
          console.warn("[RAG] Knowledge retrieval failed:", err);
          // Non-fatal - continue without RAG context
        }
      }

      // Tax-knowledge grounding for tax personas (local keyword match).
      const taxGrounding = await getTaxGroundingContext(content, targetPersona);
      if (taxGrounding) {
        ragDocumentContent = ragDocumentContent
          ? ragDocumentContent + "\n\n" + taxGrounding.context
          : taxGrounding.context;
      }

      const fullPrompt = buildLocalPrompt({
        systemMsg: buildSystemPrompt(targetPersona),
        summary: conversation?.summary,
        documentContent: ragDocumentContent,
        history: history.map((m) => ({
          role: m.role === "user" ? "user" : "assistant",
          content: m.content,
        })),
        userMessage: content.trim(),
        modelId: localModelId,
      });

      console.log(
        `[sendLocalOnly] prompt built: ${fullPrompt.length} chars (~${estimateTokens(fullPrompt)} tokens) model=${localModelId} t=${(performance.now() - t0).toFixed(0)}ms`
      );
      endPreSend();
      const endLocalGen = perfSpan("chat:ttft:local");

      // Check if persona has cloud delegation enabled
      const useOrchestration = allowsCloudDelegation(
        settings.privacyMode,
        targetPersona,
        settings
      );
      let response: string | undefined;
      let wasCloudAssisted = false;
      let lastErr: unknown;

      if (useOrchestration) {
        // Use orchestrated generation: local model + optional cloud delegation
        const settings = useSettingsStore.getState().settings;
        // Build redaction terms from the user's PII profile so the question
        // is scrubbed before it ever reaches the cloud.
        let redactionTerms: { label: string; value: string; replacement: string }[] | null = null;
        try {
          // UserProfile uses #[serde(rename_all = "camelCase")] so the key is camelCase
          const profile = await invoke<{ customRedactTerms?: { label: string; value: string; replacement: string }[] } | null>("load_user_profile");
          if (profile?.customRedactTerms?.length) {
            redactionTerms = profile.customRedactTerms;
          }
        } catch { /* non-fatal — proceed without redaction terms */ }

        // GLiNER + profile-wide term redaction of the delegated prompt BEFORE it
        // can reach the cloud. orchestrated_generate applies redactionTerms
        // server-side but NOT GLiNER, so a brand-new PII value appearing only in
        // a delegated turn would otherwise leak. Rehydrate the response locally.
        const { redactForCloud, rehydrateFromCloud } = await import(
          "@/services/cloud-redaction"
        );
        const {
          redacted: safePrompt,
          mappings: orchMappings,
          detectionRan,
        } = await redactForCloud(fullPrompt);

        try {
          const result = await invoke<{
            response: string;
            cloudAssisted: boolean;
            uncertainty: { isUncertain: boolean; confidence: number; reason: string; extractedQuestion: string | null };
            cloudResult?: { cloudResponse: string; success: boolean; modelUsed: string; error?: string; piiRedacted: number };
            localResponse: string;
          }>("orchestrated_generate", {
            prompt: safePrompt,
            enableCloudDelegation: detectionRan || !requiresDetection(targetPersona),
            cloudDelegationThreshold: targetPersona?.cloud_delegation_threshold ?? 0.5,
            apiKey: settings.nebiusApiKey || null,
            apiBaseUrl: settings.nebiusApiEndpoint || null,
            cloudModel: useSettingsStore.getState().getTitleModel()?.apiModelId ?? null,
            redactionTerms,
          });
          // Rehydrate any stable tokens the model echoed back (no-op when none
          // are present, e.g. a purely local response).
          response =
            orchMappings.size > 0
              ? rehydrateFromCloud(result.response, orchMappings)
              : result.response;
          wasCloudAssisted = result.cloudAssisted;
          if (wasCloudAssisted) {
            console.log(
              `[sendLocalOnly] cloud delegation triggered: confidence=${result.uncertainty.confidence.toFixed(2)}, reason=${result.uncertainty.reason}`
            );
          }
        } catch (err) {
          lastErr = err;
          console.warn("[sendLocalOnly] orchestrated_generate failed, falling back to direct:", err);
        }
      }

      let firstTokenMarked = false;
      let streamCancelled = false;

      // Direct local generation (default path, or fallback from orchestration failure)
      if (response === undefined) {
        throttledStream = createThrottledUpdater((text: string) => {
          if (!abortController.signal.aborted) {
            updateStreamingContent(text);
          }
        });

        for (let attempt = 1; attempt <= 3; attempt++) {
          if (abortController.signal.aborted) {
            streamCancelled = true;
            break;
          }

          let accumulated = "";
          let receivedDone = false;
          const onEvent = new Channel<LocalStreamEvent>();
          onEvent.onmessage = (ev) => {
            if (ev.event === "token") {
              if (!firstTokenMarked) {
                endLocalGen();
                firstTokenMarked = true;
              }
              accumulated += ev.data.text;
              throttledStream?.push(stripStreamingThinkTags(accumulated));
            } else if (ev.event === "done") {
              receivedDone = true;
              streamCancelled = ev.data.cancelled;
            }
          };

          try {
            const streamResp = await invoke<string | null>("local_generate_stream", {
              prompt: fullPrompt,
              model: localModelId,
              onEvent,
            });
            if ((streamResp === null || streamResp === undefined) && !receivedDone) {
              // Fallback for test/stubbed environments without local_generate_stream
              response = await invoke<string>("ollama_generate", {
                prompt: fullPrompt,
                model: localModelId,
              });
            } else {
              response = streamResp ?? "";
            }
            break;
          } catch (err) {
            lastErr = err;
            if (abortController.signal.aborted) {
              streamCancelled = true;
              break;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            const isMissingStreamCmd =
              errMsg.toLowerCase().includes("unknown command") ||
              errMsg.toLowerCase().includes("not found");
            if (isMissingStreamCmd) {
              response = await invoke<string>("ollama_generate", {
                prompt: fullPrompt,
                model: localModelId,
              });
              break;
            }
            console.warn(
              `[sendLocalOnly] attempt ${attempt}/3 failed: ${errMsg}`
            );
            if (attempt < 3) {
              const delay = attempt * 2000;
              console.log(`[sendLocalOnly] retrying in ${delay}ms…`);
              await new Promise((r) => setTimeout(r, delay));
            }
          }
        }
      }

      if (abortController.signal.aborted || streamCancelled) {
        throttledStream?.cancel();
        if (!firstTokenMarked) endLocalGen();
        setLoading(false);
        return;
      }

      if (response === undefined) {
        throttledStream?.cancel();
        if (!firstTokenMarked) endLocalGen();
        throw lastErr;
      }
      if (!firstTokenMarked) {
        endLocalGen();
      }

      // Strip Qwen3/Gemma thinking tags from the response
      let cleaned = response;
      cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (cleaned.startsWith("</think>")) {
        cleaned = cleaned.slice("</think>".length).trim();
      }
      if (!cleaned)
        cleaned =
          response.replace(/<\/?think>/g, "").trim() ||
          "(No response generated)";

      console.log(
        `[sendLocalOnly] response received, len=${response.length} cleaned=${cleaned.length} total=${(performance.now() - t0).toFixed(0)}ms`
      );

      const latencyMs = Date.now() - startTime;
      if (throttledStream) {
        throttledStream.flushNow(cleaned);
      } else {
        updateStreamingContent(cleaned);
      }

      try {
        await finalizeStreaming(
          currentConversationId!,
          wasCloudAssisted ? "cloud-assisted" : "local-ollama",
          estimateTokens(fullPrompt),
          estimateTokens(cleaned),
          latencyMs,
          targetPersona?.id,
          taxGrounding
            ? {
                consultedConceptIds: taxGrounding.consultedConceptIds,
                consultedConcepts: taxGrounding.consultedConcepts,
              }
            : undefined
        );

        // Mark the last assistant message with cloudAssisted flag
        if (wasCloudAssisted && currentConversationId) {
          const msgs = getCurrentMessages();
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg?.role === "assistant") {
            lastMsg.cloudAssisted = true;
          }
        }
      } catch (dbErr) {
        console.warn(
          "[sendLocalOnly] finalizeStreaming failed (non-fatal):",
          dbErr
        );
      }

      // Trigger rolling summary in background (non-blocking)
      if (currentConversationId) {
        const updatedMessages = getCurrentMessages();
        maybeUpdateSummary(
          currentConversationId,
          updatedMessages,
          localModelId
        ).catch(() => {});
      }

      setPrivacyStatus({
        mode: "idle",
        icon: wasCloudAssisted ? "☁️" : "✈️",
        label: wasCloudAssisted ? "Cloud-Assisted" : "Airplane Mode",
        explanation: wasCloudAssisted
          ? "Local model was uncertain — anonymized question sent to cloud"
          : "Message processed locally",
        hadFallback: false, // cloud delegation is intentional, not a fallback
      });

      setLoading(false);
    } catch (error) {
      throttledStream?.cancel();
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error("Airplane mode chat error:", errMsg, error);
      setLoading(false);
      updateStreamingContent("");

      addMessage(currentConversationId!, {
        conversationId: currentConversationId!,
        role: "assistant",
        content: `**Airplane Mode Error**\n\n${errMsg || "Failed to process locally. Go to Settings and download the Privacy Engine."}`,
        privacyLevel: "local-only",
      });

      setPrivacyStatus({
        mode: "idle",
        icon: "❌",
        label: "Error",
        explanation:
          error instanceof Error ? error.message : "Local processing failed",
        hadFallback: false,
      });
    } finally {
      if (abortControllerRef.current === abortController) {
        abortControllerRef.current = null;
      }
    }
  };

  /** A legal-platform advisor can only use that platform's models, and vice versa. */
  const modelForPersona = (targetPersona: any, model: any) => {
    if (targetPersona?.preferred_backend !== "normattiva" || model?.provider === "normattiva") {
      return model;
    }
    const { normattivaModels } = useSettingsStore.getState();
    return (
      normattivaModels.find((m) => m.isEnabled && m.id === targetPersona.preferredModelId) ??
      normattivaModels.find((m) => m.isEnabled) ??
      model
    );
  };

  const reportFailure = (error: unknown, personaId?: string) => {
    console.error("Cloud chat error:", error);
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "Failed to get response";
    setLoading(false);
    updateStreamingContent("");
    addMessage(currentConversationId!, {
      conversationId: currentConversationId!,
      role: "assistant",
      content: `Error: ${message}`,
      personaId,
    });
    setPrivacyStatus({
      mode: "idle",
      icon: "❌",
      label: "Error",
      explanation: message,
      hadFallback: false,
    });
  };

  /** Refuse to send. Marked local-only so the refused text never becomes cloud history. */
  const block = (reason: string, targetPersona: any) => {
    setLoading(false);
    addMessage(currentConversationId!, {
      conversationId: currentConversationId!,
      role: "assistant",
      content: `**Not sent, to protect your privacy**\n\n${reason}`,
      personaId: targetPersona?.id,
      privacyLevel: "local-only",
    });
    setPrivacyStatus({
      mode: "blocked",
      icon: "🚫",
      label: "Blocked",
      explanation: reason,
      hadFallback: false,
    });
  };

  /** Put an already prepared (and, where needed, approved) payload on the wire. */
  const streamPayload = async (
    payload: CloudPayload,
    targetPersona: any,
    model: any,
    mode: EffectiveMode,
    reviewed: boolean
  ) => {
    const startTime = Date.now();
    let throttledStream: ThrottledUpdater | null = null;
    try {
      const messages = toChatMessages(payload);
      const { mappings, taxGrounding } = payload;
      const apiModelId =
        model?.apiModelId ||
        getEnabledModels().find((m) => m.provider !== "ollama")?.apiModelId;
      if (!apiModelId) {
        throw new Error("No cloud model is enabled. Pick one in Settings → Models.");
      }

      const ttftStart = "chat:ttft:cloud:start";
      perfMark(ttftStart);
      let gotFirstChunk = false;
      throttledStream = createThrottledUpdater(updateStreamingContent);

      const stream = pickCloudClient(targetPersona, model, settings).streamChatCompletion({
        model: apiModelId,
        messages,
        temperature: targetPersona?.temperature ?? 0.7,
        max_tokens: targetPersona?.maxTokens ?? 4096,
      });

      // Manual iteration: the generator's RETURN value carries citations, exact
      // token usage and quota, which `for await` would discard.
      let fullContent = "";
      let result: Awaited<ReturnType<typeof stream.next>>;
      while (!(result = await stream.next()).done) {
        if (!gotFirstChunk) {
          gotFirstChunk = true;
          perfMeasure("chat:ttft:cloud", ttftStart);
        }
        fullContent += result.value;
        throttledStream.push(
          mappings.size > 0 ? computeSafeStreamingDisplay(fullContent, mappings) : fullContent
        );
      }
      const usage = result.value as Exclude<typeof result.value, string> | undefined;
      const xNormattiva: NormattivaExtension | undefined = usage?.xNormattiva;
      const quota: RateLimitInfo | undefined = usage?.quota;

      // Memory stores keep the placeholders, never the real values.
      const redactedResponse = fullContent;
      if (mappings.size > 0) fullContent = rehydrateFull(fullContent, mappings);
      // Flush before finalizeStreaming, which reads the text from the store.
      throttledStream.flushNow(fullContent);

      await finalizeStreaming(
        currentConversationId!,
        model?.id || settings.defaultModelId,
        usage?.inputTokens ??
          Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4),
        usage?.outputTokens ?? Math.ceil(fullContent.length / 4),
        Date.now() - startTime,
        targetPersona?.id,
        {
          ...(xNormattiva || quota
            ? {
                citations: xNormattiva?.citations,
                costEstimateEur: xNormattiva?.cost_estimate_eur,
                quota,
              }
            : {}),
          ...(taxGrounding
            ? {
                consultedConceptIds: taxGrounding.consultedConceptIds,
                consultedConcepts: taxGrounding.consultedConcepts,
              }
            : {}),
        }
      );

      if (settings.enableMemory) {
        const turns = [
          { role: "user" as const, content: messageText(payload) },
          { role: "assistant" as const, content: redactedResponse },
        ];
        if (settings.useLocalMemory) {
          for (const t of turns) {
            invoke("add_memory", {
              text: t.content,
              conversationId: currentConversationId,
              role: t.role,
            }).catch(() => {});
          }
        } else if (settings.mem0ApiKey && !reviewed) {
          // The user approved a request to the AI provider, not to mem0.
          getMem0Client(settings.mem0ApiKey)
            .addMemories({ messages: turns })
            .catch((error) => console.error("Failed to store memories:", error));
        }
      }

      if (allowsBackgroundCloud(mode, settings)) {
        void maybeGenerateProjectSummary(currentConversationId!, settings, model, targetPersona);
      }

      setPrivacyStatus({
        mode: "idle",
        icon: "✓",
        label: "Complete",
        explanation:
          (payload.detectionRan
            ? "Message sent after removing personal data."
            : "Message sent. Only known terms were removed: Privacy Shield is not installed.") +
          (payload.withheld.unchecked > 0
            ? ` This chat is too long to check in full, so the oldest parts were left out (${payload.withheld.unchecked}).`
            : ""),
        hadFallback: false,
      });
    } catch (error) {
      throttledStream?.cancel();
      reportFailure(error, targetPersona?.id);
    }
  };

  /** Prepare a cloud send: redact, apply the advisor's rules, review if needed. */
  const sendToCloud = async (
    content: string,
    targetPersona: any,
    model: any,
    mode: EffectiveMode
  ) => {
    const endPreSend = perfSpan(`chat:pre-send:${mode}`);
    try {
      const willReview = (detectionRan: boolean) => needsReview(mode, settings, detectionRan);
      let payload = await buildCloudPayload({
        content,
        persona: targetPersona,
        conversation: getCurrentConversation(),
        history: getCurrentMessages(),
        contexts,
        settings,
        willReview,
      });
      if (payload.detectedEntities.length > 0) {
        setLastDetectedEntities(payload.detectedEntities);
      }
      const { usePiiVaultStore } = await import("@/stores/piiVault");
      const redactedValues = new Set(payload.mappings.values());
      for (const entry of usePiiVaultStore.getState().entries) {
        if (redactedValues.has(entry.text)) {
          usePiiVaultStore.getState().incrementUseCount(entry.id);
        }
      }

      if (requiresDetection(targetPersona) && !payload.detectionRan) {
        block(
          payload.messageTooLong
            ? `This message is too long to check for personal data, and ${targetPersona.name} only sends checked messages.\n\nSplit it into shorter messages and try again.`
            : `${targetPersona.name} only sends a message after checking it for personal data, and that check could not run.\n\nOpen **Settings → Privacy & Local → Privacy Guard** and download a model, then send your message again.`,
          targetPersona
        );
        return;
      }

      let processed: ProcessedChatRequest = {
        prompt: messageText(payload),
        backend: "nebius",
        is_safe: true,
        content_mode: "full_text",
      };
      if (mode === "hybrid") {
        processed = await processChatWithPrivacy(messageText(payload), targetPersona);
        if (!processed.is_safe) {
          block(
            `${processed.info || "This advisor's privacy requirements can't be met right now."}\n\nDownload a local model in **Settings → Models**, or change this advisor's privacy settings.`,
            targetPersona
          );
          return;
        }
        payload = withMessage(payload, processed.prompt);
        if (processed.content_mode === "attributes_only") {
          // Only the attributes may leave: no earlier messages, documents or notes.
          payload = withoutSections(payload, [...OPTIONAL_SECTIONS]);
          payload = {
            ...payload,
            taxGrounding: null,
            sections: payload.sections
              .filter((s) => s.kind !== "tax")
              .map((s) =>
                s.kind === "instructions"
                  ? {
                      ...s,
                      content: `${s.content}\n\n[Privacy Mode: User input has been converted to categorical attributes. No personal details are included.]`,
                    }
                  : s
              ),
          };
        }
      }
      endPreSend();

      if (willReview(payload.detectionRan)) {
        setPendingReview({ originalMessage: content, payload, processed, targetPersona, model });
        setPrivacyStatus({
          mode: "pending_review",
          icon: "👁",
          label: "Review",
          explanation: "Review the prompt before sending to cloud",
          attributesCount: processed.attributes_count,
          hadFallback: false,
        });
        setLoading(false);
        return;
      }

      showCloudStatus(processed, payload.detectionRan);
      await streamPayload(payload, targetPersona, model, mode, false);
    } catch (error) {
      reportFailure(error, targetPersona?.id);
    }
  };

  /** Send a reviewed message, optionally with an edited text or fewer sections. */
  const approveAndSend = useCallback(
    async (editedPrompt?: string, excluded: SectionKind[] = []) => {
      if (!pendingReview) return;
      const { processed, targetPersona, model } = pendingReview;
      let payload = withoutSections(pendingReview.payload, excluded);
      if (editedPrompt !== undefined) payload = withMessage(payload, editedPrompt);

      setPendingReview(null);
      setLoading(true);
      updateStreamingContent("");
      showCloudStatus(processed, payload.detectionRan);
      await streamPayload(
        payload,
        targetPersona,
        model,
        getEffectiveMode(settings.privacyMode, targetPersona, model),
        true
      );
    },
    [pendingReview, settings, setLoading, updateStreamingContent]
  );

  /**
   * Cancel a pending review — no cloud request is made. The user message was
   * stored before review; delete it so the cancelled (unredacted) text is not
   * shown as sent nor included as history in a later cloud request. Returns
   * the original text so the caller can put it back in the input.
   */
  const cancelReview = useCallback((): string | undefined => {
    const original = pendingReview?.originalMessage;
    if (original && currentConversationId) {
      const stored = [...getCurrentMessages()]
        .reverse()
        .find((m) => m.role === "user" && m.content === original.trim());
      if (stored) void deleteMessage(currentConversationId, stored.id);
    }
    setPendingReview(null);
    setPrivacyStatus({
      mode: "idle",
      icon: "⚡",
      label: "Ready",
      explanation: "Review cancelled — no data sent to cloud",
      hadFallback: false,
    });
    return original;
  }, [pendingReview, currentConversationId, getCurrentMessages, deleteMessage]);

  const showCloudStatus = (processed: ProcessedChatRequest, detectionRan: boolean) => {
    if (processed.content_mode === "attributes_only") {
      setPrivacyStatus({
        mode: "attributes_only",
        icon: "🔒",
        label: "Max Privacy",
        explanation: `${processed.attributes_count || 0} attributes extracted, no full text sent`,
        attributesCount: processed.attributes_count,
        hadFallback: false,
      });
    } else if (detectionRan) {
      setPrivacyStatus({
        mode: "anonymized",
        icon: "🔐",
        label: "Anonymized",
        explanation: "Personal data removed before sending to the cloud",
        hadFallback: false,
      });
    } else {
      setPrivacyStatus({
        mode: "direct",
        icon: "⚡",
        label: "Direct",
        explanation: "Only known terms are removed: Privacy Shield is not installed",
        hadFallback: false,
      });
    }
  };

  const cancelStream = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    invoke("cancel_local_generation").catch(() => {});
    setLoading(false);
    updateStreamingContent("");
    setPrivacyStatus({
      mode: "idle",
      icon: "⚡",
      label: "Ready",
      explanation: "Waiting for message",
      hadFallback: false,
    });
  }, [setLoading, updateStreamingContent]);

  const clearDetectedEntities = useCallback(() => {
    setLastDetectedEntities([]);
  }, []);

  return {
    sendMessage,
    sendMultiPersonaMessage,
    cancelStream,
    checkPrivacyStatus,
    previewMessage,
    privacyStatus,
    pendingReview,
    approveAndSend,
    cancelReview,
    lastDetectedEntities,
    clearDetectedEntities,
  };
}
