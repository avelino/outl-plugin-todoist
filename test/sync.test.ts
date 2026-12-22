import { describe, expect, test } from "bun:test";
import type { Block, FetchOptions, Page } from "@outl/plugin-sdk";
import { stableUuid } from "../src/hash";
import { handleOp } from "../src/hook";
import type { RemoteState } from "../src/model";
import { runSync } from "../src/sync";
import { fakeCtx, type FakeCtx, type ScriptedResponse } from "./fake-ctx";

const SYNC = "https://api.todoist.com/api/v1/sync";
const isRead = (_u: string, o: FetchOptions) => (o.body ?? "").includes("resource_types=%5B%22projects");
const isWrite = (_u: string, o: FetchOptions) => (o.body ?? "").includes("commands=");

const readBody = (o: Partial<Record<"full_sync" | "sync_token" | "items" | "projects" | "sections", unknown>>) => ({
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
    // "item_update:due" and "item_update:other" tell the update of the date from any other update
    const refused = (c: { type: string; args: Record<string, unknown> }) => fail.includes(c.type) || (c.type === "item_update" && fail.includes(`item_update:${"due" in c.args ? "due" : "other"}`));
    return {
      sync_token: "W",
      sync_status: Object.fromEntries(cmds.map((c) => [c.uuid, refused(c) ? { error: "boom" } : "ok"])),
      temp_id_mapping: Object.fromEntries(cmds.filter((c) => c.temp_id && !refused(c)).map((c) => [c.temp_id, mapped[c.temp_id as string] ?? `R-${c.temp_id}`])),
    };
  },
});

const casa: Page = { slug: "todoist-casa", title: "todoist/casa", kind: "page", props: { "todoist-project-id": "P1" } };
const blk = (id: string, text: string, o: Partial<Block> = {}): Block => ({ id, text, parent: null, page: "todoist-casa", todo: "TODO", ...o });
const project = { id: "P1", name: "Casa" };
const item = (o: Record<string, unknown> = {}) => ({ id: "I1", content: "leite", project_id: "P1", checked: false, updated_at: "2026-01-01T00:00:00Z", ...o });

const fieldsOf = (content: string) => ({ content, state: "TODO", scheduled: null, deadline: null, repeat: null, priority: 4, labels: [] });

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

  test("push: a deadline with a time is not pushed every run", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      config: { direction: "push" },
      pages: [casa],
      blocks: [blk("b1", "leite", { props: { "todoist-id": "I1", deadline: "[[2026-12-25]] 10:00" } })],
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ deadline: { date: "2026-12-25" } })] }))],
    });
    await run(ctx);
    expect(writes(ctx)).toEqual([]);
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

  test("a failed first run moves the token off the star: a full read never lists a delete", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao")],
      net: [read(readBody({ full_sync: true, projects: [project] })), write({}, ["item_add"])],
    });
    await run(ctx);
    expect(ctx.store.get("syncToken")).toBe("T1");
  });

  test("a failed command keeps the sync token and the old snapshot", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao")],
      storage: { syncToken: "T0", runCount: 1, schema: 2 },
      net: [read(readBody({ sync_token: "T1", projects: [project] })), write({}, ["item_add"])],
    });
    const res = await run(ctx);
    expect(res.ok).toBe(true);
    expect(res.message).toContain("1 failed");
    expect(ctx.store.get("syncToken")).toBe("T0");
    expect(ctx.store.get("snapshot")).toEqual({});
    expect(ctx.allBlocks[0].props).toBeUndefined();
    expect(ctx.logs.some((l) => l.startsWith("warn:"))).toBe(true);
  });

  test("an add that landed keeps its entry when only its item_close failed, and the close is sent again", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao", { todo: "DONE" })],
      net: [read(readBody({ full_sync: true, projects: [project] })), write({ "item-temp": "I9" }, ["item_close"])],
    });
    await run(ctx);
    const snap = ctx.store.get("snapshot") as Record<string, { blockId: string; fields: { state: string } }>;
    const [[id, entry]] = Object.entries(snap);
    expect(entry.blockId).toBe("b1");
    expect(entry.fields.state).toBe("TODO");
    ctx.script(read(readBody({ sync_token: "T2", items: [item({ id, content: "pao" })] })), write());
    await run(ctx);
    expect(writes(ctx).flatMap((r) => sentCommands(r.opts)).map((c) => c.type)).toEqual(["item_add", "item_close", "item_close"]);
  });

  describe("a new block with a repeat", () => {
    type Entry = { blockId: string; fields: { state: string; repeat: string | null; scheduled: string | null }; dateOwed?: true };
    const snapOf = (ctx: FakeCtx) => ctx.store.get("snapshot") as Record<string, Entry>;
    const added = (o: Partial<Block>, fail: string[]) =>
      fakeCtx({
        secrets: TOKEN,
        pages: [casa],
        blocks: [blk("b1", "pagar", { props: { repeat: "every month" }, ...o })],
        net: [read(readBody({ full_sync: true, projects: [project] })), write({}, fail)],
      });

    test("a refused recurrence text does not stop the task from being created", async () => {
      const ctx = added({}, ["item_update:due"]);
      await run(ctx);
      const [[id, entry]] = Object.entries(snapOf(ctx));
      expect(id.startsWith("R-")).toBe(true);
      expect(entry.blockId).toBe("b1");
      expect(entry.fields.repeat).toBeNull();
      expect(entry.fields.scheduled).toBeNull();
      expect(entry.fields.state).toBe("TODO");
      expect(entry.dateOwed).toBeUndefined();
      ctx.script(read(readBody({ sync_token: "T2", items: [item({ id, content: "pagar" })] })), write());
      await run(ctx);
      const sent = writes(ctx).flatMap((r) => sentCommands(r.opts));
      expect(sent.filter((c) => c.type === "item_add")).toHaveLength(1);
      expect(sent.filter((c) => c.type === "item_update").map((c) => c.args)).toEqual([
        { id: expect.any(String), due: { string: "every month" } },
        { id, due: { string: "every month" } },
      ]);
    });

    test("a DONE block whose due was refused stays DONE: the close landed", async () => {
      const ctx = added({ todo: "DONE" }, ["item_update:due"]);
      await run(ctx);
      const [[, entry]] = Object.entries(snapOf(ctx));
      expect(entry.fields.state).toBe("DONE");
      expect(entry.fields.repeat).toBeNull();
    });

    test("a refused add takes its due with it", async () => {
      const ctx = added({}, ["item_add", "item_update:due"]);
      await run(ctx);
      expect(snapOf(ctx)).toEqual({});
    });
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

  test("a full sync reads the incremental changes after it, so a completed task is DONE, not deleted", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        // run 12 (full): the full read no longer lists the task, the changes since the token show it completed
        read(readBody({ full_sync: true, sync_token: "T3", projects: [project] })),
        read(readBody({ sync_token: "T2", items: [item({ checked: true, updated_at: "2026-01-02T00:00:00Z" })] })),
      ],
    });
    await run(ctx);
    ctx.store.set("runCount", 12);
    await run(ctx);
    expect(ctx.requests[1].opts.body).toContain("sync_token=*");
    expect(ctx.requests[2].opts.body).toContain("sync_token=T1");
    expect(ctx.allBlocks.map((b) => [b.text, b.todo])).toEqual([["leite", "DONE"]]);
    expect(ctx.requests).toHaveLength(3);
    expect(ctx.store.get("syncToken")).toBe("T2");
  });

  test("a task deleted between the two reads of a full run is still mirrored", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        read(readBody({ full_sync: true, sync_token: "T3", projects: [project] })),
        read(readBody({ sync_token: "T2", items: [item({ is_deleted: true })] })),
      ],
    });
    await run(ctx);
    ctx.store.set("runCount", 12);
    await run(ctx);
    expect(ctx.liveBlocks()).toEqual([]);
  });
});

