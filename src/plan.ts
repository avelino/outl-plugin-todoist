import type { MoveTarget, TreeNode } from "@outl/plugin-sdk";
import { stableUuid } from "./hash";
import { mergeTask, type MergeResult } from "./merge";
import type {
  Config,
  LocalPage,
  LocalState,
  LocalTask,
  Placement,
  RemoteProject,
  RemoteState,
  RemoteTask,
  Snapshot,
  SyncPlan,
  TaskFields,
  TodoistCommand,
} from "./model";
import { blockText, fieldProps } from "./outl/fields";
import { contentArgs } from "./todoist/fields";

export interface PlanInput {
  local: LocalState;
  remote: RemoteState;
  snapshot: Snapshot;
  config: Config;
  localEdits: Record<string, number>; // blockId -> ms
  projectNames: Record<string, string>; // project id -> name at last sync
  missingBlocks: Set<string>; // snapshot blockIds that ctx.blocks.get() returned null for
  offScopeBlocks: Set<string>; // snapshot blockIds that live on a page outside the namespace
  runId: string; // makes non-add uuids unique per run
}

// ---------------------------------------------------------------- pure helpers

export function projectTitle(namespace: string, path: string[]): string {
  return [namespace, ...path].join("/");
}

/** Project names from the root down; the inbox is always ["inbox"]. */
export function projectPath(projectId: string, projects: Record<string, RemoteProject>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur: RemoteProject | undefined = projects[projectId];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur.isInbox ? "inbox" : cur.name);
    cur = cur.parentId ? projects[cur.parentId] : undefined;
  }
  return out;
}

