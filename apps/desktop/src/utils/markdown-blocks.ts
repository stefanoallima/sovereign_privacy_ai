/**
 * Split streaming markdown into completed top-level blocks (`stableBlocks`) and
 * the currently growing tail (`activeBlock`) so memoized completed blocks do
 * not need to be re-parsed on every streamed token.
 *
 * Tracks fenced code blocks (``` or ~~~) so blank lines inside a code block
 * never split the fence, and an unclosed fence keeps everything from its
 * opening line onward inside `activeBlock`.
 */
export function splitMarkdownBlocks(content: string): {
  stableBlocks: string[];
  activeBlock: string;
} {
  if (!content) {
    return { stableBlocks: [], activeBlock: "" };
  }

  const lines = content.split("\n");
  const blocks: string[] = [];
  let blockStart = 0;
  let inFence = false;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();

    if (!inFence) {
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (fenceMatch) {
        inFence = true;
        fenceChar = fenceMatch[1][0] as "`" | "~";
        fenceLen = fenceMatch[1].length;
        continue;
      }

      // Blank line outside a fence closes the current block
      if (trimmed === "" && i > blockStart) {
        const block = lines.slice(blockStart, i).join("\n");
        if (block.trim().length > 0) {
          blocks.push(block);
        }
        // Skip consecutive blank lines so next block starts on content
        let next = i + 1;
        while (next < lines.length && lines[next].trim() === "") {
          next++;
        }
        blockStart = next;
        i = next - 1;
      }
    } else if (fenceChar) {
      // Closing fence: same char, at least fenceLen chars, nothing else on line
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  if (blockStart < lines.length) {
    const tail = lines.slice(blockStart).join("\n");
    if (tail.length > 0) {
      blocks.push(tail);
    }
  }

  if (blocks.length <= 1) {
    return { stableBlocks: [], activeBlock: content };
  }

  const activeBlock = blocks[blocks.length - 1];
  const stableBlocks = blocks.slice(0, -1);
  return { stableBlocks, activeBlock };
}