describe("runSync with a full read older than the stored token", () => {
  test("a full read older than the stored token does not revert a task", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite", updated_at: "2026-01-01T10:00:00Z" })] })),
        read(readBody({ sync_token: "T2", items: [item({ content: "leite v2", updated_at: "2026-01-01T12:00:00Z" })] })),
        read(readBody({ full_sync: true, sync_token: "T3", projects: [project], items: [item({ content: "leite", updated_at: "2026-01-01T10:00:00Z" })] })),
        read(readBody({ sync_token: "T4" })),
      ],
    });
    await run(ctx);
    await run(ctx);
    expect(ctx.liveBlocks().map((b) => b.text)).toEqual(["leite v2"]);
    ctx.store.set("runCount", 12);
    const before = writes(ctx).length;
    await run(ctx);
    expect(ctx.liveBlocks().map((b) => b.text)).toEqual(["leite v2"]);
    expect(writes(ctx).length).toBe(before);
    expect((ctx.store.get("remote") as RemoteState).tasks.I1.fields.content).toBe("leite v2");
  });

  test("a task deleted before the stored token is not pulled again by a stale full read", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item({ updated_at: "2026-01-01T10:00:00Z" })] })),
        read(readBody({ sync_token: "T2", items: [item({ is_deleted: true, updated_at: "2026-01-01T12:00:00Z" })] })),
        read(readBody({ full_sync: true, sync_token: "T3", projects: [project], items: [item({ updated_at: "2026-01-01T10:00:00Z" })] })),
        read(readBody({ sync_token: "T4" })),
      ],
    });
    await run(ctx);
    await run(ctx);
    expect(ctx.liveBlocks()).toEqual([]);
    ctx.store.set("runCount", 12);
    await run(ctx);
    expect(ctx.liveBlocks()).toEqual([]);
  });
});

