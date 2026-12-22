import { describe, expect, test } from "bun:test";
import { blockText, fieldProps, fieldsFromBlock, parseLabels } from "../src/outl/fields";

const props = {
  scheduled: "[[2026-12-20]] 09:00",
  deadline: "[[2026-12-24]]",
  repeat: "every saturday",
  priority: "p1",
  labels: "urgente, mercado, mercado",
};

describe("fieldsFromBlock", () => {
  test("reads every prop", () => {
    expect(fieldsFromBlock("buy milk", "TODO", props, "doing")).toEqual({
      content: "buy milk",
      state: "TODO",
      scheduled: "2026-12-20T09:00",
      deadline: "2026-12-24",
      repeat: "every saturday",
      priority: 1,
      labels: ["mercado", "urgente"],
    });
  });

  test("a deadline with a time is the date", () => {
    const f = fieldsFromBlock("x", "TODO", { deadline: "[[2026-12-25]] 10:00", scheduled: "[[2026-12-25]] 10:00" }, "doing");
    expect(f.deadline).toBe("2026-12-25");
    expect(f.scheduled).toBe("2026-12-25T10:00");
  });

  test("defaults when props are missing", () => {
    expect(fieldsFromBlock("x", "TODO", {}, "doing")).toMatchObject({
      scheduled: null,
      deadline: null,
      repeat: null,
      priority: 4,
      labels: [],
    });
  });

  test("accepts bare dates", () => {
    expect(fieldsFromBlock("x", "TODO", { scheduled: "2026-12-20" }, "doing").scheduled).toBe("2026-12-20");
    expect(fieldsFromBlock("x", "TODO", { scheduled: "2026-12-20 09:00" }, "doing").scheduled).toBe("2026-12-20T09:00");
    expect(fieldsFromBlock("x", "TODO", { scheduled: "garbage" }, "doing").scheduled).toBeNull();
  });

  test("priority parsing", () => {
    for (const p of ["p2", "P2", "2"]) {
      expect(fieldsFromBlock("x", "TODO", { priority: p }, "doing").priority).toBe(2);
    }
    for (const p of ["p9", "high"]) {
      expect(fieldsFromBlock("x", "TODO", { priority: p }, "doing").priority).toBe(4);
    }
  });

  test("drops the doing label", () => {
    expect(fieldsFromBlock("x", "TODO", { labels: "doing, casa" }, "doing").labels).toEqual(["casa"]);
    expect(parseLabels(undefined, "doing")).toEqual([]);
  });

  test("trims content", () => {
    expect(fieldsFromBlock("  buy milk  ", "TODO", {}, "doing").content).toBe("buy milk");
  });
});

describe("fieldProps", () => {
  test("writes props back", () => {
    const f = fieldsFromBlock("buy milk", "TODO", props, "doing");
    expect(fieldProps(f)).toEqual({
      scheduled: "[[2026-12-20]] 09:00",
      deadline: "[[2026-12-24]]",
      repeat: "every saturday",
      priority: "p1",
      labels: "mercado, urgente",
    });
  });

  test("clears defaults", () => {
    const f = fieldsFromBlock("x", "TODO", {}, "doing");
    expect(fieldProps(f)).toEqual({
      scheduled: null,
      deadline: null,
      repeat: null,
      priority: null,
      labels: null,
    });
  });
});

test("blockText", () => {
  expect(blockText("DOING", "x")).toBe("DOING x");
  expect(blockText("DONE", "buy milk")).toBe("DONE buy milk");
});
