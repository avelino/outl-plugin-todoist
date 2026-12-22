import { describe, expect, test } from "bun:test";
import { closeUuid, stableUuid } from "../src/hash";
import { planSync, projectPath, projectTitle, slugOf } from "../src/plan";
import { fields, input, page, rproject, rsection, rtask, section, snap, task } from "./fixtures";

const kinds = (p: ReturnType<typeof planSync>) => p.intents.map((i) => i.kind);
const types = (p: ReturnType<typeof planSync>) => p.commands.map((c) => c.type);

describe("helpers", () => {
  test("slugOf folds diacritics and collapses separators", () => {
    expect(slugOf("todoist/Casa/Açaí e Pão")).toBe("todoist-casa-acai-e-pao");
  });
  test("projectPath walks parents and names the inbox", () => {
    const projects = {
      p1: rproject({ id: "p1", name: "Casa" }),
      p2: rproject({ id: "p2", name: "Mercado", parentId: "p1" }),
      i: rproject({ id: "i", name: "Entrada", isInbox: true }),
    };
    expect(projectPath("p2", projects)).toEqual(["Casa", "Mercado"]);
    expect(projectPath("i", projects)).toEqual(["inbox"]);
    expect(projectTitle("todoist", ["Casa", "Mercado"])).toBe("todoist/Casa/Mercado");
  });
});

