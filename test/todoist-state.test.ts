import { describe, expect, test } from "bun:test";
import type { RemoteState, RemoteTask } from "../src/model";
import { emptyRemote, foldSync } from "../src/todoist/state";
import type { SyncReadResult } from "../src/todoist/client";
import type { TodoistItem } from "../src/todoist/fields";

const item = (id: string, over: Partial<TodoistItem> = {}): TodoistItem => ({
  id,
  content: `task ${id}`,
  project_id: "P1",
  checked: false,
  updated_at: "2026-12-20T10:00:00Z",
  ...over,
});
const res = (over: Partial<SyncReadResult> = {}): SyncReadResult => ({
  fullSync: false,
  syncToken: "t",
  items: [],
  projects: [],
  sections: [],
  ...over,
});
const prevWith = (tasks: RemoteTask[]): RemoteState => ({
  ...emptyRemote(),
  projects: { P1: { id: "P1", name: "old", parentId: null, isInbox: false, isArchived: false, isDeleted: false } },
  tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
});
const taskOf = (id: string, over: Partial<TodoistItem> = {}): RemoteTask => foldSync(emptyRemote(), res({ items: [item(id, over)] }), "doing").tasks[id];

describe("foldSync", () => {
  test("emptyRemote is empty", () => {
    expect(emptyRemote()).toEqual({ projects: {}, sections: {}, tasks: {} });
  });

  test("incremental overwrites by id and keeps the rest", () => {
    const prev = prevWith([taskOf("1"), taskOf("2")]);
    const next = foldSync(
      prev,
      res({
        items: [item("2", { content: "changed" })],
        projects: [{ id: "P1", name: "new" }],
        sections: [{ id: "S1", name: "sec", project_id: "P1" }],
      }),
      "doing",
    );
    expect(next.tasks["1"].fields.content).toBe("task 1");
    expect(next.tasks["2"].fields.content).toBe("changed");
    expect(next.projects.P1.name).toBe("new");
    expect(next.sections.S1.name).toBe("sec");
    expect(prev.tasks["2"].fields.content).toBe("task 2");
  });

  test("full sync drops missing open tasks but keeps DONE ones", () => {
    const prev = prevWith([taskOf("1"), taskOf("2", { checked: true }), taskOf("3")]);
    const next = foldSync(prev, res({ fullSync: true, items: [item("3", { content: "fresh" })] }), "doing");
    expect(Object.keys(next.tasks).sort()).toEqual(["2", "3"]);
    expect(next.tasks["3"].fields.content).toBe("fresh");
    expect(Object.keys(next.projects)).toEqual([]);
  });

  describe("a full read older than the cache", () => {
    const at = (h: string) => `2026-12-20T${h}:00:00Z`;
    const full = (items: TodoistItem[]) => res({ fullSync: true, items });

    test("does not overwrite a cached task that is newer", () => {
      const prev = prevWith([taskOf("1", { content: "new", updated_at: at("12") })]);
      const next = foldSync(prev, full([item("1", { content: "old", updated_at: at("10") })]), "doing");
      expect(next.tasks["1"].fields.content).toBe("new");
    });

    test("does not bring a deleted task back", () => {
      const prev = prevWith([taskOf("1", { is_deleted: true, updated_at: at("10") })]);
      const next = foldSync(prev, full([item("1", { updated_at: at("10") })]), "doing");
      expect(next.tasks["1"].isDeleted).toBe(true);
    });

    test("does not reopen a cached DONE task", () => {
      const prev = prevWith([taskOf("1", { checked: true, updated_at: at("12") })]);
      const next = foldSync(prev, full([item("1", { updated_at: at("10") })]), "doing");
      expect(next.tasks["1"].fields.state).toBe("DONE");
    });

    test("a newer item replaces the cached task", () => {
      const prev = prevWith([taskOf("1", { content: "old", updated_at: at("10") })]);
      const next = foldSync(prev, full([item("1", { content: "new", updated_at: at("12") })]), "doing");
      expect(next.tasks["1"].fields.content).toBe("new");
    });

    test("an equal updated_at replaces it", () => {
      const prev = prevWith([taskOf("1")]);
      const next = foldSync(prev, full([item("1", { due: { date: "2026-12-25", string: "dec 25" } })]), "doing");
      expect(next.tasks["1"].due).toBeDefined();
    });

    test("microsecond timestamps compare at millisecond precision", () => {
      // Todoist sends 6 fractional digits; ISO only promises 3, so an engine may not parse them
      const prev = prevWith([taskOf("1", { content: "new", updated_at: "2026-12-22T00:14:02.482497Z" })]);
      const stale = item("1", { content: "old", updated_at: "2026-12-22T00:10:01.100200Z" });
      const next = foldSync(prev, full([stale]), "doing");
      expect(next.tasks["1"].fields.content).toBe("new");
    });

    test("a deleted task with no time is not brought back", () => {
      const prev = prevWith([taskOf("1", { is_deleted: true, updated_at: undefined })]);
      const next = foldSync(prev, full([item("1", { updated_at: at("10") })]), "doing");
      expect(next.tasks["1"].isDeleted).toBe(true);
    });

    test("an item without updated_at replaces it", () => {
      const prev = prevWith([taskOf("1", { content: "old" })]);
      const next = foldSync(prev, full([item("1", { content: "new", updated_at: undefined })]), "doing");
      expect(next.tasks["1"].fields.content).toBe("new");
    });
  });

  test("keeps deleted entries flagged", () => {
    const next = foldSync(
      prevWith([taskOf("1")]),
      res({
        items: [item("1", { is_deleted: true })],
        projects: [{ id: "P2", name: "gone", is_deleted: true }],
        sections: [{ id: "S2", name: "gone", project_id: "P1", is_deleted: true }],
      }),
      "doing",
    );
    expect(next.tasks["1"].isDeleted).toBe(true);
    expect(next.projects.P2.isDeleted).toBe(true);
    expect(next.sections.S2.isDeleted).toBe(true);
  });
});