describe("runSync after a host-skipped intent", () => {
  const edits = (ctx: FakeCtx) => writes(ctx).flatMap((r) => sentCommands(r.opts));
  const twoRuns = async (second: Record<string, unknown> = { content: "leite integral" }, opts: Parameters<typeof fakeCtx>[0] = {}, skip?: Parameters<FakeCtx["skip"]>[0]): Promise<FakeCtx> => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      ...opts,
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item(), item({ id: "I2", content: "pao" })] })),
        read(readBody({ sync_token: "T2", items: [item({ updated_at: "2026-01-02T00:00:00Z", ...second })] })),
        ...(opts.net ?? []),
      ],
    });
    await run(ctx);
    if (skip) ctx.skip(skip);
    await run(ctx);
    return ctx;
  };
  const third = (ctx: FakeCtx) => {
    ctx.script(read(readBody({ sync_token: "T3" })), write());
    return run(ctx);
  };
  const editOf = (w: { kind: string }) => w.kind === "edit-text";

  describe("the pull landed, then the user changed the block", () => {
    test("puts the old text back: kept and pushed", async () => {
      const ctx = await twoRuns();
      expect(ctx.allBlocks[0].text).toBe("leite integral");
      ctx.allBlocks[0].text = "leite";
      ctx.store.set("localEdits", { [ctx.allBlocks[0].id]: Date.now() });
      await third(ctx);
      expect(ctx.allBlocks[0].text).toBe("leite");
      expect(edits(ctx).map((c) => [c.type, c.args])).toEqual([["item_update", { id: "I1", content: "leite" }]]);
    });

    test("reopens a task the pull completed: stays open and is pushed", async () => {
      const ctx = await twoRuns({ checked: true });
      expect(ctx.allBlocks[0].todo).toBe("DONE");
      ctx.allBlocks[0].todo = "TODO";
      ctx.store.set("localEdits", { [ctx.allBlocks[0].id]: Date.now() });
      await third(ctx);
      expect(ctx.allBlocks[0].todo).toBe("TODO");
      expect(edits(ctx).map((c) => [c.type, c.args])).toEqual([["item_uncomplete", { id: "I1" }], ["item_update", { id: "I1", labels: [] }]]);
    });

    for (const withTime of [true, false]) {
      test(`writes something new ${withTime ? "with" : "without"} a local edit time: pushed`, async () => {
        const ctx = await twoRuns();
        ctx.allBlocks[0].text = "leite desnatado";
        if (withTime) ctx.store.set("localEdits", { [ctx.allBlocks[0].id]: Date.now() });
        await third(ctx);
        expect(ctx.allBlocks[0].text).toBe("leite desnatado");
        expect(edits(ctx).map((c) => [c.type, c.args])).toEqual([["item_update", { id: "I1", content: "leite desnatado" }]]);
      });
    }
  });

  describe("the host skipped a pulled write: pulled again, never pushed back", () => {
    test("edit", async () => {
      const ctx = await twoRuns({ content: "leite integral" }, {}, editOf);
      expect(ctx.allBlocks[0].text).toBe("leite");
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].text).toBe("leite integral");
    });

    test("state", async () => {
      const ctx = await twoRuns({ checked: true }, {}, editOf);
      expect(ctx.allBlocks[0].todo).toBe("TODO");
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].todo).toBe("DONE");
    });

    test("prop", async () => {
      const ctx = await twoRuns({ priority: 4 }, {}, (w) => w.kind === "set-prop" && w.key === "priority");
      expect(ctx.allBlocks[0].props?.priority).toBeUndefined();
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].props?.priority).toBe("p1");
    });

    test("move", async () => {
      const ctx = await twoRuns({ parent_id: "I2" }, {}, (w) => w.kind === "move");
      expect(ctx.allBlocks[0].parent).toBeNull();
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].parent).toBe(ctx.allBlocks[1].id);
    });

    test("link", async () => {
      const ctx = fakeCtx({
        secrets: TOKEN,
        pages: [casa],
        blocks: [blk("b1", "leite")],
        net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), read(readBody({ sync_token: "T2" }))],
      });
      ctx.skip((w) => w.kind === "set-prop" && w.key === "todoist-id");
      await run(ctx);
      expect(ctx.allBlocks[0].props?.["todoist-id"]).toBeUndefined();
      await run(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].props?.["todoist-id"]).toBe("I1");
    });

    test("a skipped delete does not recreate the task and is retried", async () => {
      const ctx = fakeCtx({
        secrets: TOKEN,
        pages: [casa],
        blocks: [blk("b1", "leite", { props: { "todoist-id": "I1" } })],
        storage: {
          schema: 2,
          syncToken: "T0",
          runCount: 1,
          snapshot: { I1: { blockId: "b1", fields: fieldsOf("leite"), placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" } },
        },
        net: [read(readBody({ sync_token: "T1", projects: [project], items: [item({ is_deleted: true })] })), read(readBody({ sync_token: "T2" }))],
      });
      ctx.skip((w) => w.kind === "delete");
      await run(ctx);
      expect(ctx.allBlocks).toHaveLength(1);
      await run(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.liveBlocks()).toEqual([]);
    });
  });

  describe("the host skipped it because the user edited the block: the conflict rule decides", () => {
    const userEdit = async (withTime: boolean) => {
      const ctx = await twoRuns({ content: "leite integral" }, {}, editOf);
      ctx.allBlocks[0].text = "leite desnatado"; // what made the host skip the pull
      if (withTime) ctx.store.set("localEdits", { [ctx.allBlocks[0].id]: Date.now() });
      await third(ctx);
      return ctx;
    };

    test("with a local edit time the user wins and is pushed", async () => {
      const ctx = await userEdit(true);
      expect(ctx.allBlocks[0].text).toBe("leite desnatado");
      expect(edits(ctx).map((c) => [c.type, c.args])).toEqual([["item_update", { id: "I1", content: "leite desnatado" }]]);
    });

    test("without one todoist wins and the block is pulled", async () => {
      const ctx = await userEdit(false);
      expect(ctx.allBlocks[0].text).toBe("leite integral");
      expect(writes(ctx)).toEqual([]);
    });
  });

  describe("a whole abandoned run", () => {
    test("deletes nothing in todoist, duplicates nothing, and the next run converges", async () => {
      const ctx = fakeCtx({
        secrets: TOKEN,
        pages: [casa],
        blocks: [
          blk("b1", "leite", { props: { "todoist-id": "I1" } }),
          blk("b3", "ovos"),
          blk("b4", "sal", { props: { "todoist-id": "I4" } }),
        ],
        storage: {
          schema: 2,
          syncToken: "T0",
          runCount: 1,
          snapshot: {
            I1: { blockId: "b1", fields: { content: "leite", state: "TODO", scheduled: null, deadline: null, repeat: null, priority: 4, labels: [] }, placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" },
            I4: { blockId: "b4", fields: { content: "sal", state: "TODO", scheduled: null, deadline: null, repeat: null, priority: 4, labels: [] }, placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" },
          },
          remote: { projects: { P1: { id: "P1", name: "Casa", parentId: null, isInbox: false, isArchived: false, isDeleted: false } }, sections: {}, tasks: {} },
        },
        net: [
          read(readBody({ sync_token: "T1", projects: [project], items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" }), item({ id: "I2", content: "pao" }), item({ id: "I4", content: "sal", is_deleted: true })] })),
          write({}),
        ],
      });
      ctx.abandon();
      await run(ctx);
      expect(ctx.allBlocks.map((b) => b.text)).toEqual(["leite", "ovos", "sal"]); // nothing landed
      expect(edits(ctx).map((c) => c.type)).toEqual(["item_add"]); // the new local task went out

      ctx.script(
        read(readBody({ sync_token: "T2", items: [item({ id: "I3", content: "ovos" })] })),
        write(),
      );
      await run(ctx);
      const sent = edits(ctx).map((c) => c.type);
      expect(sent).toEqual(["item_add"]); // no second add, and no item_delete
      expect(ctx.liveBlocks().map((b) => [b.text, b.props?.["todoist-id"]])).toEqual([
        ["leite integral", "I1"],
        ["ovos", "I3"],
        ["pao", "I2"],
      ]);
    });
  });

  describe("reports", () => {
    test("every write of a run carries the run id stored with its pending list", async () => {
      const ctx = await twoRuns();
      const runId = ctx.store.get("pendingRun");
      expect(typeof runId).toBe("string");
      expect(ctx.ledger).toEqual([]);
      ctx.skip(() => true);
      ctx.allBlocks[0].text = "leite";
      ctx.script(read(readBody({ sync_token: "T3", items: [item({ content: "leite 2", updated_at: "2026-01-03T00:00:00Z" })] })));
      await run(ctx);
      expect(ctx.ledger.length).toBeGreaterThan(0);
      for (const e of ctx.ledger) expect(e.tag).toBe(ctx.store.get("pendingRun") as string);
      expect(ctx.store.get("pendingRun")).not.toBe(runId);
    });

    test("what was read is acked, once the store is saved", async () => {
      const ctx = await twoRuns({ content: "leite integral" }, {}, editOf);
      expect(ctx.ledger).toHaveLength(1);
      const seq = ctx.ledger[0].seq;
      await third(ctx);
      expect(ctx.acks).toEqual([seq]);
      expect(ctx.ledger).toEqual([]);
    });

    test("a run that fails does not ack: the report is still there for the next one", async () => {
      const ctx = await twoRuns({ content: "leite integral" }, {}, editOf);
      ctx.script(read("oops", 500));
      const res = await run(ctx);
      expect(res.ok).toBe(false);
      expect(ctx.acks).toEqual([]);
      expect(ctx.ledger).toHaveLength(1);
      await third(ctx);
      expect(ctx.allBlocks[0].text).toBe("leite integral");
      expect(writes(ctx)).toEqual([]);
    });

    test("a report of an older run is ignored, but still acked", async () => {
      const ctx = await twoRuns();
      expect(ctx.allBlocks[0].text).toBe("leite integral"); // landed
      ctx.ledger.push({ seq: 99, tag: "run-from-before", kind: "edit-text", block: ctx.allBlocks[0].id, reason: "stale", message: "stale" });
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].text).toBe("leite integral");
      expect(ctx.acks).toEqual([99]);
      expect(ctx.ledger).toEqual([]);
    });

    test("overflow: every pending pull counts as rejected", async () => {
      const ctx = await twoRuns({ content: "leite integral" }, {}, editOf);
      ctx.overflow();
      await third(ctx);
      expect(writes(ctx)).toEqual([]);
      expect(ctx.allBlocks[0].text).toBe("leite integral");
    });

    test("a host without ctx.writes restores nothing: the skipped pull is pushed back, as before", async () => {
      const ctx = await twoRuns({ content: "leite integral" }, { noWrites: true }, editOf);
      await third(ctx);
      expect(edits(ctx).map((c) => [c.type, c.args])).toEqual([["item_update", { id: "I1", content: "leite" }]]);
    });
  });

  test("a pulled block keeps its local edit time", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite", { props: { "todoist-id": "I1" } })],
      storage: { localEdits: { b1: 1 } },
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite integral" })] }))],
    });
    await run(ctx);
    expect(ctx.allBlocks[0].text).toBe("leite integral");
    expect(ctx.store.get("localEdits")).toEqual({ b1: 1 });
  });
});

