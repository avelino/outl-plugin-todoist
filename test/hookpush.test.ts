import { describe, expect, test } from "bun:test";
import { applyHookPushes, idled, recordHookPush, type HookPushes } from "../src/hookpush";
import { snap } from "./fixtures";

const DAY = 24 * 3600 * 1000;

describe("applyHookPushes", () => {
  const snapshot = { T1: snap({ fields: { state: "TODO" } }) };

  test("a push made while the run was out puts its state in the snapshot", () => {
    const pushes: HookPushes = { T1: { blockId: "b1", state: "DOING", at: 2000 } };
    const { snapshot: next, applied } = applyHookPushes(snapshot, pushes, 1000, new Set());
    expect(next.T1.fields.state).toBe("DOING");
    expect(next.T1.fields.content).toBe("a");
    expect([...applied]).toEqual(["T1"]);
  });

  test("a record from before the run is old news: the run already read it", () => {
    const pushes: HookPushes = { T1: { blockId: "b1", state: "DOING", at: 999 } };
    expect(applyHookPushes(snapshot, pushes, 1000, new Set()).snapshot.T1.fields.state).toBe("TODO");
  });

  test("a task the run sent a state for keeps the run's value: the order of the two is unknown", () => {
    const pushes: HookPushes = { T1: { blockId: "b1", state: "DOING", at: 2000 } };
    expect(applyHookPushes(snapshot, pushes, 1000, new Set(["T1"])).snapshot.T1.fields.state).toBe("TODO");
  });

  test("a record for another block, or a task with no entry, is ignored", () => {
    const pushes: HookPushes = { T1: { blockId: "other", state: "DOING", at: 2000 }, T9: { blockId: "b9", state: "DONE", at: 2000 } };
    expect(applyHookPushes(snapshot, pushes, 1000, new Set()).snapshot).toEqual(snapshot);
  });
});

describe("recordHookPush", () => {
  test("adds the record and drops the ones a run can no longer care about", () => {
    const old: HookPushes = { T1: { blockId: "b1", state: "DONE", at: 1000 }, T2: { blockId: "b2", state: "DONE", at: 1000 + DAY } };
    const next = recordHookPush(old, "T3", "b3", "DOING", 1000 + DAY + 1);
    expect(Object.keys(next).sort()).toEqual(["T2", "T3"]);
    expect(next.T3).toEqual({ blockId: "b3", state: "DOING", at: 1000 + DAY + 1 });
  });

  test("a task keeps only its latest push", () => {
    const next = recordHookPush({ T1: { blockId: "b1", state: "DOING", at: 5 } }, "T1", "b1", "DONE", 6);
    expect(next).toEqual({ T1: { blockId: "b1", state: "DONE", at: 6 } });
  });
});

describe("busy", () => {
  test("a push is busy while the hook is out, and idle once it gave up", () => {
    const busy = recordHookPush({}, "T1", "b1", "DONE", 5000, true);
    expect(busy.T1.busy).toBe(true);
    expect(recordHookPush({}, "T1", "b1", "DONE", 5000).T1.busy).toBeUndefined();
    expect(idled(busy, "T1", 5000).T1).toEqual({ blockId: "b1", state: "DONE", at: 5000 });
  });

  test("a newer push of the same task is not idled by an older hook", () => {
    const newer = recordHookPush({}, "T1", "b1", "DONE", 6000, true);
    expect(idled(newer, "T1", 5000)).toBe(newer);
  });
});
