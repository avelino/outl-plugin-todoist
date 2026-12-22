import type { MoveTarget, TreeNode } from "@outl/plugin-sdk";
import { closeUuid, stableUuid } from "./hash";
import { mergeTask, norm, type MergeResult } from "./merge";
import type {
  Config,
  LocalPage,
  LocalState,
  LocalTask,
  OutboxEntry,
  PendingLink,
  PendingPull,
  Placement,
  RemoteProject,
  RemoteState,
  RemoteTask,
  Snapshot,
  SnapshotEntry,
  SyncPlan,
  TaskFields,
  TodoistCommand,
} from "./model";
import { blockText, fieldProps } from "./outl/fields";
import { TEMP_REF } from "./outbox";
import { contentArgs, dateOwed, firstDueArg } from "./todoist/fields";

export interface PlanInput {
  local: LocalState;
  remote: RemoteState;
  snapshot: Snapshot;
  config: Config;
  localEdits: Record<string, number>; // blockId -> ms
  projectNames: Record<string, string>; // project id -> name at last sync
  missingBlocks: Set<string>; // snapshot blockIds that ctx.blocks.get() returned null for
  runId: string; // makes non-add uuids unique per run
  relinks: PendingLink[]; // section and project links the host skipped last run
  deletedPulls: Set<string>; // pulled tasks (snapshot entry without a block) whose block the user deleted
  retryDeletes: boolean; // the host cannot say which writes it skipped: a block holding a dead task id is deleted again
  heldAdds: Set<string>; // blocks whose add landed in Todoist but whose task is not listed: do not add them again
  recurringKept: string[]; // tasks an earlier run left in Todoist because their block was gone
}

/** The block id of a pulled entry whose block the user deleted and whose task stays: the block is gone, the entry is settled. */
const TRASHED_PREFIX = "trashed:";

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
  adopted: Set<string>; // todoist task ids linked by a todoist-id write in this plan
  links: Map<string, LocalTask>; // todoist task id -> block
  pageProject: Map<string, string>; // synced page slug -> project id (or temp id)
  projectSlug: Map<string, string>; // remote project id -> synced page slug
  newPages: Map<string, string>; // slug -> project id, pages created from a remote project
  sectionRef: Map<string, string>; // section blockId -> section id (or temp id)
  sectionBlock: Map<string, string>; // remote section id -> blockId
  newSections: Map<string, { slug: string; node: TreeNode }>;
  owed: Set<string>; // tasks whose recurrence text went out alone: their date is still to be sent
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
      counts: { created: 0, updated: 0, deleted: 0, closed: 0, notSent: 0 },
      recurringKept: [],
      pending: [],
      projectNames: { ...input.projectNames },
      pulled: [],
      outbox: [],
    },
    creates: [],
    rest: [],
    canPush: d !== "pull",
    canPull: d !== "push",
    tasks: [],
    byBlock: new Map(),
    idOfBlock: new Map(),
    adopted: new Set(),
    links: new Map(),
    pageProject: new Map(),
    projectSlug: new Map(),
    newPages: new Map(),
    sectionRef: new Map(),
    sectionBlock: new Map(),
    newSections: new Map(),
    owed: new Set(),
  };
}

/** A command that is not an add: uuid is stable inside one run, unique across runs. */
function emit(c: Ctx, type: string, owner: string, args: Record<string, unknown>, tag = "", fixedUuid?: string): string {
  const uuid = fixedUuid ?? stableUuid(`${c.input.runId}:${type}:${owner}${tag}`);
  c.rest.push({ type, uuid, args });
  c.plan.commandOwners[uuid] = owner;
  return uuid;
}

/** A parent block counts only while its task is alive in Todoist, or is about to be created: a dead parent would fail every child forever. */
function parentRef(c: Ctx, parentBlockId: string | null): string | null {
  if (!parentBlockId) return null;
  const id = c.idOfBlock.get(parentBlockId);
  if (id) return c.input.remote.tasks[id] && !c.input.remote.tasks[id].isDeleted ? id : null;
  return c.byBlock.has(parentBlockId) ? tempItem(parentBlockId) : null;
}

