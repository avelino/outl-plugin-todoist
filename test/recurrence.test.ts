import { describe, expect, test } from "bun:test";
import { handleOp } from "../src/hook";
import { closeUuid } from "../src/hash";
import { fakeCtx } from "./fake-ctx";
import * as N from "./recurring-world";

const sleep = (ms = 6) => new Promise((r) => setTimeout(r, ms));
// Called outside a turn: the hook overlaps a run, and turns do not nest.
const opOf = (ctx: ReturnType<typeof fakeCtx>) => handleOp(ctx, { kind: "Edit", node: "b1", todo: "DONE" } as never);
const deletes = (ctx: ReturnType<typeof fakeCtx>) => ctx.requests.filter((r) => N.isWrite(r.url, r.opts)).flatMap((r) => N.cmdsOf(r.opts)).filter((c) => c.type === "item_delete");
const dueUpdates = (ctx: ReturnType<typeof fakeCtx>) => ctx.requests.filter((r) => N.isWrite(r.url, r.opts)).flatMap((r) => N.cmdsOf(r.opts)).filter((c) => c.type === "item_update" && "due" in c.args);

describe("one tick, one advance", () => {
  test("a run that starts while the hook's close is on the wire does not close again", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    t.delayWrite = 40;
    N.tick(ctx);
    const h = opOf(ctx);
    await sleep(5);
    await N.run(ctx);
    await h;
    t.delayWrite = 0;
    await sleep();
    await N.run(ctx);
    expect(t.advances).toBe(1);
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-22]] every day");
  });

  test("a hook that gave up (its read failed) leaves the tick to the run", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    N.tick(ctx);
    t.getFails = 1;
    await opOf(ctx);
    expect(t.advances).toBe(0);
    await N.run(ctx);
    await sleep();
    await N.run(ctx);
    expect(t.advances).toBe(1);
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-22]] every day");
  });

  // The host skips a write to a block the user changed while the run was reading (a stale intent) and reports it
  // (`ctx.writes`), so a tick between the run's read of the block and its pull never lands next to the date of the other occurrence.
  test("a tick during the run's read whose hook answer is lost is not closed by the next run", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    ctx.skip((w) => w.kind === "set-prop");
    t.delayRead = 20;
    const running = N.run(ctx);
    await sleep(8);
    N.tick(ctx);
    t.lossy = 1;
    await opOf(ctx);
    await running;
    t.delayRead = 0;
    await sleep();
    await N.run(ctx);
    await sleep();
    await N.run(ctx);
    expect(t.advances).toBe(1);
  });

  test("a tick of the old occurrence, made while the run reads a date moved in the Todoist app, is not applied to the new one", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    t.userCompletes();
    ctx.skip((w) => w.kind === "set-prop");
    t.delayRead = 20;
    const running = N.run(ctx);
    await sleep(8);
    N.tick(ctx);
    await opOf(ctx);
    await running;
    t.delayRead = 0;
    await sleep();
    await N.run(ctx);
    await sleep();
    await N.run(ctx);
    expect(t.advances).toBe(1);
    expect(t.date).toBe("2026-12-22");
  });
});

describe("a recurring task whose block was deleted", () => {
  test("is not deleted once it stops recurring", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    ctx.allBlocks[0].page = "";
    await N.run(ctx);
    await N.run(ctx);
    t.item.due = { date: t.date, string: t.date, is_recurring: false, lang: "en", timezone: null };
    t.touch();
    await N.run(ctx);
    await N.run(ctx);
    expect(deletes(ctx)).toHaveLength(0);
  });

  test("a pulled one deleted before the next run stops costing a whole-workspace query", async () => {
    const t = new N.Todoist();
    const ctx = fakeCtx({ secrets: { token: "tok" }, pages: [N.casa], blocks: [], net: [t.fullReadRes()] });
    t.install(ctx);
    await N.run(ctx);
    expect(ctx.allBlocks).toHaveLength(1);
    ctx.allBlocks[0].page = "";
    const query = ctx.blocks.query;
    let whole = 0;
    (ctx.blocks as { query: typeof query }).query = async (f) => {
      if (!f || f.page === undefined) whole++;
      return query(f);
    };
    for (let i = 0; i < 6; i++) await N.run(ctx);
    expect(whole).toBeLessThanOrEqual(1);
    expect(ctx.allBlocks.filter((b) => b.page !== "")).toHaveLength(0);
  });
});

