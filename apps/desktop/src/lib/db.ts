import Dexie, { type Table } from "dexie";
import type { FileAttachment, FormField, UserProfileAddress } from "../types";

export interface LocalConversation {
  id: string;
  projectId?: string;
  personaId: string;
  modelId: string;
  title: string;
  activeContextIds: string[];
  totalTokensUsed: number;
  /** Rolling summary of older conversation turns for local LLM context */
  summary?: string;
  deleted?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocalMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  audioPath?: string;
  modelId?: string;
  personaId?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  privacyLevel?: 'local-only' | 'anonymized' | 'public';
  piiTypesDetected?: string[];
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  canvasDocId?: string;
  canvasIntro?: string;
  attachments?: FileAttachment[];
  deleted?: boolean;
  createdAt?: Date;
}

export interface LocalProject {
  id: string;
  name: string;
  description: string;
  color: string;
  defaultPersonaId?: string;
  defaultContextIds: string[];
  deleted?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocalContext {
  id: string;
  name: string;
  content: string;
  tokenCount: number;
  isDefault: boolean;
  deleted?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocalCanvasDocument {
  id: string;
  projectId?: string;
  conversationId?: string;
  title: string;
  content: string;
  localOnly?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocalFormFill {
  id: string;
  conversationId: string;
  messageId: string;
  templatePath: string;
  templateFilename: string;
  fileType: 'pdf' | 'docx' | 'doc' | 'md' | 'txt';
  fieldMap: FormField[];
  status: 'extracting' | 'filling' | 'reviewing' | 'complete';
  canvasDocId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocalUserProfile {
  id: string;
  fullName?: string;
  dateOfBirth?: string;
  bsn?: string;
  nationality?: string;
  email?: string;
  phone?: string;
  address?: UserProfileAddress;
  employerName?: string;
  employmentType?: 'employed' | 'self-employed' | 'freelancer' | 'retired' | 'student';
  jobTitle?: string;
  incomeBracket?: string;
  bankName?: string;
  iban?: string;
  customFields: Record<string, string>;
}

export interface LocalPersona {
  id: string;
  name: string;
  description: string;
  icon: string;
  systemPrompt: string;
  voiceId: string;
  preferredModelId?: string;
  knowledgeBaseIds: string[];
  temperature: number;
  maxTokens: number;
  isBuiltIn: boolean;
  deleted?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export class AppDatabase extends Dexie {
  conversations!: Table<LocalConversation>;
  messages!: Table<LocalMessage>;
  projects!: Table<LocalProject>;
  contexts!: Table<LocalContext>;
  personas!: Table<LocalPersona>;
  canvasDocuments!: Table<LocalCanvasDocument>;
  formFills!: Table<LocalFormFill>;
  userProfile!: Table<LocalUserProfile>;

  constructor() {
    super("PrivateAssistantDB");

    this.version(1).stores({
      conversations: "id, clientId, userId, projectId, updatedAt, pendingSync, deleted",
      messages: "id, clientId, conversationId, userId, createdAt, pendingSync, deleted",
      projects: "id, clientId, userId, updatedAt, pendingSync, deleted",
      contexts: "id, clientId, userId, updatedAt, pendingSync, deleted",
      personas: "id, clientId, userId, isBuiltIn, updatedAt, pendingSync, deleted",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
      syncState: "id",
    });

    this.version(2).stores({
      canvasDocuments: "id, clientId, userId, projectId, conversationId, updatedAt, pendingSync, deleted",
    });

    // Version 3: drop sync-only tables (Supabase removed)
    this.version(3).stores({
      syncQueue: null,
      syncState: null,
    });

    this.version(4).stores({
      formFills: '&id, conversationId, messageId, status, createdAt',
      userProfile: '&id',
    });
  }
}

export const db = new AppDatabase();

export function generateClientId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

export interface DbStorageBackend {
  listConversations(): Promise<LocalConversation[]>;
  createConversation(conv: Omit<LocalConversation, 'deleted'>): Promise<LocalConversation>;
  updateConversation(id: string, updates: Partial<LocalConversation>): Promise<void>;
  deleteConversation(id: string): Promise<void>;
  createMessage(msg: Omit<LocalMessage, 'deleted'>): Promise<LocalMessage>;
  deleteMessage(id: string): Promise<void>;
  updateMessage(
    id: string,
    updates: Partial<Pick<LocalMessage, 'canvasDocId' | 'canvasIntro' | 'approvalStatus'>>
  ): Promise<void>;
  getMessagesByConversation(conversationId: string): Promise<LocalMessage[]>;
  listProjects(): Promise<LocalProject[]>;
  createProject(project: Omit<LocalProject, 'deleted'>): Promise<LocalProject>;
  updateProject(id: string, updates: Partial<LocalProject>): Promise<void>;
  deleteProject(id: string): Promise<void>;
  listContexts(): Promise<LocalContext[]>;
  createContext(context: Omit<LocalContext, 'deleted'>): Promise<LocalContext>;
  updateContext(id: string, updates: Partial<LocalContext>): Promise<void>;
  deleteContext(id: string): Promise<void>;
  createCanvasDocument(doc: LocalCanvasDocument): Promise<void>;
  updateCanvasDocument(id: string, updates: Partial<LocalCanvasDocument>): Promise<void>;
  deleteCanvasDocument(id: string): Promise<void>;
  getAllCanvasDocuments(): Promise<LocalCanvasDocument[]>;
  createFormFill(formFill: LocalFormFill): Promise<void>;
  updateFormFill(id: string, updates: Partial<LocalFormFill>): Promise<void>;
  getFormFill(id: string): Promise<LocalFormFill | undefined>;
  getFormFillsByConversation(conversationId: string): Promise<LocalFormFill[]>;
  deleteFormFill(id: string): Promise<void>;
  deleteFormFillsByConversation(conversationId: string): Promise<void>;
  saveUserProfile(profile: LocalUserProfile): Promise<void>;
  getUserProfile(): Promise<LocalUserProfile | undefined>;
}

let activeStorageBackend: DbStorageBackend | null = null;

/** Register an alternate storage backend (e.g. Tauri SQLite) for dbOps routing. */
export function setDbStorageAdapter(backend: DbStorageBackend | null): void {
  activeStorageBackend = backend;
}

export const dbOps = {
  async listConversations(): Promise<LocalConversation[]> {
    if (activeStorageBackend) return activeStorageBackend.listConversations();
    return db.conversations.filter(c => !c.deleted).toArray();
  },

  async createConversation(conv: Omit<LocalConversation, 'deleted'>): Promise<LocalConversation> {
    if (activeStorageBackend) return activeStorageBackend.createConversation(conv);
    const full: LocalConversation = { ...conv, deleted: false };
    await db.conversations.add(full);
    return full;
  },

  async updateConversation(id: string, updates: Partial<LocalConversation>): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateConversation(id, updates);
    await db.conversations.update(id, { ...updates, updatedAt: new Date() });
  },

  async deleteConversation(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteConversation(id);
    await db.conversations.delete(id);
    await db.messages.where("conversationId").equals(id).delete();
  },

  async createMessage(msg: Omit<LocalMessage, 'deleted'>): Promise<LocalMessage> {
    if (activeStorageBackend) return activeStorageBackend.createMessage(msg);
    const full: LocalMessage = { ...msg, deleted: false };
    await db.messages.add(full);
    return full;
  },

  /** Hard delete — used for a message whose send was cancelled at review. */
  async deleteMessage(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteMessage(id);
    await db.messages.delete(id);
  },

  async updateMessage(
    id: string,
    updates: Partial<Pick<LocalMessage, 'canvasDocId' | 'canvasIntro' | 'approvalStatus'>>
  ): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateMessage(id, updates);
    await db.messages.update(id, updates);
  },

  async getMessagesByConversation(conversationId: string): Promise<LocalMessage[]> {
    if (activeStorageBackend) return activeStorageBackend.getMessagesByConversation(conversationId);
    return db.messages
      .where("conversationId")
      .equals(conversationId)
      .and((m) => !m.deleted)
      .sortBy("createdAt");
  },

  async listProjects(): Promise<LocalProject[]> {
    if (activeStorageBackend) return activeStorageBackend.listProjects();
    return db.projects.filter(p => !p.deleted).toArray();
  },

  async createProject(project: Omit<LocalProject, 'deleted'>): Promise<LocalProject> {
    if (activeStorageBackend) return activeStorageBackend.createProject(project);
    const full: LocalProject = { ...project, deleted: false };
    await db.projects.add(full);
    return full;
  },

  async updateProject(id: string, updates: Partial<LocalProject>): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateProject(id, updates);
    await db.projects.update(id, { ...updates, updatedAt: new Date() });
  },

  async deleteProject(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteProject(id);
    await db.projects.delete(id);
  },

  async listContexts(): Promise<LocalContext[]> {
    if (activeStorageBackend) return activeStorageBackend.listContexts();
    return db.contexts.filter(c => !c.deleted).toArray();
  },

  async createContext(context: Omit<LocalContext, 'deleted'>): Promise<LocalContext> {
    if (activeStorageBackend) return activeStorageBackend.createContext(context);
    const full: LocalContext = { ...context, deleted: false };
    await db.contexts.add(full);
    return full;
  },

  async updateContext(id: string, updates: Partial<LocalContext>): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateContext(id, updates);
    await db.contexts.update(id, { ...updates, updatedAt: new Date() });
  },

  async deleteContext(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteContext(id);
    await db.contexts.delete(id);
  },

  async createPersona(persona: Omit<LocalPersona, 'deleted'>): Promise<LocalPersona> {
    const full: LocalPersona = { ...persona, deleted: false };
    await db.personas.add(full);
    return full;
  },
};

export const canvasDbOps = {
  async createCanvasDocument(doc: LocalCanvasDocument): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.createCanvasDocument(doc);
    await db.canvasDocuments.add(doc);
  },
  async updateCanvasDocument(id: string, updates: Partial<LocalCanvasDocument>): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateCanvasDocument(id, updates);
    await db.canvasDocuments.update(id, { ...updates, updatedAt: new Date() });
  },
  async deleteCanvasDocument(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteCanvasDocument(id);
    await db.canvasDocuments.delete(id);
  },
  async getAllCanvasDocuments(): Promise<LocalCanvasDocument[]> {
    if (activeStorageBackend) return activeStorageBackend.getAllCanvasDocuments();
    return db.canvasDocuments.toArray();
  },
};