describe("runSync after a rejected link", () => {
  const cmds = (ctx: FakeCtx) => writes(ctx).flatMap((r) => sentCommands(r.opts));

  test("a task created in todoist whose link was skipped is linked again, not recreated or pulled twice", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "ovo")], net: [read(readBody({ full_sync: true, projects: [project], items: [] })), write()] });
    ctx.skip((w) => w.kind === "set-prop" && w.key === "todoist-id");
    await run(ctx);
    const temp = cmds(ctx).find((c) => c.type === "item_add")?.temp_id as string;
    ctx.allBlocks[0].text = "ovos";
    ctx.script(read(readBody({ sync_token: "T2", items: [item({ id: `R-${temp}`, content: "ovo" })] })), write());
    await run(ctx);
    expect(cmds(ctx).filter((c) => c.type === "item_add")).toHaveLength(1);
    expect(cmds(ctx).filter((c) => c.type === "item_update").map((c) => c.args)).toEqual([{ id: `R-${temp}`, content: "ovos" }]);
    expect(ctx.allBlocks.map((b) => [b.text, b.props?.["todoist-id"]])).toEqual([["ovos", `R-${temp}`]]);
    ctx.script(read(readBody({ sync_token: "T3", items: [item({ id: `R-${temp}`, content: "ovos", updated_at: "2026-01-02T00:00:00Z" })] })));
    await run(ctx);
    expect(ctx.allBlocks.map((b) => b.text)).toEqual(["ovos"]);
  });

  test("a section whose link was skipped is linked again when the user renamed it", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("s1", "Mercado", { todo: null }), blk("t1", "leite", { parent: "s1" })],
      net: [read(readBody({ full_sync: true, projects: [project], items: [] })), write()],
    });
    ctx.skip((w) => w.kind === "set-prop" && w.key === "todoist-section-id");
    await run(ctx);
    const sec = cmds(ctx).find((c) => c.type === "section_add")?.temp_id as string;
    const it = cmds(ctx).find((c) => c.type === "item_add")?.temp_id as string;
    ctx.allBlocks[0].text = "Mercado 2";
    const remoteItem = { id: `R-${it}`, content: "leite", project_id: "P1", section_id: `R-${sec}`, checked: false, updated_at: "2026-01-01T00:00:00Z" };
    ctx.script(read(readBody({ sync_token: "T2", sections: [{ id: `R-${sec}`, name: "Mercado", project_id: "P1" }], items: [remoteItem] })), write());
    await run(ctx);
    expect(cmds(ctx).filter((c) => c.type === "section_add")).toHaveLength(1);
    expect(ctx.allBlocks.filter((b) => b.props?.["todoist-section-id"])).toHaveLength(1);
    expect(ctx.allBlocks.find((b) => b.id === "s1")?.props?.["todoist-section-id"]).toBe(`R-${sec}`);
  });

  test("a project page whose link was skipped is linked again when the user renamed the page", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [{ slug: "todoist-lar", title: "todoist/lar", kind: "page" }],
      net: [read(readBody({ full_sync: true, projects: [], items: [] })), write()],
    });
    ctx.skip((w) => w.kind === "set-prop" && w.key === "todoist-project-id");
    await run(ctx);
    const temp = cmds(ctx).find((c) => c.type === "project_add")?.temp_id as string;
    ctx.allPages[0].title = "todoist/casa nova";
    ctx.script(read(readBody({ sync_token: "T2", projects: [{ id: `R-${temp}`, name: "lar" }] })), write());
    await run(ctx);
    expect(cmds(ctx).filter((c) => c.type === "project_add")).toHaveLength(1);
    expect(ctx.allPages.map((p) => [p.slug, p.props?.["todoist-project-id"]])).toEqual([["todoist-lar", `R-${temp}`]]);
  });

  test("an edit that arrives while the run awaits the network keeps its edit time", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite")],
      net: [
        read(readBody({ full_sync: true, projects: [project], items: [item()] })),
        read(readBody({ sync_token: "T2", items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" })] })),
      ],
    });
    await run(ctx);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realFetch = ctx.net.fetch;
    (ctx.net as { fetch: unknown }).fetch = async (u: string, o: FetchOptions) => {
      await gate;
      return realFetch(u, o);
    };
    ctx.script(write());
    ctx.skip((w) => w.kind === "edit-text");
    const running = run(ctx);
    await new Promise((r) => setTimeout(r, 5));
    ctx.allBlocks[0].text = "leite desnatado";
    await handleOp(ctx, { kind: "Edit", node: "b1" } as never);
    release();
    await running;
    ctx.script(read(readBody({ sync_token: "T3" })), write());
    await run(ctx);
    expect(ctx.allBlocks[0].text).toBe("leite desnatado");
    expect(cmds(ctx).filter((c) => c.type === "item_update").map((c) => c.args)).toEqual([{ id: "I1", content: "leite desnatado" }]);
  });
});

