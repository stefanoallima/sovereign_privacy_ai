/**
 * Builds everything a chat message sends to the cloud, once.
 *
 * The same sections are shown in the review panel and put on the wire, so what
 * the user approves is exactly what leaves the device. Parts that must stay
 * local are left out here and counted in `withheld` so the panel can say so.
 */

import { invoke } from "@tauri-apps/api/core";
import type { ChatMessage } from "@/services/nebius";
import { getMem0Client } from "@/services/mem0";
import { getTaxGroundingContext } from "@/services/tax-grounding-service";
import { withoutCurrentMessage, withoutLocalTurns, isLocalTurn } from "@/services/chat-history";
import {
  prepareRedactedPayload,
  redactForCloud,
  type GlinerEntity,
} from "@/services/cloud-redaction";
import { selectActiveProfile, useUserContextStore } from "@/stores/userContext";
import type { AppSettings, CanvasDocument, Conversation, Message, PersonalContext } from "@/types";

export type SectionKind =
  | "instructions"
  | "tax"
  | "context"
  | "memory"
  | "knowledge"
  | "history"
  | "canvas"
  | "message";

/** Sections the user can leave out in the review panel. */
export const OPTIONAL_SECTIONS: ReadonlySet<SectionKind> = new Set([
  "context",
  "memory",
  "knowledge",
  "history",
  "canvas",
]);

export interface PayloadSection {
  kind: SectionKind;
  role: ChatMessage["role"];
  /** Exact text that will be sent. */
  content: string;
  /** Number of placeholders in `content`. */
  redactions: number;
}

export interface CloudPayload {
  sections: PayloadSection[];
  /** placeholder -> original value, kept on the device. */
  mappings: Map<string, string>;
  /** placeholder -> what it stands for, e.g. "person name". */
  labels: Map<string, string>;
  /** False when unknown personal data could not be looked for. */
  detectionRan: boolean;
  detectedEntities: GlinerEntity[];
  withheld: {
    historyTurns: number;
    canvasDocs: number;
    cloudMemory: boolean;
    /** Items left out because there was too much text to check for personal data. */
    unchecked: number;
  };
  /** The message alone is too long to check. */
  messageTooLong: boolean;
  taxGrounding: Awaited<ReturnType<typeof getTaxGroundingContext>>;
}

export interface PayloadInput {
  content: string;
  persona: {
    systemPrompt?: string;
    knowledgeBaseIds?: string[];
    anonymization_mode?: string;
  } | null;
  conversation?: Conversation;
  history: Message[];
  contexts: PersonalContext[];
  settings: AppSettings;
  /** Decides, once detection has run on the message, if the user will review. */
  willReview: (detectionRan: boolean) => boolean;
}

// Detection reads 6,000 characters at a time, overlapping by 256, at most 48 times
// per send (MAX_WINDOWS in redaction_commands.rs).
const MAX_SCANS = 48;
const scansNeeded = (text: string) =>
  text.length <= 6000 ? 1 : 1 + Math.ceil((text.length - 6000) / (6000 - 256));

/** Drops the least important sections, oldest first, until all the rest can be checked. */
function dropUncheckable<T extends { kind: SectionKind; content: string }>(
  sections: T[],
  isScanned: (s: T) => boolean
): { kept: T[]; dropped: number } {
  let scans = sections.filter(isScanned).reduce((n, s) => n + scansNeeded(s.content), 0);
  const dropped = new Set<T>();
  for (const kind of ["history", "canvas", "knowledge", "memory", "context"] as const) {
    for (const s of sections) {
      if (scans <= MAX_SCANS) break;
      if (s.kind !== kind || !isScanned(s)) continue;
      dropped.add(s);
      scans -= scansNeeded(s.content);
    }
  }
  return { kept: sections.filter((s) => !dropped.has(s)), dropped: dropped.size };
}

