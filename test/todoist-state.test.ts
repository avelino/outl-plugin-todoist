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