/** The block sits under a block whose task is gone: it follows Todoist's placement out of it. */
function underDeadParent(c: Ctx, t: LocalTask): boolean {
  return t.parentBlockId !== null && c.idOfBlock.has(t.parentBlockId) && parentRef(c, t.parentBlockId) === null;
}

function localPlacement(c: Ctx, t: LocalTask): Placement {
  return {
    projectId: c.pageProject.get(t.pageSlug) ?? "",
    sectionId: t.sectionBlockId ? (c.sectionRef.get(t.sectionBlockId) ?? null) : null,
    parentId: parentRef(c, t.parentBlockId),
  };
}

// ---------------------------------------------------------------- 1. dedup

const byBlockId = (a: LocalTask, b: LocalTask): number => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0);

/**
 * One block per task. The copy that holds more (children, notes) stays: the user's content is on it.
 * The rest is decided by block id, which every device sees alike. Maps each dropped block to its keeper.
 */
function pickKeepers(tasks: LocalTask[]): Map<string, string> {
  const kids = new Map<string, number>();
  for (const t of tasks) if (t.parentBlockId) kids.set(t.parentBlockId, (kids.get(t.parentBlockId) ?? 0) + 1);
  const weight = (t: LocalTask): number => t.notes.length + (kids.get(t.blockId) ?? 0);
  const groups = new Map<string, LocalTask[]>();
  for (const t of tasks) if (t.todoistId) groups.set(t.todoistId, [...(groups.get(t.todoistId) ?? []), t]);
  const dropped = new Map<string, string>();
  for (const g of groups.values()) {
    const [keeper, ...rest] = [...g].sort((a, b) => weight(b) - weight(a) || byBlockId(a, b));
    for (const t of rest) dropped.set(t.blockId, keeper.blockId);
  }
  return dropped;
}

/** What a dropped block holds moves under its keeper before the block goes: a delete takes the whole subtree. */
function moveToKeeper(c: Ctx, dropped: Map<string, string>): void {
  const all = c.input.local.tasks;
  const byId = new Map(all.map((t) => [t.blockId, t]));
  const above = (blockId: string, of: string): boolean => {
    for (let b = byId.get(of)?.parentBlockId, n = 0; b && n < MAX_DEPTH; b = byId.get(b)?.parentBlockId, n++) if (b === blockId) return true;
    return false;
  };
  for (const [loser, keeper] of dropped) {
    const held = [...all.filter((t) => t.parentBlockId === loser && !dropped.has(t.blockId)).map((t) => t.blockId), ...(byId.get(loser)?.notes ?? [])];
    for (const blockId of held) {
      if (blockId !== keeper && !above(blockId, keeper)) c.plan.intents.push({ kind: "move", blockId, target: { toParent: keeper } });
    }
  }
  for (const loser of dropped.keys()) c.plan.intents.push({ kind: "delete", blockId: loser });
}

function dedup(c: Ctx): void {
  const dropped = pickKeepers(c.input.local.tasks);
  if (c.canPull) moveToKeeper(c, dropped);
  c.tasks = c.input.local.tasks.filter((t) => !dropped.has(t.blockId)).map((t) => (t.parentBlockId && dropped.has(t.parentBlockId) ? { ...t, parentBlockId: dropped.get(t.parentBlockId) as string } : t));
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
  const localName = page.path[page.path.length - 1] ?? remoteName;
  if (p.isInbox || eq(localName, remoteName)) {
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
  // A project link the host skipped: the page keeps its project, whatever its title says now.
  const relinked = new Set<string>();
  for (const l of c.input.relinks) {
    const pg = l.key === "todoist-project-id" ? local.pages.find((x) => x.slug === l.slug) : undefined;
    if (!pg || pg.projectId || pg.archived || byProject.has(l.id) || !remote.projects[l.id] || remote.projects[l.id].isDeleted) continue;
    byProject.set(l.id, pg);
    relinked.add(pg.slug);
  }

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
      if (relinked.has(linkedPage.slug)) {
        adopted.add(linkedPage.slug);
        c.plan.intents.push({ kind: "setPageProp", slug: linkedPage.slug, key: "todoist-project-id", value: p.id });
      }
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
      // A section link the host skipped: keep the section, whatever the header says now.
      const again = b.sectionId ? undefined : c.input.relinks.find((l) => l.key === "todoist-section-id" && l.blockId === b.blockId)?.id;
      if (again && remote.sections[again] && !remote.sections[again].isDeleted && !claimed.has(again)) {
        c.sectionRef.set(b.blockId, again);
        c.sectionBlock.set(again, b.blockId);
        claimed.add(again);
        c.plan.intents.push({ kind: "setProp", blockId: b.blockId, key: "todoist-section-id", value: again });
        continue;
      }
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
    if (c.canPush && c.input.deletedPulls.has(r.id)) return false;
    return !(snap && snap.blockId !== "") && c.projectSlug.has(r.placement.projectId);
  });
}

