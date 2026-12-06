// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invokeMock = vi.fn();
const nextStepMock = vi.fn();
const updateSettingsMock = vi.fn();

let wizardState = {
  choices: {
    privacyMode: "balanced",
    apiKeyConfigured: false,
    apiKeyValue: "",
    defaultPersonaId: null,
    localModelDownloaded: false,
    glinerModelId: null as string | null,
    glinerEnabled: false,
    cloudTrustLevel: null,
    zdrConfirmed: false,
  },
  updateChoices: vi.fn((partial: Record<string, unknown>) => {
    wizardState.choices = { ...wizardState.choices, ...partial };
  }),
  nextStep: nextStepMock,
};

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@/stores/wizard", () => ({
  useWizardStore: () => wizardState,
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    updateSettings: updateSettingsMock,
  }),
}));

import { PrivacyGuardStep } from "./PrivacyGuardStep";

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("PrivacyGuardStep", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    wizardState.choices = {
      ...wizardState.choices,
      glinerModelId: null,
      glinerEnabled: false,
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("marks Privacy Shield ready immediately when download_gliner_model resolves", async () => {
    let downloaded = false;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_gliner_models") {
        return [
          { id: "gliner-small", name: "GLiNER Small", is_downloaded: false },
          { id: "gliner-large-q8", name: "GLiNER Large Q8", is_downloaded: downloaded },
          { id: "gliner-large", name: "GLiNER Large", is_downloaded: false },
        ];
      }
      if (cmd === "download_gliner_model") {
        downloaded = true;
        return null;
      }
      return 0;
    });

    await act(async () => {
      root.render(createElement(PrivacyGuardStep));
    });
    await flushEffects();

    const downloadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Download Balanced")
    );
    expect(downloadBtn).toBeTruthy();

    await act(async () => {
      downloadBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushEffects();

    expect(container.textContent).toContain("Continue with Privacy Shield enabled");
  });

  it("keeps GLiNER enabled when continuing with download in background", async () => {
    let resolveDownload: () => void = () => {};
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "list_gliner_models") {
        return Promise.resolve([
          { id: "gliner-small", name: "GLiNER Small", is_downloaded: false },
          { id: "gliner-large-q8", name: "GLiNER Large Q8", is_downloaded: false },
          { id: "gliner-large", name: "GLiNER Large", is_downloaded: false },
        ]);
      }
      if (cmd === "download_gliner_model") {
        return new Promise<null>((res) => {
          resolveDownload = () => res(null);
        });
      }
      return Promise.resolve(25);
    });

    await act(async () => {
      root.render(createElement(PrivacyGuardStep));
    });
    await flushEffects();

    const downloadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Download Balanced")
    );
    await act(async () => {
      downloadBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushEffects();

    const bgBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Continue — finish download in background")
    );
    expect(bgBtn).toBeTruthy();

    await act(async () => {
      bgBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(wizardState.updateChoices).toHaveBeenCalledWith({
      glinerModelId: "gliner-large-q8",
      glinerEnabled: true,
    });
    expect(updateSettingsMock).toHaveBeenCalledWith({
      glinerEnabled: true,
      glinerModelId: "gliner-large-q8",
    });
    expect(nextStepMock).toHaveBeenCalledTimes(1);

    resolveDownload();
    await flushEffects();
  });
});
