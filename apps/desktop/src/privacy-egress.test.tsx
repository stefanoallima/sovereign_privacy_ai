// @vitest-environment happy-dom
/**
 * End-to-end privacy tests: real stores, real hook, real payload builder, with
 * only the Rust side and the network faked. They check the bytes that leave the
 * app, not internal state, because that is the promise made to users.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";

/* eslint-disable @typescript-eslint/no-explicit-any */
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = "Giulia Bianchi";
const S = vi.hoisted(() => ({
  gliner: true,
  rustPrepare: true,
  decision: {} as Record<string, unknown>,
  calls: [] as { cmd: string; args: any }[],
}));

vi.mock("@tauri-apps/api/core", () => {
  const redact = (t: string, terms: any[], m: Record<string, string>) => {
    for (const x of terms ?? []) {
      if (t.includes(x.value)) {
        t = t.split(x.value).join(x.replacement);
        m[x.replacement] = x.value;
      }
    }
    return t;
  };
  return {
    Channel: class {},
    invoke: async (cmd: string, a: any) => {
      S.calls.push({ cmd, args: a });
      switch (cmd) {
        case "prepare_redacted_payload": {
          if (!S.rustPrepare) throw new Error("unknown command");
          const scan: number[] =
            a.scanIndices ?? (a.runGlinerOnIndex == null ? [] : [a.runGlinerOnIndex]);
          const scans = scan.reduce(
            (n, i) => n + Math.max(1, Math.ceil((a.messages[i].length - 256) / 5744)),
            0
          );
          const found = S.gliner && scan.some((i) => a.messages[i].includes(NAME));
          const known = a.terms.some((t: any) => t.value === NAME);
          const newTerms =
            found && !known ? [{ label: "person", value: NAME, replacement: "[PERSON_1]" }] : [];
          const mappings = {};
          return {
            messages: a.messages.map((t: string) => redact(t, [...a.terms, ...newTerms], mappings)),
            mappings,
            redactionCount: 1,
            detectedEntities: [],
            newTerms,
            glinerRan: S.gliner && scan.length > 0 && scans <= 48,
          };
        }
        case "detect_pii_with_gliner": {
          if (!S.gliner) throw new Error("GLiNER model not loaded");
          const i = a.text.indexOf(NAME);
          return i < 0
            ? []
            : [{ text: NAME, label: "person", confidence: 0.9, start: i, end: i + NAME.length }];
        }
        case "redact_text_command": {
          const mappings = {};
          return { text: redact(a.text, a.terms, mappings), mappings, redaction_count: 0 };
        }
        case "redact_messages_command": {
          const mappings = {};
          const messages = a.messages.map((t: string) => redact(t, a.terms, mappings));
          return { messages, mappings, redaction_count: 0 };
        }
        case "process_chat_with_privacy":
          return {
            prompt: a.text,
            backend: "hybrid",
            model: null,
            is_safe: true,
            content_mode: "full_text",
            info: "",
            ...S.decision,
          };
        case "encrypt_string":
          return Array.from(new TextEncoder().encode(a.plaintext));
        case "decrypt_string":
          return new TextDecoder().decode(Uint8Array.from(a.ciphertext));
        case "ollama_is_available":
          return true;
        case "ollama_generate":
          return "local answer";
        default:
          return null;
      }
    },
  };
});

// happy-dom has no IndexedDB.
vi.mock("@/lib/db", () => {
  const noop = new Proxy({}, { get: () => async () => [] });
  return { db: {}, dbOps: noop, canvasDbOps: noop, formFillDbOps: noop, setDbStorageAdapter: () => {} };
});

let sent: { url: string; body: string }[] = [];
let root: Root;
let host: HTMLElement;
let chat: any;
const wire = () => sent.map((s) => s.body).join("\n");

