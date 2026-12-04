/**
 * StorageAdapter — unifies IndexedDB (Dexie, web/Android/E2E) and SQLite (Tauri desktop)
 * behind one interface with an idempotent, checksum-verified one-time migration.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  db,
  setDbStorageAdapter,
  type DbStorageBackend,
  type LocalCanvasDocument,
  type LocalContext,
  type LocalConversation,
  type LocalFormFill,
  type LocalMessage,
  type LocalProject,
  type LocalUserProfile,
} from "./db";

export interface KvRecord {
  collection: string;
  id: string;
  parentId: string | null;
  sortKey: string | null;
  deleted: boolean;
  payload: string;
}

export interface KvImportSummary {
  counts: Record<string, number>;
  total: number;
  checksum: string;
}

export interface StorageAdapter extends DbStorageBackend {
  readonly kind: "dexie" | "sqlite";
  listCanvasDocuments(): Promise<LocalCanvasDocument[]>;
}

export const MIGRATION_SETTING_KEY = "dexie_sqlite_migration_v1";

/**
 * Deterministic 64-bit FNV-1a checksum over sorted, deduplicated `(collection, id)` pairs.
 * Matches Rust `db::kv_bundle_checksum` byte-for-byte.
 */
export function computeBundleChecksum(
  keys: Array<{ collection: string; id: string }>
): string {
  const sorted = [...keys].sort((a, b) => {
    if (a.collection !== b.collection) return a.collection < b.collection ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });

  const encoder = new TextEncoder();
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;

  let prevCol: string | null = null;
  let prevId: string | null = null;
  for (const item of sorted) {
    if (item.collection === prevCol && item.id === prevId) continue;
    prevCol = item.collection;
    prevId = item.id;
    const bytes = encoder.encode(`${item.collection}:${item.id}\n`);
    for (const b of bytes) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(b)) * prime);
    }
  }

  return hash.toString(16).padStart(16, "0");
}

function toIsoOrNull(val: unknown): string | null {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  if (typeof val === "string" && val.length > 0) {
    return val;
  }
  return null;
}

/** Convert ISO date strings back to Date instances on `createdAt` and `updatedAt`. */
export function reviveDates<T>(obj: T): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...rec };
  for (const field of ["createdAt", "updatedAt"] as const) {
    const raw = copy[field];
    if (typeof raw === "string") {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        copy[field] = parsed;
      }
    }
  }
  return copy as T;
}

function parseList<T>(payloads: string[]): T[] {
  const out: T[] = [];
  for (const raw of payloads) {
    try {
      out.push(reviveDates(JSON.parse(raw) as T));
    } catch {
      // Skip malformed row rather than crashing UI boot.
    }
  }
  return out;
}