/** A link write the host skipped leaves the entry with its block: write the link again, whatever the user typed since. */
function relinkTasks(c: Ctx): void {
  const owner = new Map<string, string>();
  for (const [id, e] of Object.entries(c.input.snapshot)) if (e.blockId !== "") owner.set(e.blockId, id);
  for (const t of c.tasks) {
    const id = owner.get(t.blockId);
    const r = id ? c.input.remote.tasks[id] : undefined;
    if (!id || !r || t.todoistId || c.links.has(id)) continue;
    c.idOfBlock.set(t.blockId, id);
    c.links.set(id, t);
    // A task already deleted in Todoist is linked only so that its block follows it (see deletes).
    if (r.isDeleted) continue;
    c.adopted.add(id);
    c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: id });
  }
}

const FIELDS_NO_CONTENT = ["state", "scheduled", "deadline", "repeat", "priority", "labels"] as const;

/**
 * Unlinked block with the same content in the same page, one to one: the one with the same fields first, then local order.
 * Never a DONE block: a line of an old log is no completion of the open task that shares its words.
 */
function adoptTasks(c: Ctx): void {
  relinkTasks(c);
  for (const r of unlinkedRemote(c)) {
    const slug = c.projectSlug.get(r.placement.projectId);
    const same = c.tasks.filter((x) => x.pageSlug === slug && !x.todoistId && x.fields.state !== "DONE" && !c.idOfBlock.has(x.blockId) && eq(x.fields.content, r.fields.content));
    const t = same.find((x) => FIELDS_NO_CONTENT.every((k) => norm(k, x.fields[k]) === norm(k, r.fields[k]))) ?? same[0];
    if (!t) continue;
    c.idOfBlock.set(t.blockId, r.id);
    c.links.set(r.id, t);
    c.adopted.add(r.id);
    c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: r.id });
  }
}

/** Returns the uuid of the close of a recurring task: the block goes back to TODO once Todoist took it. */
function pushTask(c: Ctx, id: string, m: MergeResult, r: RemoteTask): string | null {
  const f = m.merged.fields;
  const stateMoved = m.pushFields.includes("state");
  // A recurring task is never reopened: its completed occurrence is undone in Todoist.
  const reopening = stateMoved && f.state !== "DONE" && r.fields.state === "DONE" && !r.isRecurring;
  const closing = stateMoved && f.state === "DONE";
  const { due, ...args } = contentArgs(f, c.input.config.doingLabel, r.fields, r);
  if (reopening) {
    emit(c, "item_uncomplete", id, { id });
    // A closed task keeps the doing label it had, out of sight: reopened to TODO it would read as DOING.
    if (f.state === "TODO" && args.labels === undefined) args.labels = f.labels;
  }
  if (Object.keys(args).length > 0) emit(c, "item_update", id, { id, ...args });
  // Its own command: a text Todoist cannot read is refused alone and never blocks another edit.
  if (due !== undefined) {
    emit(c, "item_update", id, { id, due }, ":due");
    if (dateOwed(f, r)) c.owed.add(id);
  }
  let closed: string | null = null;
  if (closing) {
    // One uuid per occurrence: a close sent twice (retry, hook, other device) advances once.
    closed = emit(c, "item_close", id, { id }, "", r.isRecurring ? closeUuid(id, r.fields.scheduled) : undefined);
    c.plan.counts.closed++;
  }
  if (m.pushPlacement) {
    const p = m.merged.placement;
    emit(c, "item_move", id, { id, ...(p.parentId ? { parent_id: p.parentId } : p.sectionId ? { section_id: p.sectionId } : { project_id: p.projectId }) });
  }
  return closing && r.isRecurring ? closed : null;
}

