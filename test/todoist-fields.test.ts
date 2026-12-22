import { describe, expect, test } from "bun:test";
import type { TaskFields } from "../src/model";
import { rtask } from "./fixtures";
import { contentArgs, dateOwed, firstDueArg, parseTime, remoteProjectFromJson, remoteSectionFromJson, remoteTaskFromItem, type TodoistItem } from "../src/todoist/fields";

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
  test("a deadline with a time reads as a date", () => {
    const t = remoteTaskFromItem({ ...item, deadline: { date: "2026-12-25T10:00:00" } }, "doing");
    expect(t.fields.deadline).toBe("2026-12-25");
  });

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

  test("keeps what Todoist gave for the due: text, language and fixed timezone", () => {
    const due = { date: "2026-12-20T09:00:00", is_recurring: true, string: "todo dia", lang: "pt", timezone: "America/Sao_Paulo" };
    expect(remoteTaskFromItem({ ...item, due }, "doing").due).toEqual({ string: "todo dia", lang: "pt", timezone: "America/Sao_Paulo" });
    expect(remoteTaskFromItem({ ...item, due: { date: "2026-12-20", string: "x" } }, "doing").due).toEqual({ string: "x", lang: null, timezone: null });
    expect(remoteTaskFromItem({ ...item, due: null }, "doing").due).toBeUndefined();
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

  test("add args with a date and no repeat carry the date", () => {
    expect(contentArgs({ ...fields, scheduled: "2026-12-20" }, "doing", null).due).toEqual({ date: "2026-12-20" });
    expect(firstDueArg({ ...fields, repeat: "every day" })).toEqual({ string: "every day" });
  });

  test("due with repeat", () => {
    const next = { ...fields, repeat: "every saturday", scheduled: "2026-12-20" };
    expect("due" in contentArgs(next, "doing", null)).toBe(false); // an add never carries the text: it goes in an update of its own
    const prev = { ...next };
    expect(contentArgs({ ...next, repeat: "every sunday" }, "doing", prev)).toEqual({ due: { string: "every sunday" } });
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

describe("contentArgs on a recurring task", () => {
  const remote = rtask({
    isRecurring: true,
    fields: { repeat: "toda semana", scheduled: "2026-12-20T09:00" },
    due: { string: "toda semana", lang: "pt", timezone: "America/Sao_Paulo" },
  });
  const f = (o: Partial<TaskFields> = {}): TaskFields => ({ ...remote.fields, ...o });
  const args = (next: TaskFields, r = remote) => contentArgs(next, "doing", r.fields, r);

  test("a date change keeps the text, the language and the timezone", () => {
    expect(args(f({ scheduled: "2026-12-27T09:00" })).due).toEqual({
      string: "toda semana",
      date: "2026-12-27T09:00:00",
      is_recurring: true,
      lang: "pt",
      timezone: "America/Sao_Paulo",
    });
  });

  test("a text change sends the text alone, with its language: Todoist parses it", () => {
    expect(args(f({ repeat: "todo dia" })).due).toEqual({ string: "todo dia", lang: "pt", timezone: "America/Sao_Paulo" });
    expect(args(f({ repeat: "todo dia", scheduled: "2026-12-27T09:00" })).due).toEqual({ string: "todo dia", lang: "pt", timezone: "America/Sao_Paulo" });
  });

  test("no change sends no due", () => {
    expect(args(f())).toEqual({});
  });

  test("an empty merged repeat never sends a due, and neither does a task Todoist keeps with no text", () => {
    expect("due" in args(f({ repeat: null, scheduled: null }))).toBe(false);
    expect("due" in args(f({ repeat: null, scheduled: "2026-12-27T09:00" }))).toBe(false);
    const bare = rtask({ isRecurring: true, fields: { repeat: null, scheduled: "2026-12-20" } });
    expect("due" in contentArgs({ ...bare.fields, scheduled: "2026-12-21" }, "doing", bare.fields, bare)).toBe(false);
  });

  test("a task with no language or timezone sends neither", () => {
    const plain = rtask({ isRecurring: true, fields: { repeat: "every day", scheduled: "2026-12-20" }, due: { string: "every day", lang: null, timezone: null } });
    expect(contentArgs({ ...plain.fields, scheduled: "2026-12-21" }, "doing", plain.fields, plain).due).toEqual({ string: "every day", date: "2026-12-21", is_recurring: true });
  });

  test("a task that is not recurring yet gets the text alone; removing the date clears the due", () => {
    const plain = rtask({ fields: { scheduled: "2026-12-20" } });
    expect(contentArgs({ ...plain.fields, repeat: "every day" }, "doing", plain.fields, plain).due).toEqual({ string: "every day" });
    expect(contentArgs({ ...plain.fields, scheduled: null }, "doing", plain.fields, plain).due).toBeNull();
  });
});

describe("dateOwed", () => {
  const rec = rtask({ isRecurring: true, fields: { repeat: "every day", scheduled: "2026-12-21" } });
  const oneOff = rtask({ fields: { scheduled: "2026-12-21" } });
  test.each([
    ["recurring remote, text and date changed", { ...rec.fields, repeat: "every 2 days", scheduled: "2026-12-30" }, rec, true],
    ["recurring remote, text changed only", { ...rec.fields, repeat: "every 2 days" }, rec, false],
    ["one-off with a date gains a repeat, date unchanged", { ...oneOff.fields, repeat: "every day" }, oneOff, true],
    ["no repeat", { ...oneOff.fields, scheduled: "2026-12-30" }, oneOff, false],
    ["add with a repeat and a date", { ...oneOff.fields, repeat: "every day" }, null, true],
    ["add with a repeat only", { ...oneOff.fields, repeat: "every day", scheduled: null }, null, false],
  ] as const)("%s", (_n, f, r, want) => {
    expect(dateOwed(f as TaskFields, r)).toBe(want);
  });
});

describe("parseTime", () => {
  test("cuts Todoist's microseconds to milliseconds", () => {
    expect(parseTime("2026-12-22T00:14:02.482497Z")).toBe(Date.UTC(2026, 11, 22, 0, 14, 2, 482));
  });
  test("leaves a time without fractions alone, and garbage is NaN", () => {
    expect(parseTime("2026-12-20T12:00:00Z")).toBe(Date.UTC(2026, 11, 20, 12));
    expect(Number.isNaN(parseTime(""))).toBe(true);
  });
});