describe("a hook push that lands while a run awaits the network", () => {
  const TASK = "https://api.todoist.com/api/v1/tasks/I1";
  const getTask: ScriptedResponse = { match: (u) => u === TASK, status: 200, body: { id: "I1", content: "leite", project_id: "P1", checked: false, labels: [] } };
  const stateOf = (ctx: FakeCtx) => (ctx.store.get("snapshot") as Record<string, { fields: { state: string } }>).I1.fields.state;

  /** The first write request of the next run fires `onOp` for a block the user just set to `todo`, before it goes out. */
  async function runWithHook(ctx: FakeCtx, todo: Block["todo"]): Promise<void> {
    const realFetch = ctx.net.fetch;
    let fired = false;
    (ctx.net as { fetch: unknown }).fetch = async (u: string, o: FetchOptions) => {
      if (!fired && isWrite(u, o)) {
        fired = true;
        ctx.allBlocks[0].todo = todo;
        await handleOp(ctx, { kind: "Edit", node: ctx.allBlocks[0].id, todo } as never);
      }
      return realFetch(u, o);
    };
    await run(ctx);
  }

  const start = async (): Promise<FakeCtx> => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), read(readBody({ sync_token: "T2" }))],
    });
    await run(ctx);
    await run(ctx); // the second run learns the block id of the pulled task
    ctx.allBlocks[0].text = "leite integral"; // gives the run a request to send
    return ctx;
  };

  test("is not undone by the snapshot the run saves", async () => {
    const ctx = await start();
    ctx.script(read(readBody({ sync_token: "T3" })), write(), getTask, write());
    await runWithHook(ctx, "DOING");
    expect(stateOf(ctx)).toBe("DOING");
  });

  test("next run follows Todoist when it changed the state again after the hook push", async () => {
    const ctx = await start();
    ctx.script(read(readBody({ sync_token: "T3" })), write(), getTask, write());
    await runWithHook(ctx, "DOING");
    ctx.script(read(readBody({ sync_token: "T4", items: [item({ content: "leite integral", updated_at: "2026-01-03T00:00:00Z" })] })));
    await run(ctx);
    expect(ctx.allBlocks[0].todo).toBe("TODO");
    expect(writes(ctx).flatMap((r) => sentCommands(r.opts)).filter((c) => c.type === "item_update" && "labels" in c.args)).toHaveLength(1);
  });

  test("a pull the host skipped for that very edit is not restored over the hook's state", async () => {
    const ctx = await start();
    ctx.script(read(readBody({ sync_token: "T4", items: [item({ labels: ["doing"], updated_at: "2026-01-02T00:00:00Z" })] })), write(), getTask, write());
    ctx.skip((w) => w.kind === "edit-text"); // the user typed on the block: the pull of DOING is stale
    await runWithHook(ctx, "DOING");
    const before = ctx.requests.length;
    ctx.script(read(readBody({ sync_token: "T5", items: [item({ content: "leite integral", updated_at: "2026-01-03T00:00:00Z" })] })));
    await run(ctx);
    expect(ctx.allBlocks[0].todo).toBe("TODO");
    expect(ctx.requests.slice(before).filter((r) => isWrite(r.url, r.opts))).toEqual([]);
  });
});

describe("a hook close of a recurring task that lands while a run awaits the network", () => {
  const TASK = "https://api.todoist.com/api/v1/tasks/I1";
  const due = (date: string) => ({ date, is_recurring: true, string: "every day" });
  const getTask: ScriptedResponse = { match: (u) => u === TASK, status: 200, body: { id: "I1", content: "leite", project_id: "P1", checked: false, labels: [], due: due("2026-03-04") } };
  const cmds = (ctx: FakeCtx) => writes(ctx).flatMap((r) => sentCommands(r.opts));
  const stateOf = (ctx: FakeCtx) => (ctx.store.get("snapshot") as Record<string, { fields: { state: string } }>).I1.fields.state;

  async function start(tick: boolean | "DOING"): Promise<FakeCtx> {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ due: due("2026-03-04") })] })), read(readBody({ sync_token: "T2" }))],
    });
    await run(ctx);
    await run(ctx);
    ctx.allBlocks[0].text = "leite integral"; // gives the run a request to send
    if (tick) ctx.allBlocks[0].todo = tick === "DOING" ? "DOING" : "DONE";
    return ctx;
  }

  /** The hook of the tick fires when the run's first request goes out, and closes the task. */
  async function runWithHook(ctx: FakeCtx, at: "read" | "write" = "write"): Promise<void> {
    const realFetch = ctx.net.fetch;
    let fired = false;
    (ctx.net as { fetch: unknown }).fetch = async (u: string, o: FetchOptions) => {
      if (!fired && (at === "write" ? isWrite(u, o) : isRead(u, o))) {
        fired = true;
        ctx.allBlocks[0].todo = "DONE";
        await handleOp(ctx, { kind: "Edit", node: ctx.allBlocks[0].id, todo: "DONE" } as never);
      }
      return realFetch(u, o);
    };
    await run(ctx);
  }

  test("the run saw the tick and the new date: it resets the block, and the next tick is still closed", async () => {
    const ctx = await start(true);
    const moved = item({ due: due("2026-03-05"), content: "leite", updated_at: "2026-01-02T00:00:00Z" });
    ctx.script(read(readBody({ sync_token: "T3", items: [moved] })), write(), getTask, write());
    await runWithHook(ctx);
    expect(ctx.allBlocks[0].todo).toBe("TODO");
    expect(ctx.allBlocks[0].props?.scheduled).toBe("[[2026-03-05]]");
    const closes = () => cmds(ctx).filter((c) => c.type === "item_close").length;
    expect(closes()).toBe(1);
    // the user ticks the new occurrence: the hook reads Todoist, which still shows the date the block shows
    const next: ScriptedResponse = { match: (u) => u === TASK, status: 200, body: { id: "I1", content: "leite integral", project_id: "P1", checked: false, labels: [], due: due("2026-03-05") } };
    ctx.script(next, write());
    ctx.allBlocks[0].todo = "DONE";
    await handleOp(ctx, { kind: "Edit", node: ctx.allBlocks[0].id, todo: "DONE" } as never);
    expect(closes()).toBe(2);
  });

  test("the hook closes the tick the run was about to close: the run sends no second close", async () => {
    const ctx = await start(true);
    ctx.script(read(readBody({ sync_token: "T3" })), write(), getTask, write());
    await runWithHook(ctx, "read");
    expect(cmds(ctx).filter((c) => c.type === "item_close")).toHaveLength(1);
  });

  test("the run pushes the doing label while the hook closes: DONE is the base, the label does not hide it", async () => {
    const ctx = await start("DOING");
    ctx.script(read(readBody({ sync_token: "T3" })), write(), getTask, write());
    await runWithHook(ctx);
    expect(cmds(ctx).filter((c) => c.type === "item_close")).toHaveLength(1);
    expect(stateOf(ctx)).toBe("DONE");
  });

  test("the run read the block before the tick: the hook's DONE is the base, so the tick is not closed twice", async () => {
    const ctx = await start(false);
    ctx.script(read(readBody({ sync_token: "T3" })), write(), getTask, write());
    await runWithHook(ctx);
    expect(cmds(ctx).filter((c) => c.type === "item_close")).toHaveLength(1);
    expect(stateOf(ctx)).toBe("DONE");
  });
});