describe("planSync", () => {
  test("dedups blocks sharing a todoist-id keeping the smallest block id", () => {
    const plan = planSync(
      input({
        tasks: [task({ blockId: "b2", todoistId: "t1" }), task({ blockId: "b1", todoistId: "t1" })],
        rtasks: [rtask()],
        snapshot: { t1: snap() },
      }),
    );
    expect(plan.intents).toEqual([{ kind: "delete", blockId: "b2" }]);
    expect(plan.snapshot.t1.blockId).toBe("b1");
  });

  test("adopts page by project name and task by content", () => {
    const plan = planSync(
      input({
        pages: [page({ projectId: null, path: ["casa"] })],
        tasks: [task({ blockId: "b1", fields: { content: "Comprar leite" } })],
        rtasks: [rtask({ fields: { content: "  comprar LEITE " } })],
      }),
    );
    expect(plan.intents).toContainEqual({ kind: "setPageProp", slug: "todoist-casa", key: "todoist-project-id", value: "p1" });
    expect(plan.intents).toContainEqual({ kind: "setProp", blockId: "b1", key: "todoist-id", value: "t1" });
    expect(kinds(plan)).not.toContain("appendToPage");
    expect(types(plan)).toEqual([]);
    expect(plan.snapshot.t1.blockId).toBe("b1");
  });

  test("adoption pairs same-content blocks by their fields before their order", () => {
    const plan = planSync(
      input({
        tasks: [task({ blockId: "b1", fields: { content: "leite", priority: 1 } }), task({ blockId: "b2", fields: { content: "leite", priority: 4 } })],
        rtasks: [rtask({ id: "t1", fields: { content: "leite", priority: 4 } })],
      }),
    );
    expect(plan.intents).toContainEqual({ kind: "setProp", blockId: "b2", key: "todoist-id", value: "t1" });
    expect(plan.intents).not.toContainEqual({ kind: "setProp", blockId: "b1", key: "todoist-id", value: "t1" });
  });

  test("a DONE block is never linked by text to an open task", () => {
    for (const isRecurring of [true, false]) {
      const plan = planSync(
        input({
          tasks: [task({ blockId: "b1", fields: { content: "leite", state: "DONE" } })],
          rtasks: [rtask({ fields: { content: "leite", scheduled: "2026-12-21", repeat: isRecurring ? "every day" : null }, isRecurring })],
        }),
      );
      expect(plan.intents).not.toContainEqual({ kind: "setProp", blockId: "b1", key: "todoist-id", value: "t1" });
      expect(plan.snapshot.t1.blockId).toBe("");
      expect(types(plan)).not.toContain("item_close:t1");
      expect(plan.commands.filter((c) => c.args.id === "t1")).toEqual([]);
    }
  });

  test("untick of a recurring task Todoist holds as done never reopens it", () => {
    const plan = planSync(
      input({
        tasks: [task({ blockId: "b1", todoistId: "t1", fields: { state: "TODO", scheduled: "2026-12-21", repeat: "every day" } })],
        rtasks: [rtask({ isRecurring: true, fields: { state: "DONE", scheduled: "2026-12-21", repeat: "every day" } })],
        snapshot: { t1: snap({ fields: { state: "DONE", scheduled: "2026-12-21", repeat: "every day" } }) },
      }),
    );
    expect(plan.commands.map((c) => c.type)).not.toContain("item_uncomplete");
  });

  test("skips all deletes on a side above deleteLimit", () => {
    const plan = planSync(
      input({
        config: { deleteLimit: 1 },
        tasks: [task({ blockId: "b1", todoistId: "t1" }), task({ blockId: "b2", todoistId: "t2" })],
        rtasks: [rtask({ id: "t1", isDeleted: true }), rtask({ id: "t2", isDeleted: true }), rtask({ id: "t3" }), rtask({ id: "t4" })],
        snapshot: {
          t1: snap({ blockId: "b1" }),
          t2: snap({ blockId: "b2" }),
          t3: snap({ blockId: "b3" }),
          t4: snap({ blockId: "b4" }),
        },
        missingBlocks: ["b3"],
      }),
    );
    expect(kinds(plan)).not.toContain("delete");
    expect(plan.skippedDeletes).toEqual({ outl: 2, todoist: 0 });
    expect(Object.keys(plan.snapshot).sort()).toEqual(["t1", "t2", "t4"]);
    expect(types(plan)).toEqual(["item_delete"]);
    expect(plan.snapshot.t3).toBeUndefined();
    expect(plan.counts.deleted).toBe(1);
  });

  test("creates a page tree for a new remote project with sections and subtasks", () => {
    const plan = planSync(
      input({
        pages: [],
        config: { projects: ["mercado"] },
        projects: [rproject({ id: "p1" }), rproject({ id: "p2", name: "Mercado", parentId: "p1" })],
        rsections: [rsection({ id: "s1", name: "Frutas", projectId: "p2" })],
        rtasks: [
          rtask({ id: "t1", fields: { content: "maçã", priority: 1 }, placement: { projectId: "p2", sectionId: "s1" } }),
          rtask({ id: "t2", fields: { content: "verde", state: "DOING" }, placement: { projectId: "p2", sectionId: "s1", parentId: "t1" } }),
          rtask({ id: "t3", fields: { content: "pão" }, placement: { projectId: "p2" } }),
        ],
      }),
    );
    expect(plan.intents).toEqual([
      {
        kind: "appendToPage",
        slug: "todoist-casa-mercado",
        tree: [
          { text: "TODO pão", props: { "todoist-id": "t3" }, children: [] },
          {
            text: "Frutas",
            props: { "todoist-section-id": "s1" },
            children: [
              {
                text: "TODO maçã",
                props: { "todoist-id": "t1", priority: "p1" },
                children: [{ text: "DOING verde", props: { "todoist-id": "t2" }, children: [] }],
              },
            ],
          },
        ],
      },
      { kind: "setPageProp", slug: "todoist-casa-mercado", key: "title", value: "todoist/Casa/Mercado" },
      { kind: "setPageProp", slug: "todoist-casa-mercado", key: "todoist-project-id", value: "p2" },
    ]);
    expect(plan.snapshot.t2.blockId).toBe("");
    expect(plan.counts.created).toBe(3);
  });

  test("appends a new remote task under an existing parent block and section block", () => {
    const plan = planSync(
      input({
        sections: [section({ sectionId: "s1" })],
        rsections: [rsection()],
        tasks: [task({ blockId: "b1", todoistId: "t1", sectionBlockId: "s-b1" })],
        rtasks: [
          rtask({ id: "t1", placement: { sectionId: "s1" } }),
          rtask({ id: "t2", placement: { parentId: "t1", sectionId: "s1" } }),
          rtask({ id: "t3", placement: { sectionId: "s1" } }),
        ],
        snapshot: { t1: snap({ placement: { projectId: "p1", sectionId: "s1", parentId: null } }) },
      }),
    );
    const appends = plan.intents.filter((i) => i.kind === "appendToBlock");
    expect(appends.map((a) => (a.kind === "appendToBlock" ? a.blockId : ""))).toEqual(["b1", "s-b1"]);
  });

  describe("a block linked to a task Todoist no longer lists is not a parent", () => {
    const zombie = task({ blockId: "b1", todoistId: "gone", fields: { content: "pai" } });

    test("a new child goes to the project", () => {
      const plan = planSync(input({ tasks: [zombie, task({ blockId: "b2", parentBlockId: "b1", depth: 1, fields: { content: "filho" } })] }));
      expect(plan.commands.map((c) => c.args)).toEqual([{ content: "filho", priority: 1, labels: [], deadline: null, project_id: "p1" }]);
    });

    test("a new child goes to the section of the zombie's section block", () => {
      const sec = section({ blockId: "s-b1", sectionId: "s1" });
      const plan = planSync(
        input({
          sections: [sec],
          rsections: [rsection()],
          tasks: [zombie, task({ blockId: "b2", parentBlockId: "b1", sectionBlockId: "s-b1", depth: 1, fields: { content: "filho" } })],
        }),
      );
      expect(plan.commands[0].args).toMatchObject({ section_id: "s1", project_id: "p1" });
      expect(plan.commands[0].args.parent_id).toBeUndefined();
    });

    test("a deleted parent is no parent either", () => {
      const plan = planSync(
        input({
          tasks: [zombie, task({ blockId: "b2", parentBlockId: "b1", depth: 1, fields: { content: "filho" } })],
          rtasks: [rtask({ id: "gone", isDeleted: true })],
        }),
      );
      expect(plan.commands.filter((c) => c.type === "item_add").map((c) => c.args.parent_id)).toEqual([undefined]);
    });

    test("a linked child under it is moved out of it, once", () => {
      const o = {
        tasks: [zombie, task({ blockId: "b2", todoistId: "t2", parentBlockId: "b1", depth: 1 })],
        rtasks: [rtask({ id: "t2" })],
        snapshot: { t2: snap({ blockId: "b2" }) },
      };
      const first = planSync(input(o));
      expect(first.commands).toEqual([]);
      expect(first.intents).toEqual([{ kind: "move", blockId: "b2", target: { toPage: "todoist-casa" } }]);
      const after = planSync(input({ ...o, tasks: [zombie, task({ blockId: "b2", todoistId: "t2" })], snapshot: first.snapshot }));
      expect(after.commands).toEqual([]);
      expect(after.intents).toEqual([]);
    });

    test("push-only never moves a block", () => {
      const plan = planSync(
        input({
          config: { direction: "push" },
          tasks: [zombie, task({ blockId: "b2", todoistId: "t2", parentBlockId: "b1", depth: 1 })],
          rtasks: [rtask({ id: "t2" })],
          snapshot: { t2: snap({ blockId: "b2" }) },
        }),
      );
      expect(plan.intents).toEqual([]);
      expect(plan.commands).toEqual([]);
    });
  });

  test("item_add for a new local task with parent temp id", () => {
    const plan = planSync(
      input({
        tasks: [
          task({ blockId: "b2", parentBlockId: "b1", depth: 1, fields: { content: "filho", state: "DOING", priority: 2 } }),
          task({ blockId: "b1", fields: { content: "pai" } }),
        ],
      }),
    );
    const t1 = stableUuid("item:b1");
    expect(plan.commands.map((c) => c.type)).toEqual(["item_add", "item_add"]);
    expect(plan.commands[0]).toMatchObject({ temp_id: t1, uuid: stableUuid("item-add:b1"), args: { content: "pai", project_id: "p1" } });
    expect(plan.commands[1].args).toMatchObject({ content: "filho", parent_id: t1, project_id: "p1", labels: ["doing"], priority: 3 });
    expect(plan.intents).toContainEqual({ kind: "setPropFromTemp", blockId: "b2", key: "todoist-id", tempId: stableUuid("item:b2") });
    expect(plan.snapshot[t1].blockId).toBe("b1");
    expect(plan.counts.created).toBe(2);
  });

  test("DONE local-only task is added then closed", () => {
    const plan = planSync(input({ tasks: [task({ fields: { state: "DONE" } })] }));
    const temp = stableUuid("item:b1");
    expect(types(plan)).toEqual(["item_add", "item_close"]);
    expect(plan.commands[1].args).toEqual({ id: temp });
    expect(plan.commandOwners[plan.commands[1].uuid]).toBe(temp);
  });

  describe("a new block with a repeat", () => {
    const temp = stableUuid("item:b1");
    test("is added without a due, the due follows on the temp id", () => {
      const plan = planSync(input({ tasks: [task({ fields: { repeat: "every day" } })] }));
      expect(types(plan)).toEqual(["item_add", "item_update"]);
      expect("due" in plan.commands[0].args).toBe(false);
      expect(plan.commands[1].args).toEqual({ id: temp, due: { string: "every day" } });
      expect(plan.commandOwners[plan.commands[0].uuid]).toBe(temp);
      expect(plan.commandOwners[plan.commands[1].uuid]).toBe(temp);
      expect(plan.snapshot[temp].dateOwed).toBeUndefined();
    });

    test("with a date too, the date is owed", () => {
      const plan = planSync(input({ tasks: [task({ fields: { repeat: "every day", scheduled: "2026-12-25" } })] }));
      expect(types(plan)).toEqual(["item_add", "item_update"]);
      expect(JSON.stringify(plan.commands.map((c) => c.args))).not.toContain("2026-12-25");
      expect(plan.snapshot[temp].fields.scheduled).toBeNull();
      expect(plan.snapshot[temp].fields.repeat).toBe("every day");
      expect(plan.snapshot[temp].dateOwed).toBe(true);
      expect(plan.outbox.find((e) => e.kind === "add")?.fields).toMatchObject({ scheduled: "2026-12-25", repeat: "every day" });
    });

    test("a date alone stays in the add", () => {
      const plan = planSync(input({ tasks: [task({ fields: { scheduled: "2026-12-25" } })] }));
      expect(types(plan)).toEqual(["item_add"]);
      expect(plan.commands[0].args.due).toEqual({ date: "2026-12-25" });
    });

    test("a DONE block: add, due, close in that order", () => {
      const plan = planSync(input({ tasks: [task({ fields: { repeat: "every day", state: "DONE" } })] }));
      expect(types(plan)).toEqual(["item_add", "item_update", "item_close"]);
    });
  });

  test("new local page becomes a project and its tasks reference the temp id", () => {
    const plan = planSync(
      input({
        pages: [page({ slug: "todoist-casa", projectId: null, path: ["casa"] }), page({ slug: "todoist-casa-sala", projectId: null, path: ["casa", "sala"] })],
        projects: [],
        tasks: [task({ pageSlug: "todoist-casa-sala" })],
      }),
    );
    const casa = stableUuid("project:todoist-casa");
    expect(plan.commands.map((c) => c.type)).toEqual(["project_add", "project_add", "item_add"]);
    expect(plan.commands[1].args).toEqual({ name: "sala", parent_id: casa });
    expect(plan.commands[2].args).toMatchObject({ project_id: stableUuid("project:todoist-casa-sala") });
  });

  test("section blocks without id become section_add", () => {
    const plan = planSync(input({ sections: [section()], tasks: [task({ sectionBlockId: "s-b1" })] }));
    const temp = stableUuid("section:s-b1");
    expect(types(plan)).toEqual(["section_add", "item_add"]);
    expect(plan.commands[1].args).toMatchObject({ section_id: temp });
    expect(plan.intents).toContainEqual({ kind: "setPropFromTemp", blockId: "s-b1", key: "todoist-section-id", tempId: temp });
  });

  test("close on recurring resets block to TODO, and keeps DONE if the close is refused", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(types(plan)).toEqual(["item_close"]);
    expect(plan.intents).toEqual([{ kind: "edit", blockId: "b1", text: "TODO regar", ifFailed: { uuid: plan.commands[0].uuid, text: "DONE regar" } }]);
    expect(plan.snapshot.t1.fields.state).toBe("TODO");
    expect(plan.counts.closed).toBe(1);
  });

  test("push direction resets a recurring block too, and does not delete duplicates", () => {
    const plan = planSync(
      input({
        config: { direction: "push" },
        tasks: [
          task({ todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } }),
          task({ blockId: "b2", todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } }),
        ],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(types(plan)).toEqual(["item_close"]);
    expect(plan.intents).toEqual([{ kind: "edit", blockId: "b1", text: "TODO regar", ifFailed: { uuid: plan.commands[0].uuid, text: "DONE regar" } }]);
  });

  const recurringDone = (o: { direction?: "both" | "push"; base?: object; remote?: object } = {}) =>
    planSync(
      input({
        config: { direction: o.direction ?? "both" },
        tasks: [task({ todoistId: "t1", fields: { content: "regar", state: "DONE", repeat: "every day", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", repeat: "every day", scheduled: "2026-01-02", ...o.remote } })],
        snapshot: { t1: snap({ fields: { content: "regar", repeat: "every day", scheduled: "2026-01-02", ...o.base } }) },
      }),
    );

  test("a DONE block of a recurring task whose date Todoist moved: no close, block back to TODO with the new date (F1)", () => {
    for (const direction of ["both", "push"] as const) {
      const plan = recurringDone({ direction, base: { state: "DONE" }, remote: { scheduled: "2026-01-03" } });
      expect(plan.commands).toEqual([]);
      expect(plan.intents).toContainEqual({ kind: "edit", blockId: "b1", text: "TODO regar" });
      expect(plan.intents).toContainEqual({ kind: "setProp", blockId: "b1", key: "scheduled", value: "[[2026-01-03]]" });
      expect(plan.snapshot.t1.fields).toMatchObject({ state: "TODO", scheduled: "2026-01-03" });
      expect(plan.counts.notSent).toBe(0);
    }
  });

  test("a tick Todoist's reschedule overtook is counted, not sent", () => {
    const plan = recurringDone({ remote: { scheduled: "2026-01-03" } });
    expect(plan.commands).toEqual([]);
    expect(plan.intents).toContainEqual({ kind: "edit", blockId: "b1", text: "TODO regar" });
    expect(plan.counts.notSent).toBe(1);
  });

  test("a reset the host may skip falls back to a base that already counts the DONE: the next run must not close it", () => {
    for (const base of [{ state: "DONE" as const }, {}]) {
      const plan = recurringDone({ remote: { scheduled: "2026-01-03" }, base });
      expect(plan.pending).toHaveLength(1);
      expect(plan.pending[0].prev?.fields).toMatchObject({ state: "DONE", scheduled: "2026-01-02" });
    }
  });

  test("a reset after the run's own close falls back to the base as it was", () => {
    const plan = recurringDone();
    expect(plan.pending[0].prev?.fields.state).toBe("TODO");
  });

  test("push: a recurring task made recurring in Todoist pulls its repeat, sends nothing (F2)", () => {
    const plan = planSync(
      input({
        config: { direction: "push" },
        tasks: [task({ todoistId: "t1", fields: { content: "regar", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", repeat: "every day", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(plan.commands).toEqual([]);
    expect(plan.intents).toEqual([{ kind: "setProp", blockId: "b1", key: "repeat", value: "every day" }]);
  });

  test("a recurring task is never deleted by the plugin: block gone, or a trashed pulled block", () => {
    const gone = planSync(
      input({
        rtasks: [rtask({ isRecurring: true, fields: { repeat: "every day" } }), rtask({ id: "t2" })],
        snapshot: { t1: snap({ blockId: "b9", fields: { repeat: "every day" } }), t2: snap({ blockId: "b8" }) },
        missingBlocks: ["b9", "b8"],
      }),
    );
    expect(gone.commands.map((c) => [c.type, c.args.id])).toEqual([["item_delete", "t2"]]);
    expect(gone.snapshot.t1).toBeDefined();
    expect(gone.recurringKept).toEqual(["t1"]);
    expect(gone.intents.filter((i) => i.kind === "appendToPage")).toEqual([]);

    const pulled = planSync(
      input({
        rtasks: [rtask({ isRecurring: true, fields: { repeat: "every day" } })],
        snapshot: { t1: snap({ blockId: "" }) },
        deletedPulls: ["t1"],
      }),
    );
    expect(pulled.commands).toEqual([]);
    expect(pulled.recurringKept).toEqual(["t1"]);
    expect(pulled.snapshot.t1).toBeDefined();
    expect(kinds(pulled)).not.toContain("appendToPage");
  });

  test("closes a plain task and reopens with the doing label", () => {
    const closed = planSync(
      input({ tasks: [task({ todoistId: "t1", fields: { state: "DONE" } })], rtasks: [rtask()], snapshot: { t1: snap() } }),
    );
    expect(types(closed)).toEqual(["item_close"]);
    expect(closed.intents).toEqual([]);

    const reopened = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { state: "DOING" } })],
        rtasks: [rtask({ fields: { state: "DONE" } })],
        snapshot: { t1: snap({ fields: { state: "DONE" } }) },
      }),
    );
    expect(types(reopened)).toEqual(["item_uncomplete", "item_update"]);
    expect(reopened.commands[1].args).toMatchObject({ id: "t1", labels: ["doing"] });
  });

  test("reopening to TODO also sends the labels: a closed task may still carry the doing label", () => {
    const reopened = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { state: "TODO", labels: ["x"] } })],
        rtasks: [rtask({ fields: { state: "DONE", labels: ["x"] } })],
        snapshot: { t1: snap({ fields: { state: "DONE", labels: ["x"] } }) },
      }),
    );
    expect(types(reopened)).toEqual(["item_uncomplete", "item_update"]);
    expect(reopened.commands[1].args).toEqual({ id: "t1", labels: ["x"] });
  });

  test("pushes content and placement, pulls fields into the block", () => {
    const pushed = planSync(
      input({
        projects: [rproject(), rproject({ id: "p2", name: "Rua" })],
        pages: [page(), page({ slug: "todoist-rua", path: ["rua"], projectId: "p2" })],
        tasks: [task({ todoistId: "t1", pageSlug: "todoist-rua", fields: { content: "novo" } })],
        rtasks: [rtask()],
        snapshot: { t1: snap({ fields: { content: "a" } }) },
      }),
    );
    expect(types(pushed)).toEqual(["item_update", "item_move"]);
    expect(pushed.commands[0].args).toEqual({ id: "t1", content: "novo" });
    expect(pushed.commands[1].args).toEqual({ id: "t1", project_id: "p2" });

    const pulled = planSync(
      input({
        tasks: [task({ todoistId: "t1" })],
        rtasks: [rtask({ fields: { content: "b", state: "DOING", priority: 1, labels: ["x"] } })],
        snapshot: { t1: snap() },
      }),
    );
    expect(pulled.intents).toEqual([
      { kind: "edit", blockId: "b1", text: "DOING b" },
      { kind: "setProp", blockId: "b1", key: "priority", value: "p1" },
      { kind: "setProp", blockId: "b1", key: "labels", value: "x" },
    ]);
    expect(pulled.snapshot.t1.fields).toEqual(fields({ content: "b", state: "DOING", priority: 1, labels: ["x"] }));
  });

  test("pulls a placement change as a move, and waits when the target block is missing", () => {
    const base = { tasks: [task({ todoistId: "t1" }), task({ blockId: "b2", todoistId: "t2" })], snapshot: { t1: snap(), t2: snap({ blockId: "b2" }) } };
    const ok = planSync(input({ ...base, rtasks: [rtask(), rtask({ id: "t2", placement: { parentId: "t1" } })] }));
    expect(ok.intents).toEqual([{ kind: "move", blockId: "b2", target: { toParent: "b1" } }]);

    const waits = planSync(
      input({ ...base, rtasks: [rtask(), rtask({ id: "t2", placement: { sectionId: "sNew" } })] }),
    );
    expect(waits.intents).toEqual([]);
    expect(waits.snapshot.t2.placement.sectionId).toBeNull();
  });

  test("push direction never emits outl intents", () => {
    const plan = planSync(
      input({
        config: { direction: "push" },
        projects: [rproject(), rproject({ id: "p9", name: "Novo" })],
        tasks: [task({ todoistId: "t1", fields: { content: "local" } }), task({ blockId: "b2", todoistId: "t2" })],
        rtasks: [rtask({ fields: { content: "remoto" } }), rtask({ id: "t2", isDeleted: true }), rtask({ id: "t3" })],
        snapshot: { t1: snap({ fields: { content: "local" } }), t2: snap({ blockId: "b2" }) },
        projectNames: { p1: "Antigo" },
      }),
    );
    expect(plan.intents).toEqual([]);
    expect(types(plan)).toEqual(["item_update"]);
  });

  test("push: duplicate blocks are not deleted; both: they are", () => {
    const dup = {
      tasks: [task({ blockId: "b2", todoistId: "t1" }), task({ blockId: "b1", todoistId: "t1" })],
      rtasks: [rtask()],
      snapshot: { t1: snap() },
    };
    expect(planSync(input({ ...dup, config: { direction: "push" } })).intents).toEqual([]);
    expect(planSync(input(dup)).intents).toEqual([{ kind: "delete", blockId: "b2" }]);
  });

  test("push: a renamed page pushes project_update and emits no outl intents", () => {
    const plan = planSync(
      input({
        config: { direction: "push" },
        pages: [page({ path: ["casa-nova"] })],
        projects: [rproject({ name: "Casa" })],
        projectNames: { p1: "Casa" },
      }),
    );
    expect(types(plan)).toEqual(["project_update"]);
    expect(plan.commands[0].args).toEqual({ id: "p1", name: "casa-nova" });
    expect(plan.intents).toEqual([]);
    expect(plan.projectNames.p1).toBe("casa-nova");
  });

  test("defers a move into a page created in the same plan", () => {
    const plan = planSync(
      input({
        projects: [rproject(), rproject({ id: "p9", name: "Novo" })],
        tasks: [task({ todoistId: "t1" })],
        rtasks: [rtask({ placement: { projectId: "p9" } })],
        snapshot: { t1: snap() },
      }),
    );
    expect(kinds(plan)).toContain("appendToPage");
    expect(kinds(plan)).not.toContain("move");
    expect(plan.snapshot.t1.placement.projectId).toBe("p1");
  });

  test("pull direction never emits todoist commands", () => {
    const plan = planSync(
      input({
        config: { direction: "pull" },
        pages: [page(), page({ slug: "todoist-novo", path: ["novo"], projectId: null })],
        sections: [section()],
        tasks: [
          task({ todoistId: "t1", fields: { content: "local" } }),
          task({ blockId: "b2", pageSlug: "todoist-novo" }),
          task({ blockId: "b3", todoistId: "t3" }),
        ],
        rtasks: [rtask({ fields: { content: "remoto", state: "DONE" } }), rtask({ id: "t3" })],
        snapshot: { t1: snap(), t3: snap({ blockId: "b3" }) },
        missingBlocks: ["b3"],
        localEdits: { b1: Date.parse("2030-01-01") },
        projectNames: { p1: "Outro" },
      }),
    );
    expect(plan.commands).toEqual([]);
    expect(plan.intents).toContainEqual({ kind: "edit", blockId: "b1", text: "DONE remoto" });
  });

  test("archived project marks the page and skips its tasks", () => {
    const plan = planSync(
      input({
        projects: [rproject({ isArchived: true })],
        tasks: [task({ todoistId: "t1" }), task({ blockId: "b2" })],
        rtasks: [rtask({ fields: { content: "b" } })],
        snapshot: { t1: snap() },
      }),
    );
    expect(plan.intents).toEqual([{ kind: "setPageProp", slug: "todoist-casa", key: "todoist-archived", value: "true" }]);
    expect(plan.commands).toEqual([]);
  });

  test("a block gone from the workspace deletes in todoist", () => {
    const plan = planSync(input({ rtasks: [rtask()], snapshot: { t1: snap({ blockId: "b9" }) }, missingBlocks: ["b9"] }));
    expect(plan.commands).toEqual([
      { type: "item_delete", uuid: stableUuid("run1:item_delete:t1"), args: { id: "t1" } },
    ]);
    expect(plan.snapshot.t1).toBeUndefined();
    expect(plan.counts.deleted).toBe(1);
  });

  test("another live block holding the id keeps the task: no delete", () => {
    const plan = planSync(
      input({ tasks: [task({ blockId: "b1", todoistId: "t1" })], rtasks: [rtask()], snapshot: { t1: snap({ blockId: "b9" }) }, missingBlocks: ["b9"] }),
    );
    expect(plan.commands).toEqual([]);
    expect(plan.snapshot.t1.blockId).toBe("b1");
  });

  test("deletes the block when the task is gone from todoist", () => {
    const plan = planSync(
      input({ tasks: [task({ todoistId: "t1" })], rtasks: [rtask({ isDeleted: true })], snapshot: { t1: snap() } }),
    );
    expect(plan.intents).toEqual([{ kind: "delete", blockId: "b1" }]);
    expect(plan.snapshot.t1).toBeUndefined();
  });

  test("ignores closed remote tasks never seen before", () => {
    const plan = planSync(input({ rtasks: [rtask({ fields: { state: "DONE" } })] }));
    expect(plan.intents).toEqual([]);
    expect(plan.snapshot).toEqual({});
  });

  test("renames a project both ways against the name base", () => {
    const remoteRenamed = planSync(input({ projects: [rproject({ name: "Lar" })], projectNames: { p1: "Casa" } }));
    expect(remoteRenamed.intents).toEqual([{ kind: "setPageProp", slug: "todoist-casa", key: "title", value: "todoist/Lar" }]);
    expect(remoteRenamed.projectNames.p1).toBe("Lar");

    const localRenamed = planSync(input({ pages: [page({ path: ["cozinha"] })], projectNames: { p1: "Casa" } }));
    expect(localRenamed.commands).toEqual([
      { type: "project_update", uuid: stableUuid("run1:project_update:p1"), args: { id: "p1", name: "cozinha" } },
    ]);
    expect(localRenamed.intents).toEqual([]);
    expect(localRenamed.projectNames.p1).toBe("cozinha");

    const both = planSync(input({ pages: [page({ path: ["cozinha"] })], projects: [rproject({ name: "Lar" })], projectNames: { p1: "Casa" } }));
    expect(both.commands).toEqual([]);
    expect(both.intents).toEqual([{ kind: "setPageProp", slug: "todoist-casa", key: "title", value: "todoist/Lar" }]);
    expect(both.conflicts).toEqual([{ todoistId: "p1", field: "projectName", local: "cozinha", remote: "Lar", winner: "todoist" }]);

    const same = planSync(input({ pages: [page({ path: ["casa"] })], projectNames: { p1: "Casa" } }));
    expect(same.intents).toEqual([]);
    expect(same.commands).toEqual([]);
  });
});