export function slugOf(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const ci = (s: string): string => s.trim().toLowerCase();
const eq = (a: string, b: string): boolean => ci(a) === ci(b);
const samePath = (a: string[], b: string[]): boolean => a.length === b.length && a.every((s, i) => eq(s, b[i]));
const tempItem = (blockId: string): string => stableUuid("item:" + blockId);

// ---------------------------------------------------------------- planner state

interface Ctx {
  input: PlanInput;
  plan: SyncPlan;
  creates: TodoistCommand[]; // project_add, section_add, item_add: must reach Todoist first
  rest: TodoistCommand[];
  canPush: boolean;
  canPull: boolean;
  tasks: LocalTask[]; // after dedup
  byBlock: Map<string, LocalTask>;
  idOfBlock: Map<string, string>; // block -> todoist task id (own or adopted)
  links: Map<string, LocalTask>; // todoist task id -> block
  pageProject: Map<string, string>; // synced page slug -> project id (or temp id)
  projectSlug: Map<string, string>; // remote project id -> synced page slug
  newPages: Map<string, string>; // slug -> project id, pages created from a remote project
  sectionRef: Map<string, string>; // section blockId -> section id (or temp id)
  sectionBlock: Map<string, string>; // remote section id -> blockId
  newSections: Map<string, { slug: string; node: TreeNode }>;
}

function newCtx(input: PlanInput): Ctx {
  const d = input.config.direction;
  return {
    input,
    plan: {
      commands: [],
      intents: [],
      snapshot: { ...input.snapshot },
      commandOwners: {},
      conflicts: [],
      skippedDeletes: { outl: 0, todoist: 0 },
      counts: { created: 0, updated: 0, deleted: 0, closed: 0 },
      projectNames: { ...input.projectNames },
    },
    creates: [],
    rest: [],
    canPush: d !== "pull",
    canPull: d !== "push",
    tasks: [],
    byBlock: new Map(),
    idOfBlock: new Map(),
    links: new Map(),
    pageProject: new Map(),
    projectSlug: new Map(),
    newPages: new Map(),
    sectionRef: new Map(),
    sectionBlock: new Map(),
    newSections: new Map(),
  };
}

/** A command that is not an add: uuid is stable inside one run, unique across runs. */
function emit(c: Ctx, type: string, owner: string, args: Record<string, unknown>): void {
  const uuid = stableUuid(`${c.input.runId}:${type}:${owner}`);
  c.rest.push({ type, uuid, args });
  c.plan.commandOwners[uuid] = owner;
}

function localPlacement(c: Ctx, t: LocalTask): Placement {
  const parent = t.parentBlockId;
  return {
    projectId: c.pageProject.get(t.pageSlug) ?? "",
    sectionId: t.sectionBlockId ? (c.sectionRef.get(t.sectionBlockId) ?? null) : null,
    parentId: parent ? (c.idOfBlock.get(parent) ?? (c.byBlock.has(parent) ? tempItem(parent) : null)) : null,
  };
}

// ---------------------------------------------------------------- 1. dedup

function dedup(c: Ctx): void {
  const groups = new Map<string, LocalTask[]>();
  for (const t of c.input.local.tasks) {
    if (t.todoistId) groups.set(t.todoistId, [...(groups.get(t.todoistId) ?? []), t]);
  }
  const dropped = new Set<string>();
  for (const g of groups.values()) {
    const sorted = [...g].sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
    for (const t of sorted.slice(1)) {
      dropped.add(t.blockId);
      if (c.canPull) c.plan.intents.push({ kind: "delete", blockId: t.blockId });
    }
  }
  c.tasks = c.input.local.tasks.filter((t) => !dropped.has(t.blockId));
  for (const t of c.tasks) {
    c.byBlock.set(t.blockId, t);
    if (t.todoistId) {
      c.idOfBlock.set(t.blockId, t.todoistId);
      c.links.set(t.todoistId, t);
    }
  }
}

// ---------------------------------------------------------------- 2. projects <-> pages

function inScope(config: Config, name: string): boolean {
  return config.projects.length === 0 || config.projects.includes(ci(name));
}

function syncPage(c: Ctx, slug: string, projectId: string): void {
  c.pageProject.set(slug, projectId);
  c.projectSlug.set(projectId, slug);
}

function renameProject(c: Ctx, p: RemoteProject, page: LocalPage, path: string[]): void {
  const names = c.plan.projectNames;
  const remoteName = path[path.length - 1];
  if (p.isInbox) {
    names[p.id] = remoteName;
    return;
  }
  const localName = page.path[page.path.length - 1] ?? remoteName;
  if (eq(localName, remoteName)) {
    names[p.id] = remoteName;
    return;
  }
  const base = c.input.projectNames[p.id];
  const localChanged = base !== undefined && !eq(localName, base);
  const remoteChanged = base !== undefined && !eq(remoteName, base);
  const pushName = (): void => {
    if (!c.canPush) return;
    emit(c, "project_update", p.id, { id: p.id, name: localName });
    names[p.id] = localName;
  };
  const pullName = (): void => {
    if (!c.canPull) return;
    c.plan.intents.push({
      kind: "setPageProp",
      slug: page.slug,
      key: "title",
      value: projectTitle(c.input.config.namespace, path),
    });
    names[p.id] = remoteName;
  };
  if (localChanged && !remoteChanged) return pushName();
  if (remoteChanged && !localChanged) return pullName();
  // Both changed, or no base to tell: Todoist wins, except push-only where outl is the source.
  if (c.input.config.direction === "push") return pushName();
  if (c.input.config.direction === "both") {
    c.plan.conflicts.push({ todoistId: p.id, field: "projectName", local: localName, remote: remoteName, winner: "todoist" });
  }
  pullName();
}

function projectsToPages(c: Ctx): void {
  const { local, remote, config } = c.input;
  const byProject = new Map<string, LocalPage>();
  for (const pg of local.pages) if (pg.projectId && !byProject.has(pg.projectId)) byProject.set(pg.projectId, pg);
  const adopted = new Set<string>();

  for (const p of Object.values(remote.projects)) {
    const linkedPage = byProject.get(p.id);
    if (p.isDeleted || p.isArchived) {
      if (linkedPage && !linkedPage.archived && c.canPull) {
        c.plan.intents.push({ kind: "setPageProp", slug: linkedPage.slug, key: "todoist-archived", value: "true" });
      }
      continue;
    }
    const path = projectPath(p.id, remote.projects);
    if (!inScope(config, p.isInbox ? "inbox" : p.name)) continue;
    if (linkedPage) {
      if (linkedPage.archived) continue;
      syncPage(c, linkedPage.slug, p.id);
      renameProject(c, p, linkedPage, path);
      continue;
    }
    // Linking is identity bookkeeping, not content: it runs in every direction to avoid duplicates.
    const match = local.pages.find((pg) => !pg.projectId && !pg.archived && !adopted.has(pg.slug) && samePath(pg.path, path));
    if (match) {
      adopted.add(match.slug);
      c.plan.intents.push({ kind: "setPageProp", slug: match.slug, key: "todoist-project-id", value: p.id });
      syncPage(c, match.slug, p.id);
      c.plan.projectNames[p.id] = path[path.length - 1];
    } else if (c.canPull) {
      const slug = slugOf(projectTitle(config.namespace, path));
      syncPage(c, slug, p.id);
      c.newPages.set(slug, p.id);
      c.plan.projectNames[p.id] = path[path.length - 1];
    }
  }
  addProjects(c, adopted);
}

function addProjects(c: Ctx, adopted: Set<string>): void {
  if (!c.canPush) return;
  const { local, config } = c.input;
  const fresh = local.pages
    .filter((pg) => !pg.projectId && !pg.archived && !adopted.has(pg.slug) && pg.path.length > 0)
    .filter((pg) => inScope(config, pg.path[pg.path.length - 1]))
    .sort((a, b) => a.path.length - b.path.length);
  for (const pg of fresh) {
    const temp = stableUuid("project:" + pg.slug);
    const name = pg.path[pg.path.length - 1];
    const args: Record<string, unknown> = { name };
    const parent = local.pages.find((o) => o.path.length === pg.path.length - 1 && o.path.length > 0 && samePath(o.path, pg.path.slice(0, -1)));
    const parentRef = parent ? (c.pageProject.get(parent.slug) ?? parent.projectId) : null;
    if (parentRef) args.parent_id = parentRef;
    c.creates.push({ type: "project_add", uuid: stableUuid("project-add:" + pg.slug), temp_id: temp, args });
    c.plan.intents.push({ kind: "setPagePropFromTemp", slug: pg.slug, key: "todoist-project-id", tempId: temp });
    c.pageProject.set(pg.slug, temp);
  }
}

// ---------------------------------------------------------------- 3. sections

function sections(c: Ctx): void {
  const { local, remote } = c.input;
  for (const [slug, ref] of c.pageProject) {
    const blocks = local.sections.filter((s) => s.pageSlug === slug);
    const claimed = new Set<string>();
    for (const b of blocks) {
      if (!b.sectionId) continue;
      c.sectionRef.set(b.blockId, b.sectionId);
      c.sectionBlock.set(b.sectionId, b.blockId);
      claimed.add(b.sectionId);
    }
    for (const s of Object.values(remote.sections)) {
      if (s.projectId !== ref || s.isDeleted || claimed.has(s.id)) continue;
      const b = blocks.find((x) => !x.sectionId && !c.sectionRef.has(x.blockId) && eq(x.name, s.name));
      if (b) {
        c.sectionRef.set(b.blockId, s.id);
        c.sectionBlock.set(s.id, b.blockId);
        c.plan.intents.push({ kind: "setProp", blockId: b.blockId, key: "todoist-section-id", value: s.id });
      } else if (c.canPull) {
        c.newSections.set(s.id, { slug, node: { text: s.name, props: { "todoist-section-id": s.id }, children: [] } });
      }
    }
    if (!c.canPush) continue;
    for (const b of blocks) {
      if (c.sectionRef.has(b.blockId)) continue;
      const temp = stableUuid("section:" + b.blockId);
      c.creates.push({
        type: "section_add",
        uuid: stableUuid("section-add:" + b.blockId),
        temp_id: temp,
        args: { name: b.name.trim(), project_id: ref },
      });
      c.plan.intents.push({ kind: "setPropFromTemp", blockId: b.blockId, key: "todoist-section-id", tempId: temp });
      c.sectionRef.set(b.blockId, temp);
    }
  }
}

// ---------------------------------------------------------------- 4. linked tasks

/** Remote open tasks with no block yet and not known to the snapshot as living elsewhere. */
function unlinkedRemote(c: Ctx): RemoteTask[] {
  return Object.values(c.input.remote.tasks).filter((r) => {
    if (r.isDeleted || r.fields.state === "DONE" || c.links.has(r.id)) return false;
    const snap = c.input.snapshot[r.id];
    return !(snap && snap.blockId !== "") && c.projectSlug.has(r.placement.projectId);
  });
}

/** Unlinked block with the same content in the same page, one to one, in local order. */
function adoptTasks(c: Ctx): void {
  for (const r of unlinkedRemote(c)) {
    const slug = c.projectSlug.get(r.placement.projectId);
    const t = c.tasks.find((x) => x.pageSlug === slug && !x.todoistId && !c.idOfBlock.has(x.blockId) && eq(x.fields.content, r.fields.content));
    if (!t) continue;
    c.idOfBlock.set(t.blockId, r.id);
    c.links.set(r.id, t);
    c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: r.id });
  }
}

