import { describe, expect, test } from "bun:test";
import type { Block, FetchOptions, Page } from "@outl/plugin-sdk";
import { runSync } from "../src/sync";
import { fakeCtx, type FakeCtx, type ScriptedResponse } from "./fake-ctx";

const SYNC = "https://api.todoist.com/api/v1/sync";
const isRead = (_u: string, o: FetchOptions) => (o.body ?? "").includes("resource_types=%5B%22projects");
const isWrite = (_u: string, o: FetchOptions) => (o.body ?? "").includes("commands=");
const body = (o: Record<string, unknown> = {}) => ({ full_sync: false, sync_token: "T1", projects: [], sections: [], items: [], ...o });
const read = (b: unknown, status = 200): ScriptedResponse => ({ match: (u, o) => u === SYNC && isRead(u, o), status, body: b });
const cmds = (o: FetchOptions): { type: string; uuid: string; args: Record<string, unknown> }[] =>
  JSON.parse(decodeURIComponent(/(?:^|&)commands=([^&]*)/.exec(o.body ?? "")?.[1] ?? "[]"));
const write = (): ScriptedResponse => ({
  match: (u, o) => u === SYNC && isWrite(u, o), status: 200,
  body: (o: FetchOptions) => ({ sync_token: "W", sync_status: Object.fromEntries(cmds(o).map((c) => [c.uuid, "ok"])), temp_id_mapping: {} }),
});
const sent = (ctx: FakeCtx) => ctx.requests.filter((r) => isWrite(r.url, r.opts)).flatMap((r) => cmds(r.opts));
const deletesSent = (ctx: FakeCtx) => sent(ctx).filter((c) => c.type === "item_delete");
const run = (ctx: FakeCtx) => ctx.turn(() => runSync(ctx));

const casa: Page = { slug: "todoist-casa", title: "todoist/casa", kind: "page", props: { "todoist-project-id": "P1" } };
const blk = (id: string, text: string, o: Partial<Block> = {}): Block => ({ id, text, parent: null, page: "todoist-casa", todo: "TODO", ...o });
const project = { id: "P1", name: "Casa" };
const item = (o: Record<string, unknown> = {}) => ({ id: "I1", content: "leite", project_id: "P1", checked: false, updated_at: "2026-01-01T00:00:00Z", ...o });
const linked = (id: string, tid: string, text = "leite") => blk(id, text, { props: { "todoist-id": tid } });
const TOKEN = { token: "tok" };
const F = { content: "leite", state: "TODO", scheduled: null, deadline: null, repeat: null, priority: 4, labels: [] };
const PL = { projectId: "P1", sectionId: null, parentId: null };