describe("a pulled task whose block the user deleted", () => {
  const waiting = { t1: snap({ blockId: "" }) };
  const plan = (o: Parameters<typeof input>[0] = {}) =>
    planSync(input({ rtasks: [rtask()], snapshot: waiting, deletedPulls: ["t1"], ...o }));

  test("is deleted in Todoist and not pulled again", () => {
    const p = plan();
    expect(p.commands.map((c) => [c.type, c.args])).toEqual([["item_delete", { id: "t1" }]]);
    expect(p.intents.filter((i) => i.kind === "appendToPage")).toEqual([]);
    expect(p.snapshot).toEqual({});
    expect(p.counts.deleted).toBe(1);
    expect(p.pulled).toEqual([]);
  });

  test("pull-only cannot delete in Todoist, so the task comes back", () => {
    const p = plan({ config: { direction: "pull" } });
    expect(p.commands).toEqual([]);
    expect(p.pulled).toEqual(["t1"]);
  });

  test("the deleteLimit caps it, and the task is neither deleted nor pulled", () => {
    const p = plan({
      rtasks: [rtask(), rtask({ id: "t2" })],
      snapshot: { ...waiting, t2: snap({ blockId: "" }) },
      deletedPulls: ["t1", "t2"],
      config: { deleteLimit: 1 },
    });
    expect(p.commands).toEqual([]);
    expect(p.skippedDeletes.todoist).toBe(2);
    expect(p.pulled).toEqual([]);
  });

  test("without proof it is pulled again, as before", () => {
    const p = plan({ deletedPulls: [] });
    expect(p.commands).toEqual([]);
    expect(p.pulled).toEqual(["t1"]);
  });

  test("a task already gone from Todoist just drops its entry", () => {
    const p = plan({ rtasks: [rtask({ isDeleted: true })] });
    expect(p.commands).toEqual([]);
    expect(p.snapshot).toEqual({});
  });
});

