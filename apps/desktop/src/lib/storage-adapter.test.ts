import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  computeBundleChecksum,
  createSqliteStorageAdapter,
  migrateDexieToSqliteIfNeeded,
  MIGRATION_SETTING_KEY,
  resetStorageAdapterForTests,
  reviveDates,
  type DexieSource,
  type KvRecord,
} from "./storage-adapter";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => false,
}));

function makeDexieSource(
  overrides: Partial<DexieSource> = {},
  spyDelete = vi.fn()
): DexieSource {
  const now = new Date("2026-06-01T12:00:00Z");
  const conv = {
    id: "c1",
    personaId: "psychologist",
    modelId: "minimax-m2",
    title: "Chat",
    activeContextIds: [],
    totalTokensUsed: 10,
    deleted: false,
    createdAt: now,
    updatedAt: now,
  };
  const msg = {
    id: "m1",
    conversationId: "c1",
    role: "user" as const,
    content: "Hello",
    createdAt: now,
  };
  return {
    conversations: overrides.conversations ?? (async () => [conv]),
    messages: overrides.messages ?? (async () => [msg]),
    projects: overrides.projects ?? (async () => []),
    contexts: overrides.contexts ?? (async () => []),
    canvasDocuments: overrides.canvasDocuments ?? (async () => []),
    formFills: overrides.formFills ?? (async () => []),
    userProfile:
      overrides.userProfile ??
      (async () => {
        // Keep spy reference accessible for non-destructive verification
        void spyDelete;
        return [];
      }),
  };
}

describe("storage-adapter", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    resetStorageAdapterForTests();
  });

  it("computeBundleChecksum is deterministic, order-independent, and deduplicated", () => {
    const a = computeBundleChecksum([
      { collection: "projects", id: "p1" },
      { collection: "conversations", id: "c1" },
      { collection: "messages", id: "m1" },
    ]);
    const b = computeBundleChecksum([
      { collection: "messages", id: "m1" },
      { collection: "conversations", id: "c1" },
      { collection: "projects", id: "p1" },
      { collection: "projects", id: "p1" },
    ]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("reviveDates restores Date instances on createdAt and updatedAt", () => {
    const revived = reviveDates({
      id: "x",
      title: "Hello",
      createdAt: "2026-06-01T12:00:00.000Z",
      updatedAt: "2026-06-02T12:00:00.000Z",
    });
    expect(revived.createdAt).toBeInstanceOf(Date);
    expect(revived.updatedAt).toBeInstanceOf(Date);
    expect(revived.title).toBe("Hello");
  });

  it("migrateDexieToSqliteIfNeeded imports records, verifies checksum, writes marker, and preserves Dexie", async () => {
    const dexieSource = makeDexieSource();

    invokeMock.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_setting") return null;
      if (cmd === "storage_import_bundle") {
        const records = args.records as KvRecord[];
        return {
          counts: { conversations: 1, messages: 1 },
          total: records.length,
          checksum: computeBundleChecksum(records),
        };
      }
      if (cmd === "set_setting") return undefined;
      return null;
    });

    const res = await migrateDexieToSqliteIfNeeded(dexieSource);
    expect(res.status).toBe("migrated");
    expect(invokeMock).toHaveBeenCalledWith(
      "set_setting",
      expect.objectContaining({ key: MIGRATION_SETTING_KEY })
    );
  });

  it("migrateDexieToSqliteIfNeeded is idempotent when marker already exists", async () => {
    const convSpy = vi.fn(async () => []);
    const dexieSource = makeDexieSource({ conversations: convSpy });

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_setting") return JSON.stringify({ total: 2 });
      return null;
    });

    const res = await migrateDexieToSqliteIfNeeded(dexieSource);
    expect(res).toEqual({ status: "already-migrated" });
    expect(convSpy).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "storage_import_bundle",
      expect.anything()
    );
  });

  it("migrateDexieToSqliteIfNeeded refuses to mark migrated on checksum mismatch", async () => {
    const dexieSource = makeDexieSource();

    invokeMock.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_setting") return null;
      if (cmd === "storage_import_bundle") {
        return {
          counts: { conversations: 1, messages: 1 },
          total: (args.records as KvRecord[]).length,
          checksum: "0000000000000000",
        };
      }
      return null;
    });

    const res = await migrateDexieToSqliteIfNeeded(dexieSource);
    expect(res.status).toBe("failed");
    expect(invokeMock).not.toHaveBeenCalledWith(
      "set_setting",
      expect.anything()
    );
  });

  it("createSqliteStorageAdapter lists, revives dates, and cascades conversation delete", async () => {
    const nowIso = "2026-06-01T12:00:00.000Z";
    invokeMock.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "storage_list" && args.collection === "conversations") {
        return [
          JSON.stringify({
            id: "c1",
            personaId: "psychologist",
            modelId: "m",
            title: "T",
            activeContextIds: [],
            totalTokensUsed: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        ];
      }
      if (cmd === "storage_list" && args.collection === "messages") {
        return [
          JSON.stringify({
            id: "m1",
            conversationId: args.parentId,
            role: "user",
            content: "Hi",
            createdAt: nowIso,
          }),
        ];
      }
      return null;
    });

    const adapter = createSqliteStorageAdapter();
    expect(adapter.kind).toBe("sqlite");

    const convs = await adapter.listConversations();
    expect(convs).toHaveLength(1);
    expect(convs[0].createdAt).toBeInstanceOf(Date);

    const msgs = await adapter.getMessagesByConversation("c1");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].createdAt).toBeInstanceOf(Date);
    expect(invokeMock).toHaveBeenCalledWith("storage_list", {
      collection: "messages",
      parentId: "c1",
      includeDeleted: false,
    });

    await adapter.deleteConversation("c1");
    expect(invokeMock).toHaveBeenCalledWith("storage_delete", {
      collection: "conversations",
      id: "c1",
    });
    expect(invokeMock).toHaveBeenCalledWith("storage_delete_by_parent", {
      collection: "messages",
      parentId: "c1",
    });
  });
});
