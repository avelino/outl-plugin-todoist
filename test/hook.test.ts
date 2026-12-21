import { describe, expect, test } from "bun:test";
import type { Block, FetchOptions, LogOp } from "@outl/plugin-sdk";
import { handleOp } from "../src/hook";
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
const sent = (ctx: FakeCtx) => ctx.requests.map((r) => JSON.parse(decodeURIComponent(/commands=([^&]*)/.exec(r.opts.body ?? "")?.[1] ?? "[]")) as { type: string; args: Record<string, unknown> }[]);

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
    const ctx = mk(block({ todo: "TODO" }), { snapshot: snap("DONE") });
    await handleOp(ctx, edit({ todo: "TODO" }));
    expect(sent(ctx)[0].map((c) => c.type)).toEqual(["item_uncomplete"]);
    expect((ctx.store.get("snapshot") as Snapshot).T1.fields.state).toBe("TODO");
  });

  test("pushes the doing label on DOING", async () => {
    const ctx = mk(block({ todo: "DOING" }));
    await handleOp(ctx, edit({ todo: "DOING" }));
    expect(sent(ctx)[0].map((c) => [c.type, c.args])).toEqual([["item_update", { id: "T1", labels: ["doing"] }]]);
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
});
