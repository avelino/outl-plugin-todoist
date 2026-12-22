import type { RemoteState, RemoteTask } from "../model";
import type { SyncReadResult } from "./client";
import { parseTime, remoteProjectFromJson, remoteSectionFromJson, remoteTaskFromItem } from "./fields";

export const emptyRemote = (): RemoteState => ({ projects: {}, sections: {}, tasks: {} });

/**
 * True when a full-read item may replace the cached task. The full read lags by an unknown age, so an
 * item older than the cache is stale: keep the cached task. Equal and not deleted takes the item (a
 * schema upgrade re-reads the same `updated_at`); a deleted cached task never comes back on a tie or
 * when a time cannot be read.
 */
function newerThan(updatedAt: string | undefined, cached: RemoteTask | undefined): boolean {
  if (!cached) return true;
  const a = parseTime(updatedAt ?? "");
  const b = parseTime(cached.updatedAt);
  if (Number.isNaN(a) || Number.isNaN(b)) return !cached.isDeleted;
  return a > b || (a === b && !cached.isDeleted);
}


/**
 * Merge a /sync read into the cached remote state. Deleted entries stay with
 * isDeleted so the planner can see deletions. A full sync rebuilds from `res`,
 * except DONE tasks from `prev`: full syncs only list open items. A full item
 * older than the cached task does not replace it.
 */
export function foldSync(prev: RemoteState, res: SyncReadResult, doingLabel: string): RemoteState {
  const next: RemoteState = res.fullSync
    ? emptyRemote()
    : { projects: { ...prev.projects }, sections: { ...prev.sections }, tasks: { ...prev.tasks } };
  if (res.fullSync) {
    for (const t of Object.values(prev.tasks)) if (t.fields.state === "DONE") next.tasks[t.id] = t;
  }
  for (const p of res.projects) next.projects[p.id] = remoteProjectFromJson(p);
  for (const s of res.sections) next.sections[s.id] = remoteSectionFromJson(s);
  for (const i of res.items) {
    const cached = res.fullSync ? prev.tasks[i.id] : undefined;
    if (res.fullSync && !newerThan(i.updated_at, cached)) next.tasks[i.id] = cached as RemoteTask;
    else next.tasks[i.id] = remoteTaskFromItem(i, doingLabel);
  }
  return next;
}
