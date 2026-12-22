import type { Block, PluginContext } from "@outl/plugin-sdk";
import { applyPlan, type ApplyResult } from "./apply";
import { readConfig } from "./config";
import type { OutboxEntry, OutlIntent, TodoistCommand, PendingLink, PendingPull, Placement, RemoteState, Snapshot, SnapshotEntry, State, SyncPlan, TaskFields } from "./model";
import { readLocal, probeSnapshotBlocks } from "./outl/read";
import { applyHookPushes, hookSentEntries, IN_FLIGHT_MS, withoutSettled, type HookPushes } from "./hookpush";
import { mergeOutbox, settleOutbox } from "./outbox";
import { rejectedLinks, restoreRejected } from "./pending";
import { planSync } from "./plan";
import { deletedPulls, nextLedger, trashedByTask } from "./trash";
import { loadStore, saveStore, SCHEMA, type Store } from "./store";
import { getTask, syncRead, TodoistError } from "./todoist/client";
import { remoteTaskFromItem } from "./todoist/fields";
import { foldSync } from "./todoist/state";
import { writesOf, type RejectedWrite, type WritesApi } from "./writes";

export interface SyncSummary {
  ok: boolean;
  message: string;
}

const FULL_SYNC_EVERY = 12; // runs; about an hour at 5 minute ticks
const MAX_PROBES = 20;
const SYNC_TIMEOUT_MS = 15000;
const NO_TOKEN = "No Todoist token. Run: outl plugin secret set run.avelino.todoist token";

function failure(ctx: PluginContext, e: unknown): SyncSummary {
  const msg = e instanceof Error ? e.message : String(e);
  ctx.log.error(msg);
  let why = msg;
  if (e instanceof TodoistError && e.status === 401) why = "the token was refused (401). Set a new one with: outl plugin secret set run.avelino.todoist token";
  else if (e instanceof TodoistError && e.status === 429) why = `rate limited${e.retryAfter !== null ? `, retry in ${e.retryAfter}s` : ""}`;
  const message = `Todoist sync failed: ${why}`;
  ctx.ui.notify(message);
  return { ok: false, message };
}

/**
 * One read of Todoist, folded into the cached state. A full read lists open items only and hides what
 * was deleted or completed since the last run, so the incremental changes since the stored token are
 * read after it and folded on top: they also cover what changed between the two requests. The full read
 * lags by an unknown age, so `foldSync` keeps a cached task that is newer than the item it lists.
 */
async function readRemote(ctx: PluginContext, token: string, store: Store, doingLabel: string): Promise<{ remote: RemoteState; syncToken: string; listedOpenOnly: boolean }> {
  // Run 0 with a token is a first run that failed after its read (see `send`): read on from that token.
  // A store from before `schema` has tasks without their due language and timezone: read them all once.
  const full = (store.runCount % FULL_SYNC_EVERY === 0 && !(store.runCount === 0 && store.syncToken !== "*")) || (store.runCount > 0 && store.schema < SCHEMA);
  const first = await syncRead(ctx, token, full ? "*" : store.syncToken, SYNC_TIMEOUT_MS);
  let remote = foldSync(store.remote, first, doingLabel);
  if (!full || store.syncToken === "*") return { remote, syncToken: first.syncToken, listedOpenOnly: first.fullSync };
  const since = await syncRead(ctx, token, store.syncToken, SYNC_TIMEOUT_MS);
  remote = foldSync(remote, since, doingLabel);
  return { remote, syncToken: since.syncToken, listedOpenOnly: true };
}

/**
 * A full sync lists open items only: ask Todoist what became of snapshot tasks that vanished. A 404 is
 * no proof of a delete (whether a completed task answers it is not documented): the task stays out of
 * sight, its block untouched. Only an `is_deleted` item from /sync mirrors a delete, so one seen before
 * (`base`) is kept: a full read no longer lists it.
 */
