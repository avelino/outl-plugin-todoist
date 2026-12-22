import { describe, expect, test } from "bun:test";
import type { OutboxEntry } from "../src/model";
import { mergeOutbox, settleOutbox, TEMP_REF } from "../src/outbox";
import { planSync } from "../src/plan";
import { fields, input, page, rtask, snap, task } from "./fixtures";

const place = (o: Partial<{ projectId: string; sectionId: string | null; parentId: string | null }> = {}) => ({ projectId: "p1", sectionId: null, parentId: null, ...o });
const push = (o: Partial<OutboxEntry> = {}): OutboxEntry => ({ kind: "push", id: "t1", blockId: "b1", fields: {}, placement: null, ...o });
const add = (o: Partial<OutboxEntry> = {}): OutboxEntry => ({ kind: "add", id: "temp1", blockId: "b1", fields: fields({ content: "pao" }), placement: place(), ...o });

const settle = (entries: OutboxEntry[], o: Parameters<typeof input>[0] = {}) => {
  const i = input(o);
  return settleOutbox({ entries, snapshot: i.snapshot, remote: i.remote, local: i.local });
};

describe("planSync records what it is about to send", () => {
  test("a push keeps the fields and the placement that were sent, and nothing else", () => {
    const plan = planSync(input({ tasks: [task({ todoistId: "t1", fields: { content: "b", priority: 1 } })], rtasks: [rtask()], snapshot: { t1: snap() } }));
    expect(plan.outbox).toEqual([{ kind: "push", id: "t1", blockId: "b1", fields: { content: "b", priority: 1 }, placement: null }]);
    const moved = planSync(input({ tasks: [task({ todoistId: "t1", parentBlockId: "b2" }), task({ blockId: "b2", todoistId: "t2" })], rtasks: [rtask(), rtask({ id: "t2" })], snapshot: { t1: snap(), t2: snap({ blockId: "b2" }) } }));
    expect(moved.outbox).toEqual([{ kind: "push", id: "t1", blockId: "b1", fields: {}, placement: place({ parentId: "t2" }) }]);
  });

  test("a new task keeps everything it was created with; a temp id of the run is marked, not kept", () => {
    const plan = planSync(input({ tasks: [task({ fields: { content: "pai" } }), task({ blockId: "b2", parentBlockId: "b1", depth: 1, fields: { content: "filho" } })] }));
    const [parent, child] = plan.outbox;
    expect(parent).toMatchObject({ kind: "add", blockId: "b1", fields: fields({ content: "pai" }), placement: place() });
    expect(child).toMatchObject({ kind: "add", blockId: "b2", placement: place({ parentId: TEMP_REF }) });
  });

  test("nothing sent, nothing kept", () => {
    expect(planSync(input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask()], snapshot: { t1: snap() } })).outbox).toEqual([]);
  });
});

