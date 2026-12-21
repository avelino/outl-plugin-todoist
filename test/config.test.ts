import { describe, expect, test } from "bun:test";
import { readConfig } from "../src/config";
import { fakeCtx } from "./fake-ctx";

describe("readConfig", () => {
  test("applies defaults", () => {
    expect(readConfig(fakeCtx({ config: {} }))).toEqual({
      direction: "both",
      doingLabel: "doing",
      projects: [],
      namespace: "todoist",
      deleteLimit: 5,
    });
  });

  test("normalizes values", () => {
    const cfg = readConfig(
      fakeCtx({
        config: {
          direction: "PULL",
          doingLabel: " Doing ",
          projects: ["Casa", " Mercado"],
          namespace: "/tasks/",
          deleteLimit: -3,
        },
      }),
    );
    expect(cfg).toEqual({
      direction: "pull",
      doingLabel: "Doing",
      projects: ["casa", "mercado"],
      namespace: "tasks",
      deleteLimit: 0,
    });
  });

  test("unknown direction falls back to both", () => {
    expect(readConfig(fakeCtx({ config: { direction: "sideways" } })).direction).toBe("both");
  });
});
