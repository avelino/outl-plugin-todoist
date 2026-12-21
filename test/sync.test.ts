import { describe, expect, test } from "bun:test";
import type { Block, FetchOptions, Page } from "@outl/plugin-sdk";
import { stableUuid } from "../src/hash";
import { runSync } from "../src/sync";
import { fakeCtx, type FakeCtx, type ScriptedResponse } from "./fake-ctx";

const SYNC = "https://api.todoist.com/api/v1/sync";
const isRead = (_u: string, o: FetchOptions) => (o.body ?? "").includes("resource_types=%5B%22projects");
const isWrite = (_u: string, o: FetchOptions) => (o.body ?? "").includes("commands=");

const readBody = (o: Partial<Record<"full_sync" | "sync_token" | "items" | "projects", unknown>>) => ({
  full_sync: false,
  sync_token: "T1",
  projects: [],
  sections: [],
  items: [],
  ...o,
});
const read = (body: unknown, status = 200): ScriptedResponse => ({ match: (u, o) => u === SYNC && isRead(u, o), status, body });

const sentCommands = (o: FetchOptions): { type: string; uuid: string; temp_id?: string; args: Record<string, unknown> }[] => {
  const raw = /(?:^|&)commands=([^&]*)/.exec(o.body ?? "")?.[1] ?? "[]";
  return JSON.parse(decodeURIComponent(raw));
};
/** Todoist accepting every command; temp ids map to `mapped[temp_id]`. */
const write = (mapped: Record<string, string> = {}, fail: string[] = []): ScriptedResponse => ({
  match: (u, o) => u === SYNC && isWrite(u, o),
  status: 200,
  body: (o: FetchOptions) => {
    const cmds = sentCommands(o);
    return {
      sync_token: "W",
      sync_status: Object.fromEntries(cmds.map((c) => [c.uuid, fail.includes(c.type) ? { error: "boom" } : "ok"])),
      temp_id_mapping: Object.fromEntries(cmds.filter((c) => c.temp_id && !fail.includes(c.type)).map((c) => [c.temp_id, mapped[c.temp_id as string] ?? `R-${c.temp_id}`])),
    };
  },
});

const casa: Page = { slug: "todoist-casa", title: "todoist/casa", kind: "page", props: { "todoist-project-id": "P1" } };
const blk = (id: string, text: string, o: Partial<Block> = {}): Block => ({ id, text, parent: null, page: "todoist-casa", todo: "TODO", ...o });
const project = { id: "P1", name: "Casa" };
const item = (o: Record<string, unknown> = {}) => ({ id: "I1", content: "leite", project_id: "P1", checked: false, updated_at: "2026-01-01T00:00:00Z", ...o });

const run = (ctx: FakeCtx) => ctx.turn(() => runSync(ctx));
const writes = (ctx: FakeCtx) => ctx.requests.filter((r) => isWrite(r.url, r.opts));
const TOKEN = { token: "tok" };

