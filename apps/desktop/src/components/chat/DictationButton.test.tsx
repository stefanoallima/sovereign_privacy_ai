// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DictationButton } from "./DictationButton";
import * as stt from "@/services/stt";

vi.mock("@/services/stt", () => ({
  getSttStatus: vi.fn(),
  installStt: vi.fn(async () => {}),
  startRecording: vi.fn(async () => {}),
  stopRecording: vi.fn(async () => "wav"),
  cancelRecording: vi.fn(),
  transcribe: vi.fn(async () => "ciao"),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const onText = vi.fn();
const mic = () => host.querySelector<HTMLButtonElement>('[data-testid="dictate"]');
const click = (el: HTMLButtonElement) => act(async () => el.click());

async function render(status: Partial<stt.SttStatus> | null) {
  vi.mocked(stt.getSttStatus).mockResolvedValue(
    status && { supported: true, installed: true, downloadBytes: 67_902_070, ...status }
  );
  await act(async () => root.render(h(DictationButton, { onText })));
}

beforeEach(() => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("DictationButton", () => {
  it("is hidden where dictation isn't available", async () => {
    await render({ supported: false });
    expect(mic()).toBeNull();
  });

  it("downloads only after the user agrees", async () => {
    await render({ installed: false });
    expect(stt.installStt).not.toHaveBeenCalled();
    await click(mic()!);
    expect(host.textContent).toContain("68 MB");
    expect(stt.installStt).not.toHaveBeenCalled();
    await click(host.querySelector('[data-testid="dictate-install"]')!);
    expect(stt.installStt).toHaveBeenCalledOnce();
    await click(mic()!);
    expect(stt.startRecording).toHaveBeenCalledOnce();
  });

  it("records, then hands over the text", async () => {
    await render({});
    await click(mic()!);
    expect(mic()!.getAttribute("aria-label")).toBe("Stop dictation");
    await click(mic()!);
    expect(stt.transcribe).toHaveBeenCalledWith("wav");
    expect(onText).toHaveBeenCalledWith("ciao");
  });

  it("explains a blocked microphone", async () => {
    vi.mocked(stt.startRecording).mockRejectedValueOnce(
      Object.assign(new Error("x"), { name: "NotAllowedError" })
    );
    await render({});
    await click(mic()!);
    expect(host.textContent).toContain("Microphone access is blocked");
  });

  it("turns the microphone off when the chat closes", async () => {
    await render({});
    await click(mic()!);
    await act(async () => root.render(null));
    expect(stt.cancelRecording).toHaveBeenCalled();
  });
});
