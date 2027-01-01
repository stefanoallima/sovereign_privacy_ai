/**
 * Cloud Redaction — the single chokepoint for PII leaving the machine.
 *
 * INVARIANT: every payload bound for a cloud LLM API MUST pass through
 * `redactForCloud`. PII is resolved against the ONE profile-wide registry
 * (`customRedactTerms` + `ensureRedactTerm`), so the same value always maps to
 * the same token across every conversation and document — preserving narrative
 * and situational consistency for the model, and never leaking raw PII.
 *
 * Pattern at every call site: redact -> send -> rehydrate the response with the
 * returned mappings (responses/derived text shown or stored locally get the
 * real values back; only tokens ever go to the cloud).
 *
 * ENFORCEMENT: the invariant is not left to convention. The OpenAI-compatible
 * client (`services/nebius.ts`) runs `redactKnownTerms` on every outbound message
 * as a mandatory egress backstop, so a call site that forgets to redact cannot
 * leak already-known PII.
 */

import { invoke } from "@tauri-apps/api/core";
import { jsFallbackRedact } from "./redact-fallback";

export interface CloudRedaction {
  /** Text with PII replaced by stable, profile-wide tokens. */
  redacted: string;
  /** token -> original value, for rehydrating the response locally. */
  mappings: Map<string, string>;
  /**
   * True only if the neural detector scanned the whole text. When false, only
   * already-known and fixed-format values were removed.
   */
  detectionRan: boolean;
}

// GLiNER (ONNX) has a bounded context window; long text is scanned in overlapping
// windows of this size (see `glinerWindows`) rather than skipped, so novel PII deep
// in a long document (e.g. a legal PDF) is still caught.
const GLINER_MAX_CHARS = 6000;

// Cap total windows so a pathologically long document can't trigger unbounded
// sequential GLiNER (ONNX) inferences. Beyond this, the tail relies on term-matching.
const MAX_GLINER_WINDOWS = 48;

export interface GlinerEntity {
  text: string;
  label: string;
  start: number;
  end: number;
}

/**
 * Split `text` into overlapping windows no larger than the GLiNER context limit so
 * the WHOLE document is scanned. The overlap catches an entity that would otherwise
 * straddle a window boundary. Short text yields a single full-text window.
 */
export function glinerWindows(
  text: string,
  windowSize: number = GLINER_MAX_CHARS,
  overlap = 256,
  maxWindows: number = MAX_GLINER_WINDOWS
): Array<{ offset: number; chunk: string }> {
  if (text.length <= windowSize) return [{ offset: 0, chunk: text }];
  const step = Math.max(1, windowSize - overlap);
  const windows: Array<{ offset: number; chunk: string }> = [];
  for (let offset = 0; offset < text.length && windows.length < maxWindows; offset += step) {
    windows.push({ offset, chunk: text.slice(offset, offset + windowSize) });
    if (offset + windowSize >= text.length) break;
  }
  return windows;
}

/**
 * Keep only non-overlapping entities (interval scheduling, preferring longer spans)
 * so the position-based replacement can't corrupt text: a boundary-truncated entity
 * detected in two overlapping windows can otherwise yield overlapping ranges.
 */
export function dropOverlappingEntities(entities: GlinerEntity[]): GlinerEntity[] {
  const sorted = [...entities].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start)
  );
  const kept: GlinerEntity[] = [];
  let lastEnd = -1;
  for (const e of sorted) {
    if (e.start >= lastEnd) {
      kept.push(e);
      lastEnd = e.end;
    }
  }
  return kept;
}