describe("temp ids never reach the snapshot", () => {
  const tempOf = (blockId: string) => stableUuid("item:" + blockId);
  const placementOf = (ctx: FakeCtx, id: string) => (ctx.store.get("snapshot") as Record<string, { placement: unknown }>)[id].placement;

  test("a task created with its project and its parent keeps their real ids", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [{ slug: "todoist-nova", title: "todoist/nova", kind: "page" }],
      blocks: [blk("b1", "pai", { page: "todoist-nova" }), blk("b2", "filho", { page: "todoist-nova", parent: "b1" })],
      net: [read(readBody({ full_sync: true })), write({ [stableUuid("project:todoist-nova")]: "P9", [tempOf("b1")]: "I1", [tempOf("b2")]: "I2" })],
    });
    await run(ctx);
    expect(placementOf(ctx, "I1")).toEqual({ projectId: "P9", sectionId: null, parentId: null });
    expect(placementOf(ctx, "I2")).toEqual({ projectId: "P9", sectionId: null, parentId: "I1" });
  });

  test("a task created, and one moved, under a section created in the same run", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [
        blk("s1", "Frutas", { todo: null }),
        blk("b1", "maca", { parent: "s1" }),
        blk("b0", "leite", { parent: "s1", props: { "todoist-id": "I0" } }),
      ],
      storage: { snapshot: { I0: { blockId: "b0", fields: fieldsOf("leite"), placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" } } },
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ id: "I0" })] })), write({ [stableUuid("section:s1")]: "S9", [tempOf("b1")]: "I1" })],
    });
    await run(ctx);
    expect(placementOf(ctx, "I1")).toEqual({ projectId: "P1", sectionId: "S9", parentId: null });
    expect(placementOf(ctx, "I0")).toEqual({ projectId: "P1", sectionId: "S9", parentId: null });
  });
});

describe("a task pulled and deleted before the next run", () => {
  const pullOnly = () => [read(readBody({ full_sync: true, projects: [project], items: [item()] }))];
  const types = (ctx: FakeCtx) => writes(ctx).flatMap((r) => sentCommands(r.opts)).map((c) => `${c.type} ${JSON.stringify(c.args)}`);

  test("the delete goes to Todoist and the task does not come back", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, net: pullOnly() });
    await run(ctx);
    expect(ctx.liveBlocks()).toHaveLength(1);
    ctx.allBlocks[0].page = ""; // the user deleted it: the host keeps it in the trash
    ctx.script(read(readBody({ sync_token: "T2" })), write());
    await run(ctx);
    expect(types(ctx)).toEqual(['item_delete {"id":"I1"}']);
    expect(ctx.liveBlocks()).toEqual([]);
    expect(ctx.store.get("snapshot")).toEqual({});
    expect(ctx.store.get("pulledTrash")).toEqual({});
  });

  test("a block that was already in the trash when the task was pulled proves nothing", async () => {
    const old: Block = { id: "old", text: "leite", parent: null, page: "", todo: "TODO", props: { "todoist-id": "I1" } };
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [old], net: pullOnly() });
    await run(ctx);
    ctx.script(read(readBody({ sync_token: "T2" })));
    await run(ctx);
    expect(types(ctx)).toEqual([]);
    expect(ctx.liveBlocks()).toHaveLength(1);
    ctx.liveBlocks()[0].page = "";
    ctx.script(read(readBody({ sync_token: "T3" })), write());
    await run(ctx);
    expect(types(ctx)).toEqual(['item_delete {"id":"I1"}']);
  });

  test("a pull the host skipped is pulled again, whatever the trash holds", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, net: pullOnly() });
    ctx.skip((w) => w.kind === "append-tree");
    await run(ctx);
    expect(ctx.liveBlocks()).toEqual([]);
    ctx.allBlocks.push({ id: "other", text: "leite", parent: null, page: "", todo: "TODO", props: { "todoist-id": "I1" } });
    ctx.script(read(readBody({ sync_token: "T2" })));
    await run(ctx);
    expect(types(ctx)).toEqual([]);
    expect(ctx.liveBlocks().map((b) => b.props?.["todoist-id"])).toEqual(["I1"]);
  });

  test("pull-only never deletes in Todoist: the task comes back", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, config: { direction: "pull" }, net: pullOnly() });
    await run(ctx);
    ctx.allBlocks[0].page = "";
    ctx.script(read(readBody({ sync_token: "T2" })));
    await run(ctx);
    expect(types(ctx)).toEqual([]);
    expect(ctx.liveBlocks()).toHaveLength(1);
  });
});

describe("a task restored in Todoist after a mirrored delete", () => {
  test("is pulled again, not deleted: the old trashed block was already in the trash when it was pulled", async () => {
    const gone = blk("old", "leite", { page: "", props: { "todoist-id": "I1" } });
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [gone],
      noWrites: true,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), read(readBody({ sync_token: "T2" })), write()],
    });
    ctx.abandon(); // the pull never lands, and a host without ctx.writes cannot say so
    await run(ctx);
    await run(ctx);
    expect(writes(ctx)).toEqual([]);
    expect(ctx.liveBlocks().map((b) => [b.text, b.props?.["todoist-id"]])).toEqual([["leite", "I1"]]);
  });
});

describe("a hook push whose answer never came back", () => {
  const entry = (state: string) => ({ blockId: "b1", fields: { ...fieldsOf("leite"), state }, placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" });

  test("the close landed and the user flipped back: the last choice is pushed, not overridden", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite", { props: { "todoist-id": "I1" } })],
      storage: { schema: 2, syncToken: "T0", runCount: 1, snapshot: { I1: entry("TODO") }, hookSent: { I1: { blockId: "b1", state: "DONE", at: Date.now() - 1000 } } },
      net: [read(readBody({ sync_token: "T1", projects: [project], items: [item({ checked: true, updated_at: "2026-01-02T00:00:00Z" })] })), write()],
    });
    await run(ctx);
    expect(ctx.allBlocks[0].todo).toBe("TODO");
    const types = writes(ctx).flatMap((r) => sentCommands(r.opts)).map((c) => c.type);
    expect(types).toContain("item_uncomplete");
    expect(types).not.toContain("item_close");
    expect(ctx.store.get("hookSent")).toEqual({});
  });
});