/** What the commands of `pushTask` carry: the merged value of each pushed field, and the placement when it moved. */
function recordPush(c: Ctx, id: string, blockId: string, m: MergeResult, r: RemoteTask): void {
  if (m.pushFields.length === 0 && !m.pushPlacement) return;
  const sent: Record<string, unknown> = {};
  const owed = c.owed.has(id);
  for (const k of m.pushFields) if (!(owed && k === "scheduled")) sent[k] = m.merged.fields[k];
  const recurs = r.isRecurring || m.merged.fields.repeat !== null;
  const closing = sent.state === "DONE" && recurs ? { closing: m.merged.fields.scheduled } : {};
  c.plan.outbox.push({ kind: "push", id, blockId, fields: sent as Partial<TaskFields>, placement: m.pushPlacement ? m.merged.placement : null, ...closing, ...(owed ? { dateLater: true as const } : {}) });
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
function pullTask(c: Ctx, t: LocalTask, m: MergeResult, closed: string | null, pend: PendingPull): boolean {
  const f = m.merged.fields;
  const pullContent = m.pullFields.includes("content");
  const pullState = m.pullFields.includes("state") || closed !== null;
  if (pullContent || pullState) {
    const state = closed !== null ? "TODO" : f.state;
    const ifFailed = closed !== null ? { ifFailed: { uuid: closed, text: blockText(f.state, f.content) } } : {};
    c.plan.intents.push({ kind: "edit", blockId: t.blockId, text: blockText(state, f.content), ...ifFailed });
    // Only what was pulled: the other half of the text is the block's own value, and a rejection must not undo its base.
    if (pullContent) pend.fields.content = f.content;
    if (pullState) pend.fields.state = state;
  }
  const props = fieldProps(f);
  for (const k of m.pullFields) {
    if (k === "content" || k === "state") continue;
    c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: k, value: props[k] ?? null });
    (pend.fields as Record<string, unknown>)[k] = f[k];
  }
  if (!m.pullPlacement) return true;
  const target = moveTarget(c, m.merged.placement);
  if (!target) return false;
  c.plan.intents.push({ kind: "move", blockId: t.blockId, target });
  pend.move = target;
  return true;
}

interface Linked {
  id: string;
  t: LocalTask;
  r: RemoteTask;
  base: SnapshotEntry | null;
  local: { fields: TaskFields; placement: Placement };
  m: MergeResult;
}

/** The base of a task whose date is owed: Todoist re-anchored the date when it took the text, so its date is the base. */
const owedBase = (e: SnapshotEntry | undefined, r: RemoteTask): SnapshotEntry | null =>
  !e ? null : e.dateOwed && r.isRecurring ? { ...e, fields: { ...e.fields, scheduled: r.fields.scheduled } } : e;

function mergeLinked(c: Ctx): Linked[] {
  const { remote, snapshot, localEdits, config } = c.input;
  const out: Linked[] = [];
  for (const [id, t] of c.links) {
    const r = remote.tasks[id];
    if (!r || r.isDeleted || !c.pageProject.has(t.pageSlug)) continue;
    const base = owedBase(snapshot[id], r);
    const local = { fields: t.fields, placement: localPlacement(c, t) };
    const m = mergeTask({
      todoistId: id,
      base: base && { fields: base.fields, placement: base.placement },
      local,
      remote: { fields: r.fields, placement: r.placement, updatedAt: r.updatedAt },
      localEditedAt: localEdits[t.blockId] ?? null,
      direction: config.direction,
      recurring: r.isRecurring,
      baseUnseen: base?.updatedAt === "",
    });
    c.plan.conflicts.push(...m.conflicts);
    if (m.completionNotSent) c.plan.counts.notSent++;
    if (c.canPull && underDeadParent(c, t)) m.pullPlacement = true;
    out.push({ id, t, r, base, local, m });
  }
  return out;
}

