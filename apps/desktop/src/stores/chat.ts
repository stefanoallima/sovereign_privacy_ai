import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Conversation, Message, Project, PersonalContext } from "@/types";
import { db, dbOps, type LocalConversation, type LocalMessage, type LocalProject, type LocalContext } from "@/lib/db";
import { initStorageAdapter } from "@/lib/storage-adapter";
import { perfSpan } from "@/utils/perf";

const inFlightLoads = new Map<string, Promise<void>>();

interface ChatStore {
  // Data
  conversations: Conversation[];
  messages: Record<string, Message[]>;
  projects: Project[];
  contexts: PersonalContext[];

  // Current state
  currentConversationId: string | null;
  isLoading: boolean;
  streamingContent: string;
  isInitialized: boolean;
  loadedConversationIds: Record<string, boolean>;

  // Initialization & lazy message loading
  initialize: () => Promise<void>;
  loadConversationMessages: (conversationId: string) => Promise<void>;

  // Conversation actions
  createConversation: (
    personaId: string,
    modelId: string,
    projectId?: string,
    isIncognito?: boolean
  ) => Promise<string>;
  selectConversation: (id: string | null) => void;
  deleteConversation: (id: string) => Promise<void>;
  updateConversationTitle: (id: string, title: string) => Promise<void>;
  moveToProject: (conversationId: string, projectId: string | null) => Promise<void>;
  updateConversationModel: (id: string, modelId: string) => Promise<void>;
  updateConversationPersona: (id: string, personaId: string) => Promise<void>;
  updateConversationSummary: (id: string, summary: string) => Promise<void>;
  toggleConversationContext: (conversationId: string, contextId: string) => Promise<void>;

  // Message actions
  addMessage: (conversationId: string, message: Omit<Message, "id" | "createdAt">) => Promise<void>;
  updateStreamingContent: (content: string) => void;
  finalizeStreaming: (conversationId: string, modelId: string, inputTokens: number, outputTokens: number, latencyMs: number, personaId?: string, extension?: Pick<Message, 'citations' | 'costEstimateEur' | 'quota' | 'consultedConceptIds' | 'consultedConcepts'>) => Promise<void>;
  approveMessage: (messageId: string) => Promise<void>;
  deleteMessage: (conversationId: string, messageId: string) => Promise<void>;
  linkMessageToCanvas: (messageId: string, canvasDocId: string, canvasIntro: string) => Promise<void>;
  setLoading: (loading: boolean) => void;