async function resolveVanished(ctx: PluginContext, token: string, remote: RemoteState, base: RemoteState, snapshot: Snapshot, doingLabel: string, timeoutMs: number): Promise<void> {
  const gone = Object.keys(snapshot).filter((id) => !remote.tasks[id]).slice(0, MAX_PROBES);
  for (const id of gone) {
    if (base.tasks[id]?.isDeleted) {
      remote.tasks[id] = base.tasks[id];
      continue;
    }
    const item = await getTask(ctx, token, id, timeoutMs);
    if (item) remote.tasks[id] = remoteTaskFromItem(item, doingLabel);
  }
}

/** Entries whose command failed fall back to what they were (or vanish); temp ids become real ids. */
function nextSnapshot(plan: SyncPlan, old: Snapshot, failed: Set<string>, tempIds: Record<string, string>): { snapshot: Snapshot; revertedBlocks: Set<string> } {
  const next: Snapshot = { ...plan.snapshot };
  const revertedBlocks = new Set<string>();
  const failedTypes = new Map<string, Set<string>>(); // owner -> types of its failed commands
  for (const c of plan.commands) {
    const owner = plan.commandOwners[c.uuid];
    if (failed.has(c.uuid) && owner !== undefined) failedTypes.set(owner, new Set([...(failedTypes.get(owner) ?? []), commandKind(c)]));
  }
  for (const [owner, types] of failedTypes) {
    for (const e of [old[owner], plan.snapshot[owner]]) if (e?.blockId) revertedBlocks.add(e.blockId);
    if (old[owner]) next[owner] = takeBack(old[owner], plan.snapshot[owner], plan.outbox.find((e) => e.kind === "push" && e.id === owner), types);
    else if (types.has("item_add")) delete next[owner];
    else if (next[owner]) next[owner] = afterAdd(next[owner], types);
  }
  for (const [temp, id] of Object.entries(tempIds)) {
    if (!next[temp]) continue;
    next[id] = next[temp];
    delete next[temp];
  }
  for (const c of plan.commands) if (c.temp_id && !(c.temp_id in tempIds)) delete next[c.temp_id];
  const unmapped = new Set(plan.commands.flatMap((c) => (c.temp_id && !(c.temp_id in tempIds) ? [c.temp_id] : [])));
  for (const [id, e] of Object.entries(next)) {
    const placement = realPlacement(e.placement, tempIds);
    if (isUnresolved(placement, unmapped)) next[id] = old[id] ? { ...e, placement: old[id].placement } : e;
    else next[id] = { ...e, placement };
  }
  return { snapshot: next, revertedBlocks };
}

/** The add landed: a failed close leaves the block TODO, a failed due leaves the task with no recurrence (and no owed date), so the next run sends it as an edit. */
function afterAdd(e: SnapshotEntry, types: Set<string>): SnapshotEntry {
  const fields = { ...e.fields };
  if (types.has("item_close")) fields.state = "TODO";
  if (types.has(DUE_UPDATE)) {
    fields.scheduled = null;
    fields.repeat = null;
  }
  const out: SnapshotEntry = { ...e, fields };
  if (types.has(DUE_UPDATE)) delete out.dateOwed;
  return out;
}

const DUE_UPDATE = "item_update:due";
const PUSH_TYPES = new Set(["item_update", DUE_UPDATE, "item_move", "item_close", "item_uncomplete"]);

/** The date and its recurrence travel in an update of their own: one that failed takes back only those. */
function commandKind(c: TodoistCommand): string {
  return c.type === "item_update" && "due" in c.args ? DUE_UPDATE : c.type;
}

/** Which command of a push carries a field: state goes by close/reopen across DONE, and by the doing label otherwise. */
function carries(types: Set<string>, k: string, before: State, after: State | undefined): boolean {
  if (k === "scheduled" || k === "repeat") return types.has(DUE_UPDATE);
  if (k !== "state") return types.has("item_update");
  const doneEdge = before === "DONE" || after === "DONE";
  return (doneEdge && (types.has("item_close") || types.has("item_uncomplete"))) || ((before === "DOING") !== (after === "DOING") && types.has("item_update"));
}