/** Run GLiNER over every window; return entities with ABSOLUTE positions (deduped). */
async function detectGlinerEntities(
  text: string
): Promise<{ entities: GlinerEntity[]; complete: boolean }> {
  let complete = true;
  const out: GlinerEntity[] = [];
  const seen = new Set<string>();
  const windows = glinerWindows(text);
  const last = windows[windows.length - 1];
  if (last && last.offset + last.chunk.length < text.length) {
    complete = false;
    console.warn(
      `[cloud-redaction] GLiNER window cap (${windows.length}) reached; ~${
        text.length - (last.offset + last.chunk.length)
      } trailing chars scanned by term-matching only.`
    );
  }
  for (const { offset, chunk } of windows) {
    let entities: GlinerEntity[] = [];
    try {
      entities =
        (await invoke<GlinerEntity[]>("detect_pii_with_gliner", {
          text: chunk,
          confidenceThreshold: null,
          enabledLabels: null,
        })) || [];
    } catch {
      // Other windows + the known-terms pass still apply, but say it was partial.
      complete = false;
      continue;
    }
    for (const e of entities) {
      const abs: GlinerEntity = {
        text: e.text,
        label: e.label,
        start: offset + e.start,
        end: offset + e.end,
      };
      const key = `${abs.start}:${abs.end}:${abs.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(abs);
    }
  }
  // Drop overlapping ranges so the position-based replacement stays correct.
  return { entities: dropOverlappingEntities(out), complete };
}

// #2/#3: the PII vault AND the registry persist via ASYNC (encrypted) storage, so a
// redaction that reads either store BEFORE it hydrates would see it EMPTY and miss
// known PII (a launch-window leak / token inconsistency). Await each store's hydration
// ONCE (memoized per store) before reading it. hasHydrated() short-circuits after the
// first hydration, so there's normally no wait.
type PersistApi = {
  persist?: {
    hasHydrated?: () => boolean;
    onFinishHydration?: (cb: () => void) => (() => void) | void;
  };
};
const hydrationCache = new WeakMap<object, Promise<void>>();
function awaitHydrated(store: PersistApi): Promise<void> {
  const cached = hydrationCache.get(store as object);
  if (cached) return cached;
  const p = new Promise<void>((resolve) => {
    const persistApi = store.persist;
    if (!persistApi?.hasHydrated || persistApi.hasHydrated()) {
      resolve();
      return;
    }
    const unsub = persistApi.onFinishHydration?.(() => {
      if (typeof unsub === "function") unsub();
      resolve();
    });
    setTimeout(resolve, 1000); // safety: never block a send forever
  });
  hydrationCache.set(store as object, p);
  return p;
}

async function seedVaultTermsIntoRegistry(): Promise<void> {
  const { useUserContextStore } = await import("@/stores/userContext");
  await awaitHydrated(useUserContextStore as PersistApi); // #3: registry hydrated before term-match

  // Seed the ONE registry from the PII Vault so vault-saved values are covered
  // in every path (F3). ensureRedactTermsBatch dedupes & writes at most once.
  try {
    const { usePiiVaultStore } = await import("@/stores/piiVault");
    await awaitHydrated(usePiiVaultStore as PersistApi); // #2: vault hydrated before seed
    const items: Array<{ label: string; value: string }> = [];
    for (const entry of usePiiVaultStore.getState().entries) {
      if (entry.text && entry.text.trim().length >= 2) {
        items.push({ label: entry.category, value: entry.text });
      }
    }
    if (items.length > 0) {
      useUserContextStore.getState().ensureRedactTermsBatch(items);
    }
  } catch {
    // Vault unavailable — non-fatal; registry term-match below still applies.
  }
}

/**
 * Known-terms redaction across multiple texts in a SINGLE Rust IPC call.
 */
export async function redactKnownTermsBatch(
  texts: string[]
): Promise<{ redacted: string[]; mappings: Map<string, string> }> {
  const mappings = new Map<string, string>();
  if (texts.length === 0) return { redacted: [], mappings };
  if (texts.every((t) => !t || !t.trim())) {
    return { redacted: [...texts], mappings };
  }

  await seedVaultTermsIntoRegistry();

  const { useUserContextStore, selectActiveProfile } = await import(
    "@/stores/userContext"
  );
  const terms =
    selectActiveProfile(useUserContextStore.getState())?.customRedactTerms || [];
  if (terms.length === 0) {
    return { redacted: [...texts], mappings };
  }

  const mappedTerms = terms.map((t) => ({
    label: t.label,
    value: t.value,
    replacement: t.replacement,
  }));

  try {
    const result = await invoke<{
      messages: string[];
      mappings: Record<string, string>;
      redaction_count: number;
    } | null>("redact_messages_command", {
      messages: texts,
      terms: mappedTerms,
    });
    if (
      result &&
      Array.isArray(result.messages) &&
      result.messages.length === texts.length
    ) {
      for (const [k, v] of Object.entries(result.mappings || {})) {
        mappings.set(k, v);
      }
      return { redacted: result.messages, mappings };
    }
  } catch (err) {
    console.warn(
      "[cloud-redaction] redact_messages_command failed, using JS fallback:",
      err
    );
  }

  // Fail closed: the Rust batch matcher is unavailable or returned an unexpected
  // stub payload — redact every message in JS instead of letting PII leak.
  const redacted = texts.map((t) => {
    if (!t || !t.trim()) return t;
    const fallback = jsFallbackRedact(t, terms);
    for (const [k, v] of fallback.mappings) mappings.set(k, v);
    return fallback.text;
  });
  return { redacted, mappings };
}

/**
 * Known-terms redaction: PII Vault + the profile-wide custom-term registry via
 * the Rust matcher. This is the CHEAP, deterministic pass (no GLiNER NER). It is
 * shared by `redactForCloud` (step 2) and, crucially, run by the cloud client as
 * an EGRESS BACKSTOP so already-known raw PII can never leave — even if a caller
 * forgot to call `redactForCloud` first.
 */
export async function redactKnownTerms(
  text: string
): Promise<Omit<CloudRedaction, "detectionRan">> {
  const mappings = new Map<string, string>();
  if (!text || !text.trim()) return { redacted: text, mappings };

  await seedVaultTermsIntoRegistry();

  const { useUserContextStore, selectActiveProfile } = await import(
    "@/stores/userContext"
  );
  let out = text;

  // Profile-wide term-matching against the full registry (Rust).
  const terms =
    selectActiveProfile(useUserContextStore.getState())?.customRedactTerms || [];
  if (terms.length > 0) {
    try {
      const result = await invoke<{
        text: string;
        mappings: Record<string, string>;
        redaction_count: number;
      }>("redact_text_command", {
        text: out,
        terms: terms.map((t) => ({
          label: t.label,
          value: t.value,
          replacement: t.replacement,
        })),
      });
      out = result.text;
      for (const [k, v] of Object.entries(result.mappings)) mappings.set(k, v);
    } catch (err) {
      // Fail closed: the Rust matcher is unavailable or failed — redact the
      // known terms in JS instead of letting them leave in the clear.
      console.warn("[cloud-redaction] redact_text_command failed, using JS fallback:", err);
      const fallback = jsFallbackRedact(out, terms);
      out = fallback.text;
      for (const [k, v] of fallback.mappings) mappings.set(k, v);
    }
  }

  return { redacted: out, mappings };
}

export interface PreparedRedactTerm {
  label: string;
  value: string;
  replacement: string;
}

export interface PreparedPayloadResult {
  messages: string[];
  mappings: Map<string, string>;
  redactionCount: number;
  detectedEntities: GlinerEntity[];
  newTerms: PreparedRedactTerm[];
  /** True only if the neural detector scanned ALL requested texts. */
  detectionRan: boolean;
}

interface PreparedPayloadWire {
  messages: string[];
  mappings: Record<string, string>;
  redactionCount: number;
  detectedEntities: GlinerEntity[];
  newTerms: PreparedRedactTerm[];
  glinerRan?: boolean;
}

async function tryPrepareRedactedPayloadRust(
  messages: string[],
  opts?: {
    runGlinerOnIndex?: number;
    /** Texts to scan for unknown personal data. Overrides runGlinerOnIndex. */
    scanIndices?: number[];
    useCache?: boolean;
    persistNewTerms?: boolean;
    confidenceThreshold?: number | null;
    enabledLabels?: string[] | null;
  }
): Promise<PreparedPayloadResult | null> {
  if (messages.length === 0) {
    return {
      messages: [],
      mappings: new Map<string, string>(),
      redactionCount: 0,
      detectedEntities: [],
      newTerms: [],
      detectionRan: false,
    };
  }

  await seedVaultTermsIntoRegistry();
  const { useUserContextStore, selectActiveProfile } = await import(
    "@/stores/userContext"
  );
  const terms =
    selectActiveProfile(useUserContextStore.getState())?.customRedactTerms || [];
  const mappedTerms = terms.map((t) => ({
    label: t.label,
    value: t.value,
    replacement: t.replacement,
  }));

  try {
    const res = await invoke<PreparedPayloadWire | null>(
      "prepare_redacted_payload",
      {
        messages,
        terms: mappedTerms,
        runGlinerOnIndex: opts?.runGlinerOnIndex ?? null,
        scanIndices: opts?.scanIndices ?? null,
        confidenceThreshold: opts?.confidenceThreshold ?? null,
        enabledLabels: opts?.enabledLabels ?? null,
        useCache: opts?.useCache ?? true,
      }
    );
    if (
      res &&
      Array.isArray(res.messages) &&
      res.messages.length === messages.length
    ) {
      const detectedEntities = Array.isArray(res.detectedEntities)
        ? res.detectedEntities
        : [];
      const newTerms = Array.isArray(res.newTerms) ? res.newTerms : [];
      if (opts?.persistNewTerms !== false && newTerms.length > 0) {
        useUserContextStore
          .getState()
          .ensureRedactTermsBatch(
            newTerms.map((t) => ({ label: t.label, value: t.value }))
          );
      }
      const mappings = new Map<string, string>();
      for (const [k, v] of Object.entries(res.mappings || {})) {
        mappings.set(k, v);
      }
      return {
        messages: res.messages,
        mappings,
        redactionCount: res.redactionCount ?? mappings.size,
        detectedEntities,
        newTerms,
        detectionRan: res.glinerRan === true,
      };
    }
  } catch (err) {
    console.warn(
      "[cloud-redaction] prepare_redacted_payload unavailable, falling back:",
      err
    );
  }
  return null;
}

async function applyGlinerFallback(
  text: string,
  mappings: Map<string, string>,
  persistNewTerms: boolean
): Promise<{ text: string; entities: GlinerEntity[]; complete: boolean }> {
  const { entities, complete } = await detectGlinerEntities(text);
  if (entities.length === 0 || !persistNewTerms) {
    return { text, entities, complete };
  }

  const { useUserContextStore } = await import("@/stores/userContext");
  await awaitHydrated(useUserContextStore as PersistApi);

  const sorted = [...entities].sort((a, b) => b.start - a.start);
  const validEntities: Array<{ entity: GlinerEntity; original: string }> = [];
  for (const e of sorted) {
    const original = text.substring(e.start, e.end);
    if (!original.toLowerCase().includes(e.text.toLowerCase().substring(0, 3))) {
      continue;
    }
    validEntities.push({ entity: e, original });
  }
  if (validEntities.length === 0) {
    return { text, entities, complete };
  }

  const tokens = useUserContextStore
    .getState()
    .ensureRedactTermsBatch(
      validEntities.map(({ entity, original }) => ({
        label: entity.label,
        value: original,
      }))
    );

  let updated = text;
  for (let i = 0; i < validEntities.length; i++) {
    const { entity, original } = validEntities[i];
    const token = tokens[i];
    if (!token || token === original) continue;
    updated =
      updated.substring(0, entity.start) + token + updated.substring(entity.end);
    mappings.set(token, original);
  }
  return { text: updated, entities, complete };
}

/**
 * Single-IPC preparation for cloud-bound messages (optional GLiNER NER + known-terms
 * redaction across the entire message list). Fails closed to JS/batch fallback if the
 * unified Rust command is unavailable (e.g. Android web or mocked test environments).
 */
export async function prepareRedactedPayload(
  messages: string[],
  opts?: {
    runGlinerOnIndex?: number;
    /** Texts to scan for unknown personal data. Overrides runGlinerOnIndex. */
    scanIndices?: number[];
    useCache?: boolean;
    persistNewTerms?: boolean;
    confidenceThreshold?: number | null;
    enabledLabels?: string[] | null;
  }
): Promise<PreparedPayloadResult> {
  const rustPrepared = await tryPrepareRedactedPayloadRust(messages, opts);
  if (rustPrepared) return rustPrepared;

  const working = [...messages];
  const mappings = new Map<string, string>();
  const detectedEntities: GlinerEntity[] = [];
  const scan =
    opts?.scanIndices ??
    (typeof opts?.runGlinerOnIndex === "number" ? [opts.runGlinerOnIndex] : []);
  let detectionRan = scan.length > 0;

  for (const idx of scan) {
    if (!working[idx]?.trim()) continue;
    try {
      const res = await applyGlinerFallback(
        working[idx],
        mappings,
        opts?.persistNewTerms !== false
      );
      working[idx] = res.text;
      detectedEntities.push(...res.entities);
      detectionRan = detectionRan && res.complete;
    } catch {
      // GLiNER unavailable — known-terms pass below still applies.
      detectionRan = false;
    }
  }

  const batch = await redactKnownTermsBatch(working);
  for (const [k, v] of batch.mappings) mappings.set(k, v);

  return {
    messages: batch.redacted,
    mappings,
    redactionCount: mappings.size,
    detectedEntities,
    newTerms: [],
    detectionRan,
  };
}

/**
 * Canonical redactor for cloud-bound text.
 *   1. GLiNER NER -> stable tokens via `ensureRedactTermsBatch` (registers new
 *      values so they are redacted identically everywhere from now on).
 *   2. Known-terms pass (`redactKnownTerms`): PII Vault + the profile-wide
 *      registry, covering every known value including those just registered.
 */
export async function redactForCloud(text: string): Promise<CloudRedaction> {
  const mappings = new Map<string, string>();
  // Nothing to scan, so nothing was missed.
  if (!text || !text.trim()) return { redacted: text, mappings, detectionRan: true };

  const prepared = await tryPrepareRedactedPayloadRust([text], {
    runGlinerOnIndex: 0,
    useCache: true,
    persistNewTerms: true,
  });
  if (prepared && prepared.messages.length === 1) {
    return {
      redacted: prepared.messages[0],
      mappings: prepared.mappings,
      detectionRan: prepared.detectionRan,
    };
  }

  let out = text;
  let detectionRan = false;
  try {
    const res = await applyGlinerFallback(out, mappings, true);
    out = res.text;
    detectionRan = res.complete;
  } catch {
    // GLiNER unavailable — known-terms pass below still covers known PII.
  }

  // 2. Known-terms pass (PII Vault + registry) — shared with the client backstop.
  const known = await redactKnownTerms(out);
  out = known.redacted;
  for (const [k, v] of known.mappings) mappings.set(k, v);

  return { redacted: out, mappings, detectionRan };
}

/** Restore original values (for cloud responses or locally-stored derivatives). */
export function rehydrateFromCloud(
  text: string,
  mappings: Map<string, string>
): string {
  let result = text;
  for (const [token, original] of mappings) {
    result = result.split(token).join(original);
  }
  return result;
}
