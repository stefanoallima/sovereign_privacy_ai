import { describe, it, expect, beforeEach } from "vitest";
import { useUserContextStore, selectActiveProfile } from "./userContext";

const terms = () =>
  selectActiveProfile(useUserContextStore.getState())?.customRedactTerms ?? [];

describe("redaction terms without a profile", () => {
  beforeEach(() => {
    useUserContextStore.setState({ profiles: [], activeProfileId: null });
  });

  it("ensureRedactTerm creates a default profile and stores the term", () => {
    const token = useUserContextStore
      .getState()
      .ensureRedactTerm("Email", "jan.devries@example.com");
    expect(terms()).toHaveLength(1);
    expect(terms()[0].replacement).toBe(token);
    // Same value → same stable token, still one term.
    expect(
      useUserContextStore.getState().ensureRedactTerm("Email", "JAN.DEVRIES@example.com")
    ).toBe(token);
    expect(terms()).toHaveLength(1);
  });

  it("addCustomRedactTerm is not dropped when no profile exists", () => {
    useUserContextStore.getState().addCustomRedactTerm("Name", "Jan de Vries");
    expect(terms().map((t) => t.value)).toEqual(["Jan de Vries"]);
  });

  it("reuses an existing profile instead of creating another", () => {
    const id = useUserContextStore.getState().createProfile("Work");
    useUserContextStore.setState({ activeProfileId: null });
    useUserContextStore.getState().addCustomRedactTerm("Name", "Jan de Vries");
    const s = useUserContextStore.getState();
    expect(s.profiles).toHaveLength(1);
    expect(s.activeProfileId).toBe(id);
  });

  it("ensureRedactTermsBatch registers multiple terms in one store update and is idempotent", () => {
    let notifications = 0;
    const unsub = useUserContextStore.subscribe(() => {
      notifications += 1;
    });

    const tokens = useUserContextStore.getState().ensureRedactTermsBatch([
      { label: "Name", value: "Alice Example" },
      { label: "Email", value: "alice@example.com" },
      { label: "Name", value: "ALICE  Example" }, // duplicate within same batch
    ]);

    expect(tokens).toHaveLength(3);
    expect(tokens[0]).toBe(tokens[2]);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(terms()).toHaveLength(2);
    // 1 notification from ensureActiveProfile + 1 batch write (not 3 writes)
    expect(notifications).toBeLessThanOrEqual(2);

    notifications = 0;
    const repeat = useUserContextStore.getState().ensureRedactTermsBatch([
      { label: "Name", value: "Alice Example" },
      { label: "Email", value: "alice@example.com" },
    ]);
    expect(repeat).toEqual([tokens[0], tokens[1]]);
    expect(notifications).toBe(0); // zero state writes when all already exist

    unsub();
  });
});
