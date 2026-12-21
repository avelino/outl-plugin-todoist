import { describe, expect, test } from "bun:test";
import { stableUuid } from "../src/hash";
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

  test("close on recurring resets block to TODO", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(types(plan)).toEqual(["item_close"]);
    expect(plan.intents).toEqual([{ kind: "edit", blockId: "b1", text: "TODO regar" }]);
    expect(plan.snapshot.t1.fields.state).toBe("TODO");
    expect(plan.counts.closed).toBe(1);
  });

  test("push direction does not reset a recurring block nor delete duplicates", () => {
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
    expect(plan.intents).toEqual([]);
    expect(plan.snapshot.t1.fields.state).toBe("DONE");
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

  test("push: a recurring close still updates the snapshot but emits no reset edit", () => {
    const plan = planSync(
      input({
        config: { direction: "push" },
        tasks: [task({ todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(types(plan)).toEqual(["item_close"]);
    expect(plan.intents).toEqual([]);
    expect(plan.snapshot.t1.fields.state).toBe("DONE");
  });

  test("both: a recurring close resets the block to TODO", () => {
    const plan = planSync(
      input({
        tasks: [task({ todoistId: "t1", fields: { content: "regar", state: "DONE", scheduled: "2026-01-02" } })],
        rtasks: [rtask({ isRecurring: true, fields: { content: "regar", scheduled: "2026-01-02" } })],
        snapshot: { t1: snap({ fields: { content: "regar", scheduled: "2026-01-02" } }) },
      }),
    );
    expect(types(plan)).toEqual(["item_close"]);
    expect(plan.intents).toContainEqual({ kind: "edit", blockId: "b1", text: "TODO regar" });
    expect(plan.snapshot.t1.fields.state).toBe("TODO");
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
        offScopeBlocks: ["b3"],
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

  test("moved off namespace deletes in todoist", () => {
    const plan = planSync(input({ rtasks: [rtask()], snapshot: { t1: snap({ blockId: "b9" }) }, offScopeBlocks: ["b9"] }));
    expect(plan.commands).toEqual([
      { type: "item_delete", uuid: stableUuid("run1:item_delete:t1"), args: { id: "t1" } },
    ]);
    expect(plan.snapshot.t1).toBeUndefined();
    expect(plan.counts.deleted).toBe(1);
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
