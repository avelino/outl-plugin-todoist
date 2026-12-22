import type { Block, FetchOptions, Page } from "@outl/plugin-sdk";
import { runSync } from "../src/sync";
import { handleOp } from "../src/hook";
import { fakeCtx, type FakeCtx, type ScriptedResponse } from "./fake-ctx";

export const SYNC = "https://api.todoist.com/api/v1/sync";
export const isRead = (_u: string, o: FetchOptions) => (o.body ?? "").includes("resource_types=%5B%22projects");
export const isWrite = (_u: string, o: FetchOptions) => (o.body ?? "").includes("commands=");
export const cmdsOf = (o: FetchOptions): { type: string; uuid: string; args: Record<string, any> }[] => {
  const raw = /(?:^|&)commands=([^&]*)/.exec(o.body ?? "")?.[1] ?? "[]";
  return JSON.parse(decodeURIComponent(raw));
};
const dayAfter = (d: string) => { const x = new Date(d.slice(0, 10) + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10) + d.slice(10); };

/** Stateful fake Todoist: recurring task I1 (+ extras). Models what a due update does to a recurrence. */
export class Todoist {
  seen = new Set<string>();
  advances = 0;
  log: string[] = [];
  tick = 0;
  endedBy: string[] = [];
  failTypes = new Set<string>();
  item: Record<string, any>;
  extra: Record<string, Record<string, any>> = {};
  everyBang = false;
  reanchorTo: string | null = null;
  constructor(date = "2026-12-21", opts: { string?: string; lang?: string; tz?: string | null } = {}) {
    this.item = { id: "I1", content: "regar", project_id: "P1", checked: false, labels: [], updated_at: "2026-01-01T00:00:00Z", due: { date, is_recurring: true, string: opts.string ?? "every day", lang: opts.lang ?? "en", timezone: opts.tz ?? null } };
  }
  get date(): string { return this.item.due?.date; }
  touch(it = this.item) { it.updated_at = `2026-12-21T12:${String(Math.floor(++this.tick / 60) % 60).padStart(2, "0")}:${String(this.tick % 60).padStart(2, "0")}Z`; }
  userCompletes() { this.advance("app"); }
  userSetsDate(d: string) { this.item.due.date = d; this.touch(); }
  private advance(who: string) {
    const d = this.item.due; if (!d) return;
    const nd = this.everyBang ? d.date : dayAfter(d.date);
    this.log.push(`advance ${d.date}->${nd} by ${who}`); d.date = nd; this.advances++; this.touch();
  }
  apply(c: { type: string; uuid: string; args: Record<string, any> }): unknown {
    if (this.failTypes.has(c.type)) return { error: "boom" };
    if (this.seen.has(c.uuid)) { this.log.push(`skip ${c.type} (seen)`); return "ok"; }
    this.seen.add(c.uuid);
    const it = c.args.id === "I1" ? this.item : this.extra[c.args.id as string];
    if (c.type === "item_close" && it) {
      if (it === this.item) this.advance(`close ${c.uuid.slice(0, 6)}`); else { it.checked = true; this.touch(it); }
    } else if (c.type === "item_update" && it) {
      const { id, due, ...rest } = c.args; Object.assign(it, rest);
      if (due !== undefined) {
        const before = it.due;
        if (due === null) it.due = null;
        else if (due.string && !due.date) {
          if (due.string === "bananas") return { error: "invalid_due" };
          it.due = { date: this.reanchorTo ?? before?.date ?? "2026-12-22", string: due.string, is_recurring: true, lang: due.lang ?? before?.lang ?? "en", timezone: due.timezone ?? null }; // re-anchored by todoist; keep date
        } else if (due.date && !due.string) it.due = { date: due.date, string: due.date, is_recurring: false, lang: before?.lang ?? "en", timezone: null };
        else it.due = { date: due.date, string: due.string, is_recurring: due.is_recurring === true, lang: due.lang ?? "en", timezone: due.timezone ?? null };
        if (before?.is_recurring && !it.due?.is_recurring) this.endedBy.push(JSON.stringify(due));
      }
      this.touch(it); this.log.push(`update ${JSON.stringify(c.args)}`);
    } else if (c.type === "item_uncomplete") this.log.push("uncomplete");
    return "ok";
  }
  hooks: { beforeRead?: () => void; afterRead?: () => void; beforeWrite?: () => void } = {};
  delayGet = 0; delayWrite = 0; delayRead = 0; lossy = 0; drop = 0; getFails = 0; reads = 0; writes = 0; gets = 0;
  /** Replace ctx.net.fetch with a live model of Todoist. */
  install(ctx: FakeCtx): this {
    const mk = (status: number, body: unknown) => { const text = typeof body === "string" ? body : JSON.stringify(body); return { status, ok: status >= 200 && status < 300, headers: {}, text: async () => text, json: async () => JSON.parse(text) }; };
    (ctx as any).net.fetch = async (url: string, o: FetchOptions) => {
      (ctx as any).requests.push({ url, opts: o });
      if (o.method === "GET" && url.includes("/tasks/")) { this.gets++; if (this.delayGet) await new Promise((r) => setTimeout(r, this.delayGet)); if (this.getFails > 0) { this.getFails--; return mk(500, "x"); } return mk(200, structuredClone(this.item)); }
      if (isWrite(url, o)) {
        this.writes++; this.hooks.beforeWrite?.(); if (this.delayWrite) await new Promise((r) => setTimeout(r, this.delayWrite));
        if (this.drop > 0) { this.drop--; return mk(500, "x"); }
        const st = Object.fromEntries(cmdsOf(o).map((c) => [c.uuid, this.apply(c)]));
        if (this.lossy > 0) { this.lossy--; return mk(500, "x"); }
        return mk(200, { sync_token: "W", sync_status: st, temp_id_mapping: {} });
      }
      this.reads++; this.hooks.beforeRead?.(); if (this.delayRead) await new Promise((r) => setTimeout(r, this.delayRead));
      const full = /sync_token=%2A|sync_token=\*/.test(o.body ?? "");
      const body = { full_sync: full, sync_token: `T${this.tick}`, projects: full ? [project] : [], sections: [], items: [structuredClone(this.item), ...Object.values(this.extra).map((x) => structuredClone(x))] };
      const r = mk(200, body); this.hooks.afterRead?.(); return r;
    };
    return this;
  }
  readRes(): ScriptedResponse { return { match: (u, o) => u === SYNC && isRead(u, o), status: 200, body: () => ({ full_sync: false, sync_token: `T${this.tick}`, projects: [], sections: [], items: [structuredClone(this.item), ...Object.values(this.extra).map((x) => structuredClone(x))] }) }; }
  fullReadRes(): ScriptedResponse { return { match: (u, o) => u === SYNC && isRead(u, o), status: 200, body: () => ({ full_sync: true, sync_token: `T${this.tick}`, projects: [project], sections: [], items: [structuredClone(this.item), ...Object.values(this.extra).map((x) => structuredClone(x))] }) }; }
  writeRes(): ScriptedResponse { return { match: (u, o) => u === SYNC && isWrite(u, o), status: 200, body: (o: FetchOptions) => ({ sync_token: "W", sync_status: Object.fromEntries(cmdsOf(o).map((c) => [c.uuid, this.apply(c)])), temp_id_mapping: {} }) }; }
  getRes(): ScriptedResponse { return { match: (u) => u.includes("/tasks/I1"), status: 200, body: () => structuredClone(this.item) }; }
  feed(ctx: FakeCtx, reads = 1, writes = 1, gets = 0) { for (let i = 0; i < reads; i++) ctx.script(this.readRes()); for (let i = 0; i < writes; i++) ctx.script(this.writeRes()); for (let i = 0; i < gets; i++) ctx.script(this.getRes()); }
  feedLossy(ctx: FakeCtx) { ctx.script(this.readRes(), { match: (u, o) => u === SYNC && isWrite(u, o), status: 500, body: (o: FetchOptions) => { for (const c of cmdsOf(o)) this.apply(c); return {}; } }); }
}

