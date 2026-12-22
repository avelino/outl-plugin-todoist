import { describe, expect, test } from "bun:test";
import type { Block, FetchOptions, LogOp } from "@outl/plugin-sdk";
import { handleOp } from "../src/hook";
import { closeUuid } from "../src/hash";
import type { Snapshot } from "../src/model";
import { fields } from "./fixtures";
import { fakeCtx, type FakeCtx, type ScriptedResponse } from "./fake-ctx";

const SYNC = "https://api.todoist.com/api/v1/sync";
const ok: ScriptedResponse = {
  match: (u) => u === SYNC,
  status: 200,
  body: (o: FetchOptions) => {
    const cmds = JSON.parse(decodeURIComponent(/commands=([^&]*)/.exec(o.body ?? "")?.[1] ?? "[]")) as { uuid: string }[];
    return { sync_token: "W", sync_status: Object.fromEntries(cmds.map((c) => [c.uuid, "ok"])), temp_id_mapping: {} };
  },
};
const TASK = "https://api.todoist.com/api/v1/tasks/T1";
const get = (labels: string[], status = 200): ScriptedResponse => ({ match: (u) => u === TASK, status, body: status === 200 ? { id: "T1", content: "leite", project_id: "P1", checked: false, labels } : "no" });
const gets = (ctx: FakeCtx) => ctx.requests.filter((r) => r.url === TASK);
const sent = (ctx: FakeCtx) => ctx.requests.filter((r) => r.url === SYNC).map((r) => JSON.parse(decodeURIComponent(/commands=([^&]*)/.exec(r.opts.body ?? "")?.[1] ?? "[]")) as { type: string; args: Record<string, unknown> }[]);

const snap = (state: "TODO" | "DOING" | "DONE" = "TODO"): Snapshot => ({
  T1: { blockId: "b1", fields: fields({ content: "leite", state }), placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "x" },
});
const block = (o: Partial<Block> = {}): Block => ({ id: "b1", text: "leite", parent: null, page: "todoist-casa", todo: "DONE", props: { "todoist-id": "T1" }, ...o });
const edit = (o: Partial<LogOp> = {}): LogOp => ({ kind: "Edit", node: "b1", todo: "DONE", ...o });
const mk = (b: Block | null, o: { config?: Record<string, unknown>; snapshot?: Snapshot; net?: ScriptedResponse[] } = {}) =>
  fakeCtx({
    secrets: { token: "tok" },
    blocks: b ? [b] : [],
    config: o.config,
    net: o.net ?? [ok],
    storage: { snapshot: o.snapshot ?? snap() },
  });

