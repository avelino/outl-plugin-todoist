import type { Block, FetchOptions, MoveTarget, Page, PluginContext, TreeNode } from "@outl/plugin-sdk";
import type { RejectedWrite, RejectReason, WriteKind } from "../src/writes";

export interface ScriptedResponse {
  match: (url: string, opts: FetchOptions) => boolean;
  status: number;
  /** A function is called with the request, to answer from what was sent (e.g. command uuids). */
  body: unknown | ((opts: FetchOptions) => unknown);
  headers?: Record<string, string>;
}
export interface LoggedRequest {
  url: string;
  opts: FetchOptions;
}
export interface FakeCtxInit {
  config?: Record<string, unknown>;
  net?: ScriptedResponse[];
  pages?: Page[];
  blocks?: Block[];
  secrets?: Record<string, string>;
  storage?: Record<string, unknown>;
  /** A host older than API 1.2: no `ctx.writes`. */
  noWrites?: boolean;
}

/** What the fake host knows about one buffered write, to decide whether to skip it. */
export interface WriteMeta {
  kind: WriteKind;
  block?: string;
  page?: string;
  key?: string;
  tag: string | null;
}
export type FakeCtx = PluginContext & {
  requests: LoggedRequest[];
  allPages: Page[];
  /** Every block the host holds, deleted ones included (`page: ""`, props kept), as `query({})` lists them. */
  allBlocks: Block[];
  /** `allBlocks` without the trash. */
  liveBlocks(): Block[];
  store: Map<string, unknown>;
  notes: string[];
  logs: string[];
  /** Queue more scripted responses (a later run of the same test). */
  script(...r: ScriptedResponse[]): void;
  /** Run a command handler like the host does: reads see the start, buffered writes land after it resolves. */
  turn<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * The host skips (does not apply) every write of the next turn that matches, and records it in the
   * ledger as the real host does for a stale intent. Cleared when that turn ends.
   */
  skip(match: (w: WriteMeta) => boolean, reason?: RejectReason): void;
  /** The next turn is abandoned: no intent lands, every one is recorded as `abandoned`. */
  abandon(): void;
  /** The host's ledger (writes.json), in seq order. */
  ledger: RejectedWrite[];
  /** Every `ack` call the plugin made, as the seq it passed. */
  acks: number[];
  /** Replace the ledger with a single overflow entry, as the host does past its cap. */
  overflow(): void;
};

const TODO_RE = /^(TODO|DOING|DONE) (.*)$/s;

