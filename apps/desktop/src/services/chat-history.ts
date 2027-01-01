/**
 * The user message is stored in the conversation before it is sent, so the
 * current message is the latest user entry in history (followed only by
 * replies from earlier personas in a multi-persona send). Drop it: every send
 * path appends its own (redacted, possibly user-edited) version, and keeping
 * the stored raw copy would duplicate it and bypass edits made in the review
 * panel.
 */
export function withoutCurrentMessage<T extends { role: string; content: string }>(
  history: T[],
  content: string
): T[] {
  let i = history.length - 1;
  while (i >= 0 && history[i].role === "assistant") i--;
  return i >= 0 && history[i].role === "user" && history[i].content === content.trim()
    ? [...history.slice(0, i), ...history.slice(i + 1)]
    : history;
}

interface HistoryTurn {
  role: string;
  content: string;
  modelId?: string;
  privacyLevel?: string;
}

const LOCAL_MODEL_IDS = new Set(["local-ollama", "cloud-assisted"]);

/** A turn that was produced, or sent, under a promise to stay on the device. */
export function isLocalTurn(m: HistoryTurn): boolean {
  return (
    m.privacyLevel === "local-only" ||
    LOCAL_MODEL_IDS.has(m.modelId ?? "") ||
    m.content.startsWith("**Airplane Mode Error**")
  );
}

/**
 * Remove local-only turns before history goes to the cloud. A question answered
 * by a local advisor is local too, even if it was stored before questions were
 * marked.
 */
export function withoutLocalTurns<T extends HistoryTurn>(
  history: T[]
): { shareable: T[]; withheld: number } {
  const shareable = history.filter((m, i) => {
    if (isLocalTurn(m)) return false;
    if (m.role !== "user") return true;
    for (let j = i + 1; j < history.length && history[j].role === "assistant"; j++) {
      if (isLocalTurn(history[j])) return false;
    }
    return true;
  });
  return { shareable, withheld: history.length - shareable.length };
}
