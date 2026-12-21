import { describe, expect, test } from "bun:test";
import type { PendingPull, TaskFields } from "../src/model";
import { planSync } from "../src/plan";
import { restoreRejected } from "../src/pending";
import type { RejectedWrite } from "../src/writes";
import { fields, input, rtask, snap, task } from "./fixtures";

const RUN = "run-7";
const pull = (o: Partial<PendingPull> = {}): PendingPull => ({ id: "t1", blockId: "b1", prev: snap(), link: false, fields: {}, move: null, ...o });
let seq = 0;
const rej = (o: Partial<RejectedWrite> = {}): RejectedWrite => ({ seq: ++seq, tag: RUN, kind: "edit-text", block: "b1", reason: "stale", message: "stale", ...o });
const restore = (snapshot: Record<string, ReturnType<typeof snap>>, pending: PendingPull[], reports: RejectedWrite[], runId: string | null = RUN, blocks: Record<string, TaskFields> = {}) =>
  restoreRejected(snapshot, pending, runId, reports, new Map(Object.entries(blocks)));

describe("planSync records what a pull should leave behind", () => {
  test("pulled fields: expected values and the previous entry", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1" })],
        rtasks: [rtask({ fields: { content: "b", state: "DOING", priority: 1 } })],
        snapshot: { t1: snap() },
      }),
    );
    expect(plan.pending).toEqual([
      {
        id: "t1",
        blockId: "b1",
        prev: snap(),
        link: false,
        fields: { content: "b", state: "DOING", priority: 1 },
        move: null,
      },
    ]);
  });

  test("a pull records only the fields it pulled, though one edit writes content and state", () => {
    const t = [task({ todoistId: "t1" })];
    const contentOnly = planSync(input({ tasks: t, rtasks: [rtask({ fields: { content: "b" } })], snapshot: { t1: snap() } }));
    expect(contentOnly.pending[0].fields).toEqual({ content: "b" });
    const stateOnly = planSync(input({ tasks: t, rtasks: [rtask({ fields: { state: "DOING" } })], snapshot: { t1: snap() } }));
    expect(stateOnly.pending[0].fields).toEqual({ state: "DOING" });
  });

  test("a state pull next to a local content edit leaves content out of the record", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "mine" } })],
        rtasks: [rtask({ fields: { state: "DONE" } })],
        snapshot: { t1: snap() },
      }),
    );
    expect(plan.pending[0].fields).toEqual({ state: "DONE" });
    // the rejected edit puts back the old state only: the pushed content stays the base
    const kept = { t1: plan.snapshot.t1 };
    expect(restore(kept, plan.pending, [rej({ kind: "edit-text" })]).t1.fields).toEqual(fields({ content: "mine", state: "TODO" }));
  });

  test("a recurring task reset to TODO records the state and not the content", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { state: "DONE" } })],
        rtasks: [rtask({ isRecurring: true })],
        snapshot: { t1: snap() },
      }),
    );
    expect(plan.pending[0].fields).toEqual({ state: "TODO" });
  });

  test("a pulled move records its target", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1" }), task({ blockId: "b2", todoistId: "t2" })],
        snapshot: { t1: snap(), t2: snap({ blockId: "b2" }) },
        rtasks: [rtask({ placement: { parentId: "t2" } }), rtask({ id: "t2" })],
      }),
    );
    expect(plan.pending).toEqual([{ id: "t1", blockId: "b1", prev: snap(), link: false, fields: {}, move: { toParent: "b2" } }]);
  });

  test("an adopted task records the link write; nothing when nothing was pulled", () => {
    const adopted = planSync(input({ tasks: [task({ fields: { content: "leite" } })], rtasks: [rtask({ fields: { content: "leite" } })] }));
    expect(adopted.pending).toEqual([{ id: "t1", blockId: "b1", prev: null, link: true, fields: {}, move: null }]);
    const quiet = planSync(input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask()], snapshot: { t1: snap() } }));
    expect(quiet.pending).toEqual([]);
  });

  test("a new local task records the link under its temp id", () => {
    const plan = planSync(input({ tasks: [task()] }));
    const [p] = plan.pending;
    expect(p).toMatchObject({ blockId: "b1", prev: null, link: true, fields: {}, move: null });
    expect(Object.keys(plan.snapshot)).toEqual([p.id]);
  });
});