/** The parent of each task once every merged placement is applied; tasks without a block keep Todoist's. */
function parentMap(c: Ctx, items: Linked[]): (id: string) => string | null {
  const byId = new Map(items.map((x) => [x.id, x]));
  return (id) => {
    const x = byId.get(id);
    return x ? x.m.merged.placement.parentId : (c.input.remote.tasks[id]?.placement.parentId ?? null);
  };
}

const MAX_DEPTH = 1000;

function onCycle(ids: string[], parentOf: (id: string) => string | null): string[] {
  return ids.filter((id) => {
    let p = parentOf(id);
    for (let n = 0; p && n < MAX_DEPTH; p = parentOf(p), n++) if (p === id) return true;
    return false;
  });
}

/**
 * Todoist rejects a move that closes a cycle, and so does the host. A cycle can only come from a
 * placement this run pushes (Todoist's own tree has none): the pushed placement with the greatest id
 * gives way to Todoist's, until the merged tree has no cycle.
 */
function breakCycles(c: Ctx, items: Linked[]): void {
  const parentOf = parentMap(c, items);
  const ids = items.map((x) => x.id);
  for (let n = 0; n < items.length; n++) {
    const pushed = onCycle(ids, parentOf).flatMap((id) => items.filter((x) => x.id === id && x.m.pushPlacement));
    const x = pushed.sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    if (!x) return;
    x.m.merged = { ...x.m.merged, placement: x.r.placement };
    x.m.pushPlacement = false;
    x.m.pullPlacement = c.canPull && norm("placement", x.r.placement) !== norm("placement", x.local.placement);
  }
}

/** A move into a parent waits for the parent to be where it goes: the shallowest of the final tree first. */
function sortMoves<T>(xs: T[], isMove: (x: T) => boolean, depth: (x: T) => number): T[] {
  const slots = xs.flatMap((x, i) => (isMove(x) ? [i] : []));
  const sorted = slots.map((i) => xs[i]).sort((a, b) => depth(a) - depth(b));
  const out = [...xs];
  slots.forEach((i, k) => (out[i] = sorted[k]));
  return out;
}

function orderMoves(c: Ctx, items: Linked[]): void {
  const parentOf = parentMap(c, items);
  const depthOf = (id: string): number => {
    let d = 0;
    for (let p = parentOf(id); p && d < MAX_DEPTH; p = parentOf(p)) d++;
    return d;
  };
  const byBlock = new Map(items.map((x) => [x.t.blockId, x.id]));
  c.rest = sortMoves(c.rest, (x) => x.type === "item_move", (x) => depthOf(c.plan.commandOwners[x.uuid]));
  c.plan.intents = sortMoves(c.plan.intents, (i) => i.kind === "move" && byBlock.has(i.blockId), (i) => depthOf(byBlock.get((i as { blockId: string }).blockId) as string));
}

function applyLinked(c: Ctx, x: Linked): void {
  const { id, t, r, base, local, m } = x;
  const before = c.rest.length + c.plan.intents.length;
  const closed = pushTask(c, id, m, r);
  recordPush(c, id, t.blockId, m, r);
  const reset = closed !== null;
  // A DONE the run did not send (Todoist already moved on) is counted: if the host skips the reset, the base must not forget it.
  const counted = base && r.isRecurring && local.fields.state === "DONE" && m.merged.fields.state !== "DONE";
  // A close of a task with no date in the base: the base takes the date that was closed, or it could not tell the next one apart.
  const dated = base && reset && base.fields.scheduled === null ? { ...base, fields: { ...base.fields, scheduled: r.fields.scheduled } } : base;
  const prev = counted ? { ...base, fields: { ...base.fields, state: "DONE" as const } } : dated;
  const pend: PendingPull = { id, blockId: t.blockId, prev, link: c.adopted.has(id), fields: {}, move: null };
  const placed = pullTask(c, t, m, closed, pend);
  if (pend.link || pend.move || Object.keys(pend.fields).length > 0) c.plan.pending.push(pend);
  if (c.rest.length + c.plan.intents.length > before) c.plan.counts.updated++;
  const owed = c.owed.has(id);
  const fields: TaskFields = { ...m.merged.fields, ...(reset ? { state: "TODO" as const } : {}), ...(owed ? { scheduled: r.fields.scheduled } : {}) };
  c.plan.snapshot[id] = {
    blockId: t.blockId,
    fields,
    placement: placed ? m.merged.placement : (base?.placement ?? local.placement),
    updatedAt: r.updatedAt,
    ...(owed ? { dateOwed: true as const } : {}),
  };
}