describe("a mirrored delete never takes a live child block with it", () => {
  const dying = () =>
    input({
      tasks: [task({ blockId: "b1", todoistId: "t1" }), task({ blockId: "b2", parentBlockId: "b1", depth: 1, fields: { content: "novo" } })],
      rtasks: [rtask({ isDeleted: true })],
      snapshot: { t1: snap() },
    });

  test("a new child is moved out first, next to where its parent was", () => {
    const plan = planSync(dying());
    expect(plan.intents.filter((i) => i.kind === "move" || i.kind === "delete")).toEqual([
      { kind: "move", blockId: "b2", target: { toPage: "todoist-casa" } },
      { kind: "delete", blockId: "b1" },
    ]);
  });

  test("it lands under the nearest ancestor that stays", () => {
    const plan = planSync(
      input({
        tasks: [
          task({ blockId: "b0", todoistId: "t0" }),
          task({ blockId: "b1", todoistId: "t1", parentBlockId: "b0", depth: 1 }),
          task({ blockId: "b2", parentBlockId: "b1", depth: 2, fields: { content: "novo" } }),
        ],
        rtasks: [rtask({ id: "t0" }), rtask({ isDeleted: true, placement: { parentId: "t0" } })],
        snapshot: { t0: snap({ blockId: "b0" }), t1: snap({ placement: { projectId: "p1", sectionId: null, parentId: "t0" } }) },
      }),
    );
    expect(plan.intents.filter((i) => i.kind === "move")).toEqual([{ kind: "move", blockId: "b2", target: { toParent: "b0" } }]);
  });

  test("a child that is deleted too is left to the delete", () => {
    const plan = planSync(
      input({
        tasks: [task({ blockId: "b1", todoistId: "t1" }), task({ blockId: "b2", todoistId: "t2", parentBlockId: "b1", depth: 1 })],
        rtasks: [rtask({ isDeleted: true }), rtask({ id: "t2", isDeleted: true })],
        snapshot: { t1: snap(), t2: snap({ blockId: "b2" }) },
      }),
    );
    expect(plan.intents.filter((i) => i.kind === "move")).toEqual([]);
    expect(plan.intents.filter((i) => i.kind === "delete")).toHaveLength(2);
  });

  test("nothing is deleted, so nothing is moved, past the delete limit", () => {
    const plan = planSync({ ...dying(), config: { ...dying().config, deleteLimit: 0 } });
    expect(plan.intents.filter((i) => i.kind === "move" || i.kind === "delete")).toEqual([]);
  });
});

