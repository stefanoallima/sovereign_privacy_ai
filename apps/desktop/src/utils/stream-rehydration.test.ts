import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  computeSafeStreamingDisplay,
  createThrottledUpdater,
  rehydrateFull,
} from "./stream-rehydration";

describe("stream-rehydration", () => {
  it("returns raw text unchanged when mappings are empty", () => {
    const mappings = new Map<string, string>();
    expect(computeSafeStreamingDisplay("Hello [PERSON_1", mappings)).toBe(
      "Hello [PERSON_1"
    );
  });

  it("rehydrates complete placeholders immediately", () => {
    const mappings = new Map([["[PERSON_1]", "Alice"]]);
    expect(computeSafeStreamingDisplay("Hello [PERSON_1]!", mappings)).toBe(
      "Hello Alice!"
    );
  });

  it("holds back an incomplete placeholder split across chunks and releases when closed", () => {
    const mappings = new Map([["[PERSON_1]", "Alice"]]);

    // Chunk 1 ends mid-token: "[PERSON_"
    const step1 = computeSafeStreamingDisplay("Hello [PERSON_", mappings);
    expect(step1).toBe("Hello ");

    // Chunk 2 completes the token: "[PERSON_1]"
    const step2 = computeSafeStreamingDisplay("Hello [PERSON_1]!", mappings);
    expect(step2).toBe("Hello Alice!");
  });

  it("does not hold back a stray '[' longer than maxHoldbackChars", () => {
    const mappings = new Map([["[PERSON_1]", "Alice"]]);
    const longTail = "[this is a normal bracketed note that is longer than sixty-four chars";
    const text = `Hi [PERSON_1], ${longTail}`;
    expect(computeSafeStreamingDisplay(text, mappings, 64)).toBe(
      `Hi Alice, ${longTail}`
    );
  });

  it("rehydrateFull replaces all placeholders without holdback", () => {
    const mappings = new Map([
      ["[PERSON_1]", "Alice"],
      ["[CITY_1]", "Amsterdam"],
    ]);
    expect(rehydrateFull("[PERSON_1] lives in [CITY_1].", mappings)).toBe(
      "Alice lives in Amsterdam."
    );
  });
});

describe("createThrottledUpdater", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces multiple pushes into a single flush", () => {
    const flush = vi.fn();
    const updater = createThrottledUpdater(flush, 33);

    updater.push("a");
    updater.push("ab");
    updater.push("abc");

    expect(flush).not.toHaveBeenCalled();

    vi.advanceTimersByTime(35);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith("abc");
  });

  it("flushNow cancels pending timers and delivers the final value synchronously", () => {
    const flush = vi.fn();
    const updater = createThrottledUpdater(flush, 33);

    updater.push("partial");
    updater.flushNow("final complete text");

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith("final complete text");

    // Advancing timers must not emit the old queued value
    vi.advanceTimersByTime(100);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("cancel prevents pending push from flushing", () => {
    const flush = vi.fn();
    const updater = createThrottledUpdater(flush, 33);

    updater.push("partial");
    updater.cancel();

    vi.advanceTimersByTime(100);
    expect(flush).not.toHaveBeenCalled();
  });
});