describe("a response that never came back", () => {
  const lost: ScriptedResponse = { match: (u, o) => u === SYNC && isWrite(u, o), status: 500, body: "timeout" };
  /** Todoist accepting every command, and answering a resent uuid with "ok" and no temp id. */
  const okWithoutMap: ScriptedResponse = {
    match: (u, o) => u === SYNC && isWrite(u, o),
    status: 200,
    body: (o: FetchOptions) => ({ sync_token: "W", sync_status: Object.fromEntries(sentCommands(o).map((c) => [c.uuid, "ok"])), temp_id_mapping: {} }),
  };
  const sentTypes = (ctx: FakeCtx) => writes(ctx).flatMap((r) => sentCommands(r.opts)).map((c) => [c.type, c.args]);
  const base = { I1: { blockId: "b1", fields: fieldsOf("leite"), placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" } };

  test("a lost item_add and an edit: the task is found by what was sent, linked, and the edit pushed", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), lost] });
    expect((await run(ctx)).ok).toBe(false);
    expect(ctx.store.get("outbox")).toMatchObject([{ kind: "add", blockId: "b1" }]); // written before the request
    ctx.allBlocks[0].text = "pao integral";
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [item({ id: "I9", content: "pao" })] })), write());
    await run(ctx);
    expect(sentTypes(ctx).slice(1)).toEqual([["item_update", { id: "I9", content: "pao integral" }]]);
    expect(ctx.liveBlocks().map((b) => [b.text, b.props?.["todoist-id"]])).toEqual([["pao integral", "I9"]]);
    expect(ctx.store.get("outbox")).toEqual([]);
  });

  test("a first run whose answer was lost keeps its read: the next one is incremental, so it can see a delete", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "pao")],
      net: [read(readBody({ full_sync: true, projects: [project] })), lost],
    });
    expect((await run(ctx)).ok).toBe(false);
    expect(ctx.store.get("syncToken")).toBe("T1");
    ctx.script(read(readBody({ sync_token: "T2" })));
    await run(ctx);
    const reads = ctx.requests.filter((r) => isRead(r.url, r.opts));
    expect(reads[1].opts.body).toContain("sync_token=T1");
  });

  test("two lost pushes in a row: the first one is still settled by the run that finally gets through", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite integral", { props: { "todoist-id": "I1" } })],
      storage: { snapshot: base },
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), lost],
    });
    await run(ctx);
    ctx.allBlocks[0].text = "leite desnatado";
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" })] })), lost);
    await run(ctx);
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" })] })), write());
    const res = await run(ctx);
    expect(res.message).not.toContain("conflicts");
    expect(ctx.allBlocks[0].text).toBe("leite desnatado");
  });

  test("a lost push and an edit: the edit is pushed, there is no conflict to lose it in", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite integral", { props: { "todoist-id": "I1" } })],
      storage: { snapshot: base },
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), lost],
    });
    expect((await run(ctx)).ok).toBe(false);
    ctx.allBlocks[0].text = "leite desnatado";
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" })] })), write());
    const res = await run(ctx);
    expect(res.message).not.toContain("conflicts");
    expect(sentTypes(ctx).slice(1)).toEqual([["item_update", { id: "I1", content: "leite desnatado" }]]);
    expect(ctx.allBlocks[0].text).toBe("leite desnatado");
  });

  test("a retry answered ok without a temp id is linked by the next run, and nothing is duplicated", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), lost] });
    await run(ctx);
    ctx.script(read(readBody({ full_sync: true, projects: [project] })), okWithoutMap); // Todoist does not list the task yet
    expect((await run(ctx)).ok).toBe(true);
    expect(ctx.store.get("outbox")).toMatchObject([{ kind: "add", blockId: "b1" }]);
    ctx.allBlocks[0].text = "pao integral";
    ctx.script(read(readBody({ sync_token: "T3", items: [item({ id: "I9", content: "pao" })] })), write());
    await run(ctx);
    expect(ctx.liveBlocks().map((b) => [b.text, b.props?.["todoist-id"]])).toEqual([["pao integral", "I9"]]);
    expect(sentTypes(ctx).filter(([t]) => t === "item_add")).toHaveLength(2); // the first try and the retry, never a third
    expect(ctx.store.get("outbox")).toEqual([]);
  });

  test("a lost item_add whose task was then deleted in Todoist: the block follows, nothing is added forever", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), lost] });
    await run(ctx);
    const gone = item({ id: "I9", content: "pao", is_deleted: true });
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [gone] })), okWithoutMap); // the retry: Todoist knows the uuid
    await run(ctx);
    expect(ctx.liveBlocks()).toHaveLength(1);
    ctx.script(read(readBody({ sync_token: "T3" })));
    await run(ctx);
    expect(ctx.liveBlocks()).toEqual([]);
    expect(sentTypes(ctx).filter(([t]) => t === "item_add")).toHaveLength(2);
    expect(ctx.store.get("outbox")).toEqual([]);
  });

  test("a landed add whose task Todoist does not list is waited for, not sent every run", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), lost] });
    await run(ctx);
    ctx.script(read(readBody({ full_sync: true, projects: [project] })), okWithoutMap);
    await run(ctx); // the retry: Todoist knows the uuid, answers ok and gives no id
    ctx.script(read(readBody({ sync_token: "T3" })), read(readBody({ sync_token: "T4" })));
    await run(ctx);
    await run(ctx);
    expect(sentTypes(ctx).filter(([t]) => t === "item_add")).toHaveLength(2);
    expect(ctx.store.get("outbox")).toMatchObject([{ kind: "add", blockId: "b1", landed: true }]);
    expect(ctx.liveBlocks()).toHaveLength(1);
    ctx.script(read(readBody({ sync_token: "T5", items: [item({ id: "I9", content: "pao" })] })));
    await run(ctx);
    expect(ctx.liveBlocks().map((b) => b.props?.["todoist-id"])).toEqual(["I9"]);
    expect(ctx.store.get("outbox")).toEqual([]);
  });

  test("a push that failed takes back only what it pushed: a pull that landed keeps its base", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      pages: [casa],
      blocks: [blk("b1", "leite", { props: { "todoist-id": "I1", scheduled: "[[2026-05-17]]" } })],
      storage: { snapshot: base },
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ content: "leite integral", updated_at: "2026-01-02T00:00:00Z" })] })), write({}, ["item_update"])],
    });
    const res = await run(ctx);
    expect(res.message).toContain("1 failed");
    expect(ctx.allBlocks[0].text).toBe("leite integral");
    const entry = (ctx.store.get("snapshot") as Record<string, { fields: { content: string; scheduled: string | null } }>).I1;
    expect(entry.fields.content).toBe("leite integral"); // pulled, landed
    expect(entry.fields.scheduled).toBeNull(); // pushed, failed: still to send
  });

  describe("a failed command takes back only what it carried", () => {
    const both = { ...base, I2: { blockId: "b2", fields: fieldsOf("pao"), placement: { projectId: "P1", sectionId: null, parentId: null }, updatedAt: "2026-01-01T00:00:00Z" } };
    const twoTasks = (failing: string) =>
      fakeCtx({
        secrets: TOKEN,
        pages: [casa],
        blocks: [
          blk("b2", "pao", { props: { "todoist-id": "I2" } }),
          blk("b1", "leite", { parent: "b2", todo: "TODO", props: { "todoist-id": "I1", scheduled: "[[2026-05-17]]" } }),
        ],
        storage: { snapshot: both },
        net: [read(readBody({ full_sync: true, projects: [project], items: [item(), item({ id: "I2", content: "pao" })] })), write({}, [failing])],
      });
    const entryOf = (ctx: FakeCtx) => (ctx.store.get("snapshot") as Record<string, { fields: { scheduled: string | null }; placement: { parentId: string | null } }>).I1;

    test("item_update fails, item_move lands: the move stays in the base", async () => {
      const ctx = twoTasks("item_update");
      await run(ctx);
      expect(entryOf(ctx).placement.parentId).toBe("I2");
      expect(entryOf(ctx).fields.scheduled).toBeNull();
    });

    test("the update of the text fails, the update of the date lands: the date stays in the base", async () => {
      const ctx = twoTasks("item_update:other");
      ctx.allBlocks[1].text = "leite integral";
      await run(ctx);
      expect(entryOf(ctx).fields.scheduled).toBe("2026-05-17");
    });

    test("the update of the date fails: the date goes back, the text stays", async () => {
      const ctx = twoTasks("item_update:due");
      ctx.allBlocks[1].text = "leite integral";
      await run(ctx);
      expect(entryOf(ctx).fields.scheduled).toBeNull();
      expect((ctx.store.get("snapshot") as Record<string, { fields: { content: string } }>).I1.fields.content).toBe("leite integral");
    });

    test("item_move fails, item_update lands: the field stays in the base", async () => {
      const ctx = twoTasks("item_move");
      await run(ctx);
      expect(entryOf(ctx).placement.parentId).toBeNull();
      expect(entryOf(ctx).fields.scheduled).toBe("2026-05-17");
    });
  });

  test("a run that fails after settling leaves the outbox for the next one", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), lost] });
    await run(ctx); // the add of b1 landed, the answer did not
    ctx.allBlocks[0].page = ""; // the user deletes b1 ...
    ctx.allBlocks.push(blk("b2", "leite")); // ... and writes another task
    const created = item({ id: "I9", content: "pao" });
    ctx.script(read(readBody({ sync_token: "T2", items: [created] })), lost);
    expect((await run(ctx)).ok).toBe(false); // this run linked I9 to b1 and failed: nothing of it was saved
    ctx.script(read(readBody({ sync_token: "T2", items: [created] })), write({ [stableUuid("item:b2")]: "I10" }));
    await run(ctx);
    expect(sentTypes(ctx).filter(([t]) => t === "item_delete")).toEqual([["item_delete", { id: "I9" }], ["item_delete", { id: "I9" }]]);
    expect(ctx.liveBlocks().filter((b) => b.props?.["todoist-id"] === "I9")).toEqual([]);
  });

  test("a clean run empties the outbox", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [blk("b1", "pao")], net: [read(readBody({ full_sync: true, projects: [project] })), write({ [stableUuid("item:b1")]: "I9" })] });
    await run(ctx);
    expect(ctx.store.get("outbox")).toEqual([]);
  });
});

