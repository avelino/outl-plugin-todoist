import type { PluginContext } from "@outl/plugin-sdk";
import { applyPlan } from "./apply";
import { readConfig } from "./config";
import type { RemoteState, Snapshot, SyncPlan } from "./model";
import { readLocal, probeSnapshotBlocks } from "./outl/read";
import { planSync } from "./plan";
import { loadStore, saveStore, type Store } from "./store";
import { getTask, syncRead, TodoistError } from "./todoist/client";
import { remoteTaskFromItem } from "./todoist/fields";
import { foldSync } from "./todoist/state";

export interface SyncSummary {
  ok: boolean;
  message: string;
}

const FULL_SYNC_EVERY = 12; // runs; about an hour at 5 minute ticks
const MAX_PROBES = 20;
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

/** A full sync lists open items only: ask Todoist what became of snapshot tasks that vanished. */
async function resolveVanished(ctx: PluginContext, token: string, remote: RemoteState, snapshot: Snapshot, doingLabel: string, timeoutMs: number): Promise<void> {
  const gone = Object.keys(snapshot).filter((id) => !remote.tasks[id]).slice(0, MAX_PROBES);
  for (const id of gone) {
    const item = await getTask(ctx, token, id, timeoutMs);
    if (item) {
      remote.tasks[id] = remoteTaskFromItem(item, doingLabel);
    } else {
      const e = snapshot[id];
      remote.tasks[id] = { id, fields: e.fields, placement: e.placement, updatedAt: e.updatedAt, isRecurring: false, isDeleted: true };
    }
  }
}

/** Entries whose command failed fall back to what they were (or vanish); temp ids become real ids. */
function nextSnapshot(plan: SyncPlan, old: Snapshot, failed: Set<string>, tempIds: Record<string, string>): { snapshot: Snapshot; revertedBlocks: Set<string> } {
  const next: Snapshot = { ...plan.snapshot };
  const reverted = new Set<string>();
  const revertedBlocks = new Set<string>();
  for (const [uuid, owner] of Object.entries(plan.commandOwners)) {
    if (!failed.has(uuid)) continue;
    reverted.add(owner);
    for (const e of [old[owner], plan.snapshot[owner]]) if (e?.blockId) revertedBlocks.add(e.blockId);
    if (old[owner]) next[owner] = old[owner];
    else delete next[owner];
  }
  for (const [temp, id] of Object.entries(tempIds)) {
    if (!next[temp] || reverted.has(temp)) continue;
    next[id] = next[temp];
    delete next[temp];
  }
  for (const c of plan.commands) if (c.temp_id && !(c.temp_id in tempIds)) delete next[c.temp_id];
  return { snapshot: next, revertedBlocks };
}

function summary(plan: SyncPlan, failed: number): string {
  const { created, updated, closed, deleted } = plan.counts;
  let m = `Todoist: ${created} created, ${updated} updated, ${closed} closed, ${deleted} deleted`;
  if (plan.conflicts.length > 0) m += `, ${plan.conflicts.length} conflicts`;
  if (plan.skippedDeletes.outl + plan.skippedDeletes.todoist > 0) m += ", deletes skipped (limit)";
  if (failed > 0) m += `, ${failed} failed`;
  return m;
}

export async function runSync(ctx: PluginContext, opts: { timeoutMs?: number } = {}): Promise<SyncSummary> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const token = await ctx.secrets.get("token");
  if (!token) {
    ctx.ui.notify(NO_TOKEN);
    return { ok: false, message: NO_TOKEN };
  }

  let store: Store;
  let plan: SyncPlan;
  let result: Awaited<ReturnType<typeof applyPlan>>;
  let syncToken: string;
  let remote: RemoteState;
  try {
    const config = readConfig(ctx);
    store = await loadStore(ctx);
    const full = store.runCount % FULL_SYNC_EVERY === 0;
    let base = store.remote;
    // A full read lists open items only. Fold in the incremental changes first so a task completed
    // since the last run lands as DONE instead of looking vanished (and deleted).
    if (full && store.syncToken !== "*") {
      base = foldSync(base, await syncRead(ctx, token, store.syncToken, timeoutMs), config.doingLabel);
    }
    const res = await syncRead(ctx, token, full ? "*" : store.syncToken, timeoutMs);
    syncToken = res.syncToken;
    remote = foldSync(base, res, config.doingLabel);
    if (res.fullSync) await resolveVanished(ctx, token, remote, store.snapshot, config.doingLabel, timeoutMs);
    const local = await readLocal(ctx, config);
    const probed = await probeSnapshotBlocks(ctx, store.snapshot, config.namespace, new Set(local.tasks.map((t) => t.blockId)));
    plan = planSync({
      local,
      remote,
      snapshot: store.snapshot,
      config,
      localEdits: store.localEdits,
      projectNames: store.projectNames,
      missingBlocks: probed.missing,
      offScopeBlocks: probed.offScope,
      runId: String(Date.now()),
    });
    for (const x of plan.conflicts) {
      ctx.log.warn(`conflict ${x.todoistId} ${x.field}: outl=${JSON.stringify(x.local)} todoist=${JSON.stringify(x.remote)} winner=${x.winner}`);
    }
    result = await applyPlan(ctx, token, plan, timeoutMs);
  } catch (e) {
    return failure(ctx, e);
  }

  const failed = new Set(result.failedUuids);
  const { snapshot, revertedBlocks } = nextSnapshot(plan, store.snapshot, failed, result.tempIds);
  // A rejected command keeps its local edit time, or the retry would lose to Todoist.
  const localEdits = { ...store.localEdits };
  for (const entry of Object.values(snapshot)) if (entry.blockId && !revertedBlocks.has(entry.blockId)) delete localEdits[entry.blockId];
  await saveStore(ctx, {
    syncToken: failed.size === 0 ? syncToken : store.syncToken,
    remote,
    snapshot,
    localEdits,
    runCount: store.runCount + 1,
    projectNames: plan.projectNames,
  });
  const message = summary(plan, failed.size);
  ctx.ui.notify(message);
  return { ok: true, message };
}
