/**
 * Lightweight opt-in performance telemetry.
 *
 * Enabled automatically in Vite dev builds (`import.meta.env.DEV`) or when
 * `localStorage.getItem("ailocalmind_perf") === "1"` is set in production.
 * Safe in Node/Vitest environments where `performance` or `localStorage` may be
 * absent or partial.
 */

export function isPerfEnabled(): boolean {
  try {
    if (typeof import.meta !== "undefined" && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
      return true;
    }
    if (typeof localStorage !== "undefined" && localStorage.getItem("ailocalmind_perf") === "1") {
      return true;
    }
  } catch {
    // Ignore storage/env access errors
  }
  return false;
}

export function perfMark(name: string): void {
  if (!isPerfEnabled()) return;
  try {
    if (typeof performance !== "undefined" && typeof performance.mark === "function") {
      performance.mark(name);
    }
  } catch {
    // Non-fatal
  }
}

export function perfMeasure(name: string, startMark: string, endMark?: string): number | null {
  if (!isPerfEnabled()) return null;
  try {
    if (typeof performance === "undefined" || typeof performance.measure !== "function") {
      return null;
    }
    if (endMark) {
      performance.measure(name, startMark, endMark);
    } else {
      performance.measure(name, startMark);
    }
    const entries = performance.getEntriesByName(name, "measure");
    const last = entries[entries.length - 1];
    if (last) {
      const ms = Math.round(last.duration * 10) / 10;
      console.debug(`[perf] ${name}: ${ms}ms`);
      return ms;
    }
  } catch {
    // Missing startMark or unsupported browser API — ignore silently
  }
  return null;
}

export function perfSpan(label: string): () => number {
  const enabled = isPerfEnabled();
  const start = enabled && typeof performance !== "undefined" ? performance.now() : 0;
  return () => {
    if (!enabled || typeof performance === "undefined") return 0;
    const elapsed = Math.round((performance.now() - start) * 10) / 10;
    console.debug(`[perf] ${label}: ${elapsed}ms`);
    return elapsed;
  };
}
