import type { RemoteState } from "../model";
import type { SyncReadResult } from "./client";
import { remoteProjectFromJson, remoteSectionFromJson, remoteTaskFromItem } from "./fields";

export const emptyRemote = (): RemoteState => ({ projects: {}, sections: {}, tasks: {} });

/**
 * Merge a /sync read into the cached remote state. Deleted entries stay with
 * isDeleted so the planner can see deletions. A full sync rebuilds from `res`,
 * except DONE tasks from `prev`: full syncs only list open items.
 */
export function foldSync(prev: RemoteState, res: SyncReadResult, doingLabel: string): RemoteState {
  const next: RemoteState = res.fullSync
    ? { projects: {}, sections: {}, tasks: {} }
    : { projects: { ...prev.projects }, sections: { ...prev.sections }, tasks: { ...prev.tasks } };
  if (res.fullSync) {
    for (const t of Object.values(prev.tasks)) if (t.fields.state === "DONE") next.tasks[t.id] = t;
  }
  for (const p of res.projects) next.projects[p.id] = remoteProjectFromJson(p);
  for (const s of res.sections) next.sections[s.id] = remoteSectionFromJson(s);
  for (const i of res.items) next.tasks[i.id] = remoteTaskFromItem(i, doingLabel);
  return next;
}