describe("a recurring task created from outl with no date", () => {
  /** Linked, with the base an add leaves: no date seen yet. */
  const undated = async (t: N.Todoist, repeat: string | null = "every day") => {
    const ctx = await N.linkedLive(t);
    N.setProp(ctx, "b1", "scheduled", null);
    const snapshot = (await ctx.storage.get<Record<string, any>>("snapshot"))!;
    snapshot.I1 = { ...snapshot.I1, updatedAt: "", fields: { ...snapshot.I1.fields, scheduled: null, repeat } };
    if (!repeat) N.setProp(ctx, "b1", "repeat", null);
    await ctx.storage.set("snapshot", snapshot);
    return ctx;
  };

  test("a tick the hook closed, its answer lost, is not closed again by the run", async () => {
    const t = new N.Todoist();
    const ctx = await undated(t);
    N.tick(ctx);
    t.lossy = 1;
    await opOf(ctx);
    expect(t.advances).toBe(1);
    await N.run(ctx);
    expect(t.advances).toBe(1);
  });

  test("the hook closes while a run reads, and the host drops the run's writes: the next run does not close again", async () => {
    const t = new N.Todoist();
    const ctx = await undated(t);
    t.delayRead = 20;
    ctx.abandon();
    N.tick(ctx);
    const running = N.run(ctx);
    await sleep(8);
    await opOf(ctx);
    // What the run reads is the task as the hook left it, while its own base is from before.
    await running;
    t.delayRead = 0;
    expect(t.advances).toBe(1);
    await N.run(ctx);
    await N.run(ctx);
    expect(t.advances).toBe(1);
    expect(N.blockState(ctx)).toContain("TODO [[2026-12-22]]");
  });

  // The task was made recurring in Todoist and the plugin has not heard: the hook closes it as a plain task.
  test("made recurring in Todoist, ticked, the hook's answer lost: the run does not close it again", async () => {
    const t = new N.Todoist();
    const ctx = await undated(t, null);
    N.tick(ctx);
    t.lossy = 1;
    await opOf(ctx);
    expect(t.advances).toBe(1);
    await N.run(ctx);
    expect(t.advances).toBe(1);
  });

  test("made recurring in Todoist, the hook closes it while a run whose writes are dropped reads: one advance", async () => {
    const t = new N.Todoist();
    const ctx = await undated(t, null);
    t.delayRead = 20;
    ctx.abandon();
    N.tick(ctx);
    const running = N.run(ctx);
    await sleep(8);
    await opOf(ctx);
    await running;
    t.delayRead = 0;
    await N.run(ctx);
    expect(t.advances).toBe(1);
  });

  test("tick, untick, tick before a run: the hook closes one occurrence", async () => {
    const t = new N.Todoist();
    const ctx = await undated(t);
    for (const todo of ["DONE", "TODO", "DONE"] as const) {
      N.tick(ctx, "b1", todo);
      await handleOp(ctx, { kind: "Edit", node: "b1", todo } as never);
      await sleep(); // the uuid of a hook command carries the time
    }
    expect(t.advances).toBe(1);
  });

  test("a tick before the next run closes it", async () => {
    const t = new N.Todoist();
    t.item.due = null as never;
    const items: Record<string, unknown>[] = [];
    const ctx = fakeCtx({ secrets: { token: "tok" }, pages: [N.casa], blocks: [N.blk("b1", "pagar", { props: { repeat: "every month" } })] });
    const closes: string[] = [];
    (ctx as { net: { fetch: unknown } }).net.fetch = async (url: string, o: { body?: string }) => {
      const mk = (b: unknown) => ({ status: 200, ok: true, headers: {}, text: async () => JSON.stringify(b), json: async () => b });
      if (N.isWrite(url, o as never)) {
        const st: Record<string, string> = {};
        const tm: Record<string, string> = {};
        for (const c of N.cmdsOf(o as never)) {
          st[c.uuid] = "ok";
          if (c.type === "item_close") closes.push(c.args.id);
          if (c.type === "item_add") {
            tm[(c as unknown as { temp_id: string }).temp_id] = "I7";
            items.push({ id: "I7", content: c.args.content, project_id: "P1", checked: false, labels: [], updated_at: "2026-12-21T12:00:00Z", due: null });
          }
          if (c.type === "item_update" && c.args.due && items[0]) {
            items[0].due = { date: "2026-12-21", string: c.args.due.string, is_recurring: true, lang: "en", timezone: null };
          }
        }
        return mk({ sync_token: "W", sync_status: st, temp_id_mapping: tm });
      }
      return mk({ full_sync: /sync_token=%2A/.test(o.body ?? ""), sync_token: "T1", projects: [N.project], sections: [], items: structuredClone(items) });
    };
    await N.run(ctx);
    N.tick(ctx);
    await sleep();
    const r = await N.run(ctx);
    expect(closes).toEqual(["I7"]);
    expect(r.message).not.toContain("not sent");
  });
});