function linkedTasks(c: Ctx): void {
  const items = mergeLinked(c);
  breakCycles(c, items);
  for (const x of items) applyLinked(c, x);
  orderMoves(c, items);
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
    const fresh = unlinkedRemote(c);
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
      c.plan.pulled.push(r.id);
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

/** The block, or a block above it, is waiting for a task that Todoist already created. */
function underHeld(c: Ctx, t: LocalTask): boolean {
  for (let b: LocalTask | undefined = t, n = 0; b && n < 100; b = b.parentBlockId ? c.byBlock.get(b.parentBlockId) : undefined, n++) {
    if (c.input.heldAdds.has(b.blockId)) return true;
  }
  return false;
}

function localOnlyTasks(c: Ctx): void {
  if (!c.canPush) return;
  const doing = c.input.config.doingLabel;
  const fresh = c.tasks
    .filter((t) => !t.todoistId && !c.idOfBlock.has(t.blockId) && c.pageProject.has(t.pageSlug) && !underHeld(c, t))
    .sort((a, b) => a.depth - b.depth);
  for (const t of fresh) {
    const temp = tempItem(t.blockId);
    const pl = localPlacement(c, t);
    const args: Record<string, unknown> = { ...contentArgs(t.fields, doing, null), project_id: pl.projectId };
    if (pl.parentId) args.parent_id = pl.parentId;
    else if (pl.sectionId) args.section_id = pl.sectionId;
    const uuid = stableUuid("item-add:" + t.blockId);
    c.creates.push({ type: "item_add", uuid, temp_id: temp, args });
    c.plan.commandOwners[uuid] = temp;
    c.plan.intents.push({ kind: "setPropFromTemp", blockId: t.blockId, key: "todoist-id", tempId: temp });
    if (t.fields.repeat) emit(c, "item_update", temp, { id: temp, due: firstDueArg(t.fields) }, ":due");
    if (t.fields.state === "DONE") {
      emit(c, "item_close", temp, { id: temp });
      c.plan.counts.closed++;
    }
    // The text goes alone, so Todoist may move the date: the base keeps no date, and the block's is owed.
    const owed = t.fields.repeat !== null && t.fields.scheduled !== null;
    c.plan.snapshot[temp] = { blockId: t.blockId, fields: owed ? { ...t.fields, scheduled: null } : t.fields, placement: pl, updatedAt: "", ...(owed ? { dateOwed: true as const } : {}) };
    c.plan.pending.push({ id: temp, blockId: t.blockId, prev: null, link: true, fields: {}, move: null });
    c.plan.outbox.push({ kind: "add", id: temp, blockId: t.blockId, fields: t.fields, placement: pl });
    c.plan.counts.created++;
  }
}

// ---------------------------------------------------------------- 7. deletes

/** Deleting a block takes its subtree along: a child or a note that is not itself deleted moves out first, to where its parent sat. */
function rescueChildren(c: Ctx, dying: Set<string>): void {
  const survivor = (blockId: string): MoveTarget => {
    let b = c.byBlock.get(blockId) as LocalTask;
    while (b.parentBlockId && dying.has(b.parentBlockId) && c.byBlock.has(b.parentBlockId)) b = c.byBlock.get(b.parentBlockId) as LocalTask;
    return b.parentBlockId ? { toParent: b.parentBlockId } : b.sectionBlockId ? { toParent: b.sectionBlockId } : { toPage: b.pageSlug };
  };
  const moving = new Set(c.plan.intents.flatMap((i) => (i.kind === "move" ? [i.blockId] : [])));
  for (const id of dying) {
    for (const note of c.byBlock.get(id)?.notes ?? []) if (!moving.has(note)) c.plan.intents.push({ kind: "move", blockId: note, target: survivor(id) });
  }
  for (const t of c.tasks) {
    if (!t.parentBlockId || !dying.has(t.parentBlockId) || dying.has(t.blockId) || moving.has(t.blockId)) continue;
    c.plan.intents.push({ kind: "move", blockId: t.blockId, target: survivor(t.parentBlockId) });
  }
}

function deletes(c: Ctx): void {
  const { snapshot, remote, missingBlocks, config } = c.input;
  const real: { id: string; blockId: string }[] = [];
  let todoist: string[] = [];
  for (const [id, entry] of Object.entries(snapshot)) {
    const r = remote.tasks[id];
    if (!r) continue;
    if (r.isDeleted) {
      if (!c.canPull) continue;
      const block = c.links.get(id);
      if (block) real.push({ id, blockId: block.blockId });
      else delete c.plan.snapshot[id]; // block already gone
    } else if (c.canPush && entry.blockId !== "" && missingBlocks.has(entry.blockId) && !c.links.has(id)) {
      todoist.push(id);
    }
  }
  if (c.canPush) {
    for (const id of c.input.deletedPulls) if (remote.tasks[id] && !remote.tasks[id].isDeleted && !c.links.has(id)) todoist.push(id);
  }
  // Only the user, in Todoist, ends a recurrence: its task stays, and the entry with it (the task is not pulled again).
  // One that was left alone before stays so after the repeat is turned off: the user never asked for that delete.
  const kept = (id: string): boolean => remote.tasks[id]?.isRecurring === true || c.input.recurringKept.includes(id);
  c.plan.recurringKept = [...new Set(todoist.filter(kept))];
  for (const id of c.plan.recurringKept) {
    // A pulled task whose block was deleted waits for a block that never comes: say where it went, so no run looks for it again.
    const e = c.plan.snapshot[id];
    if (e?.blockId === "") c.plan.snapshot[id] = { ...e, blockId: TRASHED_PREFIX + id };
  }
  todoist = todoist.filter((id) => !kept(id));
  // A host that reports skipped writes puts the entry of a skipped delete back (see pending.ts), so a
  // block with no entry that holds a dead id is one the user restored: it stays. A host that cannot say
  // (no ctx.writes, ledger overflow) can only mirror the delete again.
  if (c.canPull && c.input.retryDeletes) {
    for (const [id, block] of c.links) if (!snapshot[id] && remote.tasks[id]?.isDeleted) real.push({ id, blockId: block.blockId });
  }
  if (real.length > config.deleteLimit) {
    c.plan.skippedDeletes.outl = real.length;
  } else {
    rescueChildren(c, new Set(real.map((o) => o.blockId)));
    for (const o of real) {
      c.plan.intents.push({ kind: "delete", blockId: o.blockId });
      // The host may skip the delete: the entry comes back, and the delete is tried again.
      if (snapshot[o.id]) c.plan.pending.push({ id: o.id, blockId: o.blockId, prev: snapshot[o.id], link: false, fields: {}, move: null, deleted: true });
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

/** The outbox outlives the run: a temp id means nothing to the next one. */
function markTemps(c: Ctx): void {
  const temps = new Set(c.creates.flatMap((x) => (x.temp_id ? [x.temp_id] : [])));
  const ref = (id: string | null): string | null => (id !== null && temps.has(id) ? TEMP_REF : id);
  c.plan.outbox = c.plan.outbox.map((e): OutboxEntry => {
    const p = e.placement;
    return p ? { ...e, placement: { projectId: ref(p.projectId) as string, sectionId: ref(p.sectionId), parentId: ref(p.parentId) } } : e;
  });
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
  markTemps(c);
  return c.plan;
}