async function setup(personaId: string, settings: Record<string, unknown> = {}, messages: any[] = []) {
  const { useSettingsStore, useChatStore, usePersonasStore } = (await import("@/stores")) as any;
  const { usePrivacyChat } = await import("@/hooks/usePrivacyChat");
  useSettingsStore.getState().updateSettings({ nebiusApiKey: "test-key-123456", ...settings });
  usePersonasStore.getState().selectPersona(personaId);
  useChatStore.setState({
    conversations: [
      {
        id: "c1",
        personaId,
        modelId: useSettingsStore.getState().settings.defaultModelId,
        title: "t",
        activeContextIds: [],
        totalTokensUsed: 0,
        isIncognito: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    currentConversationId: "c1",
    messages: { c1: messages },
    isInitialized: true,
  });
  function Probe() {
    chat = usePrivacyChat();
    return null;
  }
  await act(async () => root.render(h(Probe)));
  return { useSettingsStore, useChatStore, usePersonasStore };
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 40))));
async function send(text: string) {
  await act(async () => void (await chat.sendMessage(text)));
  await settle();
}
const turn = (id: string, role: string, content: string, extra = {}) => ({
  id,
  conversationId: "c1",
  role,
  content,
  createdAt: new Date(),
  ...extra,
});

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sent = [];
  Object.assign(S, { gliner: true, rustPrepare: true, decision: {}, calls: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    if (String(url).includes("mem0")) return new Response('{"results":[]}', { status: 200 });
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"ok [PERSON_1]"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
      { status: 200 }
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("nothing leaves the device when it must stay local", () => {
  it.each(["health-coach", "cybersecurity-advisor"])(
    "%s never uses the network, whatever mode is selected",
    async (persona) => {
      const { useSettingsStore, useChatStore } = await setup(persona);
      for (const mode of ["cloud", "hybrid", "local"]) {
        await act(async () => useSettingsStore.getState().setPrivacyMode(mode));
        await send("I have diabetes");
      }
      expect(sent).toEqual([]);
      const users = useChatStore.getState().messages.c1.filter((m: any) => m.role === "user");
      expect(users).toHaveLength(3);
      expect(users.every((m: any) => m.privacyLevel === "local-only")).toBe(true);
    }
  );

  it("local-only advisors opened up by the old setup wizard are local again", async () => {
    await setup("health-coach");
    const { usePersonasStore } = (await import("@/stores")) as any;
    const personas = usePersonasStore
      .getState()
      .personas.map((p: any) => ({ ...p, preferred_backend: "nebius" }));
    localStorage.setItem(
      "assistant-personas",
      JSON.stringify({ state: { personas, selectedPersonaId: "health-coach" }, version: 3 })
    );
    await act(async () => void (await usePersonasStore.persist.rehydrate()));
    const backend = (id: string) => usePersonasStore.getState().getPersonaById(id).preferred_backend;
    expect(backend("legal-advisor-it")).toBe("normattiva");
    expect(backend("career-coach")).toBe("nebius");
    await send("I have diabetes");
    expect(sent).toEqual([]);
  });

  it("Local mode ignores an advisor's cloud delegation setting", async () => {
    const { usePersonasStore } = await setup("psychologist", { privacyMode: "local" });
    await act(async () => {
      usePersonasStore.getState().updatePersona("psychologist", { enable_cloud_delegation: true });
      usePersonasStore.getState().selectPersona("psychologist");
    });
    await send("hi");
    expect(sent).toEqual([]);
    expect(S.calls.some((c) => c.cmd === "orchestrated_generate")).toBe(false);
  });

  it("switching from a local advisor to a cloud one does not send the local turns", async () => {
    await setup("career-coach", {}, [
      turn("1", "user", "I have diabetes"),
      turn("2", "assistant", "Eat less sugar", { modelId: "local-ollama" }),
      turn("3", "user", "How do I ask for a raise?"),
      turn("4", "assistant", "Prepare your case", { modelId: "minimax-m3.1-flash" }),
    ]);
    await send("Thanks, and by email?");
    expect(sent).toHaveLength(1);
    expect(wire()).not.toMatch(/diabetes|sugar/);
    expect(wire()).toMatch(/Prepare your case/);
  });

  it("documents made from local answers are not sent as context", async () => {
    await setup("career-coach");
    const { useCanvasStore } = (await import("@/stores/canvas")) as any;
    const doc = { conversationId: "c1", createdAt: new Date(), updatedAt: new Date() };
    useCanvasStore.setState({
      documents: [
        { ...doc, id: "d1", title: "Diet", content: "insulin plan", localOnly: true },
        { ...doc, id: "d2", title: "CV", content: "project manager" },
      ],
    });
    await send("Improve my CV");
    expect(wire()).not.toContain("insulin");
    expect(wire()).toContain("project manager");
  });
});

describe("personal data is removed before the cloud", () => {
  const long = `${"x ".repeat(3100)}signed ${NAME}`;

  for (const rustPrepare of [true, false]) {
    for (const [mode, persona] of [
      ["cloud", "career-coach"],
      ["hybrid", "career-coach"],
      ["cloud", "legal-advisor"],
      ["cloud", "tax-accountant"],
    ]) {
      it.each([
        ["short", `I am ${NAME}`],
        ["long", long],
      ])(
        `${mode} + ${persona}, ${rustPrepare ? "Rust" : "JS fallback"}: %s message`,
        async (_size, text) => {
          S.rustPrepare = rustPrepare;
          await setup(persona, { privacyMode: mode, skipCloudReview: true });
          await send(text);
          expect(sent).toHaveLength(1);
          expect(wire()).not.toContain(NAME);
        }
      );
    }
  }

  it("shows the real name in the answer", async () => {
    const { useChatStore } = await setup("career-coach");
    await send(`I am ${NAME}`);
    expect(useChatStore.getState().messages.c1.at(-1).content).toBe(`ok ${NAME}`);
  });

  it("a required advisor sends nothing when detection cannot run", async () => {
    S.gliner = false;
    const { useChatStore } = await setup("tax-accountant", { skipCloudReview: true });
    await send(`I am ${NAME}`);
    expect(sent).toEqual([]);
    expect(useChatStore.getState().messages.c1.at(-1).content).toMatch(/Privacy Guard/);
  });

  it.each([
    ["many messages", 120, 20],
    ["long messages", 20, 30_000],
  ])("a long chat still works with a required advisor: %s", async (_name, count, size) => {
    const history = Array.from({ length: count }, (_, i) =>
      turn(`${i}`, i % 2 ? "assistant" : "user", `<${i}>${"x".repeat(size)}`, {
        modelId: "minimax-m3.1-flash",
      })
    );
    await setup("tax-accountant", { skipCloudReview: true }, history);
    await send(`I am ${NAME}`);
    expect(sent).toHaveLength(1);
    expect(wire()).not.toContain(NAME);
    expect(wire()).not.toContain("<0>");
    expect(wire()).toContain(`<${count - 1}>`);
    expect(chat.privacyStatus.explanation).toMatch(/oldest parts were left out/);
  });

  it("attributes-only mode sends no earlier messages or documents", async () => {
    S.decision = { content_mode: "attributes_only", prompt: "income: middle" };
    await setup("legal-advisor", { skipCloudReview: true }, [
      turn("1", "user", "earlier words"),
      turn("2", "assistant", "earlier answer", { modelId: "minimax-m3.1-flash" }),
    ]);
    await send("my own words");
    expect(sent).toHaveLength(1);
    expect(wire()).toContain("income: middle");
    expect(wire()).not.toMatch(/earlier words|earlier answer|my own words/);
  });

  it("the refused message is not sent later as history", async () => {
    S.gliner = false;
    const { usePersonasStore } = await setup("tax-accountant", { skipCloudReview: true });
    await send(`I am ${NAME}`);
    await act(async () => usePersonasStore.getState().selectPersona("career-coach"));
    await send("How do I ask for a raise?");
    expect(sent).toHaveLength(1);
    expect(wire()).not.toContain(NAME);
  });

  it("sends nothing when the backend rules the request unsafe", async () => {
    S.decision = { is_safe: false, info: "no model" };
    await setup("legal-advisor", { skipCloudReview: true });
    await send("hello");
    expect(sent).toEqual([]);
  });

  it("without detection, hybrid asks first even if reviews are switched off", async () => {
    S.gliner = false;
    await setup("legal-advisor", { skipCloudReview: true });
    await send(`I am ${NAME}`);
    expect(sent).toEqual([]);
    expect(chat.pendingReview.payload.detectionRan).toBe(false);
  });

  it("does not claim protection when plain cloud runs without detection", async () => {
    S.gliner = false;
    await setup("career-coach");
    await send("hello");
    expect(sent).toHaveLength(1);
    expect(chat.privacyStatus.explanation).toMatch(/not installed/);
  });
});

it("a chat pinned to a model that is no longer served moves to one that is", async () => {
  const { useSettingsStore, useChatStore } = await setup("career-coach");
  const { models, settings } = useSettingsStore.getState();
  const gone = models.find((m: any) => m.isEnabled && m.id !== settings.defaultModelId);
  await act(async () => {
    useChatStore.setState({
      conversations: useChatStore.getState().conversations.map((c: any) => ({ ...c, modelId: gone.id })),
    });
    useSettingsStore.getState().applyServedModels(
      models.filter((m: any) => m.id !== gone.id).map((m: any) => m.apiModelId)
    );
  });
  await send("hello");
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0].body).model).not.toBe(gone.apiModelId);
});

