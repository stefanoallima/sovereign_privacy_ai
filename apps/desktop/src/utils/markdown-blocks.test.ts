import { describe, it, expect } from "vitest";
import { splitMarkdownBlocks } from "./markdown-blocks";

describe("splitMarkdownBlocks", () => {
  it("returns empty stableBlocks for single-paragraph content", () => {
    const res = splitMarkdownBlocks("Hello world");
    expect(res.stableBlocks).toEqual([]);
    expect(res.activeBlock).toBe("Hello world");
  });

  it("splits completed paragraphs from the active trailing paragraph", () => {
    const content = "First paragraph.\n\nSecond paragraph.\n\nThird partial";
    const res = splitMarkdownBlocks(content);
    expect(res.stableBlocks).toEqual(["First paragraph.", "Second paragraph."]);
    expect(res.activeBlock).toBe("Third partial");
  });

  it("keeps blank lines inside a fenced code block together", () => {
    const content =
      "Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter fence";
    const res = splitMarkdownBlocks(content);
    expect(res.stableBlocks).toEqual([
      "Intro paragraph.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
    expect(res.activeBlock).toBe("After fence");
  });

  it("keeps an unclosed fenced code block with blank lines inside activeBlock while streaming", () => {
    const content = "Intro.\n\n```python\ndef foo():\n\n    return 1";
    const res = splitMarkdownBlocks(content);
    expect(res.stableBlocks).toEqual(["Intro."]);
    expect(res.activeBlock).toBe("```python\ndef foo():\n\n    return 1");
  });
});
