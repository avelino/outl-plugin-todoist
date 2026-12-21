import { describe, expect, test } from "bun:test";
import { mergeTask, type MergeInput } from "../src/merge";
import type { Placement, TaskFields } from "../src/model";

const fields = (o: Partial<TaskFields> = {}): TaskFields => ({
  content: "a",
  state: "TODO",
  scheduled: null,
  deadline: null,
  repeat: null,
  priority: 4,
  labels: [],
  ...o,
});
const place = (o: Partial<Placement> = {}): Placement => ({
  projectId: "p1",
  sectionId: null,
  parentId: null,
  ...o,
});
const UPDATED = "2026-01-01T00:00:00Z";
const T = Date.parse(UPDATED);

function input(o: {
  base?: Partial<TaskFields> | null;
  local?: Partial<TaskFields>;
  remote?: Partial<TaskFields>;
  basePlace?: Partial<Placement>;
  localPlace?: Partial<Placement>;
  remotePlace?: Partial<Placement>;
  localEditedAt?: number | null;
  direction?: MergeInput["direction"];
}): MergeInput {
  return {
    todoistId: "t1",
    base: o.base === null ? null : { fields: fields(o.base), placement: place(o.basePlace) },
    local: { fields: fields(o.local), placement: place(o.localPlace) },
    remote: { fields: fields(o.remote), placement: place(o.remotePlace), updatedAt: UPDATED },
    localEditedAt: o.localEditedAt ?? null,
    direction: o.direction ?? "both",
  };
}

describe("mergeTask", () => {
  test("equal sides: nothing to do", () => {
    const r = mergeTask(input({ local: { content: "x" }, remote: { content: "x" } }));
    expect(r.merged.fields.content).toBe("x");
    expect(r.pushFields).toEqual([]);
    expect(r.pullFields).toEqual([]);
    expect(r.conflicts).toEqual([]);
  });

  test("only local differs from base: local wins and is pushed", () => {
    const r = mergeTask(input({ local: { content: "b" } }));
    expect(r.merged.fields.content).toBe("b");
    expect(r.pushFields).toEqual(["content"]);
    expect(r.pullFields).toEqual([]);
    expect(r.conflicts).toEqual([]);
  });

  test("only remote differs from base: remote wins and is pulled", () => {
    const r = mergeTask(input({ remote: { priority: 1 } }));
    expect(r.merged.fields.priority).toBe(1);
    expect(r.pushFields).toEqual([]);
    expect(r.pullFields).toEqual(["priority"]);
  });

  test("remote close wins over local content edit", () => {
    const r = mergeTask(input({ local: { content: "b" }, remote: { state: "DONE" } }));
    expect(r.merged.fields.state).toBe("DONE");
    expect(r.merged.fields.content).toBe("b");
    expect(r.pushFields).toEqual(["content"]);
    expect(r.pullFields).toEqual(["state"]);
  });

  test("state conflict takes DONE", () => {
    const r = mergeTask(input({ local: { state: "DOING" }, remote: { state: "DONE" } }));
    expect(r.merged.fields.state).toBe("DONE");
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatchObject({ todoistId: "t1", field: "state", winner: "todoist" });
  });

  test("state conflict: local DONE beats remote DOING", () => {
    const r = mergeTask(input({ local: { state: "DONE" }, remote: { state: "DOING" } }));
    expect(r.merged.fields.state).toBe("DONE");
    expect(r.conflicts[0]?.winner).toBe("outl");
    expect(r.pushFields).toEqual(["state"]);
  });

  test("content conflict: outl wins when edited after remote update", () => {
    const r = mergeTask(
      input({ local: { content: "L" }, remote: { content: "R" }, localEditedAt: T + 1 }),
    );
    expect(r.merged.fields.content).toBe("L");
    expect(r.conflicts).toEqual([
      { todoistId: "t1", field: "content", local: "L", remote: "R", winner: "outl" },
    ]);
    expect(r.pushFields).toEqual(["content"]);
  });

  test("content conflict: todoist wins when remote is newer", () => {
    const r = mergeTask(
      input({ local: { content: "L" }, remote: { content: "R" }, localEditedAt: T - 1 }),
    );
    expect(r.merged.fields.content).toBe("R");
    expect(r.conflicts[0]?.winner).toBe("todoist");
    expect(r.pullFields).toEqual(["content"]);
  });

  test("content conflict: todoist wins without local edit time", () => {
    const r = mergeTask(input({ local: { content: "L" }, remote: { content: "R" } }));
    expect(r.merged.fields.content).toBe("R");
    expect(r.conflicts[0]?.winner).toBe("todoist");
  });

  test("missing base with differing sides is a conflict", () => {
    const r = mergeTask(input({ base: null, local: { deadline: "2026-02-01" } }));
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]?.field).toBe("deadline");
    expect(r.merged.fields.deadline).toBeNull();
  });

  test("missing base and equal sides is clean", () => {
    const r = mergeTask(input({ base: null }));
    expect(r.pushFields).toEqual([]);
    expect(r.pullFields).toEqual([]);
    expect(r.pushPlacement).toBe(false);
    expect(r.pullPlacement).toBe(false);
    expect(r.conflicts).toEqual([]);
  });

  test("labels compare as sorted sets", () => {
    const r = mergeTask(input({ base: { labels: [] }, local: { labels: ["b", "a"] }, remote: { labels: ["a", "b"] } }));
    expect(r.pushFields).toEqual([]);
    expect(r.pullFields).toEqual([]);
    expect(r.conflicts).toEqual([]);
  });

  test("placement merges as one field", () => {
    const local = mergeTask(input({ localPlace: { sectionId: "s1" } }));
    expect(local.merged.placement.sectionId).toBe("s1");
    expect(local.pushPlacement).toBe(true);
    expect(local.pullPlacement).toBe(false);

    const remote = mergeTask(input({ remotePlace: { projectId: "p2" } }));
    expect(remote.merged.placement.projectId).toBe("p2");
    expect(remote.pullPlacement).toBe(true);
    expect(remote.pushPlacement).toBe(false);
  });

  test("placement conflict is recorded", () => {
    const r = mergeTask(
      input({ localPlace: { sectionId: "s1" }, remotePlace: { sectionId: "s2" }, localEditedAt: T + 1 }),
    );
    expect(r.merged.placement.sectionId).toBe("s1");
    expect(r.conflicts[0]).toMatchObject({ field: "placement", winner: "outl" });
    expect(r.pushPlacement).toBe(true);
  });

  test("direction push: local everywhere, no conflicts", () => {
    const r = mergeTask(
      input({ direction: "push", local: { content: "L" }, remote: { content: "R", state: "DONE" }, remotePlace: { sectionId: "s" } }),
    );
    expect(r.merged.fields).toEqual(fields({ content: "L" }));
    expect(r.merged.placement).toEqual(place());
    expect(r.pushFields.sort()).toEqual(["content", "state"]);
    expect(r.pushPlacement).toBe(true);
    expect(r.pullFields).toEqual([]);
    expect(r.conflicts).toEqual([]);
  });

  test("direction pull: remote everywhere, no conflicts", () => {
    const r = mergeTask(
      input({ direction: "pull", local: { content: "L" }, remote: { content: "R" }, localPlace: { sectionId: "s" } }),
    );
    expect(r.merged.fields.content).toBe("R");
    expect(r.merged.placement).toEqual(place());
    expect(r.pullFields).toEqual(["content"]);
    expect(r.pullPlacement).toBe(true);
    expect(r.pushFields).toEqual([]);
    expect(r.conflicts).toEqual([]);
  });
});
