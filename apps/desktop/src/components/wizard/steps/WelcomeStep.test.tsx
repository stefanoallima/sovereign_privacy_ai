// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invokeMock = vi.fn();
const nextStepMock = vi.fn();

let wizardState = {
  choices: {
    privacyMode: null,
    apiKeyConfigured: false,
    apiKeyValue: "",
    defaultPersonaId: null,
    localModelDownloaded: false,
    glinerModelId: null,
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

import { WelcomeStep } from "./WelcomeStep";

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("WelcomeStep", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    wizardState.choices = {
      ...wizardState.choices,
      localModelDownloaded: false,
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

  it("recognizes already-downloaded model from Rust LocalModelInfo fields (id, is_downloaded)", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_local_models") {
        return [{ id: "qwen3-1.7b", is_downloaded: true, size_bytes: 1200000000 }];
      }
      return null;
    });

    await act(async () => {
      root.render(createElement(WelcomeStep));
    });
    await flushEffects();

    expect(container.textContent).toContain("Qwen3 1.7B — Ready");
    expect(wizardState.updateChoices).toHaveBeenCalledWith({ localModelDownloaded: true });

    const continueBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Continue")
    );
    expect(continueBtn?.disabled).toBe(false);
  });

  it("surfaces download error feedback and keeps retry enabled when download_local_model rejects", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_local_models") {
        return [{ id: "qwen3-1.7b", is_downloaded: false, size_bytes: 1200000000 }];
      }
      if (cmd === "download_local_model") {
        throw new Error("Download failed: network unreachable");
      }
      return null;
    });

    await act(async () => {
      root.render(createElement(WelcomeStep));
    });
    await flushEffects();

    const downloadBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Download Model")
    );
    expect(downloadBtn).toBeTruthy();

    await act(async () => {
      downloadBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushEffects();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("network unreachable");
    expect(container.textContent).toContain("Retry Download");
  });
});
