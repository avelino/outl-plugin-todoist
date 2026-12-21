import { describe, expect, test } from "bun:test";
import type { Block, Page } from "@outl/plugin-sdk";
import type { Config, Snapshot } from "../src/model";
import { probeSnapshotBlocks, readLocal } from "../src/outl/read";
import { fakeCtx } from "./fake-ctx";

const config: Config = { direction: "both", doingLabel: "doing", projects: [], namespace: "todoist", deleteLimit: 5 };

const page = (slug: string, title: string, props?: Record<string, string>, kind: Page["kind"] = "page"): Page => ({
  slug,
  title,
  kind,
  props,
});
const blk = (id: string, pageSlug: string, text: string, o: Partial<Block> = {}): Block => ({
  id,
  text,
  parent: null,
  page: pageSlug,
  todo: null,
  ...o,
});

describe("readLocal", () => {
  test("reads tasks, sections and nesting", async () => {
    const ctx = fakeCtx({
      pages: [page("todoist-casa-mercado", "todoist/casa/mercado", { "todoist-project-id": "P1" })],
      blocks: [
        blk("t1", "todoist-casa-mercado", "leite", { todo: "TODO", props: { "todoist-id": "T1", priority: "p1" } }),
        blk("t2", "todoist-casa-mercado", "integral", { todo: "DOING", parent: "t1" }),
        blk("s1", "todoist-casa-mercado", "Frutas", { props: { "todoist-section-id": "S1" } }),
        blk("t3", "todoist-casa-mercado", "maca", { todo: "DONE", parent: "s1", props: { "todoist-id": "T3" } }),
        blk("t4", "todoist-casa-mercado", "gala", { todo: "TODO", parent: "t3" }),
        blk("s2", "todoist-casa-mercado", "Feira"),
        blk("t5", "todoist-casa-mercado", "uva", { todo: "TODO", parent: "s2" }),
      ],
    });
    const st = await readLocal(ctx, config);
    expect(st.pages).toEqual([
      { slug: "todoist-casa-mercado", title: "todoist/casa/mercado", path: ["casa", "mercado"], projectId: "P1", archived: false },
    ]);
    expect(st.sections.map((s) => [s.blockId, s.name, s.sectionId])).toEqual([
      ["s1", "Frutas", "S1"],
      ["s2", "Feira", null],
    ]);
    const t = Object.fromEntries(st.tasks.map((x) => [x.blockId, x]));
    expect(t.t1.todoistId).toBe("T1");
    expect(t.t1.fields.priority).toBe(1);
    expect(t.t1.depth).toBe(0);
    expect(t.t2.parentBlockId).toBe("t1");
    expect(t.t2.depth).toBe(1);
    expect(t.t2.fields.state).toBe("DOING");
    expect(t.t3.sectionBlockId).toBe("s1");
    expect(t.t3.parentBlockId).toBeNull();
    expect(t.t4.parentBlockId).toBe("t3");
    expect(t.t4.sectionBlockId).toBe("s1");
    expect(t.t5.sectionBlockId).toBe("s2");
    expect(t.t1.todoistId).toBe("T1");
    expect(t.t2.todoistId).toBeNull();
  });

  test("skips archived pages and pages outside the namespace", async () => {
    const ctx = fakeCtx({
      pages: [
        page("todoist-a", "Todoist/a"),
        page("todoist-old", "todoist/old", { "todoist-archived": "true" }),
        page("other", "other/a"),
        page("todoist", "todoist"),
        page("2026-12-20", "todoist/2026", {}, "journal"),
        page("todoist-b", "todoist/b"),
      ],
      blocks: ["todoist-a", "todoist-old", "other", "todoist", "2026-12-20", "todoist-b"].map((p) =>
        blk(`b-${p}`, p, "x", { todo: "TODO" }),
      ),
    });
    expect((await readLocal(ctx, config)).pages.map((p) => p.slug)).toEqual(["todoist-a", "todoist-b"]);
    const filtered = await readLocal(ctx, { ...config, projects: ["b"] });
    expect(filtered.pages.map((p) => p.slug)).toEqual(["todoist-b"]);
    expect(filtered.tasks.map((x) => x.blockId)).toEqual(["b-todoist-b"]);
  });
});

describe("probeSnapshotBlocks", () => {
  test("reports missing and off-scope blocks", async () => {
    const entry = (blockId: string) => ({
      blockId,
      fields: { content: "x", state: "TODO" as const, scheduled: null, deadline: null, repeat: null, priority: 4 as const, labels: [] },
      placement: { projectId: "P", sectionId: null, parentId: null },
      updatedAt: "",
    });
    const snapshot: Snapshot = { A: entry("a"), B: entry("b"), C: entry("c"), D: entry("d"), E: entry("") , F: entry("f") };
    const ctx = fakeCtx({
      pages: [page("todoist-p", "todoist/p"), page("elsewhere", "notes/x"), page("todoist-old", "todoist/old", { "todoist-archived": "true" })],
      blocks: [blk("b", "elsewhere", "x", { todo: "TODO" }), blk("c", "todoist-p", "x", { todo: "TODO" }), blk("f", "todoist-old", "x")],
    });
    const r = await probeSnapshotBlocks(ctx, snapshot, "todoist", new Set(["c"]));
    expect([...r.missing].sort()).toEqual(["a", "d"]);
    expect([...r.offScope].sort()).toEqual(["b", "f"]);
  });
});