/**
 * Commands failed: what they pushed goes back to the old base, so the next run pushes it again. What
 * another command of the same task carried (and landed) stays, and so does what the same run pulled
 * (the block already took it): the old base would no longer match, and a change made in Todoist
 * meanwhile could not be told from the old value.
 */
function takeBack(old: SnapshotEntry, planned: SnapshotEntry | undefined, sent: OutboxEntry | undefined, types: Set<string>): SnapshotEntry {
  if (!planned || !sent) return old;
  const all = [...types].some((t) => !PUSH_TYPES.has(t));
  const fields: Record<string, unknown> = { ...planned.fields };
  for (const k of Object.keys(sent.fields)) {
    if (all || carries(types, k, old.fields.state, sent.fields.state)) fields[k] = old.fields[k as keyof TaskFields];
  }
  const placement = sent.placement && (all || types.has("item_move")) ? old.placement : planned.placement;
  // A failed first send leaves no date owed; a failed owed date push keeps the marker, so the retry is no conflict.
  const { dateOwed: _planned, ...rest } = planned;
  const marker = types.has(DUE_UPDATE) ? (old.dateOwed ? { dateOwed: true as const } : {}) : planned.dateOwed ? { dateOwed: true as const } : {};
  return { ...rest, fields: fields as unknown as TaskFields, placement, ...marker };
}

/** A placement saved with the temp ids of this run would never equal what Todoist reports. */
function realPlacement(p: Placement, tempIds: Record<string, string>): Placement {
  const real = (id: string | null): string | null => (id === null ? null : (tempIds[id] ?? id));
  return { projectId: real(p.projectId) as string, sectionId: real(p.sectionId), parentId: real(p.parentId) };
}

function isUnresolved(p: Placement, unmapped: Set<string>): boolean {
  return unmapped.has(p.projectId) || (p.sectionId !== null && unmapped.has(p.sectionId)) || (p.parentId !== null && unmapped.has(p.parentId));
}

/** Temp ids become real ids; what belongs to a command that failed has no entry left and drops out. */
function nextPending(plan: SyncPlan, snapshot: Snapshot, tempIds: Record<string, string>): PendingPull[] {
  const out: PendingPull[] = [];
  for (const p of plan.pending) {
    const id = tempIds[p.id] ?? p.id;
    if (p.deleted ? !snapshot[id] : snapshot[id]?.blockId === p.blockId) out.push({ ...p, id });
  }
  return out;
}

function withoutState(p: PendingPull): PendingPull {
  const { state: _state, ...fields } = p.fields;
  return { ...p, fields };
}

/** The section and project links this run asked for, with real ids; a command that failed leaves none. */
function nextLinks(intents: OutlIntent[], tempIds: Record<string, string>): PendingLink[] {
  const out: PendingLink[] = [];
  for (const i of intents) {
    if (i.kind === "setProp" && i.key === "todoist-section-id" && i.value) out.push({ blockId: i.blockId, key: i.key, id: i.value });
    else if (i.kind === "setPropFromTemp" && i.key === "todoist-section-id" && tempIds[i.tempId]) out.push({ blockId: i.blockId, key: i.key, id: tempIds[i.tempId] });
    else if (i.kind === "setPageProp" && i.key === "todoist-project-id" && i.value) out.push({ slug: i.slug, key: i.key, id: i.value });
    else if (i.kind === "setPagePropFromTemp" && i.key === "todoist-project-id" && tempIds[i.tempId]) out.push({ slug: i.slug, key: i.key, id: tempIds[i.tempId] });
  }
  return out;
}

/**
 * An add Todoist accepted without a temp id has already created its task, and one that landed earlier
 * and is still out of sight stays too: the run that sees the task links it. Every other entry is done.
 */
