import type { Block, FetchOptions, MoveTarget, Page, PluginContext, TreeNode } from "@outl/plugin-sdk";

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
}
export type FakeCtx = PluginContext & {
  requests: LoggedRequest[];
  allPages: Page[];
  allBlocks: Block[];
  store: Map<string, unknown>;
  notes: string[];
  logs: string[];
  /** Queue more scripted responses (a later run of the same test). */
  script(...r: ScriptedResponse[]): void;
  /** Run a command handler like the host does: reads see the start, buffered writes land after it resolves. */
  turn<T>(fn: () => Promise<T>): Promise<T>;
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
  let pending: (() => void)[] = [];
  let counter = 0;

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

  const later = async (fn: () => void): Promise<void> => {
    pending.push(fn);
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
  const drop = (id: string): void => {
    for (const c of blocks.filter((b) => b.parent === id)) drop(c.id);
    const i = blocks.findIndex((b) => b.id === id);
    if (i >= 0) blocks.splice(i, 1);
  };
  const move = (id: string, t: MoveTarget): void => {
    const b = blocks.find((x) => x.id === id);
    if (!b) return;
    const parent = t.toParent ? (blocks.find((x) => x.id === t.toParent) ?? null) : null;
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
      create: (slug: string) => later(() => void ensurePage(slug)),
      appendTree: (slug: string, tree: TreeNode[]) =>
        later(() => {
          ensurePage(slug);
          addTree(slug, null, tree);
        }),
      setProp: (slug: string, key: string, value: string | null) =>
        later(() => {
          const p = ensurePage(slug);
          if (key === "title") p.title = value ?? slug;
          else p.props = setProp(p.props, key, value);
        }),
    },
    blocks: {
      query: async (f: { page?: string }) => blocks.filter((b) => f.page === undefined || b.page === f.page).map((b) => ({ ...b })),
      get: async (id: string) => {
        const b = blocks.find((x) => x.id === id);
        return b ? { ...b } : null;
      },
      edit: (id: string, text: string) =>
        later(() => {
          const b = blocks.find((x) => x.id === id);
          if (b) setText(b, text);
        }),
      setProp: (id: string, key: string, value: string | null) =>
        later(() => {
          const b = blocks.find((x) => x.id === id);
          if (b) b.props = setProp(b.props, key, value);
        }),
      appendTree: (parent: string, tree: TreeNode[]) =>
        later(() => {
          const p = blocks.find((x) => x.id === parent);
          if (p) addTree(p.page, p.id, tree);
        }),
      move: (id: string, t: MoveTarget) => later(() => move(id, t)),
      delete: (id: string) => later(() => drop(id)),
    },
    requests,
    allPages: pages,
    allBlocks: blocks,
    store,
    notes,
    logs,
    script: (...r: ScriptedResponse[]) => void queue.push(...r),
    turn: async <T>(fn: () => Promise<T>): Promise<T> => {
      const out = await fn();
      const run = pending;
      pending = [];
      for (const w of run) w();
      return out;
    },
  };
  return ctx as unknown as FakeCtx;
}
