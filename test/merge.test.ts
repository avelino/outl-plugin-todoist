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
  recurring?: boolean;
  baseUnseen?: boolean;
}): MergeInput {
  return {
    todoistId: "t1",
    base: o.base === null ? null : { fields: fields(o.base), placement: place(o.basePlace) },
    local: { fields: fields(o.local), placement: place(o.localPlace) },
    remote: { fields: fields(o.remote), placement: place(o.remotePlace), updatedAt: UPDATED },
    localEditedAt: o.localEditedAt ?? null,
    direction: o.direction ?? "both",
    recurring: o.recurring ?? false,
    baseUnseen: o.baseUnseen ?? false,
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

  test("missing base: a present value beats an absent one, in both orders", () => {
    const a = mergeTask(input({ base: null, local: { deadline: "2026-02-01", priority: 1, labels: ["x"], scheduled: "2026-02-01" } }));
    expect(a.conflicts).toEqual([]);
    expect(a.merged.fields).toMatchObject({ deadline: "2026-02-01", priority: 1, labels: ["x"], scheduled: "2026-02-01" });
    expect(a.pushFields).toEqual(["scheduled", "deadline", "priority", "labels"]);
    const b = mergeTask(input({ base: null, remote: { deadline: "2026-02-01", priority: 1, labels: ["x"], repeat: "every day" } }));
    expect(b.conflicts).toEqual([]);
    expect(b.merged.fields).toMatchObject({ deadline: "2026-02-01", priority: 1, labels: ["x"], repeat: "every day" });
    expect(b.pushFields).toEqual([]);
  });

  test("missing base: two different present values are still a conflict", () => {
    const r = mergeTask(input({ base: null, local: { deadline: "2026-02-01" }, remote: { deadline: "2026-03-01" } }));
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]?.field).toBe("deadline");
  });

  test("missing base: content and state keep their conflict rules", () => {
    const r = mergeTask(input({ base: null, local: { content: "a2", state: "DONE" }, remote: { content: "a3" } }));
    expect(r.conflicts.map((c) => c.field)).toEqual(["content", "state"]);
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

  test("a subtask's section comes from its parent: a section that differs is not a move", () => {
    const r = mergeTask(
      input({
        basePlace: { parentId: "t2" },
        localPlace: { parentId: "t2", sectionId: "s1" },
        remotePlace: { parentId: "t2", sectionId: null },
      }),
    );
    expect(r.pushPlacement).toBe(false);
    expect(r.pullPlacement).toBe(false);
  });

  test("a task with no parent still compares its section", () => {
    const r = mergeTask(input({ localPlace: { sectionId: "s1" } }));
    expect(r.pushPlacement).toBe(true);
  });
});