function pushTask(c: Ctx, id: string, m: MergeResult, r: RemoteTask): boolean {
  const f = m.merged.fields;
  const stateMoved = m.pushFields.includes("state");
  const reopening = stateMoved && f.state !== "DONE" && r.fields.state === "DONE";
  const closing = stateMoved && f.state === "DONE";
  const args = contentArgs(f, c.input.config.doingLabel, r.fields);
  if (reopening) emit(c, "item_uncomplete", id, { id });
  if (Object.keys(args).length > 0) emit(c, "item_update", id, { id, ...args });
  if (closing) {
    emit(c, "item_close", id, { id });
    c.plan.counts.closed++;
  }
  if (m.pushPlacement) {
    const p = m.merged.placement;
    emit(c, "item_move", id, { id, ...(p.parentId ? { parent_id: p.parentId } : p.sectionId ? { section_id: p.sectionId } : { project_id: p.projectId }) });
  }
  return closing && r.isRecurring;
}

function moveTarget(c: Ctx, p: Placement): MoveTarget | null {
  if (p.parentId) {
    const parent = c.links.get(p.parentId);
    return parent ? { toParent: parent.blockId } : null;
  }
  if (p.sectionId) {
    const block = c.sectionBlock.get(p.sectionId);
    return block ? { toParent: block } : null;
  }
  const slug = c.projectSlug.get(p.projectId);
  // A page created in this plan does not exist yet when moves run: wait for the next run.
  return slug && !c.newPages.has(slug) ? { toPage: slug } : null;
}