describe("deletes need proof", () => {
  test("W1 snapshot block gone (dedup loser trashed by other device), another live block holds the id", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1"), { ...linked("b2", "I1"), page: "" }],
      storage: { snapshot: { I1: { blockId: "b2", fields: F, placement: PL, updatedAt: "2026-01-01T00:00:00Z" } } },
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W2 project archived in Todoist -> page marked archived -> next run deletes its tasks in Todoist", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1")],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    ctx.script(read(body({ projects: [{ ...project, is_archived: true }] })), write());
    await run(ctx);
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W3 namespace changed in config -> every task deleted in Todoist (up to deleteLimit)", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1"), linked("b2", "I2", "pao")],
      net: [read(body({ full_sync: true, projects: [project], items: [item(), item({ id: "I2", content: "pao" })] })), write()],
    });
    await run(ctx);
    // user edits config namespace
    (ctx as any).config.get = () => ({ namespace: "tarefas" });
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W4 page renamed out of namespace", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1")],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    ctx.allPages[0].title = "casa";
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W5 user restores a block that a mirrored delete trashed: deleted again", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1")],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    ctx.script(read(body({ items: [item({ is_deleted: true })] })), write());
    await run(ctx);
    expect(ctx.allBlocks.find((b) => b.id === "b1")!.page).toBe("");
    ctx.allBlocks.find((b) => b.id === "b1")!.page = "todoist-casa"; // undo
    ctx.allBlocks.find((b) => b.id === "b1")!.text = "leite (anotacao nova)";
    ctx.script(read(body()), write());
    await run(ctx);
    expect(ctx.allBlocks.find((b) => b.id === "b1")!.page).toBe("todoist-casa");
  });

  test("W6 mirrored delete takes the user's own note children", async () => {
    const note = blk("n1", "minha nota", { parent: "b1", todo: null });
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1"), note],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    ctx.script(read(body({ items: [item({ is_deleted: true })] })), write());
    await run(ctx);
    expect(ctx.allBlocks.find((b) => b.id === "n1")!.page).toBe("todoist-casa");
  });

  test("W7 completed task + token reset (full read) + 404 on GET /tasks: block deleted", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1")],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    // Todoist expires the sync token: incremental answers full_sync, task I1 completed meanwhile is not listed (open only)
    ctx.store.set("runCount", 12);
    ctx.script(
      read(body({ full_sync: true, projects: [project], items: [] })), // fold step (token expired)
      read(body({ full_sync: true, projects: [project], items: [] })),
      { match: (u) => u.includes("/tasks/I1"), status: 404, body: {} },
      write(),
    );
    await run(ctx);
    expect(ctx.allBlocks.find((b) => b.id === "b1")!.page).toBe("todoist-casa");
  });

  test("W8 old store (no pulledTrash/outbox), pulled entry blockId '' + trashed block with same id: no delete", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [{ ...linked("b9", "I1"), page: "" }],
      storage: { snapshot: { I1: { blockId: "", fields: F, placement: PL, updatedAt: "2026-01-01T00:00:00Z" } }, runCount: 1, syncToken: "T0", schema: 2 },
      net: [read(body({ projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W9 config.projects filter narrowed: tasks of the excluded page are not deleted", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa], blocks: [linked("b1", "I1")],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    (ctx as any).config.get = () => ({ projects: ["trabalho"] });
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });

  test("W10 dedup keeps lower block id, trashes the higher one with the user's edit and note", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa],
      blocks: [linked("b1", "I1", "leite"), linked("b2", "I1", "leite integral (editado)"), blk("n2", "nota do usuario", { parent: "b2", todo: null })],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    expect(ctx.allBlocks.find((b) => b.id === "n2")!.page).toBe("todoist-casa");
  });

  test("W11 no ctx.writes: pulled block + abandoned turn must not delete", async () => {
    const ctx = fakeCtx({ secrets: TOKEN, pages: [casa], blocks: [], noWrites: true, net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()] });
    ctx.abandon();
    await run(ctx);
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
  });
  test("S10 dedup keeps the copy that holds the user's notes", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa],
      blocks: [linked("b1", "I1"), linked("b2", "I1"), blk("n2", "nota", { parent: "b2", todo: null })],
      net: [read(body({ full_sync: true, projects: [project], items: [item()] })), write()],
    });
    await run(ctx);
    const page = (id: string) => ctx.allBlocks.find((b) => b.id === id)!.page;
    expect(page("b2")).toBe("todoist-casa");
    expect(page("n2")).toBe("todoist-casa");
    expect(page("b1")).toBe("");
  });

  test("S11 dedup never takes a kept duplicate down with a dropped parent", async () => {
    const ctx = fakeCtx({
      secrets: TOKEN, pages: [casa],
      blocks: [linked("A1", "I2", "pai"), linked("Z1", "I3", "filho", ), linked("M1", "I2", "pai"), linked("B1", "I3", "filho")]
        .map((b) => (b.id === "Z1" ? { ...b, parent: "A1" } : b.id === "B1" ? { ...b, parent: "M1" } : b)),
      net: [read(body({ full_sync: true, projects: [project], items: [item({ id: "I2", content: "pai" }), item({ id: "I3", content: "filho", parent_id: "I2" })] })), write()],
    });
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
    const live = ctx.liveBlocks().filter((b) => b.props?.["todoist-id"] === "I3");
    expect(live.length).toBe(1);
    ctx.script(read(body()), write());
    await run(ctx);
    expect(deletesSent(ctx)).toEqual([]);
    expect(ctx.liveBlocks().filter((b) => b.props?.["todoist-id"] === "I3").length).toBe(1);
  });
});