describe("mergeTask: recurring tasks", () => {
  const rec = { recurring: true, remote: { repeat: "every day", scheduled: "2026-03-05" } };
  const dir = ["both", "push"] as const;

  test("a missing, empty or unreadable repeat or scheduled is not a change: the remote value is merged and pulled", () => {
    for (const direction of dir) {
      for (const base of [null, { repeat: "every day", scheduled: "2026-03-05" }, { repeat: "every day", scheduled: "2026-03-04" }]) {
        const r = mergeTask(input({ ...rec, direction, base, local: { repeat: null, scheduled: null } }));
        expect(r.merged.fields.repeat).toBe("every day");
        expect(r.merged.fields.scheduled).toBe("2026-03-05");
        expect(r.pushFields).toEqual([]);
        expect(r.pullFields).toEqual(["scheduled", "repeat"]);
      }
    }
  });

  test("push: a date moved in Todoist comes back, nothing is pushed (F1, F2)", () => {
    const r = mergeTask(
      input({ ...rec, direction: "push", base: { repeat: "every day", scheduled: "2026-03-04" }, local: { repeat: "every day", scheduled: "2026-03-04" } }),
    );
    expect(r.pushFields).toEqual([]);
    expect(r.pullFields).toEqual(["scheduled"]);
    expect(r.merged.fields.scheduled).toBe("2026-03-05");
  });

  test("push: other fields keep the push meaning on a recurring task", () => {
    const r = mergeTask(input({ ...rec, direction: "push", base: { content: "a", repeat: "every day", scheduled: "2026-03-05" }, local: { content: "b", repeat: "every day", scheduled: "2026-03-05" }, remote: { ...rec.remote, content: "c" } }));
    expect(r.merged.fields.content).toBe("b");
    expect(r.pushFields).toEqual(["content"]);
    expect(r.pullFields).toEqual([]);
  });

  test("a DONE closes when the occurrence the user saw is still the open one", () => {
    for (const direction of dir) {
      const r = mergeTask(input({ ...rec, direction, base: { repeat: "every day", scheduled: "2026-03-05" }, local: { state: "DONE", repeat: "every day", scheduled: "2026-03-05" } }));
      expect(r.merged.fields.state).toBe("DONE");
      expect(r.pushFields).toEqual(["state"]);
      expect(r.completionNotSent).toBe(false);
    }
  });

  test("a DONE the base already knew, with the date moved on: the remote state wins, no push", () => {
    for (const direction of dir) {
      const r = mergeTask(input({ ...rec, direction, base: { state: "DONE", repeat: "every day", scheduled: "2026-03-04" }, local: { state: "DONE", repeat: "every day", scheduled: "2026-03-04" } }));
      expect(r.merged.fields.state).toBe("TODO");
      expect(r.pushFields).toEqual([]);
      expect(r.pullFields).toEqual(["state", "scheduled"]);
      expect(r.completionNotSent).toBe(false);
    }
  });

  test("a DONE with the date moved in Todoist since the base: no close, the block goes back, and it is counted", () => {
    for (const direction of dir) {
      const r = mergeTask(input({ ...rec, direction, base: { repeat: "every day", scheduled: "2026-03-04" }, local: { state: "DONE", repeat: "every day", scheduled: "2026-03-04" } }));
      expect(r.merged.fields.state).toBe("TODO");
      expect(r.pushFields).toEqual([]);
      expect(r.pullFields).toEqual(["state", "scheduled"]);
      expect(r.completionNotSent).toBe(true);
    }
  });

  test("a DONE on a task created from outl with no date closes: the date Todoist gave it is no move", () => {
    const r = mergeTask(input({ ...rec, baseUnseen: true, base: { repeat: "every day", scheduled: null }, local: { state: "DONE", repeat: "every day", scheduled: null } }));
    expect(r.merged.fields.state).toBe("DONE");
    expect(r.pushFields).toEqual(["state"]);
    expect(r.completionNotSent).toBe(false);
  });

  test("a base with no date that the plugin has read before is not that case: the date is a move, no close", () => {
    const r = mergeTask(input({ ...rec, baseUnseen: false, base: { repeat: "every day", scheduled: null }, local: { state: "DONE", repeat: "every day", scheduled: null } }));
    expect(r.merged.fields.state).toBe("TODO");
    expect(r.pushFields).toEqual([]);
    expect(r.completionNotSent).toBe(true);
  });

  test("a DONE with no base: no close", () => {
    const r = mergeTask(input({ ...rec, base: null, local: { state: "DONE", repeat: "every day", scheduled: "2026-03-05" } }));
    expect(r.merged.fields.state).toBe("TODO");
    expect(r.pushFields).toEqual([]);
    expect(r.completionNotSent).toBe(false);
  });

  test("a DONE against a DOING label with the same date: still a close", () => {
    const r = mergeTask(input({ ...rec, base: { repeat: "every day", scheduled: "2026-03-05" }, local: { state: "DONE", repeat: "every day", scheduled: "2026-03-05" }, remote: { ...rec.remote, state: "DOING" } }));
    expect(r.merged.fields.state).toBe("DONE");
  });

  test("a task that is not recurring: DONE still outranks TODO, absence of repeat is not special", () => {
    const r = mergeTask(input({ base: { state: "TODO" }, local: { state: "DONE" }, remote: { state: "DOING" } }));
    expect(r.merged.fields.state).toBe("DONE");
    const s = mergeTask(input({ base: { repeat: "every day" }, local: { repeat: null }, remote: { repeat: "every day" } }));
    expect(s.merged.fields.repeat).toBeNull();
    expect(s.pushFields).toEqual(["repeat"]);
  });
});
