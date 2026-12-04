/**
 * Streaming rehydration and rAF/timer-throttled UI update helpers.
 *
 * Prevents placeholder tokens like `[PERSON_1]` from flashing raw on screen when
 * split across SSE chunks (`"[PERSON_"` + `"1]"`), and caps React store writes
 * during high-speed token streaming.
 */

/**
 * Rehydrate every placeholder in `raw` using `mappings` (placeholder -> original).
 */
export function rehydrateFull(raw: string, mappings: Map<string, string>): string {
  if (!raw || mappings.size === 0) return raw;
  let result = raw;
  for (const [placeholder, original] of mappings) {
    if (result.includes(placeholder)) {
      result = result.split(placeholder).join(original);
    }
  }
  return result;
}

/**
 * Compute a safe display string during streaming by holding back any trailing
 * incomplete `[...` placeholder sequence up to `maxHoldbackChars` before
 * running rehydration.
 */
export function computeSafeStreamingDisplay(
  rawAccumulated: string,
  mappings: Map<string, string>,
  maxHoldbackChars = 64
): string {
  if (!rawAccumulated) return "";
  if (mappings.size === 0) return rawAccumulated;

  let safePrefix = rawAccumulated;
  const lastOpen = rawAccumulated.lastIndexOf("[");
  if (lastOpen !== -1) {
    const closeAfter = rawAccumulated.indexOf("]", lastOpen);
    if (closeAfter === -1 && rawAccumulated.length - lastOpen <= maxHoldbackChars) {
      safePrefix = rawAccumulated.slice(0, lastOpen);
    }
  }

  return rehydrateFull(safePrefix, mappings);
}

export interface ThrottledUpdater {
  push: (value: string) => void;
  flushNow: (finalValue?: string) => void;
  cancel: () => void;
}

/**
 * Coalesces rapid `push(value)` calls so `flushFn` runs at most once per
 * animation frame (or `intervalMs` timer fallback in background/Node).
 */
export function createThrottledUpdater(
  flushFn: (val: string) => void,
  intervalMs = 33
): ThrottledUpdater {
  let pendingValue: string | null = null;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const clearScheduled = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const flushPending = () => {
    rafId = null;
    timerId = null;
    if (pendingValue !== null) {
      const val = pendingValue;
      pendingValue = null;
      flushFn(val);
    }
  };

  const isVisibleDocument =
    typeof document === "undefined" || document.visibilityState !== "hidden";

  return {
    push(value: string) {
      pendingValue = value;
      if (rafId !== null || timerId !== null) return;
      if (typeof requestAnimationFrame === "function" && isVisibleDocument) {
        rafId = requestAnimationFrame(flushPending);
      } else {
        timerId = setTimeout(flushPending, intervalMs);
      }
    },

    flushNow(finalValue?: string) {
      clearScheduled();
      const val = finalValue !== undefined ? finalValue : pendingValue;
      pendingValue = null;
      if (val !== null) {
        flushFn(val);
      }
    },

    cancel() {
      clearScheduled();
      pendingValue = null;
    },
  };
}