describe("placements that would close a cycle", () => {
  const root = { projectId: "p1", sectionId: null, parentId: null };
  const under = (parentId: string) => ({ projectId: "p1", sectionId: null, parentId });
  const A = { blockId: "bA", todoistId: "A" };
  const B = { blockId: "bB", todoistId: "B" };
  const moves = (p: ReturnType<typeof planSync>) => p.commands.filter((c) => c.type === "item_move").map((c) => [c.args.id, c.args.parent_id ?? c.args.project_id]);
  const blockMoves = (p: ReturnType<typeof planSync>) => p.intents.flatMap((i) => (i.kind === "move" ? [[i.blockId, i.target]] : []));

  test("outl nests A under B while Todoist nested B under A: Todoist's placement wins", () => {
    const plan = planSync(
      input({
        tasks: [task({ ...A, parentBlockId: "bB", depth: 1 }), task(B)],
        rtasks: [rtask({ id: "A" }), rtask({ id: "B", placement: { parentId: "A" } })],
        snapshot: { A: snap({ blockId: "bA" }), B: snap({ blockId: "bB" }) },
      }),
    );
    expect(moves(plan)).toEqual([]);
    // A leaves B first, then B goes under A: the host never sees a cycle
    expect(blockMoves(plan)).toEqual([["bA", { toPage: "todoist-casa" }], ["bB", { toParent: "bA" }]]);
    expect(plan.snapshot.A.placement).toEqual(root);
    expect(plan.snapshot.B.placement).toEqual(under("A"));
  });

  test("two pushes and a pulled move that close a cycle together: one push gives way", () => {
    const C = { blockId: "bC", todoistId: "C" };
    const plan = planSync(
      input({
        tasks: [task({ ...A, parentBlockId: "bB", depth: 2 }), task({ ...B, parentBlockId: "bC", depth: 1 }), task(C)],
        rtasks: [rtask({ id: "A" }), rtask({ id: "B" }), rtask({ id: "C", placement: { parentId: "A" } })],
        snapshot: { A: snap({ blockId: "bA" }), B: snap({ blockId: "bB" }), C: snap({ blockId: "bC" }) },
      }),
    );
    expect(moves(plan)).toEqual([["A", "B"]]);
    expect(blockMoves(plan)).toEqual([["bB", { toPage: "todoist-casa" }], ["bC", { toParent: "bA" }]]);
  });

  test("a swap is sent shallow first", () => {
    const plan = planSync(
      input({
        tasks: [task({ ...A, parentBlockId: "bB", depth: 1 }), task(B)],
        rtasks: [rtask({ id: "A" }), rtask({ id: "B", placement: { parentId: "A" } })],
        snapshot: { A: snap({ blockId: "bA" }), B: snap({ blockId: "bB", placement: under("A") }) },
      }),
    );
    expect(moves(plan)).toEqual([["B", "p1"], ["A", "B"]]);
    expect(blockMoves(plan)).toEqual([]);
  });

  test("a swap pulled into the blocks is applied shallow first", () => {
    const plan = planSync(
      input({
        tasks: [task(A), task({ ...B, parentBlockId: "bA", depth: 1 })],
        rtasks: [rtask({ id: "A", placement: { parentId: "B" } }), rtask({ id: "B" })],
        snapshot: { A: snap({ blockId: "bA" }), B: snap({ blockId: "bB", placement: under("A") }) },
      }),
    );
    expect(blockMoves(plan)).toEqual([["bB", { toPage: "todoist-casa" }], ["bA", { toParent: "bB" }]]);
    expect(moves(plan)).toEqual([]);
  });
});