describe("a mirrored delete the host dropped", () => {
  const gone = (ctx: FakeCtx) => ctx.liveBlocks().filter((b) => b.props?.["todoist-id"] === "I1");

  test("is tried again, whatever a full sync lists", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item()] })), read(readBody({ sync_token: "T2" })), read(readBody({ sync_token: "T3", items: [item({ is_deleted: true })] }))],
    });
    await run(ctx);
    await run(ctx);
    expect(gone(ctx)).toHaveLength(1);
    ctx.abandon(); // the host drops the whole turn: the delete never lands
    await run(ctx);
    expect(gone(ctx)).toHaveLength(1);
    ctx.script(read(readBody({ full_sync: true, projects: [project], items: [] })), { match: (u) => u.endsWith("/tasks/I1"), status: 404, body: "gone" });
    await run(ctx);
    expect(gone(ctx)).toHaveLength(0);
  });
});


describe("an owed date", () => {
  const due = (date: string) => ({ date, is_recurring: true, string: "every 2 days", lang: "en" });
  const owed = async (fail: string[]) => {
    const ctx = fakeCtx({
      secrets: TOKEN,
      net: [read(readBody({ full_sync: true, projects: [project], items: [item({ due: due("2026-12-21") })] }))],
    });
    await run(ctx);
    const b = ctx.allBlocks[0];
    b.props = { ...b.props, scheduled: "[[2026-12-30]]" };
    const snapshot = ctx.store.get("snapshot") as Record<string, { dateOwed?: true }>;
    snapshot.I1.dateOwed = true;
    ctx.store.set("snapshot", snapshot);
    ctx.script(read(readBody({ sync_token: "T3", items: [item({ due: due("2026-12-23"), updated_at: "2026-01-02T00:00:00Z" })] })), write({}, fail));
    return ctx;
  };

  test("a failed owed date push keeps the marker", async () => {
    const ctx = await owed(["item_update:due"]);
    await run(ctx);
    const snap = (ctx.store.get("snapshot") as Record<string, { dateOwed?: true; fields: { scheduled: string | null } }>).I1;
    expect(snap.dateOwed).toBe(true);
    expect(snap.fields.scheduled).toBe("2026-12-21");
    ctx.script(read(readBody({ sync_token: "T4" })), write());
    await run(ctx);
    const dues = writes(ctx).flatMap((r) => sentCommands(r.opts)).filter((c) => c.type === "item_update");
    expect(dues.at(-1)?.args.due).toMatchObject({ string: "every 2 days", date: "2026-12-30", is_recurring: true });
    expect(ctx.logs.filter((l) => l.includes("conflict"))).toEqual([]);
  });
});
