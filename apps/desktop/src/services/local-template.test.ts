import { describe, expect, it } from "vitest";
import { localTemplate } from "./local-template";

describe("localTemplate", () => {
  it("turns thinking off the way Qwen4 expects, in past answers too", () => {
    const t = localTemplate("qwen4-35b");
    expect(t.start + t.message("user", "a") + t.message("assistant", "b") + t.ask("c")).toBe(
      "<|im_start|>system\nReasoning effort is set to off.<|im_end|>\n" +
        "<|im_start|>user\na<|im_end|>\n" +
        "<|im_start|>assistant\n<think></think>b<|im_end|>\n" +
        "<|im_start|>user\nc<|im_end|>\n<|im_start|>assistant\n<think></think>"
    );
  });

  it("keeps the Qwen3 format", () => {
    expect(localTemplate("qwen3-4b").ask("hi")).toBe(
      "<|im_start|>user\nhi /no_think<|im_end|>\n<|im_start|>assistant\n"
    );
  });

  it("turns LFM2.5's thinking off with a finished thought", () => {
    expect(localTemplate("lfm2.5-8b").ask("hi")).toBe(
      "<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n" +
        "<think>\nI can answer this directly.\n</think>\n\n"
    );
  });

  it("recognises user-added models without confusing size with version", () => {
    expect(localTemplate("custom-bartowski-Qwen4-35B-A3B-GGUF").start).toContain("Reasoning");
    expect(localTemplate("custom-unsloth-Qwen3-4B-GGUF").start).toBe("");
  });

  it("uses Gemma's own role names", () => {
    const t = localTemplate("gemma4-e4b");
    expect(t.message("assistant", "x")).toBe("<start_of_turn>model\nx<end_of_turn>\n");
    expect(t.message("system", "x")).toBe("<start_of_turn>user\nx<end_of_turn>\n");
  });
});