function unansweredAdds(plan: SyncPlan, sent: OutboxEntry[], failed: Set<string>, result: ApplyResult): OutboxEntry[] {
  const unmapped = new Set(plan.commands.flatMap((c) => (c.type === "item_add" && c.temp_id && !failed.has(c.uuid) && !(c.temp_id in result.tempIds) ? [c.temp_id] : [])));
  return sent.filter((e) => e.kind === "add" && (unmapped.has(e.id) || e.landed)).map((e) => ({ ...e, landed: true }));
}

function summary(plan: SyncPlan, failed: number): string {
  const { created, updated, closed, deleted } = plan.counts;
  let m = `Todoist: ${created} created, ${updated} updated, ${closed} closed, ${deleted} deleted`;
  if (plan.conflicts.length > 0) m += `, ${plan.conflicts.length} conflicts`;
  if (plan.counts.notSent > 0) m += `, ${plan.counts.notSent} completion${plan.counts.notSent > 1 ? "s" : ""} not sent (date changed in Todoist)`;
  if (plan.skippedDeletes.outl + plan.skippedDeletes.todoist > 0) m += ", deletes skipped (limit)";
  if (failed > 0) m += `, ${failed} failed`;
  return m;
}

/** Everything a run knows before it sends: the stores it read, the plan, and what it must settle afterwards. */
interface Prepared {
  store: Store;
  plan: SyncPlan;
  remote: RemoteState;
  syncToken: string;
  settled: ReturnType<typeof settleOutbox>;
  hookSent: HookPushes;
  sent: OutboxEntry[];
  reports: RejectedWrite[];
  runId: string;
  workspace: Block[] | null;
}

async function prepare(ctx: PluginContext, token: string, writes: WritesApi | undefined): Promise<Prepared> {
  const config = readConfig(ctx);
  const store = await loadStore(ctx);
  const local = await readLocal(ctx, config);
  // Hosts before API 1.2 have no ctx.writes and skip no stale write: there is nothing to restore.
  const reports = writes?.rejected() ?? [];
  store.snapshot = restoreRejected(store.snapshot, store.pending, store.pendingRun, reports, new Map(local.tasks.map((t) => [t.blockId, t.fields])));
  const runId = `${Date.now()}-${store.runCount}`;
  const read = await readRemote(ctx, token, store, config.doingLabel);
  const { remote, syncToken } = read;
  if (read.listedOpenOnly) await resolveVanished(ctx, token, remote, store.remote, store.snapshot, config.doingLabel, SYNC_TIMEOUT_MS);
  // The last request may have landed without the plugin hearing back: settle its outbox before looking at blocks.
  const hookSent = (await ctx.storage.get<HookPushes>("hookSent")) ?? {};
  const settled = settleOutbox({ entries: [...hookSentEntries(hookSent), ...store.outbox], snapshot: store.snapshot, remote, local });
  const missing = await probeSnapshotBlocks(ctx, settled.snapshot, new Set(local.tasks.map((t) => t.blockId)));
  // The trash is only listed by a whole-workspace query: ask for it when a pulled task waits for its block.
  let workspace: Block[] | null = Object.values(store.snapshot).some((e) => e.blockId === "") ? await ctx.blocks.query({}) : null;
  const plan = planSync({
    local,
    remote,
    snapshot: settled.snapshot,
    config,
    localEdits: store.localEdits,
    projectNames: store.projectNames,
    missingBlocks: missing,
    runId,
    relinks: rejectedLinks(store.pendingLinks, store.pendingRun, reports),
    retryDeletes: !writes || reports.some((r) => r.reason === "overflow"),
    heldAdds: new Set(settled.unmatched.filter((e) => e.landed).map((e) => e.blockId)),
    recurringKept: store.recurringKept,
    deletedPulls: workspace ? deletedPulls({ snapshot: store.snapshot, ledger: store.pulledTrash, blocks: workspace, reports, pendingRun: store.pendingRun }) : new Set(),
  });
  if (plan.pulled.length > 0) workspace ??= await ctx.blocks.query({});
  for (const x of plan.conflicts) {
    ctx.log.warn(`conflict ${x.todoistId} ${x.field}: outl=${JSON.stringify(x.local)} todoist=${JSON.stringify(x.remote)} winner=${x.winner}`);
  }
  for (const id of plan.recurringKept.filter((k) => !store.recurringKept.includes(k))) {
    ctx.log.warn(`recurring task ${id} has no block any more: left in Todoist, a recurrence is ended there`);
  }
  return { store, plan, remote, syncToken, settled, hookSent, sent: mergeOutbox(settled.unmatched, plan.outbox), reports, runId, workspace };
}

