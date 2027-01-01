import { describe, expect, it } from "vitest";
import { countPlaceholders } from "./cloud-payload";

describe("countPlaceholders", () => {
  it("counts padded and bracketed placeholders", () => {
    const mappings = new Map([
      ["per_1_______", "Jan de Vries"],
      ["[EMAIL_1]", "jan@example.com"],
      ["[CITY_1]", "Utrecht"],
    ]);
    const counts = countPlaceholders("per_1_______ and per_1_______ at [EMAIL_1] [note]", mappings);
    expect([...counts]).toEqual([["per_1_______", 2], ["[EMAIL_1]", 1]]);
  });

  it("does not count a placeholder inside a longer one", () => {
    const counts = countPlaceholders("per_1_2", new Map([["per_1", "a"], ["per_1_2", "b"]]));
    expect([...counts]).toEqual([["per_1_2", 1]]);
  });
});