function parseSingle<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return reviveDates(JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function createDexieStorageAdapter(): StorageAdapter {
  return {
    kind: "dexie",
    async listConversations() {
      return db.conversations.filter((c) => !c.deleted).toArray();
    },
    async createConversation(conv) {
      const full: LocalConversation = { ...conv, deleted: false };
      await db.conversations.add(full);
      return full;
    },
    async updateConversation(id, updates) {
      await db.conversations.update(id, { ...updates, updatedAt: new Date() });
    },
    async deleteConversation(id) {
      await db.conversations.delete(id);
      await db.messages.where("conversationId").equals(id).delete();
    },
    async getMessagesByConversation(conversationId) {
      return db.messages
        .where("conversationId")
        .equals(conversationId)
        .and((m) => !m.deleted)
        .sortBy("createdAt");
    },
    async createMessage(msg) {
      const full: LocalMessage = { ...msg, deleted: false };
      await db.messages.add(full);
      return full;
    },
    async updateMessage(id, updates) {
      await db.messages.update(id, updates);
    },
    async deleteMessage(id) {
      await db.messages.delete(id);
    },
    async listProjects() {
      return db.projects.filter((p) => !p.deleted).toArray();
    },
    async createProject(project) {
      const full: LocalProject = { ...project, deleted: false };
      await db.projects.add(full);
      return full;
    },
    async updateProject(id, updates) {
      await db.projects.update(id, { ...updates, updatedAt: new Date() });
    },
    async deleteProject(id) {
      await db.projects.delete(id);
    },
    async listContexts() {
      return db.contexts.filter((c) => !c.deleted).toArray();
    },
    async createContext(context) {
      const full: LocalContext = { ...context, deleted: false };
      await db.contexts.add(full);
      return full;
    },
    async updateContext(id, updates) {
      await db.contexts.update(id, { ...updates, updatedAt: new Date() });
    },
    async deleteContext(id) {
      await db.contexts.delete(id);
    },
    async listCanvasDocuments() {
      return db.canvasDocuments.toArray();
    },
    async getAllCanvasDocuments() {
      return db.canvasDocuments.toArray();
    },
    async createCanvasDocument(doc) {
      await db.canvasDocuments.add(doc);
    },
    async updateCanvasDocument(id, updates) {
      await db.canvasDocuments.update(id, { ...updates, updatedAt: new Date() });
    },
    async deleteCanvasDocument(id) {
      await db.canvasDocuments.delete(id);
    },
    async createFormFill(ff) {
      await db.formFills.add(ff);
    },
    async updateFormFill(id, updates) {
      await db.formFills.update(id, { ...updates, updatedAt: new Date() });
    },
    async getFormFill(id) {
      return db.formFills.get(id);
    },
    async getFormFillsByConversation(conversationId) {
      return db.formFills.where("conversationId").equals(conversationId).toArray();
    },
    async deleteFormFill(id) {
      await db.formFills.delete(id);
    },
    async deleteFormFillsByConversation(conversationId) {
      await db.formFills.where("conversationId").equals(conversationId).delete();
    },
    async saveUserProfile(profile) {
      await db.userProfile.put({ ...profile, id: "default" });
    },
    async getUserProfile() {
      return db.userProfile.get("default");
    },
  };
}

function makeConvRecord(conv: LocalConversation): KvRecord {
  return {
    collection: "conversations",
    id: conv.id,
    parentId: conv.projectId ?? null,
    sortKey: toIsoOrNull(conv.updatedAt) ?? toIsoOrNull(conv.createdAt),
    deleted: Boolean(conv.deleted),
    payload: JSON.stringify(conv),
  };
}

function makeMsgRecord(msg: LocalMessage): KvRecord {
  return {
    collection: "messages",
    id: msg.id,
    parentId: msg.conversationId,
    sortKey: toIsoOrNull(msg.createdAt),
    deleted: Boolean(msg.deleted),
    payload: JSON.stringify(msg),
  };
}

function makeProjectRecord(project: LocalProject): KvRecord {
  return {
    collection: "projects",
    id: project.id,
    parentId: null,
    sortKey: toIsoOrNull(project.updatedAt) ?? toIsoOrNull(project.createdAt),
    deleted: Boolean(project.deleted),
    payload: JSON.stringify(project),
  };
}

function makeContextRecord(ctx: LocalContext): KvRecord {
  return {
    collection: "contexts",
    id: ctx.id,
    parentId: null,
    sortKey: toIsoOrNull(ctx.updatedAt) ?? toIsoOrNull(ctx.createdAt),
    deleted: Boolean(ctx.deleted),
    payload: JSON.stringify(ctx),
  };
}

function makeCanvasRecord(doc: LocalCanvasDocument): KvRecord {
  return {
    collection: "canvasDocuments",
    id: doc.id,
    parentId: doc.conversationId ?? doc.projectId ?? null,
    sortKey: toIsoOrNull(doc.updatedAt) ?? toIsoOrNull(doc.createdAt),
    deleted: false,
    payload: JSON.stringify(doc),
  };
}

function makeFormFillRecord(ff: LocalFormFill): KvRecord {
  return {
    collection: "formFills",
    id: ff.id,
    parentId: ff.conversationId,
    sortKey: toIsoOrNull(ff.createdAt),
    deleted: false,
    payload: JSON.stringify(ff),
  };
}

function makeUserProfileRecord(profile: LocalUserProfile): KvRecord {
  const normalized: LocalUserProfile = { ...profile, id: "default" };
  return {
    collection: "userProfile",
    id: "default",
    parentId: null,
    sortKey: null,
    deleted: false,
    payload: JSON.stringify(normalized),
  };
}

async function storagePut(record: KvRecord): Promise<void> {
  await invoke("storage_put", { record });
}

async function storageGet<T>(collection: string, id: string): Promise<T | undefined> {
  const raw = await invoke<string | null>("storage_get", { collection, id });
  return parseSingle<T>(raw);
}

async function storageList<T>(
  collection: string,
  parentId: string | null = null,
  includeDeleted = false
): Promise<T[]> {
  const rows = await invoke<string[]>("storage_list", {
    collection,
    parentId,
    includeDeleted,
  });
  return parseList<T>(rows || []);
}

export function createSqliteStorageAdapter(): StorageAdapter {
  return {
    kind: "sqlite",
    async listConversations() {
      return storageList<LocalConversation>("conversations");
    },
    async createConversation(conv) {
      const full: LocalConversation = { ...conv, deleted: false };
      await storagePut(makeConvRecord(full));
      return full;
    },
    async updateConversation(id, updates) {
      const existing = await storageGet<LocalConversation>("conversations", id);
      if (!existing) return;
      const merged: LocalConversation = {
        ...existing,
        ...updates,
        updatedAt: new Date(),
      };
      await storagePut(makeConvRecord(merged));
    },
    async deleteConversation(id) {
      await invoke("storage_delete", { collection: "conversations", id });
      await invoke("storage_delete_by_parent", {
        collection: "messages",
        parentId: id,
      });
    },
    async getMessagesByConversation(conversationId) {
      return storageList<LocalMessage>("messages", conversationId);
    },
    async createMessage(msg) {
      const full: LocalMessage = { ...msg, deleted: false };
      await storagePut(makeMsgRecord(full));
      return full;
    },
    async updateMessage(id, updates) {
      const existing = await storageGet<LocalMessage>("messages", id);
      if (!existing) return;
      const merged: LocalMessage = { ...existing, ...updates };
      await storagePut(makeMsgRecord(merged));
    },
    async deleteMessage(id) {
      await invoke("storage_delete", { collection: "messages", id });
    },
    async listProjects() {
      return storageList<LocalProject>("projects");
    },
    async createProject(project) {
      const full: LocalProject = { ...project, deleted: false };
      await storagePut(makeProjectRecord(full));
      return full;
    },
    async updateProject(id, updates) {
      const existing = await storageGet<LocalProject>("projects", id);
      if (!existing) return;
      const merged: LocalProject = {
        ...existing,
        ...updates,
        updatedAt: new Date(),
      };
      await storagePut(makeProjectRecord(merged));
    },
    async deleteProject(id) {
      await invoke("storage_delete", { collection: "projects", id });
    },
    async listContexts() {
      return storageList<LocalContext>("contexts");
    },
    async createContext(context) {
      const full: LocalContext = { ...context, deleted: false };
      await storagePut(makeContextRecord(full));
      return full;
    },
    async updateContext(id, updates) {
      const existing = await storageGet<LocalContext>("contexts", id);
      if (!existing) return;
      const merged: LocalContext = {
        ...existing,
        ...updates,
        updatedAt: new Date(),
      };
      await storagePut(makeContextRecord(merged));
    },
    async deleteContext(id) {
      await invoke("storage_delete", { collection: "contexts", id });
    },
    async listCanvasDocuments() {
      return storageList<LocalCanvasDocument>("canvasDocuments");
    },
    async getAllCanvasDocuments() {
      return storageList<LocalCanvasDocument>("canvasDocuments");
    },
    async createCanvasDocument(doc) {
      await storagePut(makeCanvasRecord(doc));
    },
    async updateCanvasDocument(id, updates) {
      const existing = await storageGet<LocalCanvasDocument>("canvasDocuments", id);
      if (!existing) return;
      const merged: LocalCanvasDocument = {
        ...existing,
        ...updates,
        updatedAt: new Date(),
      };
      await storagePut(makeCanvasRecord(merged));
    },
    async deleteCanvasDocument(id) {
      await invoke("storage_delete", { collection: "canvasDocuments", id });
    },
    async createFormFill(ff) {
      await storagePut(makeFormFillRecord(ff));
    },
    async updateFormFill(id, updates) {
      const existing = await storageGet<LocalFormFill>("formFills", id);
      if (!existing) return;
      const merged: LocalFormFill = {
        ...existing,
        ...updates,
        updatedAt: new Date(),
      };
      await storagePut(makeFormFillRecord(merged));
    },
    async getFormFill(id) {
      return storageGet<LocalFormFill>("formFills", id);
    },
    async getFormFillsByConversation(conversationId) {
      return storageList<LocalFormFill>("formFills", conversationId);
    },
    async deleteFormFill(id) {
      await invoke("storage_delete", { collection: "formFills", id });
    },
    async deleteFormFillsByConversation(conversationId) {
      await invoke("storage_delete_by_parent", {
        collection: "formFills",
        parentId: conversationId,
      });
    },
    async saveUserProfile(profile) {
      await storagePut(makeUserProfileRecord(profile));
    },
    async getUserProfile() {
      return storageGet<LocalUserProfile>("userProfile", "default");
    },
  };
}

export interface DexieSource {
  conversations: () => Promise<LocalConversation[]>;
  messages: () => Promise<LocalMessage[]>;
  projects: () => Promise<LocalProject[]>;
  contexts: () => Promise<LocalContext[]>;
  canvasDocuments: () => Promise<LocalCanvasDocument[]>;
  formFills: () => Promise<LocalFormFill[]>;
  userProfile: () => Promise<LocalUserProfile[]>;
}

const defaultDexieSource: DexieSource = {
  conversations: () => db.conversations.toArray(),
  messages: () => db.messages.toArray(),
  projects: () => db.projects.toArray(),
  contexts: () => db.contexts.toArray(),
  canvasDocuments: () => db.canvasDocuments.toArray(),
  formFills: () => db.formFills.toArray(),
  userProfile: () => db.userProfile.toArray(),
};

export type MigrationResult =
  | { status: "already-migrated" }
  | { status: "migrated"; summary: KvImportSummary }
  | { status: "failed"; reason: string };

/**
 * Perform a one-time, idempotent, checksum-verified migration from Dexie (IndexedDB)
 * into SQLite `kv_collections`. Never deletes or modifies Dexie tables.
 */
export async function migrateDexieToSqliteIfNeeded(
  dexieSource: DexieSource = defaultDexieSource
): Promise<MigrationResult> {
  try {
    const marker = await invoke<string | null>("get_setting", {
      key: MIGRATION_SETTING_KEY,
    });
    if (marker && marker.length > 0) {
      return { status: "already-migrated" };
    }

    const [convs, msgs, projs, ctxs, docs, forms, profiles] = await Promise.all([
      dexieSource.conversations(),
      dexieSource.messages(),
      dexieSource.projects(),
      dexieSource.contexts(),
      dexieSource.canvasDocuments(),
      dexieSource.formFills(),
      dexieSource.userProfile(),
    ]);

    const records: KvRecord[] = [
      ...convs.map(makeConvRecord),
      ...msgs.map(makeMsgRecord),
      ...projs.map(makeProjectRecord),
      ...ctxs.map(makeContextRecord),
      ...docs.map(makeCanvasRecord),
      ...forms.map(makeFormFillRecord),
      ...profiles.map(makeUserProfileRecord),
    ];

    const expectedChecksum = computeBundleChecksum(records);
    const summary = await invoke<KvImportSummary | null>("storage_import_bundle", {
      records,
    });

    if (
      !summary ||
      summary.total !== records.length ||
      summary.checksum !== expectedChecksum
    ) {
      const reason = !summary
        ? "storage_import_bundle returned empty summary"
        : `verification mismatch (expected total=${records.length}, checksum=${expectedChecksum}; got total=${summary.total}, checksum=${summary.checksum})`;
      console.warn("[storage-adapter] Dexie → SQLite migration aborted:", reason);
      return { status: "failed", reason };
    }

    await invoke("set_setting", {
      key: MIGRATION_SETTING_KEY,
      value: JSON.stringify({
        migratedAt: new Date().toISOString(),
        total: summary.total,
        counts: summary.counts,
        checksum: summary.checksum,
      }),
    });

    return { status: "migrated", summary };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn("[storage-adapter] Dexie → SQLite migration failed:", reason);
    return { status: "failed", reason };
  }
}

const dexieAdapter = createDexieStorageAdapter();
let activeAdapter: StorageAdapter = dexieAdapter;
let initPromise: Promise<StorageAdapter> | null = null;

export function getActiveStorageAdapter(): StorageAdapter {
  return activeAdapter;
}

/**
 * Initialize storage backend: stays on Dexie in browser/Android/tests,
 * and on Tauri desktop verifies migration to SQLite before activating SQLite.
 */
export function initStorageAdapter(): Promise<StorageAdapter> {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const runningInTauri = typeof isTauri === "function" && isTauri();
    if (!runningInTauri) {
      activeAdapter = dexieAdapter;
      setDbStorageAdapter(null);
      return activeAdapter;
    }

    const migration = await migrateDexieToSqliteIfNeeded();
    if (
      migration.status === "migrated" ||
      migration.status === "already-migrated"
    ) {
      activeAdapter = createSqliteStorageAdapter();
      setDbStorageAdapter(activeAdapter);
    } else {
      activeAdapter = dexieAdapter;
      setDbStorageAdapter(null);
    }
    return activeAdapter;
  })();

  return initPromise;
}

export function resetStorageAdapterForTests(): void {
  activeAdapter = dexieAdapter;
  initPromise = null;
  setDbStorageAdapter(null);
}
