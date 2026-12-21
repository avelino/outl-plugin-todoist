import { describe, expect, test } from "bun:test";
import type { TaskFields } from "../src/model";
import { contentArgs, remoteProjectFromJson, remoteSectionFromJson, remoteTaskFromItem, type TodoistItem } from "../src/todoist/fields";

const item: TodoistItem = {
  id: "6X",
  content: "buy milk",
  project_id: "P1",
  section_id: null,
  parent_id: null,
  labels: ["urgente", "doing", "mercado"],
  priority: 4,
  due: { date: "2026-12-20T09:00:00", is_recurring: false, string: "dec 20 9am" },
  deadline: { date: "2026-12-24" },
  checked: false,
  is_deleted: false,
  updated_at: "2026-12-20T10:00:00Z",
};

const pad = (n: number) => String(n).padStart(2, "0");
const localMinute = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

describe("remoteTaskFromItem", () => {
  test("maps an open item", () => {
    const t = remoteTaskFromItem(item, "doing");
    expect(t.id).toBe("6X");
    expect(t.fields).toEqual({
      content: "buy milk",
      state: "DOING",
      scheduled: "2026-12-20T09:00",
      deadline: "2026-12-24",
      repeat: null,
      priority: 1,
      labels: ["mercado", "urgente"],
    });
    expect(t.placement).toEqual({ projectId: "P1", sectionId: null, parentId: null });
    expect(t.isRecurring).toBe(false);
    expect(t.isDeleted).toBe(false);
    expect(t.updatedAt).toBe("2026-12-20T10:00:00Z");
  });

  test("checked is DONE", () => {
    expect(remoteTaskFromItem({ ...item, checked: true }, "doing").fields.state).toBe("DONE");
  });

  test("full-day due", () => {
    const due = { date: "2026-12-20", is_recurring: false, string: "dec 20" };
    expect(remoteTaskFromItem({ ...item, due }, "doing").fields.scheduled).toBe("2026-12-20");
    expect(remoteTaskFromItem({ ...item, due: null }, "doing").fields.scheduled).toBeNull();
  });

  test("utc due becomes local", () => {
    const due = { date: "2026-12-20T12:00:00Z", is_recurring: false, string: "x" };
    expect(remoteTaskFromItem({ ...item, due }, "doing").fields.scheduled).toBe(localMinute(new Date("2026-12-20T12:00:00Z")));
  });

  test("recurring keeps the string", () => {
    const due = { date: "2026-12-20", is_recurring: true, string: "every saturday" };
    const t = remoteTaskFromItem({ ...item, due }, "doing");
    expect(t.fields.repeat).toBe("every saturday");
    expect(t.isRecurring).toBe(true);
  });

  test("priority inverts", () => {
    const got = [1, 2, 3, 4].map((p) => remoteTaskFromItem({ ...item, priority: p }, "doing").fields.priority);
    expect(got).toEqual([4, 3, 2, 1]);
  });

  test("tolerates missing optional fields", () => {
    const t = remoteTaskFromItem({ id: "1", content: "x", project_id: "P", checked: false, updated_at: "" } as TodoistItem, "doing");
    expect(t.fields).toMatchObject({ state: "TODO", scheduled: null, deadline: null, priority: 4, labels: [] });
    expect(t.placement).toEqual({ projectId: "P", sectionId: null, parentId: null });
  });
});

describe("projects and sections", () => {
  test("project", () => {
    expect(
      remoteProjectFromJson({ id: "P", name: "Casa", parent_id: "Q", inbox_project: true, is_archived: true, is_deleted: false }),
    ).toEqual({ id: "P", name: "Casa", parentId: "Q", isInbox: true, isArchived: true, isDeleted: false });
    expect(remoteProjectFromJson({ id: "P", name: "Casa" })).toMatchObject({ parentId: null, isInbox: false, isArchived: false, isDeleted: false });
  });

  test("section", () => {
    expect(remoteSectionFromJson({ id: "S", name: "Mercado", project_id: "P", is_deleted: true })).toEqual({
      id: "S",
      name: "Mercado",
      projectId: "P",
      isDeleted: true,
    });
  });
});

const fields: TaskFields = {
  content: "buy milk",
  state: "DOING",
  scheduled: "2026-12-20T09:00",
  deadline: null,
  repeat: null,
  priority: 1,
  labels: ["mercado"],
};

describe("contentArgs", () => {
  test("does not duplicate the doing label when already present", () => {
    const f: TaskFields = { content: "x", state: "DOING", scheduled: null, deadline: null, repeat: null, priority: 4, labels: ["doing", "casa"] };
    expect(contentArgs(f, "doing", null).labels).toEqual(["doing", "casa"]);
  });
  test("add args", () => {
    expect(contentArgs(fields, "doing", null)).toEqual({
      content: "buy milk",
      due: { date: "2026-12-20T09:00:00" },
      priority: 4,
      labels: ["mercado", "doing"],
      deadline: null,
    });
  });

  test("add with a deadline", () => {
    expect(contentArgs({ ...fields, deadline: "2026-12-24" }, "doing", null).deadline).toEqual({ date: "2026-12-24" });
  });

  test("update args only diff", () => {
    expect(contentArgs({ ...fields, priority: 3 }, "doing", fields)).toEqual({ priority: 2 });
    expect(contentArgs(fields, "doing", fields)).toEqual({});
  });

  test("due with repeat", () => {
    const next = { ...fields, repeat: "every saturday", scheduled: "2026-12-20" };
    expect(contentArgs(next, "doing", null).due).toEqual({ string: "every saturday", date: "2026-12-20", is_recurring: true });
    const prev = { ...next };
    expect(contentArgs({ ...next, repeat: "every sunday" }, "doing", prev)).toEqual({
      due: { string: "every sunday", date: "2026-12-20", is_recurring: true },
    });
    expect(contentArgs({ ...next, repeat: null, scheduled: null }, "doing", prev)).toEqual({ due: null });
  });

  test("labels follow state", () => {
    expect(contentArgs({ ...fields, state: "DOING" }, "doing", { ...fields, state: "TODO" })).toEqual({ labels: ["mercado", "doing"] });
    expect(contentArgs({ ...fields, state: "TODO" }, "doing", fields)).toEqual({ labels: ["mercado"] });
    expect(contentArgs({ ...fields, state: "DONE" }, "doing", null).labels).toEqual(["mercado"]);
  });

  test("state change to DONE is not a content arg", () => {
    expect(contentArgs({ ...fields, state: "DONE" }, "doing", { ...fields, state: "TODO" })).toEqual({});
  });
});