export const casa: Page = { slug: "todoist-casa", title: "todoist/casa", kind: "page", props: { "todoist-project-id": "P1" } };
export const blk = (id: string, text: string, o: Partial<Block> = {}): Block => ({ id, text, parent: null, page: "todoist-casa", todo: "TODO", ...o });
export const recProps = (date = "2026-12-21") => ({ "todoist-id": "I1", scheduled: `[[${date}]]`, repeat: "every day" });
export const project = { id: "P1", name: "Casa" };
export const run = (ctx: FakeCtx) => ctx.turn(() => runSync(ctx));
export const hook = (ctx: FakeCtx, node = "b1", todo: "DONE" | "TODO" = "DONE") => ctx.turn(() => handleOp(ctx, { kind: "Edit", node, todo } as never));
export const blockState = (ctx: FakeCtx, id = "b1") => { const b = ctx.allBlocks.find((x) => x.id === id)!; return `${b.todo} ${b.props?.scheduled ?? ""} ${b.props?.repeat ?? ""}`; };
export const tick = (ctx: FakeCtx, id = "b1", todo: "DONE" | "TODO" | "DOING" = "DONE") => { const b = ctx.allBlocks.find((x) => x.id === id)!; b.todo = todo; };
export const setProp = (ctx: FakeCtx, id: string, k: string, v: string | null) => { const b = ctx.allBlocks.find((x) => x.id === id)!; b.props = { ...(b.props ?? {}) }; if (v === null) delete b.props[k]; else b.props[k] = v; };

export async function linkedLive(t: Todoist, o: { config?: Record<string, unknown>; noWrites?: boolean; props?: Record<string,string> } = {}): Promise<FakeCtx> {
  const ctx = fakeCtx({ secrets: { token: "tok" }, config: o.config, noWrites: o.noWrites, pages: [casa], blocks: [blk("b1", "regar", { props: o.props ?? recProps(t.date) })] });
  t.install(ctx); await run(ctx); return ctx;
}
export async function linked(t: Todoist, o: { config?: Record<string, unknown>; noWrites?: boolean; extraBlocks?: Block[] } = {}): Promise<FakeCtx> {
  const ctx = fakeCtx({ secrets: { token: "tok" }, config: o.config, noWrites: o.noWrites, pages: [casa], blocks: [blk("b1", "regar", { props: recProps(t.date) }), ...(o.extraBlocks ?? [])], net: [t.fullReadRes()] });
  await run(ctx);
  return ctx;
}