async function send(ctx: PluginContext, token: string, p: Prepared, writes: WritesApi | undefined): Promise<ApplyResult> {
  writes?.tag(p.runId);
  // Before the request: a response that never comes back must not take the record with it. What earlier
  // requests left unsettled stays too: a run that fails from here on saves nothing of that.
  const written = mergeOutbox(p.store.outbox, p.plan.outbox);
  if (written.length > 0 || p.store.outbox.length > 0) await ctx.storage.set("outbox", written);
  // From a stored "*" every read is a full one, which never lists a delete or a completion: keep this
  // read, so that after a request whose answer is lost the next one is incremental.
  if (p.store.syncToken === "*" && p.plan.commands.length > 0) {
    await ctx.storage.set("remote", p.remote);
    await ctx.storage.set("syncToken", p.syncToken);
  }
  return applyPlan(ctx, token, await withoutHookClosed(ctx, p), SYNC_TIMEOUT_MS);
}

/**
 * The hook closed a recurring task after this run read Todoist, or is closing it now: the close the run planned is the
 * same tick, and a second one would advance the date again. The plan's reset of the block stays (the close counts as sent).
 * A hook push old enough not to be on the wire any more that never landed is not this case: the run's close is its retry.
 */
async function withoutHookClosed(ctx: PluginContext, p: Prepared): Promise<SyncPlan> {
  const sent = (await ctx.storage.get<HookPushes>("hookSent")) ?? {};
  const pushed = (await ctx.storage.get<HookPushes>("hookPushed")) ?? {};
  const startedAt = Number.parseInt(p.runId, 10);
  const inFlight = (h: { at: number; busy?: boolean }): boolean => h.busy === true && Date.now() - h.at < IN_FLIGHT_MS;
  const fresh = [...Object.entries(sent).filter(([id, h]) => p.hookSent[id]?.at !== h.at || inFlight(h)), ...Object.entries(pushed).filter(([, h]) => h.at >= startedAt)];
  const closed = new Map(fresh.filter(([id, h]) => h.state === "DONE" && p.remote.tasks[id]?.isRecurring).map(([id, h]) => [id, h.closing]));
  if (closed.size === 0) return p.plan;
  // The plan gave a base with no date the one this run read, which may already be the next occurrence: the hook knows which it closed.
  // One it closed as a plain task has no date noted: that tick is counted.
  p.plan.pending = p.plan.pending.map((x) => {
    if (!closed.has(x.id) || !x.prev || p.settled.snapshot[x.id]?.fields.scheduled !== null) return x;
    const date = closed.get(x.id);
    return { ...x, prev: { ...x.prev, fields: { ...x.prev.fields, ...(date ? { scheduled: date } : { state: "DONE" as const }) } } };
  });
  return { ...p.plan, commands: p.plan.commands.filter((c) => !(c.type === "item_close" && closed.has(p.plan.commandOwners[c.uuid]))) };
}