describe("review", () => {
  it("sends exactly what was shown, minus what the user left out", async () => {
    await setup("career-coach", { alwaysReviewBeforeSend: true }, [
      turn("1", "user", "old question"),
      turn("2", "assistant", "old answer", { modelId: "minimax-m3.1-flash" }),
    ]);
    await send("new question");
    expect(sent).toEqual([]);
    const shown = chat.pendingReview.payload.sections;
    await act(async () => void (await chat.approveAndSend("edited question", ["history"])));
    await settle();
    expect(JSON.parse(sent[0].body).messages.map((m: any) => m.content)).toEqual([
      ...shown.filter((s: any) => s.kind === "instructions").map((s: any) => s.content),
      "edited question",
    ]);
  });

  it("mem0 gets nothing before, or despite, a cancelled review", async () => {
    await setup("legal-advisor", {
      enableMemory: true,
      useLocalMemory: false,
      mem0ApiKey: "m",
      alwaysReviewBeforeSend: true,
    });
    await send(`I am ${NAME}`);
    expect(chat.pendingReview.payload.withheld.cloudMemory).toBe(true);
    await act(async () => chat.cancelReview());
    await settle();
    expect(sent).toEqual([]);
  });

  it("mem0 only ever gets redacted text", async () => {
    await setup("career-coach", { enableMemory: true, useLocalMemory: false, mem0ApiKey: "m" });
    await send(`I am ${NAME}`);
    expect(sent.some((s) => s.url.includes("mem0"))).toBe(true);
    expect(wire()).not.toContain(NAME);
  });
});