describe("handleOp", () => {
  test("ignores ops on blocks without todoist-id", async () => {
    const ctx = mk(block({ props: {} }));
    await handleOp(ctx, edit());
    expect(ctx.requests).toEqual([]);
    expect(ctx.store.get("localEdits")).toBeUndefined();
  });

  test("ignores other op kinds", async () => {
    const ctx = mk(block());
    await handleOp(ctx, edit({ kind: "Insert" }));
    expect(ctx.requests).toEqual([]);
    expect(ctx.store.get("localEdits")).toBeUndefined();
  });

  test("records local edit time", async () => {
    const ctx = mk(block());
    const before = Date.now();
    await handleOp(ctx, { kind: "SetProp", node: "b1" });
    const edits = ctx.store.get("localEdits") as Record<string, number>;
    expect(edits.b1).toBeGreaterThanOrEqual(before);
    expect(ctx.requests).toEqual([]);
  });

  test("pushes close on DONE", async () => {
    const ctx = mk(block());
    await handleOp(ctx, edit());
    expect(ctx.requests).toHaveLength(1);
    expect(ctx.requests[0].opts.timeoutMs).toBe(3000);
    expect(sent(ctx)[0].map((c) => [c.type, c.args])).toEqual([["item_close", { id: "T1" }]]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("DONE");
  });

  test("pushes uncomplete when leaving DONE", async () => {
    const ctx = mk(block({ todo: "TODO" }), { snapshot: snap("DONE"), net: [ok, get([])] });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(sent(ctx).flat().map((c) => c.type)).toEqual(["item_uncomplete"]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("TODO");
  });

  test("reopening a task that still carries the doing label removes it", async () => {
    const ctx = mk(block({ todo: "TODO" }), { snapshot: snap("DONE"), net: [ok, get(["b", "doing"]), ok] });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(sent(ctx).flat().map((c) => [c.type, c.args])).toEqual([["item_uncomplete", { id: "T1" }], ["item_update", { id: "T1", labels: ["b"] }]]);
  });

  test("a rejected uncomplete stops before the label", async () => {
    const reject: ScriptedResponse = { match: (u) => u === SYNC, status: 200, body: (o: FetchOptions) => ({ sync_status: Object.fromEntries(JSON.parse(decodeURIComponent(/commands=([^&]*)/.exec(o.body ?? "")?.[1] ?? "[]")).map((c: { uuid: string }) => [c.uuid, { error: "no" }])), temp_id_mapping: {} }) };
    const ctx = mk(block({ todo: "TODO" }), { snapshot: snap("DONE"), net: [reject] });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(gets(ctx)).toEqual([]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("DONE");
  });

  test("pushes the doing label on DOING, on top of the labels Todoist has now", async () => {
    const ctx = mk(block({ todo: "DOING" }), { net: [get(["b"]), ok] });
    await handleOp(ctx, edit({ todo: "DOING" }));
    expect(sent(ctx)[0].map((c) => [c.type, c.args])).toEqual([["item_update", { id: "T1", labels: ["b", "doing"] }]]);
    const entry = (ctx.store.get("snapshot") as Snapshot).T1;
    expect(entry.fields.state).toBe("DOING");
    expect(entry.fields.labels).toEqual([]); // the base never claims a label this device did not see
  });

  test("leaving DOING removes only the doing label", async () => {
    const ctx = mk(block({ todo: "TODO" }), { snapshot: snap("DOING"), net: [get(["b", "doing"]), ok] });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(sent(ctx)[0].map((c) => [c.type, c.args])).toEqual([["item_update", { id: "T1", labels: ["b"] }]]);
  });

  test("closing a DOING task keeps the labels Todoist has", async () => {
    const ctx = mk(block(), { snapshot: snap("DOING"), net: [get(["b", "doing"]), ok] });
    await handleOp(ctx, edit());
    expect(sent(ctx)[0].map((c) => [c.type, c.args])).toEqual([["item_update", { id: "T1", labels: ["b"] }], ["item_close", { id: "T1" }]]);
  });

  test("the doing label is already there: no update", async () => {
    const ctx = mk(block({ todo: "DOING" }), { net: [get(["doing"])] });
    await handleOp(ctx, edit({ todo: "DOING" }));
    expect(ctx.requests.filter((r) => r.url === SYNC)).toEqual([]);
  });

  test("a task Todoist does not return sends nothing", async () => {
    const ctx = mk(block({ todo: "DOING" }), { net: [get([], 404)] });
    await handleOp(ctx, edit({ todo: "DOING" }));
    expect(ctx.requests.filter((r) => r.url === SYNC)).toEqual([]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("TODO");
  });

  test("a failed read sends nothing and is logged", async () => {
    const ctx = mk(block({ todo: "DOING" }), { net: [get([], 500)] });
    await handleOp(ctx, edit({ todo: "DOING" }));
    expect(ctx.requests.filter((r) => r.url === SYNC)).toEqual([]);
    expect(ctx.logs.some((l) => l.startsWith("warn:"))).toBe(true);
  });

  test("no read when the doing label does not change", async () => {
    const ctx = mk(block());
    await handleOp(ctx, edit());
    expect(gets(ctx)).toEqual([]);
  });

  test("no request when state already matches the snapshot", async () => {
    const ctx = mk(block(), { snapshot: snap("DONE") });
    await handleOp(ctx, edit());
    expect(ctx.requests).toEqual([]);
  });

  test("pull direction never writes to todoist", async () => {
    const ctx = mk(block(), { config: { direction: "pull" } });
    await handleOp(ctx, edit());
    expect(ctx.requests).toEqual([]);
    expect((ctx.store.get("localEdits") as Record<string, number>).b1).toBeGreaterThan(0);
  });

  test("network error is swallowed and logged", async () => {
    const ctx = mk(block(), { net: [{ match: (u) => u === SYNC, status: 500, body: "oops" }] });
    await handleOp(ctx, edit());
    expect(ctx.logs.some((l) => l.startsWith("warn:"))).toBe(true);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("TODO");
  });

  test("the push is recorded before the request and forgotten once it was answered", async () => {
    const ctx = mk(block());
    await handleOp(ctx, edit());
    expect(ctx.store.get("hookSent")).toEqual({});
  });

  test("a request whose answer never came stays recorded, for the next run to settle", async () => {
    const ctx = mk(block(), { net: [{ match: (u) => u === SYNC, status: 500, body: "oops" }] });
    await handleOp(ctx, edit());
    expect(ctx.store.get("hookSent")).toMatchObject({ T1: { blockId: "b1", state: "DONE" } });
  });

  test("leaves the run's rejected-write reports alone: no ack, no read", async () => {
    const ctx = mk(block());
    const pending = [{ id: "T1", blockId: "b1", prev: null, link: true, fields: {}, move: null }];
    ctx.store.set("pending", pending);
    ctx.store.set("pendingRun", "run-1");
    ctx.ledger.push({ seq: 1, tag: "run-1", kind: "edit-text", block: "b1", reason: "stale", message: "stale" });
    await ctx.turn(() => handleOp(ctx, edit()));
    expect(ctx.acks).toEqual([]);
    expect(ctx.ledger).toHaveLength(1);
    expect(ctx.store.get("pending")).toEqual(pending); // nor what the run saved for matching them
    expect(ctx.store.get("pendingRun")).toBe("run-1");
  });
});

describe("handleOp on a recurring task", () => {
  const recurring = (state: "TODO" | "DOING" | "DONE" = "TODO"): Snapshot => ({
    T1: { ...snap(state).T1, fields: fields({ content: "leite", state, repeat: "every day", scheduled: "2026-03-04" }) },
  });
  const getDue = (date: string, status = 200): ScriptedResponse => ({
    match: (u) => u === TASK,
    status,
    body: status === 200 ? { id: "T1", content: "leite", project_id: "P1", checked: false, labels: [], due: { date, is_recurring: true, string: "every day" } } : "no",
  });

  test("reads the task first and closes when the date is the one the block showed", async () => {
    const ctx = mk(block(), { snapshot: recurring(), net: [getDue("2026-03-04"), ok] });
    await handleOp(ctx, edit());
    expect(gets(ctx)).toHaveLength(1);
    expect(gets(ctx)[0].opts.timeoutMs).toBe(3000);
    expect(sent(ctx).flat().map((c) => [c.type, c.args])).toEqual([["item_close", { id: "T1" }]]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("DONE");
  });

  test("a date that moved since: nothing is sent, the run decides", async () => {
    const ctx = mk(block(), { snapshot: recurring(), net: [getDue("2026-03-05"), ok] });
    await handleOp(ctx, edit());
    expect(sent(ctx)).toEqual([]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("TODO");
  });

  test("a read that fails sends nothing", async () => {
    const ctx = mk(block(), { snapshot: recurring(), net: [getDue("", 404), ok] });
    await handleOp(ctx, edit());
    expect(sent(ctx)).toEqual([]);
  });

  test("leaving DONE never reopens a recurring task", async () => {
    const ctx = mk(block({ todo: "TODO" }), { snapshot: recurring("DONE"), net: [getDue("2026-03-05"), ok] });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(sent(ctx).flat().map((c) => c.type)).not.toContain("item_uncomplete");
  });

  const closeUuids = async () => {
    const ctx = mk(block(), { snapshot: recurring(), net: [getDue("2026-03-04"), ok] });
    await handleOp(ctx, edit());
    return ctx.requests.filter((r) => r.url === SYNC).flatMap((r) => JSON.parse(decodeURIComponent(/commands=([^&]*)/.exec(r.opts.body ?? "")?.[1] ?? "[]")) as { type: string; uuid: string }[]).filter((c) => c.type === "item_close").map((c) => c.uuid);
  };

  test("the hook's close uses the occurrence uuid, whenever it runs", async () => {
    const first = await closeUuids();
    await new Promise((r) => setTimeout(r, 5));
    const second = await closeUuids();
    expect(first).toEqual([closeUuid("T1", "2026-03-04")]);
    expect(second).toEqual(first);
  });
});