/** How often each placeholder occurs. Placeholders have no fixed format. */
export function countPlaceholders(
  text: string,
  mappings: Map<string, string>
): Map<string, number> {
  const counts = new Map<string, number>();
  // Longest first, and consume matches, in case one is part of another.
  for (const token of [...mappings.keys()].sort((a, b) => b.length - a.length)) {
    const parts = text.split(token);
    if (parts.length > 1) counts.set(token, parts.length - 1);
    text = parts.join("\0");
  }
  return counts;
}

const countRedactions = (text: string, mappings: Map<string, string>) =>
  [...countPlaceholders(text, mappings).values()].reduce((a, b) => a + b, 0);

/** What each placeholder stands for, in words, e.g. "person name". */
function placeholderLabels(mappings: Map<string, string>): Map<string, string> {
  const terms = selectActiveProfile(useUserContextStore.getState())?.customRedactTerms ?? [];
  const known = new Map(terms.map((t) => [t.replacement, t.label]));
  return new Map(
    [...mappings.keys()].map((token) => [
      token,
      (known.get(token) || token.replace(/[[\]]/g, "").replace(/_*\d+_*$/, ""))
        .replace(/_/g, " ")
        .toLowerCase(),
    ])
  );
}

/** Canvas documents for this chat and its project, minus those made on-device. */
export async function shareableCanvasDocs(
  conversation: Conversation | undefined
): Promise<{ docs: CanvasDocument[]; withheld: number }> {
  if (!conversation) return { docs: [], withheld: 0 };
  const { useCanvasStore } = await import("@/stores/canvas");
  const { useChatStore } = await import("@/stores/chat");
  const canvas = useCanvasStore.getState();
  const all = new Map<string, CanvasDocument>();
  for (const d of [
    ...canvas.getDocumentsByConversation(conversation.id),
    ...(conversation.projectId ? canvas.getDocumentsByProject(conversation.projectId) : []),
  ]) {
    all.set(d.id, d);
  }

  const docs: CanvasDocument[] = [];
  const sourceMessages = new Map<string, Message[]>();
  for (const d of all.values()) {
    // Documents saved before `localOnly` existed: filled forms, or answers from a
    // local advisor (found through the message they were made from).
    if (d.localOnly || d.title.startsWith("Filled: ")) continue;
    if (d.conversationId) {
      if (!sourceMessages.has(d.conversationId)) {
        const loaded = useChatStore.getState().messages[d.conversationId];
        sourceMessages.set(
          d.conversationId,
          loaded?.length
            ? loaded
            : ((await import("@/lib/db").then(({ dbOps }) =>
                dbOps.getMessagesByConversation(d.conversationId!)
              )) as Message[])
        );
      }
      const source = sourceMessages.get(d.conversationId)!.find((m) => m.canvasDocId === d.id);
      if (source && isLocalTurn(source)) continue;
    }
    docs.push(d);
  }
  return { docs, withheld: all.size - docs.length };
}