describe("setup and dialogs", () => {
  it("choosing maximum privacy in the wizard keeps chats on the device", async () => {
    const { useWizardStore } = await import("@/stores/wizard");
    const { SettingsPreview } = await import("@/components/wizard/steps/SettingsPreview");
    useWizardStore
      .getState()
      .updateChoices({ privacyMode: "maximum", defaultPersonaId: "psychologist" } as any);
    await act(async () => root.render(h(SettingsPreview)));
    const button = [...host.querySelectorAll("button")].find((b) =>
      /start using/i.test(b.textContent ?? "")
    )!;
    await act(async () => button.click());
    const { useSettingsStore } = (await import("@/stores")) as any;
    expect(useSettingsStore.getState().settings.privacyMode).toBe("local");
    await act(async () => root.unmount());
    root = createRoot(host);
    await setup("psychologist");
    await send("I feel low");
    expect(sent).toEqual([]);
  });

  it("choosing performance does not open up local-only advisors", async () => {
    const { useWizardStore } = await import("@/stores/wizard");
    const { SettingsPreview } = await import("@/components/wizard/steps/SettingsPreview");
    useWizardStore
      .getState()
      .updateChoices({ privacyMode: "performance", defaultPersonaId: "health-coach" } as any);
    await act(async () => root.render(h(SettingsPreview)));
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((b) => /start using/i.test(b.textContent ?? ""))!
        .click()
    );
    const { usePersonasStore } = (await import("@/stores")) as any;
    expect(
      usePersonasStore.getState().personas.find((p: any) => p.id === "health-coach")
        .preferred_backend
    ).toBe("ollama");
  });

  it("the Normattiva notice can be accepted", async () => {
    vi.stubEnv("VITE_BRAND", "normattiva");
    const { LegalDisclaimer } = await import("@/components/legal/LegalDisclaimer");
    await act(async () => root.render(h(LegalDisclaimer)));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toBe("");
  });

  it("the Normattiva advisor uses a Normattiva model, redacted", async () => {
    vi.stubEnv("VITE_BRAND", "normattiva");
    await setup("legal-advisor-it", { normattivaApiKey: "n", skipCloudReview: true });
    await send(`${NAME}: art. 1456?`);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body).model).toMatch(/normattiva/);
    expect(wire()).not.toContain(NAME);
  });
});