describe("skipped deletes", () => {
  test("a linked block whose task is deleted remotely, with no snapshot entry, is deleted again", () => {
    const plan = planSync(input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask({ isDeleted: true })] }));
    expect(plan.intents).toEqual([{ kind: "delete", blockId: "b1" }]);
    expect(plan.commands).toEqual([]);
    expect(plan.counts.deleted).toBe(1);
  });

  test("push direction leaves it alone, and the deleteLimit still caps it", () => {
    const t = [task({ todoistId: "t1" }), task({ blockId: "b2", todoistId: "t2" })];
    const r = [rtask({ isDeleted: true }), rtask({ id: "t2", isDeleted: true })];
    expect(planSync(input({ tasks: t, rtasks: r, config: { direction: "push" } })).intents).toEqual([]);
    const capped = planSync(input({ tasks: t, rtasks: r, config: { deleteLimit: 1 } }));
    expect(capped.intents).toEqual([]);
    expect(capped.skippedDeletes.outl).toBe(2);
  });
});

describe("a mirrored delete is recorded for the next run", () => {
  const dead = () =>
    planSync(input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask({ isDeleted: true })], snapshot: { t1: snap() } }));

  test("with the entry it removed", () => {
    const plan = dead();
    expect(plan.snapshot).toEqual({});
    expect(plan.pending).toEqual([{ id: "t1", blockId: "b1", prev: snap(), link: false, fields: {}, move: null, deleted: true }]);
  });

  test("a rejected delete puts the entry back, so the delete is tried again", () => {
    const pending = dead().pending;
    expect(restore({}, pending, [rej({ kind: "delete" })])).toEqual({ t1: snap() });
  });

  test("a delete that landed, or a report of another block, restores nothing", () => {
    const pending = dead().pending;
    expect(restore({}, pending, [])).toEqual({});
    expect(restore({}, pending, [rej({ kind: "delete", block: "b9" }), rej({ kind: "delete", tag: "run-6" })])).toEqual({});
  });

  test("an overflow stands for a rejected delete", () => {
    const pending = dead().pending;
    expect(restore({}, pending, [rej({ reason: "overflow", tag: null, block: undefined })])).toEqual({ t1: snap() });
  });

  test("the retry after the entry came back deletes the block", () => {
    const again = planSync(input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask({ isDeleted: true })], snapshot: { t1: snap() } }));
    expect(again.intents).toEqual([{ kind: "delete", blockId: "b1" }]);
  });
});