describe("settleOutbox: a push whose answer was lost", () => {
  const snapshot = { t1: snap({ fields: { content: "a", priority: 4 } }) };

  test("a field the remote now holds as sent takes the sent value as its base", () => {
    const out = settle([push({ fields: { content: "b", priority: 1 } })], { tasks: [task({ todoistId: "t1" })], snapshot, rtasks: [rtask({ fields: { content: "b", priority: 4 } })] });
    expect(out.snapshot.t1.fields).toEqual(fields({ content: "b", priority: 4 }));
  });

  test("labels are compared as a set", () => {
    const out = settle([push({ fields: { labels: ["b", "a"] } })], { tasks: [task({ todoistId: "t1" })], snapshot, rtasks: [rtask({ fields: { labels: ["a", "b"] } })] });
    expect(out.snapshot.t1.fields.labels).toEqual(["b", "a"]);
  });

  test("a sent move the remote now shows becomes the base placement; a temp ref or another value does not", () => {
    const rt = [rtask({ placement: { parentId: "t2" } })];
    const tasks = [task({ todoistId: "t1" })];
    expect(settle([push({ placement: place({ parentId: "t2" }) })], { tasks, snapshot, rtasks: rt }).snapshot.t1.placement).toEqual(place({ parentId: "t2" }));
    expect(settle([push({ placement: place({ parentId: TEMP_REF }) })], { tasks, snapshot, rtasks: rt }).snapshot.t1.placement).toEqual(place());
    expect(settle([push({ placement: place({ parentId: "t3" }) })], { tasks, snapshot, rtasks: rt }).snapshot.t1.placement).toEqual(place());
  });

  test("a task pulled as a new block (no block id yet) settles too: the hook pushed it before a run saw its block", () => {
    const out = settle([push({ fields: { content: "b" } })], { tasks: [task({ todoistId: "t1" })], snapshot: { t1: snap({ blockId: "", fields: { content: "a" } }) }, rtasks: [rtask({ fields: { content: "b" } })] });
    expect(out.snapshot.t1.fields.content).toBe("b");
  });

  test("a push that never arrived changes nothing", () => {
    const out = settle([push({ fields: { content: "b" } })], { tasks: [task({ todoistId: "t1" })], snapshot, rtasks: [rtask({ fields: { content: "a" } })] });
    expect(out.snapshot).toEqual(snapshot);
  });

  test("a task that is gone, deleted or moved to another block is left alone", () => {
    const e = [push({ fields: { content: "b" } })];
    expect(settle(e, { snapshot, rtasks: [] }).snapshot).toEqual(snapshot);
    expect(settle(e, { snapshot, rtasks: [rtask({ isDeleted: true, fields: { content: "b" } })] }).snapshot).toEqual(snapshot);
    expect(settle([push({ blockId: "other", fields: { content: "b" } })], { snapshot, rtasks: [rtask({ fields: { content: "b" } })] }).snapshot).toEqual(snapshot);
  });
});