describe("what a run keeps and says about a recurring task", () => {
  test("a store from before `schema` is read in full once, and a date change then keeps the language", async () => {
    const t = new N.Todoist("2026-12-21", { string: "todo dia", lang: "pt" });
    const ctx = await N.linkedLive(t);
    ctx.store.delete("schema");
    const store = ctx.store.get("remote") as { tasks: Record<string, { due?: unknown }> };
    for (const task of Object.values(store.tasks)) delete task.due;
    N.setProp(ctx, "b1", "scheduled", "[[2026-12-25]]");
    const before = ctx.requests.length;
    await N.run(ctx);
    const reads = ctx.requests.slice(before).filter((r) => N.isRead(r.url, r.opts));
    expect(reads[0].opts.body).toMatch(/sync_token=(%2A|\*)/);
    expect(dueUpdates(ctx).at(-1)?.args.due).toMatchObject({ date: "2026-12-25", is_recurring: true, lang: "pt" });
    expect(ctx.store.get("schema")).toBeGreaterThan(1);
  });

  test("a refused close leaves the block DONE, and the next run closes it once", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    N.tick(ctx);
    t.failTypes.add("item_close");
    const r1 = await N.run(ctx);
    expect(r1.message).toContain("1 failed");
    expect(N.blockState(ctx)).toStartWith("DONE");
    t.failTypes.clear();
    await sleep();
    await N.run(ctx);
    await sleep();
    await N.run(ctx);
    expect(t.advances).toBe(1);
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-22]] every day");
  });

  test("a completion Todoist already counted is said in the summary", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    t.userCompletes();
    N.tick(ctx);
    const r = await N.run(ctx);
    expect(r.message).toContain("1 completion not sent (date changed in Todoist)");
    expect(t.advances).toBe(1);
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-22]] every day");
  });

  test("a deleted block of a recurring task is said once, however many runs follow", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    ctx.allBlocks[0].page = "";
    for (let i = 0; i < 4; i++) await N.run(ctx);
    expect(ctx.logs.filter((l) => l.includes("has no block any more"))).toHaveLength(1);
    expect(deletes(ctx)).toHaveLength(0);
  });
});

describe("close uuid per occurrence", () => {
  test("a second device's close of the same occurrence is swallowed", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    N.tick(ctx);
    t.hooks.beforeWrite = () => { t.hooks.beforeWrite = undefined; t.apply({ type: "item_close", uuid: closeUuid("I1", "2026-12-21"), args: { id: "I1" } }); };
    await N.run(ctx);
    expect(t.advances).toBe(1);
  });
});

describe("repeat and date edited in one go", () => {
  test("text first, the typed date lands in the next run", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    t.reanchorTo = "2026-12-23";
    N.setProp(ctx, "b1", "repeat", "every 2 days");
    N.setProp(ctx, "b1", "scheduled", "[[2026-12-30]]");
    await N.run(ctx);
    expect(dueUpdates(ctx)).toHaveLength(1);
    expect(dueUpdates(ctx)[0].args.due).toEqual({ string: "every 2 days", lang: "en" });
    expect(t.date).toBe("2026-12-23");
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-30]] every 2 days");
    await sleep();
    await N.run(ctx);
    expect(dueUpdates(ctx).at(-1)?.args.due).toMatchObject({ string: "every 2 days", date: "2026-12-30", is_recurring: true });
    expect(t.date).toBe("2026-12-30");
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-30]] every 2 days");
    const sends = dueUpdates(ctx).length;
    await sleep();
    await N.run(ctx);
    expect(dueUpdates(ctx)).toHaveLength(sends);
  });

  test("a refused text sends no date and keeps both in the block", async () => {
    const t = new N.Todoist();
    const ctx = await N.linkedLive(t);
    N.setProp(ctx, "b1", "repeat", "bananas");
    N.setProp(ctx, "b1", "scheduled", "[[2026-12-30]]");
    await N.run(ctx);
    expect((ctx.store.get("snapshot") as Record<string, { dateOwed?: true }>).I1.dateOwed).toBeUndefined();
    await sleep();
    await N.run(ctx);
    const dues = dueUpdates(ctx);
    expect(dues.length).toBeGreaterThanOrEqual(2);
    for (const d of dues) expect(d.args.due).toEqual({ string: "bananas", lang: "en" });
    expect(N.blockState(ctx)).toBe("TODO [[2026-12-30]] bananas");
  });
});