  // Project actions
  createProject: (name: string, description: string, color: string) => Promise<string>;
  updateProject: (id: string, updates: Partial<Project>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;

  // Context actions
  createContext: (name: string, content: string) => Promise<string>;
  updateContext: (id: string, updates: Partial<PersonalContext>) => Promise<void>;
  deleteContext: (id: string) => Promise<void>;

  // Selectors
  getCurrentConversation: () => Conversation | undefined;
  getCurrentMessages: () => Message[];
  getConversationsByProject: (projectId: string | null) => Conversation[];
}

// Convert LocalConversation to Conversation
function toConversation(local: LocalConversation): Conversation {
  return {
    id: local.id,
    projectId: local.projectId,
    personaId: local.personaId,
    modelId: local.modelId,
    title: local.title,
    activeContextIds: local.activeContextIds,
    totalTokensUsed: local.totalTokensUsed,
    summary: local.summary,
    createdAt: local.createdAt,
    updatedAt: local.updatedAt,
  };
}

// Convert LocalMessage to Message
function toMessage(local: LocalMessage): Message {
  return {
    id: local.id,
    conversationId: local.conversationId,
    role: local.role,
    content: local.content,
    audioPath: local.audioPath,
    modelId: local.modelId,
    personaId: local.personaId,
    inputTokens: local.inputTokens,
    outputTokens: local.outputTokens,
    latencyMs: local.latencyMs,
    createdAt: local.createdAt || new Date(),
    privacyLevel: local.privacyLevel,
    piiTypesDetected: local.piiTypesDetected,
    approvalStatus: local.approvalStatus,
    canvasDocId: local.canvasDocId,
    canvasIntro: local.canvasIntro,
    attachments: local.attachments,
  };
}

// Convert LocalProject to Project
function toProject(local: LocalProject): Project {
  return {
    id: local.id,
    name: local.name,
    description: local.description,
    color: local.color,
    defaultPersonaId: local.defaultPersonaId,
    defaultContextIds: local.defaultContextIds,
    createdAt: local.createdAt,
    updatedAt: local.updatedAt,
  };
}

// Convert LocalContext to PersonalContext
function toContext(local: LocalContext): PersonalContext {
  return {
    id: local.id,
    name: local.name,
    content: local.content,
    tokenCount: local.tokenCount,
    isDefault: local.isDefault,
    createdAt: local.createdAt,
    updatedAt: local.updatedAt,
  };
}

export const useChatStore = create<ChatStore>()(
  persist(
    (set, get) => ({
      conversations: [],
      messages: {},
      projects: [],
      contexts: [],
      currentConversationId: null,
      isLoading: false,
      streamingContent: "",
      isInitialized: false,
      loadedConversationIds: {},

      // Initialize: Load conversation metadata and ONLY the active conversation's messages
      initialize: async () => {
        if (get().isInitialized) return;
        const endInit = perfSpan("chat:initialize");

        try {
          await initStorageAdapter().catch(() => {});
          // Load metadata from active storage backend (SQLite on Tauri desktop, Dexie otherwise)
          const [convs, projs, ctxs] = await Promise.all([
            dbOps.listConversations
              ? dbOps.listConversations()
              : db.conversations.filter(c => !c.deleted).toArray(),
            dbOps.listProjects
              ? dbOps.listProjects()
              : db.projects.filter(p => !p.deleted).toArray(),
            dbOps.listContexts
              ? dbOps.listContexts()
              : db.contexts.filter(c => !c.deleted).toArray(),
          ]);

          const messagesMap: Record<string, Message[]> = {};
          const loadedIds: Record<string, boolean> = {};
          const activeId = get().currentConversationId;
          if (activeId && convs.some((c) => c.id === activeId)) {
            const msgs = await dbOps.getMessagesByConversation(activeId);
            messagesMap[activeId] = msgs.map(toMessage);
            loadedIds[activeId] = true;
          }

          set({
            conversations: convs.map(toConversation).sort((a, b) =>
              b.updatedAt.getTime() - a.updatedAt.getTime()
            ),
            messages: messagesMap,
            loadedConversationIds: loadedIds,
            projects: projs.map(toProject),
            contexts: ctxs.map(toContext),
            isInitialized: true,
          });
        } catch (error) {
          console.error("Failed to initialize chat store from IndexedDB:", error);
          set({ isInitialized: true });
        } finally {
          endInit();
        }
      },

      loadConversationMessages: async (conversationId) => {
        if (!conversationId) return;
        if (get().loadedConversationIds[conversationId]) return;

        const conv = get().conversations.find((c) => c.id === conversationId);
        if (conv?.isIncognito) {
          set((state) => ({
            loadedConversationIds: {
              ...state.loadedConversationIds,
              [conversationId]: true,
            },
          }));
          return;
        }

        const existingFlight = inFlightLoads.get(conversationId);
        if (existingFlight) return existingFlight;

        const promise = (async () => {
          try {
            const localMsgs = await dbOps.getMessagesByConversation(conversationId);
            const loaded = localMsgs.map(toMessage);
            set((state) => {
              const existing = state.messages[conversationId] || [];
              const seen = new Set(loaded.map((m) => m.id));
              const merged = [...loaded, ...existing.filter((m) => !seen.has(m.id))];
              return {
                messages: {
                  ...state.messages,
                  [conversationId]: merged,
                },
                loadedConversationIds: {
                  ...state.loadedConversationIds,
                  [conversationId]: true,
                },
              };
            });
          } finally {
            inFlightLoads.delete(conversationId);
          }
        })();

        inFlightLoads.set(conversationId, promise);
        return promise;
      },

      // Conversation actions
      createConversation: async (personaId, modelId, projectId, isIncognito) => {
        const id = `conv-${Date.now()}`;
        const now = new Date();

        const conversation: Conversation = {
          id,
          personaId,
          modelId,
          projectId,
          title: isIncognito ? "Incognito Chat" : "New Conversation",
          activeContextIds: [],
          totalTokensUsed: 0,
          isIncognito,
          createdAt: now,
          updatedAt: now,
        };

        // Skip persistence for incognito conversations
        if (!isIncognito) {
          await dbOps.createConversation({
            id,
            projectId,
            personaId,
            modelId,
            title: "New Conversation",
            activeContextIds: [],
            totalTokensUsed: 0,
            createdAt: now,
            updatedAt: now,
          });
        }

        set((state) => ({
          conversations: [conversation, ...state.conversations],
          messages: { ...state.messages, [id]: [] },
          loadedConversationIds: { ...state.loadedConversationIds, [id]: true },
          currentConversationId: id,
        }));

        return id;
      },

      selectConversation: (id) => {
        set({ currentConversationId: id });
        if (id) {
          void get().loadConversationMessages(id);
        }
      },

      deleteConversation: async (id) => {
        const conv = get().conversations.find(c => c.id === id);
        if (!conv?.isIncognito) {
          await dbOps.deleteConversation(id);
        }

        // Clean up associated form fills
        try {
          const { formFillDbOps } = await import('../lib/db');
          await formFillDbOps.deleteFormFillsByConversation(id);
        } catch (e) {
          console.warn('Failed to clean up form fills:', e);
        }

        set((state) => {
          const { [id]: _, ...remainingMessages } = state.messages;
          const { [id]: __, ...remainingLoaded } = state.loadedConversationIds;
          return {
            conversations: state.conversations.filter((c) => c.id !== id),
            messages: remainingMessages,
            loadedConversationIds: remainingLoaded,
            currentConversationId:
              state.currentConversationId === id
                ? null
                : state.currentConversationId,
          };
        });
      },

      updateConversationTitle: async (id, title) => {
        const conv = get().conversations.find(c => c.id === id);
        if (!conv?.isIncognito) {
          await dbOps.updateConversation(id, { title });
        }

        set((state) => ({
          conversations: state.conversations.map((c) =>
            c.id === id ? { ...c, title, updatedAt: new Date() } : c
          ),
        }));
      },

      moveToProject: async (conversationId, projectId) => {
        await dbOps.updateConversation(conversationId, { projectId: projectId ?? undefined });

        set((state) => ({
          conversations: state.conversations.map((c) =>
            c.id === conversationId
              ? { ...c, projectId: projectId ?? undefined, updatedAt: new Date() }
              : c
          ),
        }));

        // Move any canvas documents linked to this conversation to the same project
        const { moveConversationDocuments } = await import('./canvas').then(m => m.useCanvasStore.getState());
        await moveConversationDocuments(conversationId, projectId);
      },

      updateConversationModel: async (id, modelId) => {
        await dbOps.updateConversation(id, { modelId });

        set((state) => ({
          conversations: state.conversations.map((c) =>
            c.id === id ? { ...c, modelId, updatedAt: new Date() } : c
          ),
        }));
      },

      updateConversationPersona: async (id: string, personaId: string) => {
        await dbOps.updateConversation(id, { personaId });

        set((state) => ({
          conversations: state.conversations.map((c) =>
            c.id === id ? { ...c, personaId, updatedAt: new Date() } : c
          ),
        }));
      },

      updateConversationSummary: async (id: string, summary: string) => {
        await dbOps.updateConversation(id, { summary });

        set((state) => ({
          conversations: state.conversations.map((c) =>
            c.id === id ? { ...c, summary, updatedAt: new Date() } : c
          ),
        }));
      },

      toggleConversationContext: async (conversationId, contextId) => {
        const conv = get().conversations.find(c => c.id === conversationId);
        if (!conv) return;

        const hasContext = conv.activeContextIds.includes(contextId);
        const newContextIds = hasContext
          ? conv.activeContextIds.filter((id) => id !== contextId)
          : [...conv.activeContextIds, contextId];

        await dbOps.updateConversation(conversationId, { activeContextIds: newContextIds });

        set((state) => ({
          conversations: state.conversations.map((c) => {
            if (c.id !== conversationId) return c;
            return {
              ...c,
              activeContextIds: newContextIds,
              updatedAt: new Date(),
            };
          }),
        }));
      },

      // Message actions
      deleteMessage: async (conversationId, messageId) => {
        await dbOps.deleteMessage(messageId);
        set((state) => ({
          messages: {
            ...state.messages,
            [conversationId]: (state.messages[conversationId] || []).filter(
              (m) => m.id !== messageId
            ),
          },
        }));
      },

      addMessage: async (conversationId, message) => {
        const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        const now = new Date();

        const newMessage: Message = {
          ...message,
          id,
          createdAt: now,
        };

        // Skip persistence for incognito conversations
        const conv = get().conversations.find(c => c.id === conversationId);
        if (!conv?.isIncognito) {
          if (!get().loadedConversationIds[conversationId]) {
            await get().loadConversationMessages(conversationId);
          }
          await dbOps.createMessage({
            id,
            conversationId,
            role: message.role,
            content: message.content,
            audioPath: message.audioPath,
            modelId: message.modelId,
            personaId: message.personaId,
            inputTokens: message.inputTokens,
            outputTokens: message.outputTokens,
            latencyMs: message.latencyMs,
            createdAt: now,
            privacyLevel: message.privacyLevel,
            piiTypesDetected: message.piiTypesDetected,
            approvalStatus: message.approvalStatus,
            attachments: message.attachments,
          });

          // Update conversation timestamp
          await dbOps.updateConversation(conversationId, {});
        }

        set((state) => ({
          messages: {
            ...state.messages,
            [conversationId]: [
              ...(state.messages[conversationId] || []),
              newMessage,
            ],
          },
          conversations: state.conversations.map((c) =>
            c.id === conversationId ? { ...c, updatedAt: new Date() } : c
          ),
        }));
      },

      updateStreamingContent: (content) => set({ streamingContent: content }),

      finalizeStreaming: async (conversationId, modelId, inputTokens, outputTokens, latencyMs, personaId, extension) => {
        const { streamingContent } = get();
        if (!streamingContent) return;

        const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        const now = new Date();

        const newMessage: Message = {
          id,
          conversationId,
          role: "assistant",
          content: streamingContent,
          modelId,
          personaId,
          inputTokens,
          outputTokens,
          latencyMs,
          createdAt: now,
          // B1: legal citations + cost for a live Normattiva response. In-memory
          // only (not written to dbOps.createMessage — no DB column yet).
          citations: extension?.citations,
          costEstimateEur: extension?.costEstimateEur,
          // Tax-knowledge concepts that grounded this reply (Sources strip).
          consultedConceptIds: extension?.consultedConceptIds,
          consultedConcepts: extension?.consultedConcepts,
          quota: extension?.quota,
        };

        // Skip persistence for incognito conversations
        const conv = get().conversations.find(c => c.id === conversationId);
        if (!conv?.isIncognito) {
          if (!get().loadedConversationIds[conversationId]) {
            await get().loadConversationMessages(conversationId);
          }
          await dbOps.createMessage({
            id,
            conversationId,
            role: "assistant",
            content: streamingContent,
            modelId,
            personaId,
            inputTokens,
            outputTokens,
            latencyMs,
            createdAt: now,
          });

          // Update conversation with new token count
          if (conv) {
            await dbOps.updateConversation(conversationId, {
              totalTokensUsed: conv.totalTokensUsed + inputTokens + outputTokens,
            });
          }
        }

        set((state) => ({
          messages: {
            ...state.messages,
            [conversationId]: [
              ...(state.messages[conversationId] || []),
              newMessage,
            ],
          },
          conversations: state.conversations.map((c) =>
            c.id === conversationId
              ? {
                ...c,
                totalTokensUsed: c.totalTokensUsed + inputTokens + outputTokens,
                updatedAt: new Date(),
              }
              : c
          ),
          streamingContent: "",
          isLoading: false,
        }));
      },

      approveMessage: async (messageId) => {
        await dbOps.updateMessage(messageId, { approvalStatus: 'approved' });

        // Update State
        set((state) => {
          const newMessages = { ...state.messages };
          for (const convoId in newMessages) {
            newMessages[convoId] = newMessages[convoId].map(msg =>
              msg.id === messageId ? { ...msg, approvalStatus: 'approved' } : msg
            );
          }
          return { messages: newMessages };
        });
      },

      linkMessageToCanvas: async (messageId, canvasDocId, canvasIntro) => {
        await dbOps.updateMessage(messageId, { canvasDocId, canvasIntro });
        set((state) => {
          const newMessages = { ...state.messages };
          for (const convoId in newMessages) {
            newMessages[convoId] = newMessages[convoId].map(msg =>
              msg.id === messageId ? { ...msg, canvasDocId, canvasIntro } : msg
            );
          }
          return { messages: newMessages };
        });
      },

      setLoading: (loading) => set({ isLoading: loading }),

      // Project actions
      createProject: async (name, description, color) => {
        const id = `proj-${Date.now()}`;
        const now = new Date();

        const project: Project = {
          id,
          name,
          description,
          color,
          defaultContextIds: [],
          createdAt: now,
          updatedAt: now,
        };

        await dbOps.createProject({
          id,
          name,
          description,
          color,
          defaultContextIds: [],
          createdAt: now,
          updatedAt: now,
        });

        set((state) => ({
          projects: [...state.projects, project],
        }));

        return id;
      },

      updateProject: async (id, updates) => {
        const now = new Date();
        if (dbOps.updateProject) {
          await dbOps.updateProject(id, { ...updates, updatedAt: now });
        } else {
          await db.projects.update(id, { ...updates, updatedAt: now });
        }

        set((state) => ({
          projects: state.projects.map((p) =>
            p.id === id ? { ...p, ...updates, updatedAt: now } : p
          ),
        }));
      },

      deleteProject: async (id) => {
        if (dbOps.deleteProject) {
          await dbOps.deleteProject(id);
        } else {
          await db.projects.delete(id);
        }

        // Update conversations that were in this project
        const convs = get().conversations.filter((c) => c.projectId === id);
        for (const conv of convs) {
          await dbOps.updateConversation(conv.id, { projectId: undefined });
        }

        set((state) => ({
          projects: state.projects.filter((p) => p.id !== id),
          conversations: state.conversations.map((c) =>
            c.projectId === id ? { ...c, projectId: undefined } : c
          ),
        }));
      },

      // Context actions
      createContext: async (name, content) => {
        const id = `ctx-${Date.now()}`;
        const now = new Date();
        // Rough token estimate: ~4 chars per token
        const tokenCount = Math.ceil(content.length / 4);

        const context: PersonalContext = {
          id,
          name,
          content,
          tokenCount,
          isDefault: false,
          createdAt: now,
          updatedAt: now,
        };

        await dbOps.createContext({
          id,
          name,
          content,
          tokenCount,
          isDefault: false,
          createdAt: now,
          updatedAt: now,
        });

        set((state) => ({
          contexts: [...state.contexts, context],
        }));

        return id;
      },

      updateContext: async (id, updates) => {
        const ctx = get().contexts.find(c => c.id === id);
        if (!ctx) return;

        const newContent = updates.content ?? ctx.content;
        const tokenCount = Math.ceil(newContent.length / 4);
        const now = new Date();

        if (dbOps.updateContext) {
          await dbOps.updateContext(id, { ...updates, tokenCount, updatedAt: now });
        } else {
          await db.contexts.update(id, { ...updates, tokenCount, updatedAt: now });
        }

        set((state) => ({
          contexts: state.contexts.map((c) => {
            if (c.id !== id) return c;
            return { ...c, ...updates, tokenCount, updatedAt: now };
          }),
        }));
      },

      deleteContext: async (id) => {
        if (dbOps.deleteContext) {
          await dbOps.deleteContext(id);
        } else {
          await db.contexts.delete(id);
        }

        // Remove context from any conversations
        const convs = get().conversations;
        for (const conv of convs) {
          if (conv.activeContextIds.includes(id)) {
            await dbOps.updateConversation(conv.id, {
              activeContextIds: conv.activeContextIds.filter(cid => cid !== id),
            });
          }
        }

        set((state) => ({
          contexts: state.contexts.filter((c) => c.id !== id),
          conversations: state.conversations.map((conv) => ({
            ...conv,
            activeContextIds: conv.activeContextIds.filter((cid) => cid !== id),
          })),
        }));
      },

      // Selectors
      getCurrentConversation: () => {
        const { conversations, currentConversationId } = get();
        return conversations.find((c) => c.id === currentConversationId);
      },

      getCurrentMessages: () => {
        const { messages, currentConversationId } = get();
        if (!currentConversationId) return [];
        return messages[currentConversationId] || [];
      },

      getConversationsByProject: (projectId) => {
        const { conversations } = get();
        return conversations.filter((c) =>
          projectId === null ? !c.projectId : c.projectId === projectId
        );
      },
    }),
    {
      name: "assistant-chat",
      // Only persist UI state, not data (data is in IndexedDB)
      partialize: (state) => ({
        currentConversationId: state.currentConversationId,
      }),
    }
  )
);
