import { describe, expect, test } from "bun:test";
import { stableUuid } from "../src/hash";

describe("stableUuid", () => {
  test("stable and uuid shaped", () => {
    const a = stableUuid("add:01J");
    expect(stableUuid("add:01J")).toBe(a);
    expect(stableUuid("add:01K")).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