/** Returns false when a placement move had to wait for a block that does not exist yet. */
function pullTask(c: Ctx, t: LocalTask, m: MergeResult, resetToTodo: boolean): boolean {
  const f = m.merged.fields;
  const dirty = m.pullFields.some((k) => k === "content" || k === "state");
  if (dirty || resetToTodo) {
    c.plan.intents.push({ kind: "edit", blockId: t.blockId, text: blockText(resetToTodo ? "TODO" : f.state, f.content) });
  }
  const props = fieldProps(f);
  for (const k of m.pullFields) {
    if (k === "content" || k === "state") continue;
    c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: k, value: props[k] ?? null });
  }
  if (!m.pullPlacement) return true;
  const target = moveTarget(c, m.merged.placement);
  if (!target) return false;
  c.plan.intents.push({ kind: "move", blockId: t.blockId, target });
  return true;
}

function linkedTasks(c: Ctx): void {
  const { remote, snapshot, localEdits, config } = c.input;
  for (const [id, t] of c.links) {
    const r = remote.tasks[id];
    if (!r || r.isDeleted || !c.pageProject.has(t.pageSlug)) continue;
    const base = snapshot[id] ?? null;
    const local = { fields: t.fields, placement: localPlacement(c, t) };
    const m = mergeTask({
      todoistId: id,
      base: base && { fields: base.fields, placement: base.placement },
      local,
      remote: { fields: r.fields, placement: r.placement, updatedAt: r.updatedAt },
      localEditedAt: localEdits[t.blockId] ?? null,
      direction: config.direction,
    });
    c.plan.conflicts.push(...m.conflicts);
    const before = c.rest.length + c.plan.intents.length;
    const recurringClosed = pushTask(c, id, m, r);
    const reset = recurringClosed && c.canPull;
    const placed = pullTask(c, t, m, reset);
    if (c.rest.length + c.plan.intents.length > before) c.plan.counts.updated++;
    const fields: TaskFields = reset ? { ...m.merged.fields, state: "TODO" } : m.merged.fields;
    c.plan.snapshot[id] = {
      blockId: t.blockId,
      fields,
      placement: placed ? m.merged.placement : (base?.placement ?? local.placement),
      updatedAt: r.updatedAt,
    };
  }
}

// ---------------------------------------------------------------- 5. remote-only tasks

function remoteNode(r: RemoteTask): TreeNode {
  const props: Record<string, string> = { "todoist-id": r.id };
  for (const [k, v] of Object.entries(fieldProps(r.fields))) if (v !== null) props[k] = v;
  return { text: blockText(r.fields.state, r.fields.content), props, children: [] };
}