describe("restoreRejected", () => {
  const edited = { t1: snap({ fields: { content: "new", state: "DONE", priority: 1 } }) };
  const pulled = pull({ prev: snap({ fields: { content: "a" } }), fields: { content: "new", state: "DONE", priority: 1 } });

  test("no report: the snapshot stays as it is, whatever the blocks look like", () => {
    expect(restore(edited, [pulled], [])).toEqual(edited);
  });

  test("a rejected edit restores content and state, not the other fields", () => {
    const out = restore(edited, [pulled], [rej({ kind: "edit-text" })]);
    expect(out.t1.fields).toEqual(fields({ content: "a", priority: 1 }));
  });

  test("a rejected pull the block already holds is not restored: the user typed the same value", () => {
    const holds = { b1: fields({ content: "a", state: "DONE", priority: 4 }) };
    const out = restore(edited, [pulled], [rej({ kind: "edit-text" }), rej({ kind: "set-prop", key: "priority" })], RUN, holds);
    // state matches what the pull wrote, content does not, priority does not
    expect(out.t1.fields).toEqual(fields({ content: "a", state: "DONE", priority: 4 }));
    const same = { b1: fields({ content: "new", state: "DONE", priority: 1 }) };
    expect(restore(edited, [pulled], [rej({ kind: "edit-text" }), rej({ kind: "set-prop", key: "priority" })], RUN, same)).toEqual(edited);
  });

  test("a field the snapshot no longer holds as the run wrote it is left alone: a push landed on top", () => {
    const hooked = { t1: snap({ fields: { content: "new", state: "TODO", priority: 1 } }) }; // the hook pushed TODO after the run wrote DONE
    const out = restore(hooked, [pulled], [rej({ kind: "edit-text" })]);
    expect(out.t1.fields).toEqual(fields({ content: "a", state: "TODO", priority: 1 }));
  });

  test("a rejected prop restores only that field", () => {
    const out = restore(edited, [pulled], [rej({ kind: "set-prop", key: "priority" })]);
    expect(out.t1.fields).toEqual(fields({ content: "new", state: "DONE", priority: 4 }));
  });

  test("a rejected prop the run did not pull changes nothing", () => {
    expect(restore(edited, [pulled], [rej({ kind: "set-prop", key: "labels" })])).toEqual(edited);
  });

  test("a rejected move restores the old placement", () => {
    const moved = { projectId: "p1", sectionId: null, parentId: "t2" };
    const s = { t1: snap({ placement: moved }) };
    const p = pull({ move: { toParent: "b2" } });
    expect(restore(s, [p], [rej({ kind: "move" })]).t1.placement).toEqual(snap().placement);
    expect(restore(s, [p], [rej({ kind: "edit-text" })])).toEqual(s);
  });

  test("a rejected link keeps the entry, or goes back to the old one", () => {
    const s = { t1: snap() };
    const link = rej({ kind: "set-prop", key: "todoist-id" });
    expect(restore(s, [pull({ prev: null, link: true })], [link])).toEqual(s);
    const before = snap({ blockId: "" });
    expect(restore(s, [pull({ prev: before, link: true })], [link])).toEqual({ t1: before });
  });

  test("a rejected link of the same block keeps what Todoist took: only the rejected fields go back", () => {
    const s = { t1: snap({ fields: { content: "a", state: "DONE", repeat: "every week", scheduled: "2026-05-17" } }) };
    const p = pull({ prev: snap({ fields: { content: "a" } }), link: true });
    expect(restore(s, [p], [rej({ kind: "set-prop", key: "todoist-id" })])).toEqual(s);
  });

  test("a close of an occurrence with no known date is not forgotten when the run's writes are rejected", () => {
    const undated = { t1: { ...snap({ fields: { content: "a", repeat: "every day" } }), updatedAt: "" } };
    const at = (scheduled: string) => rtask({ isRecurring: true, fields: { content: "a", repeat: "every day", scheduled } });
    const tasks = [task({ todoistId: "t1", fields: { content: "a", state: "DONE", repeat: "every day" } })];
    const plan = planSync(input({ tasks, snapshot: undated, rtasks: [at("2026-03-04")] }));
    const all = [rej({ kind: "edit-text" }), rej({ kind: "set-prop", key: "scheduled" })];
    const back = restore(plan.snapshot, plan.pending, all);
    const closes = (scheduled: string) => planSync(input({ tasks, snapshot: back, rtasks: [at(scheduled)] })).commands.filter((c) => c.type === "item_close").length;
    expect(closes("2026-03-05")).toBe(0);
    expect(closes("2026-03-04")).toBe(1);
  });

  test("a rejected first date leaves the task undated: a tick of it is still sent", () => {
    const undated = { t1: { ...snap({ fields: { content: "a", repeat: "every day" } }), updatedAt: "" } };
    const rtasks = [rtask({ isRecurring: true, fields: { content: "a", repeat: "every day", scheduled: "2026-03-04" } })];
    const plan = planSync(input({ tasks: [task({ todoistId: "t1", fields: { content: "a", repeat: "every day" } })], snapshot: undated, rtasks }));
    const back = restore(plan.snapshot, plan.pending, [rej({ kind: "set-prop", key: "scheduled" })]);
    const ticked = [task({ todoistId: "t1", fields: { content: "a", state: "DONE", repeat: "every day" } })];
    expect(planSync(input({ tasks: ticked, snapshot: back, rtasks })).commands.map((c) => c.type)).toEqual(["item_close"]);
  });

  test("an entry with no old base is dropped when anything of it was rejected", () => {
    const s = { t1: snap() };
    expect(restore(s, [pull({ prev: null, link: true, fields: { content: "a", state: "TODO" } })], [rej({ kind: "edit-text" })])).toEqual({});
  });

  test("a report of another run, another block or another kind is ignored", () => {
    expect(restore(edited, [pulled], [rej({ tag: "run-6" }), rej({ tag: null }), rej({ block: "b9" }), rej({ kind: "delete" }), rej({ kind: "append-tree" })])).toEqual(edited);
    expect(restore(edited, [pulled], [rej()], null)).toEqual(edited);
  });

  test("overflow rejects every pending pull, whatever its tag", () => {
    const moved = { projectId: "p1", sectionId: null, parentId: "t2" };
    const s = { t1: snap({ fields: { content: "new" }, placement: moved }), t2: snap({ blockId: "b2" }) };
    const out = restore(s, [pull({ prev: snap(), fields: { content: "new", state: "TODO" }, move: { toParent: "b2" } }), pull({ id: "t2", blockId: "b2", prev: null, link: true })], [rej({ kind: "edit-text", reason: "overflow", tag: null, block: undefined })]);
    expect(out).toEqual({ t1: snap(), t2: snap({ blockId: "b2" }) });
  });

  test("an entry that moved on to another block is left alone", () => {
    const s = { t1: snap({ blockId: "other", fields: { content: "new" } }) };
    expect(restore(s, [pulled], [rej()])).toEqual(s);
  });
});