describe("settleOutbox: an add whose answer was lost", () => {
  const edited = task({ fields: { content: "pao integral" } }); // the user typed on after the add was sent
  const created = (o: Parameters<typeof rtask>[0] = {}) => rtask({ id: "I9", ...o, fields: { content: "pao", ...o?.fields } });

  test("the new remote task is found by what was sent, linked to that block, and the sent values are its base", () => {
    const out = settle([add()], { tasks: [edited], rtasks: [created()] });
    expect(out.snapshot.I9).toEqual({ blockId: "b1", fields: fields({ content: "pao" }), placement: place(), updatedAt: created().updatedAt });
    expect(out.unmatched).toEqual([]);
  });

  test("a lost add with a repeat takes the due Todoist holds as base", () => {
    const sent = add({ fields: fields({ content: "pao", repeat: "every day", scheduled: "2026-12-25" }) });
    const held = settle([sent], { tasks: [edited], rtasks: [created({ fields: { repeat: "every day", scheduled: "2026-12-22" } })] });
    expect(held.snapshot.I9.fields.scheduled).toBe("2026-12-22");
    expect(held.snapshot.I9.fields.repeat).toBe("every day");
    const bare = settle([sent], { tasks: [edited], rtasks: [created()] });
    expect(bare.snapshot.I9.fields.scheduled).toBeNull();
    expect(bare.snapshot.I9.fields.repeat).toBeNull();
  });

  test("no such task in Todoist: the add never arrived, it stays for the next try", () => {
    const out = settle([add()], { tasks: [edited], rtasks: [created({ fields: { content: "outro" } })] });
    expect(out.snapshot).toEqual({});
    expect(out.unmatched).toEqual([add()]);
  });

  test("the placement must agree: another project is another task", () => {
    expect(settle([add()], { tasks: [edited], rtasks: [created({ placement: { projectId: "p2" } })] }).unmatched).toHaveLength(1);
    expect(settle([add({ placement: place({ parentId: TEMP_REF }) })], { tasks: [edited], rtasks: [created()] }).unmatched).toHaveLength(1);
    expect(settle([add({ placement: place({ parentId: TEMP_REF }) })], { tasks: [edited], rtasks: [created({ placement: { parentId: "I8" } })] }).snapshot.I9.placement).toEqual(place({ parentId: "I8" }));
  });

  test("a task a block already owns is not a candidate, and two identical adds pair one to one", () => {
    const owned = settle([add()], { tasks: [edited, task({ blockId: "b2", todoistId: "I9" })], rtasks: [created()] });
    expect(owned.unmatched).toHaveLength(1);
    const two = settle([add(), add({ id: "temp2", blockId: "b2" })], { tasks: [edited, task({ blockId: "b2" })], rtasks: [created({ id: "I1" }), created({ id: "I2" })] });
    expect(Object.entries(two.snapshot).map(([id, e]) => [id, e.blockId])).toEqual([["I1", "b1"], ["I2", "b2"]]);
  });

  test("a block that got its id meanwhile, or a snapshot entry for it, resolves the add", () => {
    expect(settle([add()], { tasks: [task({ todoistId: "I5" })], rtasks: [created()] }).unmatched).toEqual([]);
    expect(settle([add()], { tasks: [edited], rtasks: [created()], snapshot: { I5: snap({ blockId: "b1" }) } }).unmatched).toEqual([]);
  });

  test("a block the user deleted meanwhile still gets its task matched, so the task can be deleted", () => {
    const out = settle([add()], { tasks: [], rtasks: [created()], pages: [page()] });
    expect(out.snapshot.I9.blockId).toBe("b1");
  });

  test("an unmatched add is carried only while its block is still there, unlinked", () => {
    expect(settle([add()], { tasks: [] }).unmatched).toEqual([]);
    expect(settle([add()], { tasks: [edited] }).unmatched).toEqual([add()]);
  });

  test("a deleted task is a candidate only once the add is known to have landed", () => {
    const gone = created({ isDeleted: true });
    expect(settle([add()], { tasks: [edited], rtasks: [gone] }).unmatched).toHaveLength(1);
    expect(settle([add({ landed: true })], { tasks: [edited], rtasks: [gone] }).snapshot.I9.blockId).toBe("b1");
  });

  test("a block linked to a task that is already deleted follows it, and is not written to or added again", () => {
    const plan = planSync(input({ tasks: [task()], snapshot: { I9: snap({ blockId: "b1" }) }, rtasks: [rtask({ id: "I9", isDeleted: true })] }));
    expect(plan.intents).toEqual([{ kind: "delete", blockId: "b1" }]);
    expect(plan.commands).toEqual([]);
    expect(plan.snapshot).toEqual({});
  });

  test("an add is also a task that was sent DONE", () => {
    const out = settle([add({ fields: fields({ content: "pao", state: "DONE" }) })], { tasks: [edited], rtasks: [created({ fields: { state: "DONE" } })] });
    expect(out.snapshot.I9.fields.state).toBe("DONE");
  });
});

describe("settleOutbox: pairing by every sent field", () => {
  const made = (id: string, priority: 1 | 4) => rtask({ id, fields: { content: "pao", priority } });

  test("two adds with the same content get the task that carries their own fields, whatever the id order", () => {
    const urgent = add({ id: "tz", blockId: "Z1", fields: fields({ content: "pao", priority: 1 }) });
    const plain = add({ id: "ta", blockId: "A1", fields: fields({ content: "pao", priority: 4 }) });
    const out = settle([urgent, plain], { tasks: [task({ blockId: "Z1" }), task({ blockId: "A1" })], rtasks: [made("I2", 1), made("I3", 4)] });
    expect(Object.entries(out.snapshot).map(([id, e]) => [id, e.blockId]).sort()).toEqual([["I2", "Z1"], ["I3", "A1"]]);
  });

  test("a task edited in Todoist since the add is still the one, when no other fits better", () => {
    const mine = add({ fields: fields({ content: "pao", priority: 1 }) });
    const out = settle([mine], { tasks: [task()], rtasks: [made("I2", 4)] });
    expect(out.snapshot.I2.blockId).toBe("b1");
  });
});