function remoteOnlyTasks(c: Ctx): void {
  const pageTrees = new Map<string, TreeNode[]>();
  const blockTrees = new Map<string, TreeNode[]>();
  const add = (m: Map<string, TreeNode[]>, key: string, node: TreeNode): void => {
    m.set(key, [...(m.get(key) ?? []), node]);
  };
  for (const slug of c.newPages.keys()) pageTrees.set(slug, []);

  if (c.canPull) {
    const fresh = unlinkedRemote(c).filter((r) => !c.links.has(r.id));
    const nodes = new Map(fresh.map((r) => [r.id, remoteNode(r)]));
    for (const r of fresh) {
      const node = nodes.get(r.id) as TreeNode;
      const { parentId, sectionId, projectId } = r.placement;
      const parentNode = parentId ? nodes.get(parentId) : undefined;
      const parentBlock = parentId ? c.links.get(parentId) : undefined;
      const newSection = sectionId ? c.newSections.get(sectionId) : undefined;
      const sectionBlock = sectionId ? c.sectionBlock.get(sectionId) : undefined;
      if (parentNode) parentNode.children?.push(node);
      else if (parentBlock) add(blockTrees, parentBlock.blockId, node);
      else if (newSection) newSection.node.children?.push(node);
      else if (sectionBlock) add(blockTrees, sectionBlock, node);
      else add(pageTrees, c.projectSlug.get(projectId) as string, node);
      c.plan.snapshot[r.id] = { blockId: "", fields: r.fields, placement: r.placement, updatedAt: r.updatedAt };
      c.plan.counts.created++;
    }
    for (const s of c.newSections.values()) add(pageTrees, s.slug, s.node);
  }
  for (const [slug, tree] of pageTrees) {
    c.plan.intents.push({ kind: "appendToPage", slug, tree });
    const projectId = c.newPages.get(slug);
    if (projectId === undefined) continue;
    const path = projectPath(projectId, c.input.remote.projects);
    c.plan.intents.push({ kind: "setPageProp", slug, key: "title", value: projectTitle(c.input.config.namespace, path) });
    c.plan.intents.push({ kind: "setPageProp", slug, key: "todoist-project-id", value: projectId });
  }
  for (const [blockId, tree] of blockTrees) c.plan.intents.push({ kind: "appendToBlock", blockId, tree });
}

// ---------------------------------------------------------------- 6. local-only tasks

function localOnlyTasks(c: Ctx): void {
  if (!c.canPush) return;
  const doing = c.input.config.doingLabel;
  const fresh = c.tasks
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !t.todoistId && !c.idOfBlock.has(t.blockId) && c.pageProject.has(t.pageSlug))
    .sort((a, b) => a.t.depth - b.t.depth || a.i - b.i);
  for (const { t } of fresh) {
    const temp = tempItem(t.blockId);
    const pl = localPlacement(c, t);
    const args: Record<string, unknown> = { ...contentArgs(t.fields, doing, null), project_id: pl.projectId };
    if (pl.parentId) args.parent_id = pl.parentId;
    else if (pl.sectionId) args.section_id = pl.sectionId;
    const uuid = stableUuid("item-add:" + t.blockId);
    c.creates.push({ type: "item_add", uuid, temp_id: temp, args });
    c.plan.commandOwners[uuid] = temp;
    c.plan.intents.push({ kind: "setPropFromTemp", blockId: t.blockId, key: "todoist-id", tempId: temp });
    if (t.fields.state === "DONE") {
      emit(c, "item_close", temp, { id: temp });
      c.plan.counts.closed++;
    }
    c.plan.snapshot[temp] = { blockId: t.blockId, fields: t.fields, placement: pl, updatedAt: "" };
    c.plan.counts.created++;
  }
}

// ---------------------------------------------------------------- 7. deletes

function deletes(c: Ctx): void {
  const { snapshot, remote, missingBlocks, offScopeBlocks, config } = c.input;
  const outl: { id: string; blockId: string | null }[] = [];
  const todoist: string[] = [];
  for (const [id, entry] of Object.entries(snapshot)) {
    const r = remote.tasks[id];
    if (!r) continue;
    if (r.isDeleted) {
      if (c.canPull) outl.push({ id, blockId: c.links.get(id)?.blockId ?? null });
    } else if (c.canPush && entry.blockId !== "" && (missingBlocks.has(entry.blockId) || offScopeBlocks.has(entry.blockId))) {
      todoist.push(id);
    }
  }
  const real = outl.filter((o) => o.blockId !== null);
  for (const o of outl.filter((x) => x.blockId === null)) delete c.plan.snapshot[o.id]; // block already gone
  if (real.length > config.deleteLimit) {
    c.plan.skippedDeletes.outl = real.length;
  } else {
    for (const o of real) {
      c.plan.intents.push({ kind: "delete", blockId: o.blockId as string });
      delete c.plan.snapshot[o.id];
      c.plan.counts.deleted++;
    }
  }
  if (todoist.length > config.deleteLimit) {
    c.plan.skippedDeletes.todoist = todoist.length;
    return;
  }
  for (const id of todoist) {
    emit(c, "item_delete", id, { id });
    delete c.plan.snapshot[id];
    c.plan.counts.deleted++;
  }
}

// ---------------------------------------------------------------- entry

export function planSync(input: PlanInput): SyncPlan {
  const c = newCtx(input);
  dedup(c);
  projectsToPages(c);
  sections(c);
  adoptTasks(c);
  linkedTasks(c);
  remoteOnlyTasks(c);
  localOnlyTasks(c);
  deletes(c);
  c.plan.commands = [...c.creates, ...c.rest];
  return c.plan;
}