/** The edit times to keep: an entry that settled drops its time, unless its command failed or it took a pull. */
async function nextLocalEdits(ctx: PluginContext, p: Prepared, snapshot: Snapshot, revertedBlocks: Set<string>, startedAt: number): Promise<Record<string, number>> {
  // A block that took a pull keeps its edit time too: the host may have skipped the write for a
  // newer user edit, and the next run must still see that edit as newer than Todoist's.
  const pulled = new Set(p.plan.pending.filter((x) => x.move || Object.keys(x.fields).length > 0).map((x) => x.blockId));
  const localEdits = { ...p.store.localEdits };
  for (const entry of Object.values(snapshot)) {
    if (entry.blockId && !revertedBlocks.has(entry.blockId) && !pulled.has(entry.blockId)) delete localEdits[entry.blockId];
  }
  // An onOp that fired while this run awaited the network recorded an edit the loaded copy lacks.
  const live = (await ctx.storage.get<Record<string, number>>("localEdits")) ?? {};
  for (const [blockId, at] of Object.entries(live)) if (at >= startedAt) localEdits[blockId] = Math.max(at, localEdits[blockId] ?? 0);
  return localEdits;
}

async function finish(ctx: PluginContext, p: Prepared, result: ApplyResult, startedAt: number, writes: WritesApi | undefined): Promise<SyncSummary> {
  const { store, plan } = p;
  const failed = new Set(result.failedUuids);
  const next = nextSnapshot(plan, p.settled.snapshot, failed, result.tempIds);
  // A hook push that landed while this run awaited the network is newer than the snapshot built from the earlier load.
  // The run's own state stays over the hook's, which request Todoist applied last being unknown. A recurring task is
  // different: the hook's close moved its date, so unless the run closed it itself, a DONE is owed (a label sent
  // alongside is no reason to forget it), and the hook decides a later tick from the date, not from this state.
  const keepRun = new Set(plan.outbox.flatMap((e) => (e.kind === "push" && "state" in e.fields && (!p.remote.tasks[e.id]?.isRecurring || e.fields.state === "DONE") ? [e.id] : [])));
  const { snapshot, applied } = applyHookPushes(next.snapshot, (await ctx.storage.get<HookPushes>("hookPushed")) ?? {}, startedAt, keepRun);
  const pending = nextPending(plan, snapshot, result.tempIds).map((x) => (applied.has(x.id) ? withoutState(x) : x));
  await saveStore(ctx, {
    syncToken: failed.size === 0 || store.syncToken === "*" ? p.syncToken : store.syncToken,
    remote: p.remote,
    snapshot,
    // A rejected command keeps its local edit time, or the retry would lose to Todoist.
    localEdits: await nextLocalEdits(ctx, p, snapshot, next.revertedBlocks, startedAt),
    runCount: store.runCount + 1,
    projectNames: plan.projectNames,
    pending,
    pendingLinks: nextLinks(plan.intents, result.tempIds),
    pendingRun: p.runId,
    outbox: unansweredAdds(plan, p.sent, failed, result),
    recurringKept: plan.recurringKept,
    schema: SCHEMA,
    pulledTrash: nextLedger(store.pulledTrash, snapshot, plan.pulled, trashedByTask(p.workspace ?? []), p.runId),
  });
  // The hook's pushes were settled against this run's read: only the ones it made since stay.
  await ctx.storage.set("hookSent", withoutSettled((await ctx.storage.get<HookPushes>("hookSent")) ?? {}, p.hookSent));
  // Ack only now that the restored snapshot is saved: a run that fails earlier is redelivered the same reports.
  if (writes && p.reports.length > 0) writes.ack(Math.max(...p.reports.map((r) => r.seq)));
  const message = summary(plan, failed.size);
  ctx.ui.notify(message);
  return { ok: true, message };
}

export async function runSync(ctx: PluginContext): Promise<SyncSummary> {
  const token = await ctx.secrets.get("token");
  if (!token) {
    ctx.ui.notify(NO_TOKEN);
    return { ok: false, message: NO_TOKEN };
  }
  const startedAt = Date.now();
  const writes = writesOf(ctx);
  let prepared: Prepared;
  let result: ApplyResult;
  try {
    prepared = await prepare(ctx, token, writes);
    result = await send(ctx, token, prepared, writes);
  } catch (e) {
    return failure(ctx, e);
  }
  return finish(ctx, prepared, result, startedAt, writes);
}