describe("a base that says the occurrence was already closed", () => {
  // The hook closed the 2026-03-04 occurrence, a run pulled the new date, and the block still says DONE. The user
  // unticks it while the next run reads and the hook's request fails: its record says the state it wanted to send.
  const shown = { content: "a", repeat: "every day", scheduled: "2026-03-05" };
  const base = { t1: snap({ fields: { ...shown, state: "DONE" } }) };
  const block = task({ todoistId: "t1", fields: { ...shown, state: "DONE" } });
  for (const state of ["TODO", "DOING"] as const) {
    test(`an untick to ${state} that never landed does not close the next occurrence`, () => {
      const rtasks = [rtask({ isRecurring: true, fields: { ...shown, state } })];
      const { snapshot } = settle([push({ fields: { state } })], { tasks: [block], snapshot: base, rtasks });
      expect(snapshot.t1.fields.state).toBe("DONE");
      expect(planSync(input({ tasks: [block], snapshot, rtasks })).commands.filter((c) => c.type === "item_close")).toEqual([]);
    });
  }

  test("a task that does not recur still settles its reopening", () => {
    const { snapshot } = settle([push({ fields: { state: "TODO" } })], { tasks: [block], snapshot: { t1: snap({ fields: { content: "a", state: "DONE" } }) }, rtasks: [rtask({ fields: { content: "a", state: "TODO" } })] });
    expect(snapshot.t1.fields.state).toBe("TODO");
  });
});

describe("a close on a recurring task whose answer was lost", () => {
  const sentClose = [push({ fields: { state: "DONE" } })];
  const base = { t1: snap({ fields: { content: "a", repeat: "every day", scheduled: "2026-03-04" } }) };
  const recurring = (scheduled: string) => rtask({ isRecurring: true, fields: { content: "a", repeat: "every day", scheduled } });
  const block = task({ todoistId: "t1", fields: { content: "a", state: "DONE", repeat: "every day", scheduled: "2026-03-04" } });

  test("the outbox does not guess: the base stays what the run saved (the planner settles it by the date)", () => {
    const out = settle(sentClose, { tasks: [block], snapshot: base, rtasks: [recurring("2026-03-05")] });
    expect(out.snapshot.t1.fields.state).toBe("TODO");
  });

  test("the task moved on: no second close, the block goes back with the new date", () => {
    const i = input({ tasks: [block], snapshot: settle(sentClose, { tasks: [block], snapshot: base, rtasks: [recurring("2026-03-05")] }).snapshot, rtasks: [recurring("2026-03-05")] });
    const plan = planSync(i);
    expect(plan.commands).toEqual([]);
    expect(plan.snapshot.t1.fields).toMatchObject({ state: "TODO", scheduled: "2026-03-05" });
  });

  test("the task unchanged: the close never arrived, so it is sent", () => {
    const i = input({ tasks: [block], snapshot: base, rtasks: [recurring("2026-03-04")] });
    expect(planSync(i).commands.map((c) => c.type)).toEqual(["item_close"]);
  });
});

describe("a close of a recurring task the plugin has not seen a date for, whose answer was lost", () => {
  const base = { t1: { ...snap({ fields: { content: "a", repeat: "every day" } }), updatedAt: "" } };
  const block = task({ todoistId: "t1", fields: { content: "a", state: "DONE", repeat: "every day" } });
  const recurring = (scheduled: string) => rtask({ isRecurring: true, fields: { content: "a", repeat: "every day", scheduled } });
  const sent = (rtasks: ReturnType<typeof rtask>[], b = base) => planSync(input({ tasks: [block], snapshot: b, rtasks })).outbox;
  const closesAfter = (entries: OutboxEntry[], rtasks: ReturnType<typeof rtask>[], b = base) =>
    planSync(input({ tasks: [block], snapshot: settle(entries, { tasks: [block], snapshot: b, rtasks }).snapshot, rtasks })).commands.filter((c) => c.type === "item_close").length;

  test("the outbox says which occurrence was closed", () => {
    expect(sent([recurring("2026-03-04")])).toMatchObject([{ kind: "push", id: "t1", closing: "2026-03-04" }]);
  });

  test("the date moved: it landed, no second close", () => {
    expect(closesAfter(sent([recurring("2026-03-04")]), [recurring("2026-03-05")])).toBe(0);
  });

  test("the same date: it never arrived, so it is sent", () => {
    expect(closesAfter(sent([recurring("2026-03-04")]), [recurring("2026-03-04")])).toBe(1);
  });

  test("the repeat and the tick went out together, and Todoist chose the date: no second close", () => {
    const plain = { t1: { ...snap({ fields: { content: "a" } }), updatedAt: "" } };
    const entries = sent([rtask({ fields: { content: "a" } })], plain);
    expect(entries).toMatchObject([{ closing: null }]);
    expect(closesAfter(entries, [recurring("2026-03-05")], plain)).toBe(0);
  });
});

