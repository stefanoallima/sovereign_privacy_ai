// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => {
    throw new Error("no tauri");
  },
}));

async function load() {
  return (await import("./settings")).useSettingsStore;
}
type Persisted = { models?: unknown[]; settings: Record<string, unknown> };
async function migrate(old: Persisted) {
  const store = await load();
  const run = store.persist.getOptions().migrate!;
  return (await run(old, 19)) as Persisted & { models: { id: string; apiModelId: string }[] };
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

describe("settings v20", () => {
  it("moves a retired default model to the current one", async () => {
    const out = await migrate({ settings: { defaultModelId: "minimax-m2" } });
    expect(out.settings.defaultModelId).toBe("minimax-m3.1-flash");
  });

  it("drops retired models fetched from Nebius but keeps the user's others", async () => {
    const base = { provider: "nebius", name: "x", isEnabled: true, isDefault: false };
    const out = await migrate({
      models: [
        { ...base, id: "cloud-a", apiModelId: "MiniMaxAI/MiniMax-M3" },
        { ...base, id: "cloud-b", apiModelId: "zai-org/GLM-5.4" },
      ],
      settings: { defaultModelId: "cloud-b" },
    });
    const ids = out.models.map((m) => m.apiModelId);
    expect(ids).not.toContain("MiniMaxAI/MiniMax-M3");
    expect(ids).toContain("zai-org/GLM-5.4");
    expect(out.settings.defaultModelId).toBe("cloud-b");
  });

  it("keeps airplane mode and privacy mode in step", async () => {
    const store = await load();
    const s = () => store.getState().settings;
    store.getState().updateSettings({ airplaneMode: true });
    expect(s().privacyMode).toBe("local");
    store.getState().toggleAirplaneMode();
    expect(s()).toMatchObject({ privacyMode: "cloud", airplaneMode: false });
    store.getState().updateSettings({ privacyMode: "local" });
    expect(s().airplaneMode).toBe(true);
    store.getState().updateSettings({ airplaneModeModel: "qwen3-4b" });
    expect(s().localModeModel).toBe("qwen3-4b");
  });

  it("switches to a model the endpoint serves, and back on when one returns", async () => {
    const store = await load();
    store.getState().applyServedModels(["openai/gpt-oss-120b"]);
    expect(store.getState().settings.defaultModelId).toBe("gpt-oss-120b");
    expect(store.getState().getEnabledModels().map((m) => m.id)).toContain("gpt-oss-120b");
    store.getState().applyServedModels(["openai/gpt-oss-120b", "Qwen/Qwen3.8-27B"]);
    expect(store.getState().models.find((m) => m.id === "qwen3.8-27b")?.isEnabled).toBe(true);
  });

  it("changes nothing if the endpoint serves no model we know", async () => {
    const store = await load();
    const before = store.getState().settings.defaultModelId;
    store.getState().applyServedModels(["someone/else"]);
    store.getState().applyServedModels([]);
    expect(store.getState().settings.defaultModelId).toBe(before);
  });
});