describe("runSync", () => {
  test("missing token notifies and does nothing", async () => {
    const ctx = fakeCtx();
    const res = await run(ctx);
    expect(res.ok).toBe(false);
    expect(ctx.notes).toEqual(["No Todoist token. Run: outl plugin secret set run.avelino.todoist token"]);
    expect(ctx.requests).toEqual([]);
    expect(ctx.store.size).toBe(0);
  });

  test("aborts without writes when todoist read fails", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "x")], net: [read("oops", 500)] });
    const res = await run(ctx);
    expect(res.ok).toBe(false);
    expect(ctx.notes[0]).toStartWith("Todoist sync failed:");
    expect(ctx.logs[0]).toStartWith("error:");
    expect(ctx.store.size).toBe(0);
    expect(ctx.allBlocks).toEqual([blk("b1", "x")]);
    expect(writes(ctx)).toEqual([]);
  });

  test("a refused token is reported as such", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, net: [read("no", 401)] });
    await run(ctx);
    expect(ctx.notes[0]).toContain("token was refused");
  });

  test("first run pulls a remote project into a page", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] }))],
    });
    const res = await run(ctx);
    expect(res).toEqual({ ok: true, message: "Todoist: 1 created, 0 updated, 0 closed, 0 deleted" });
    expect(ctx.notes).toEqual([res.message]);
    expect(ctx.allPages).toEqual([
      { slug: "todoist-casa", title: "todoist/Casa", kind: "page", props: { "todoist-project-id": "P1" } },
    ]);
    expect(ctx.allBlocks.map((b) => [b.text, b.todo, b.props])).toEqual([["leite", "TODO", { "todoist-id": "I1" }]]);
    expect(ctx.store.get("syncToken")).toBe("T1");
    expect(ctx.store.get("runCount")).toBe(1);
  });

  test("second run after a pull sends no commands", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), read(readBody({ sync_token: "T2" }))],
    });
    await run(ctx);
    const res = await run(ctx);
    expect(res.message).toBe("Todoist: 0 created, 0 updated, 0 closed, 0 deleted");
    expect(ctx.requests).toHaveLength(2);
    expect(ctx.requests[1].opts.body).toContain("sync_token=T1");
    expect(writes(ctx)).toEqual([]);
    expect(ctx.store.get("syncToken")).toBe("T2");
  });

  test("local DONE closes the task in todoist", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite", { todo: "DONE", props: { "todoist-id": "I1" } })],
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    const res = await run(ctx);
    const cmds = writes(ctx).flatMap((r) => sentCommands(r.opts));
    expect(cmds.map((c) => [c.type, c.args])).toEqual([["item_close", { id: "I1" }]]);
    expect(res.message).toBe("Todoist: 0 created, 1 updated, 1 closed, 0 deleted, 1 conflicts");
  });

  test("remote close marks the block DONE", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        read(readBody({ sync_token: "T2", items: [item({ checked: true, updated_at: "2026-01-02T00:00:00Z" })] })),
      ],
    });
    await run(ctx);
    await run(ctx);
    expect(ctx.allBlocks.map((b) => [b.text, b.todo])).toEqual([["leite", "DONE"]]);
    expect(writes(ctx)).toEqual([]);
  });

  test("new local task gets its todoist-id back", async () => {
    const temp = stableUuid("item:b1");
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao")],
      net: [read(readBody({ full_sync: true, projects: [project] })), write({ [temp]: "NEW1" })],
    });
    const res = await run(ctx);
    expect(res.message).toBe("Todoist: 1 created, 0 updated, 0 closed, 0 deleted");
    expect(ctx.allBlocks[0].props).toEqual({ "todoist-id": "NEW1" });
    const snapshot = ctx.store.get("snapshot") as Record<string, { blockId: string }>;
    expect(Object.keys(snapshot)).toEqual(["NEW1"]);
    expect(snapshot.NEW1.blockId).toBe("b1");
  });

  test("a failed command keeps the sync token and the old snapshot", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao")],
      net: [read(readBody({ full_sync: true, projects: [project] })), write({}, ["item_add"])],
    });
    const res = await run(ctx);
    expect(res.ok).toBe(true);
    expect(res.message).toContain("1 failed");
    expect(ctx.store.get("syncToken")).toBe("*");
    expect(ctx.store.get("snapshot")).toEqual({});
    expect(ctx.allBlocks[0].props).toBeUndefined();
    expect(ctx.logs.some((l) => l.startsWith("warn:"))).toBe(true);
  });

  test("a failed item_update keeps the local edit time", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        read(readBody({ sync_token: "T2" })),
        write({}, ["item_update"]),
      ],
    });
    await run(ctx);
    const b = ctx.allBlocks[0];
    b.text = "leite integral";
    ctx.store.set("localEdits", { [b.id]: 1234 });
    const res = await run(ctx);
    expect(res.message).toContain("1 failed");
    expect(ctx.store.get("localEdits")).toEqual({ [b.id]: 1234 });
  });

  test("conflicts are logged with both values", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite", { todo: "DONE", props: { "todoist-id": "I1" } })],
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    const warn = ctx.logs.find((l) => l.startsWith("warn: conflict I1 state"));
    expect(warn).toContain('outl="DONE"');
    expect(warn).toContain('todoist="TODO"');
    expect(warn).toContain("winner=outl");
  });

  test("a full sync folds incremental changes first so a completed task is DONE, not deleted", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        // run 12 (full): incremental read sees the completion, the full read no longer lists the task
        read(readBody({ sync_token: "T2", items: [item({ checked: true, updated_at: "2026-01-02T00:00:00Z" })] })),
        read(readBody({ full_sync: true, sync_token: "T3", projects: [project] })),
      ],
    });
    await run(ctx);
    ctx.store.set("runCount", 12);
    await run(ctx);
    expect(ctx.requests[1].opts.body).toContain("sync_token=T1");
    expect(ctx.requests[2].opts.body).toContain("sync_token=*");
    expect(ctx.allBlocks.map((b) => [b.text, b.todo])).toEqual([["leite", "DONE"]]);
    expect(ctx.requests).toHaveLength(3);
  });
});