export const formFillDbOps = {
  async createFormFill(formFill: LocalFormFill): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.createFormFill(formFill);
    await db.formFills.add(formFill);
  },
  async updateFormFill(id: string, updates: Partial<LocalFormFill>): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.updateFormFill(id, updates);
    await db.formFills.update(id, { ...updates, updatedAt: new Date() });
  },
  async getFormFill(id: string): Promise<LocalFormFill | undefined> {
    if (activeStorageBackend) return activeStorageBackend.getFormFill(id);
    return db.formFills.get(id);
  },
  async getFormFillsByConversation(conversationId: string): Promise<LocalFormFill[]> {
    if (activeStorageBackend) return activeStorageBackend.getFormFillsByConversation(conversationId);
    return db.formFills.where("conversationId").equals(conversationId).toArray();
  },
  async deleteFormFill(id: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteFormFill(id);
    await db.formFills.delete(id);
  },
  async deleteFormFillsByConversation(conversationId: string): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.deleteFormFillsByConversation(conversationId);
    await db.formFills.where('conversationId').equals(conversationId).delete();
  },
};

export const userProfileDbOps = {
  async saveUserProfile(profile: LocalUserProfile): Promise<void> {
    if (activeStorageBackend) return activeStorageBackend.saveUserProfile(profile);
    await db.userProfile.put({ ...profile, id: "default" });
  },
  async getUserProfile(): Promise<LocalUserProfile | undefined> {
    if (activeStorageBackend) return activeStorageBackend.getUserProfile();
    return db.userProfile.get("default");
  },
};

export default db;
