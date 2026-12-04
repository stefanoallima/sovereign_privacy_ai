import { describe, it, expect, vi, beforeEach } from "vitest";

const now = new Date("2026-01-01T00:00:00Z");

const mockConvs = [
  {
    id: "conv-1",
    personaId: "psychologist",
    modelId: "minimax-m2",
    title: "First chat",
    activeContextIds: [],
    totalTokensUsed: 0,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "conv-2",
    personaId: "psychologist",
    modelId: "minimax-m2",
    title: "Second chat",
    activeContextIds: [],
    totalTokensUsed: 0,
    createdAt: now,
    updatedAt: now,
  },
];

const mockMessagesByConv: Record<string, Array<{
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  createdAt: Date;
}>> = {
  "conv-1": [
    {
      id: "m1",
      conversationId: "conv-1",
      role: "user",
      content: "Hello 1",
      createdAt: now,
    },
  ],
  "conv-2": [
    {
      id: "m2",
      conversationId: "conv-2",
      role: "user",
      content: "Hello 2",
      createdAt: now,
    },
  ],
};

const getMessagesByConversationMock = vi.fn(async (convId: string) => {
  return mockMessagesByConv[convId] ?? [];
});

const createMessageMock = vi.fn(async () => {});
const updateConversationMock = vi.fn(async () => {});

vi.mock("@/lib/db", () => ({
  db: {
    conversations: {
      filter: () => ({ toArray: async () => mockConvs }),
    },
    projects: {
      filter: () => ({ toArray: async () => [] }),
    },
    contexts: {
      filter: () => ({ toArray: async () => [] }),
    },
  },
  dbOps: {
    getMessagesByConversation: getMessagesByConversationMock,
    createMessage: createMessageMock,
    updateConversation: updateConversationMock,
  },
}));

describe("useChatStore lazy message loading", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { useChatStore } = await import("./chat");
    useChatStore.setState({
      conversations: [],
      messages: {},
      projects: [],
      contexts: [],
      currentConversationId: "conv-1",
      isLoading: false,
      streamingContent: "",
      isInitialized: false,
      loadedConversationIds: {},
    });
  });

  it("initialize() loads only the active conversation messages, not all conversations", async () => {
    const { useChatStore } = await import("./chat");
    await useChatStore.getState().initialize();

    expect(getMessagesByConversationMock).toHaveBeenCalledTimes(1);
    expect(getMessagesByConversationMock).toHaveBeenCalledWith("conv-1");

    const state = useChatStore.getState();
    expect(state.messages["conv-1"]).toHaveLength(1);
    expect(state.messages["conv-2"]).toBeUndefined();
    expect(state.loadedConversationIds["conv-1"]).toBe(true);
    expect(state.loadedConversationIds["conv-2"]).toBeUndefined();
  });

  it("selectConversation() lazy-loads target messages once and caches them", async () => {
    const { useChatStore } = await import("./chat");
    await useChatStore.getState().initialize();
    vi.clearAllMocks();

    useChatStore.getState().selectConversation("conv-2");
    await vi.waitFor(() => {
      expect(useChatStore.getState().loadedConversationIds["conv-2"]).toBe(true);
    });

    expect(getMessagesByConversationMock).toHaveBeenCalledTimes(1);
    expect(getMessagesByConversationMock).toHaveBeenCalledWith("conv-2");
    expect(useChatStore.getState().messages["conv-2"]?.[0]?.content).toBe("Hello 2");

    // Selecting again must NOT re-query IndexedDB
    useChatStore.getState().selectConversation("conv-1");
    useChatStore.getState().selectConversation("conv-2");
    expect(getMessagesByConversationMock).toHaveBeenCalledTimes(1);
  });

  it("addMessage() loads existing DB messages before appending to an unloaded conversation", async () => {
    const { useChatStore } = await import("./chat");
    useChatStore.setState({ currentConversationId: "conv-1" });
    await useChatStore.getState().initialize();
    vi.clearAllMocks();

    await useChatStore.getState().addMessage("conv-2", {
      conversationId: "conv-2",
      role: "user",
      content: "New message",
    });

    expect(getMessagesByConversationMock).toHaveBeenCalledWith("conv-2");
    const msgs = useChatStore.getState().messages["conv-2"];
    expect(msgs).toHaveLength(2);
    expect(msgs[0].content).toBe("Hello 2");
    expect(msgs[1].content).toBe("New message");
  });
});