export async function buildCloudPayload(input: PayloadInput): Promise<CloudPayload> {
  const { persona, conversation, settings } = input;
  const content = input.content.trim();
  const raw: Array<Omit<PayloadSection, "redactions">> = [];
  const add = (kind: SectionKind, text: string, role: ChatMessage["role"] = "system") =>
    raw.push({ kind, role, content: text });

  if (persona?.systemPrompt) add("instructions", persona.systemPrompt);

  const taxGrounding = await getTaxGroundingContext(content, persona);
  if (taxGrounding) add("tax", taxGrounding.context);

  const active = input.contexts.filter((c) => conversation?.activeContextIds.includes(c.id));
  if (active.length > 0) {
    const text = active.map((c) => `## ${c.name}\n${c.content}`).join("\n\n");
    add("context", `Here is relevant personal context:\n\n${text}`);
  }

  let cloudMemoryWithheld = false;
  if (settings.enableMemory) {
    try {
      let memories: string[] = [];
      if (settings.useLocalMemory) {
        const found = await invoke<Array<{ text: string }>>("search_memories", {
          query: content,
          topK: 5,
        });
        memories = (found ?? []).map((m) => m.text);
      } else if (settings.mem0ApiKey) {
        // Searching mem0 sends the question to a second cloud service. That must
        // not happen before the user has approved anything.
        const query = await redactForCloud(content);
        if (input.willReview(query.detectionRan)) {
          cloudMemoryWithheld = true;
        } else {
          const found = await getMem0Client(settings.mem0ApiKey).searchMemories({
            query: query.redacted,
            limit: 5,
          });
          memories = found.map((m) => m.memory);
        }
      }
      if (memories.length > 0) {
        const list = memories.map((m, i) => `${i + 1}. ${m}`).join("\n");
        add("memory", `Here are relevant memories about the user:\n\n${list}`);
      }
    } catch (error) {
      console.error("Failed to retrieve memories:", error);
    }
  }

  if (persona?.knowledgeBaseIds?.length) {
    try {
      const chunks = await invoke<Array<{ text: string }>>("search_knowledge", {
        query: content,
        kbIds: persona.knowledgeBaseIds,
        topK: 5,
      });
      if (chunks?.length) {
        const text = chunks.map((c, i) => `[Source ${i + 1}] ${c.text}`).join("\n\n");
        add(
          "knowledge",
          `Relevant knowledge from your knowledge base:\n\n${text}\n\nUse this information to answer the user's question when relevant.`
        );
      }
    } catch (err) {
      console.warn("[RAG] Knowledge retrieval failed:", err);
    }
  }

  const { shareable, withheld: historyTurns } = withoutLocalTurns(
    withoutCurrentMessage(input.history, content)
  );
  for (const m of shareable) add("history", m.content, m.role);

  const canvas = await shareableCanvasDocs(conversation);
  if (canvas.docs.length > 0) {
    const text = canvas.docs.map((d) => `## Canvas: ${d.title}\n${d.content}`).join("\n\n");
    add("canvas", `The following documents are available as project context:\n\n${text}`);
  }

  add("message", content, "user");

  // Known values are removed from every section. Looking for unknown ones is
  // pointless in our own instructions, and optional for context if the user
  // turned that off (but never for an advisor that requires it).
  const scanAll = settings.autoRedactAllContent || persona?.anonymization_mode === "required";
  const isScanned = (s: { kind: SectionKind }) =>
    s.kind === "message" || (scanAll && OPTIONAL_SECTIONS.has(s.kind));
  const { kept, dropped } = dropUncheckable(raw, isScanned);
  const scanIndices = kept.flatMap((s, i) => (isScanned(s) ? [i] : []));
  const prepared = await prepareRedactedPayload(
    kept.map((s) => s.content),
    { scanIndices, useCache: !conversation?.isIncognito }
  );

  return {
    sections: kept.map((s, i) => ({
      ...s,
      content: prepared.messages[i],
      redactions: countRedactions(prepared.messages[i], prepared.mappings),
    })),
    mappings: prepared.mappings,
    labels: placeholderLabels(prepared.mappings),
    detectionRan: prepared.detectionRan,
    detectedEntities: prepared.detectedEntities,
    withheld: {
      historyTurns,
      canvasDocs: canvas.withheld,
      cloudMemory: cloudMemoryWithheld,
      unchecked: dropped,
    },
    messageTooLong: scansNeeded(content) > MAX_SCANS,
    taxGrounding,
  };
}

/** Replace the user's message, e.g. after an edit in the review panel. */
export function withMessage(payload: CloudPayload, content: string): CloudPayload {
  return {
    ...payload,
    sections: payload.sections.map((s) =>
      s.kind === "message"
        ? { ...s, content, redactions: countRedactions(content, payload.mappings) }
        : s
    ),
  };
}

export function withoutSections(
  payload: CloudPayload,
  excluded: readonly SectionKind[]
): CloudPayload {
  return {
    ...payload,
    sections: payload.sections.filter(
      (s) => !(OPTIONAL_SECTIONS.has(s.kind) && excluded.includes(s.kind))
    ),
  };
}

export function messageText(payload: CloudPayload): string {
  return payload.sections.find((s) => s.kind === "message")?.content ?? "";
}

export function toChatMessages(payload: CloudPayload): ChatMessage[] {
  return payload.sections.map(({ role, content }) => ({ role, content }));
}