describe("the date put back one period and ticked, the answer lost", () => {
  // Todoist advances the date it was sent to the very date the base holds.
  const at = (scheduled: string, updatedAt: string) => ({ ...rtask({ isRecurring: true, fields: { content: "a", repeat: "every day", scheduled } }), updatedAt });
  const before = at("2026-03-05", "2026-03-01T00:00:00Z");
  const snapshot = { t1: { ...snap({ fields: { content: "a", repeat: "every day", scheduled: "2026-03-05" } }), updatedAt: before.updatedAt } };
  const tasks = [task({ todoistId: "t1", fields: { content: "a", state: "DONE", repeat: "every day", scheduled: "2026-03-04" } })];
  const next = (now: typeof before) => {
    const entries = planSync(input({ tasks, snapshot, rtasks: [before] })).outbox;
    return planSync(input({ tasks, snapshot: settle(entries, { tasks, snapshot, rtasks: [now] }).snapshot, rtasks: [now] })).commands.map((c) => c.type);
  };

  test("the task changed in Todoist: it landed, nothing is sent again", () => {
    expect(next(at("2026-03-05", "2026-03-01T00:00:09Z"))).toEqual([]);
  });

  test("the task did not change: it never arrived, so both are sent", () => {
    expect(next(before)).toEqual(["item_update", "item_close"]);
  });
});

describe("mergeOutbox", () => {
  test("a carried add keeps what its first send held; the plan's new add for the same block is not kept", () => {
    const carried = add({ fields: fields({ content: "pao" }) });
    const again = add({ fields: fields({ content: "pao integral" }) });
    const other = add({ id: "temp2", blockId: "b2" });
    expect(mergeOutbox([carried], [again, other, push()])).toEqual([carried, other, push()]);
  });
});

describe("an add that landed but whose task cannot be seen", () => {
  test("is not sent again, and neither is anything under it", () => {
    const plan = planSync(input({ tasks: [task(), task({ blockId: "b2", parentBlockId: "b1", depth: 1 }), task({ blockId: "b3" })], heldAdds: ["b1"] }));
    expect(plan.commands.map((c) => c.type)).toEqual(["item_add"]);
    expect(plan.outbox.map((e) => e.blockId)).toEqual(["b3"]);
    expect(Object.values(plan.snapshot).map((e) => e.blockId)).toEqual(["b3"]);
  });
});

describe("settleOutbox: a push whose text-only due answer was lost", () => {
  test("a lost text-only push leaves the date owed", () => {
    const entry = push({ fields: { repeat: "every 2 days" }, dateLater: true });
    const base = { tasks: [task({ todoistId: "t1" })], snapshot: { t1: snap({ fields: { repeat: "every day", scheduled: "2026-12-21" } }) } };
    const landed = settle([entry], { ...base, rtasks: [rtask({ isRecurring: true, fields: { repeat: "every 2 days", scheduled: "2026-12-23" } })] });
    expect(landed.snapshot.t1.dateOwed).toBe(true);
    const lost = settle([entry], { ...base, rtasks: [rtask({ isRecurring: true, fields: { repeat: "every day", scheduled: "2026-12-21" } })] });
    expect(lost.snapshot.t1.dateOwed).toBeUndefined();
  });
});