describe("close uuid", () => {
  const closeOf = (o: { runId: string; date: string; recurring: boolean }) => {
    const f = { content: "regar", scheduled: o.date };
    const plan = planSync({
      ...input({
        tasks: [task({ todoistId: "t1", fields: { ...f, state: "DONE" } })],
        rtasks: [rtask({ isRecurring: o.recurring, fields: f })],
        snapshot: { t1: snap({ fields: f }) },
      }),
      runId: o.runId,
    });
    return plan.commands.find((c) => c.type === "item_close")!.uuid;
  };

  test("a recurring close has the same uuid in two runs, another date another uuid", () => {
    const a = closeOf({ runId: "run1", date: "2026-12-21", recurring: true });
    expect(closeOf({ runId: "run2", date: "2026-12-21", recurring: true })).toBe(a);
    expect(a).toBe(closeUuid("t1", "2026-12-21"));
    expect(closeOf({ runId: "run1", date: "2026-12-22", recurring: true })).not.toBe(a);
  });

  test("a plain task keeps a per-run close uuid", () => {
    expect(closeOf({ runId: "run1", date: "2026-12-21", recurring: false })).not.toBe(closeOf({ runId: "run2", date: "2026-12-21", recurring: false }));
  });
});

describe("repeat and scheduled changed in the same cycle (dateOwed)", () => {
  const sent = (plan: ReturnType<typeof planSync>) => plan.commands.filter((c) => c.type === "item_update");
  const rec = (o: { scheduled: string; recurring?: boolean; repeat?: string | null }) =>
    rtask({ isRecurring: o.recurring ?? true, fields: { content: "regar", repeat: o.repeat === undefined ? "every 2 days" : o.repeat, scheduled: o.scheduled } });

  test("text and date changed together: text alone, the date is owed", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", repeat: "every 2 days", scheduled: "2026-12-30" } })],
        rtasks: [rec({ scheduled: "2026-12-21", repeat: "every day" })],
        snapshot: { t1: snap({ fields: { content: "regar", repeat: "every day", scheduled: "2026-12-21" } }) },
      }),
    );
    expect(sent(plan)).toHaveLength(1);
    expect(sent(plan)[0].args).toEqual({ id: "t1", due: { string: "every 2 days" } });
    expect(plan.snapshot.t1.dateOwed).toBe(true);
    expect(plan.snapshot.t1.fields.scheduled).toBe("2026-12-21");
    expect(plan.snapshot.t1.fields.repeat).toBe("every 2 days");
    expect(plan.intents.some((i) => i.kind === "setProp" && i.key === "scheduled")).toBe(false);
    const entry = plan.outbox.find((e) => e.kind === "push");
    expect(entry?.fields).toEqual({ repeat: "every 2 days" });
    expect(entry?.dateLater).toBe(true);
  });

  const owedRun = (o: { remoteDate: string; recurring?: boolean }) =>
    planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", repeat: "every 2 days", scheduled: "2026-12-30" } })],
        rtasks: [rec({ scheduled: o.remoteDate, recurring: o.recurring })],
        snapshot: { t1: snap({ dateOwed: true, fields: { content: "regar", repeat: "every 2 days", scheduled: "2026-12-21" } }) },
      }),
    );

  test("the run after sends the owed date", () => {
    const plan = owedRun({ remoteDate: "2026-12-23" });
    expect(sent(plan)).toHaveLength(1);
    expect(sent(plan)[0].args.due).toEqual({ string: "every 2 days", date: "2026-12-30", is_recurring: true });
    expect(plan.intents).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.snapshot.t1.dateOwed).toBeUndefined();
  });

  test("Todoist honored the date: nothing to send, the marker drops", () => {
    const plan = owedRun({ remoteDate: "2026-12-30" });
    expect(plan.commands).toEqual([]);
    expect(plan.intents).toEqual([]);
    expect(plan.snapshot.t1.dateOwed).toBeUndefined();
  });

  test("a marker on a task that is not recurring is ignored", () => {
    const plan = owedRun({ remoteDate: "2026-12-23", recurring: false });
    expect(plan.snapshot.t1.dateOwed).toBeUndefined();
  });

  test("a one-off task with a date that gains a repeat", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", repeat: "every day", scheduled: "2026-12-21" } })],
        rtasks: [rec({ scheduled: "2026-12-21", recurring: false, repeat: null })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-12-21" } }) },
      }),
    );
    expect(sent(plan)[0].args.due).toEqual({ string: "every day" });
    expect(plan.snapshot.t1.dateOwed).toBe(true);
  });
});