/** PluginContext for unit tests: describe-then-apply writes, `B-<n>` ids for appended blocks. */
export function fakeCtx(init: FakeCtxInit = {}): FakeCtx {
  const queue = [...(init.net ?? [])];
  const requests: LoggedRequest[] = [];
  const pages: Page[] = (init.pages ?? []).map((p) => ({ ...p, props: p.props && { ...p.props } }));
  const blocks: Block[] = (init.blocks ?? []).map((b) => ({ ...b, props: b.props && { ...b.props } }));
  const store = new Map<string, unknown>(Object.entries(init.storage ?? {}));
  const notes: string[] = [];
  const logs: string[] = [];
  let pending: { meta: WriteMeta; apply: () => void }[] = [];
  let counter = 0;
  const ledger: RejectedWrite[] = [];
  const acks: number[] = [];
  let nextSeq = 1;
  let tag: string | null = null;
  let optedIn = false;
  let view: RejectedWrite[] | null = null;
  let ackTo = 0;
  let skipper: { match: (w: WriteMeta) => boolean; reason: RejectReason } | null = null;
  let abandoned = false;

  const fetch = async (url: string, opts: FetchOptions) => {
    requests.push({ url, opts });
    const i = queue.findIndex((r) => r.match(url, opts));
    if (i < 0) throw new Error(`fakeCtx: no scripted response for ${opts.method ?? "GET"} ${url}`);
    const [r] = queue.splice(i, 1);
    const raw = typeof r.body === "function" ? (r.body as (o: FetchOptions) => unknown)(opts) : r.body;
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    return {
      status: r.status,
      ok: r.status >= 200 && r.status < 300,
      headers: r.headers ?? {},
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };

  const later = async (meta: Omit<WriteMeta, "tag">, apply: () => void): Promise<void> => {
    pending.push({ meta: { ...meta, tag }, apply });
  };
  const ensurePage = (slug: string): Page => {
    let p = pages.find((x) => x.slug === slug);
    if (!p) {
      p = { slug, title: slug, kind: "page" };
      pages.push(p);
    }
    return p;
  };
  const setText = (b: Block, text: string): void => {
    const m = TODO_RE.exec(text);
    b.todo = m ? (m[1] as Block["todo"]) : null;
    b.text = m ? m[2] : text;
  };
  const setProp = (props: Record<string, string> | undefined, key: string, value: string | null): Record<string, string> => {
    const out = { ...(props ?? {}) };
    if (value === null) delete out[key];
    else out[key] = value;
    return out;
  };
  const addTree = (page: string, parent: string | null, tree: TreeNode[]): void => {
    for (const n of tree) {
      const b: Block = { id: `B-${++counter}`, text: "", parent, page, todo: null };
      setText(b, n.text);
      if (n.props) b.props = { ...n.props };
      blocks.push(b);
      addTree(page, b.id, n.children ?? []);
    }
  };
  // The host keeps a deleted block in the trash: `query({})` still lists it with `page: ""` and its props.
  const live = (id: string): Block | undefined => blocks.find((x) => x.id === id && x.page !== "");
  const drop = (id: string): void => {
    for (const c of blocks.filter((b) => b.parent === id)) drop(c.id);
    const b = live(id);
    if (b) b.page = "";
  };
  const move = (id: string, t: MoveTarget): void => {
    const b = live(id);
    if (!b) return;
    const parent = t.toParent ? (live(t.toParent) ?? null) : null;
    b.parent = parent ? parent.id : null;
    b.page = parent ? parent.page : (t.toPage as string);
  };

  const ctx = {
    config: { get: () => (init.config ?? {}) as never },
    net: { fetch },
    secrets: { get: async (k: string) => init.secrets?.[k] ?? null },
    storage: {
      get: async (k: string) => (store.has(k) ? structuredClone(store.get(k)) : null),
      set: async (k: string, v: unknown) => void store.set(k, structuredClone(v)),
      delete: async (k: string) => void store.delete(k),
    },
    ui: { notify: (m: string) => void notes.push(m) },
    log: {
      info: (m: string) => void logs.push(`info: ${m}`),
      warn: (m: string) => void logs.push(`warn: ${m}`),
      error: (m: string) => void logs.push(`error: ${m}`),
    },
    page: {
      list: async () => pages.map((p) => ({ ...p })),
      create: (slug: string) => later({ kind: "ensure-page", page: slug }, () => void ensurePage(slug)),
      appendTree: (slug: string, tree: TreeNode[]) =>
        later({ kind: "append-tree", page: slug }, () => {
          ensurePage(slug);
          addTree(slug, null, tree);
        }),
      setProp: (slug: string, key: string, value: string | null) =>
        later({ kind: "set-prop", page: slug, key }, () => {
          const p = ensurePage(slug);
          if (key === "title") p.title = value ?? slug;
          else p.props = setProp(p.props, key, value);
        }),
    },
    blocks: {
      query: async (f: { page?: string }) => blocks.filter((b) => f.page === undefined || b.page === f.page).map((b) => ({ ...b })),
      get: async (id: string) => {
        const b = live(id);
        return b ? { ...b } : null;
      },
      edit: (id: string, text: string) =>
        later({ kind: "edit-text", block: id }, () => {
          const b = live(id);
          if (b) setText(b, text);
        }),
      setProp: (id: string, key: string, value: string | null) =>
        later({ kind: "set-prop", block: id, key }, () => {
          const b = live(id);
          if (b) b.props = setProp(b.props, key, value);
        }),
      appendTree: (parent: string, tree: TreeNode[]) =>
        later({ kind: "append-tree", block: parent }, () => {
          const p = live(parent);
          if (p) addTree(p.page, p.id, tree);
        }),
      move: (id: string, t: MoveTarget) => later({ kind: "move", block: id }, () => move(id, t)),
      delete: (id: string) => later({ kind: "delete", block: id }, () => drop(id)),
    },
    ...(init.noWrites
      ? {}
      : {
          writes: {
            tag: (label: string | null) => {
              optedIn = true;
              tag = label;
            },
            rejected: () => {
              optedIn = true;
              return (view ?? ledger).map((e) => ({ ...e }));
            },
            ack: (upTo: number) => {
              optedIn = true;
              acks.push(upTo);
              ackTo = Math.max(ackTo, upTo);
            },
          },
        }),
    requests,
    allPages: pages,
    allBlocks: blocks,
    liveBlocks: () => blocks.filter((b) => b.page !== ""),
    store,
    notes,
    logs,
    script: (...r: ScriptedResponse[]) => void queue.push(...r),
    ledger,
    acks,
    overflow: () => {
      ledger.splice(0, ledger.length, { seq: nextSeq++, tag: null, kind: "edit-text", reason: "overflow", message: "ledger overflow" });
    },
    skip: (match: (w: WriteMeta) => boolean, reason: RejectReason = "stale") => void (skipper = { match, reason }),
    abandon: () => void (abandoned = true),
    turn: async <T>(fn: () => Promise<T>): Promise<T> => {
      // Reads see the ledger as of the start of the turn.
      view = ledger.map((e) => ({ ...e }));
      tag = null;
      optedIn = false;
      ackTo = 0;
      const out = await fn();
      const run = pending;
      pending = [];
      const record = (m: WriteMeta, reason: RejectReason): void => {
        const { tag: t, ...rest } = m;
        ledger.push({ seq: nextSeq++, tag: t, ...rest, reason, message: reason });
      };
      for (const w of run) {
        if (abandoned) {
          if (optedIn) record(w.meta, "abandoned");
        } else if (skipper?.match(w.meta)) {
          if (optedIn) record(w.meta, skipper.reason);
        } else {
          w.apply();
        }
      }
      // The ack never reaches entries this turn appended (it is clamped to what the turn could see).
      const seen = view.reduce((m, e) => Math.max(m, e.seq), 0);
      const upTo = Math.min(ackTo, seen);
      if (upTo > 0) ledger.splice(0, ledger.length, ...ledger.filter((e) => e.seq > upTo));
      skipper = null;
      abandoned = false;
      view = null;
      return out;
    },
  };
  return ctx as unknown as FakeCtx;
}
