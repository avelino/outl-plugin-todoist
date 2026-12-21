import { norm } from "./merge";
import type { PendingLink, PendingPull, Snapshot, SnapshotEntry, TaskFields } from "./model";
import type { RejectedWrite } from "./writes";

/** Which part of a pull one rejected write undoes. */
interface Rejected {
  link: boolean;
  placement: boolean;
  fields: Set<keyof TaskFields>;
}

function rejectedOf(p: PendingPull, reports: RejectedWrite[], runId: string | null, block: TaskFields | undefined): Rejected | null {
  const out = rejectedByReports(p, reports, runId);
  // The block already holds what a skipped write would have put there: it ends up the same either way.
  if (block) for (const k of out.fields) if (norm(k, block[k]) === norm(k, p.fields[k])) out.fields.delete(k);
  return out.link || out.placement || out.fields.size > 0 ? out : null;
}

function rejectedByReports(p: PendingPull, reports: RejectedWrite[], runId: string | null): Rejected {
  const out: Rejected = { link: false, placement: false, fields: new Set() };
  // The ledger overflowed: some reports were dropped, so any pull may be among them.
  if (reports.some((r) => r.reason === "overflow")) {
    out.link = p.link;
    out.placement = p.move !== null;
    for (const k of Object.keys(p.fields) as (keyof TaskFields)[]) out.fields.add(k);
    return out;
  }
  for (const r of reports) {
    if (r.tag !== runId || r.block !== p.blockId) continue;
    if (r.kind === "edit-text") {
      for (const k of ["content", "state"] as const) if (k in p.fields) out.fields.add(k);
    } else if (r.kind === "move" && p.move) {
      out.placement = true;
    } else if (r.kind === "set-prop" && r.key === "todoist-id" && p.link) {
      out.link = true;
    } else if (r.kind === "set-prop" && r.key && r.key in p.fields) {
      out.fields.add(r.key as keyof TaskFields);
    }
  }
  return out;
}

/** `pulled`: what the run wrote. A field the entry holds otherwise was changed since (a hook push): not ours to undo. */
function restoreFields(entry: SnapshotEntry, prev: SnapshotEntry, keys: Set<keyof TaskFields>, placement: boolean, pulled: Partial<TaskFields>): SnapshotEntry {
  const fields: Record<string, unknown> = { ...entry.fields };
  for (const k of keys) if (norm(k, entry.fields[k]) === norm(k, pulled[k])) fields[k] = prev.fields[k];
  // Without its first date the task is again one whose date the plugin has not seen (see `baseUnseen`).
  const updatedAt = prev.updatedAt === "" && fields.scheduled === null ? "" : entry.updatedAt;
  return { ...entry, fields: fields as unknown as TaskFields, placement: placement ? prev.placement : entry.placement, updatedAt };
}

/** The block delete of a mirrored delete was skipped: the entry it removed is still owed a delete. */
function deleteRejected(p: PendingPull, reports: RejectedWrite[], runId: string | null): boolean {
  return reports.some((r) => r.reason === "overflow" || (r.tag === runId && r.kind === "delete" && r.block === p.blockId));
}

/**
 * The host skipped some of the writes of the last run (the user changed the block meanwhile), but
 * the snapshot saved at the end of that run says they landed. Put the old base back for exactly
 * what the engine reported as rejected, so the next merge sees both sides honestly. A block is never
 * compared with the pull to guess: a value that is not there may be one the user changed after it landed.
 *
 * `reports` come from `ctx.writes.rejected()`; only those stamped with `runId` (the run that made
 * `pending`) count, plus an overflow entry, which stands for any of them. A mirrored delete the host
 * skipped (`deleted`) gets its entry back, so the next run deletes the block again.
 */
export function restoreRejected(snapshot: Snapshot, pending: PendingPull[], runId: string | null, reports: RejectedWrite[], blocks: Map<string, TaskFields>): Snapshot {
  const next: Snapshot = { ...snapshot };
  for (const p of pending) {
    if (p.deleted) {
      if (p.prev && !next[p.id] && deleteRejected(p, reports, runId)) next[p.id] = p.prev;
      continue;
    }
    const entry = next[p.id];
    if (!entry || entry.blockId !== p.blockId) continue;
    const bad = rejectedOf(p, reports, runId, blocks.get(p.blockId));
    if (!bad) continue;
    if (!p.prev) {
      // No old base to go back to. A link that did not land keeps its entry: the task exists in Todoist,
      // and the planner writes the link again from the entry's block. Anything else is forgotten.
      if (!bad.link || bad.placement || bad.fields.size > 0) delete next[p.id];
    } else if (bad.link && p.prev.blockId !== entry.blockId) {
      next[p.id] = p.prev;
    } else {
      next[p.id] = restoreFields(entry, p.prev, bad.fields, bad.placement, p.fields);
    }
  }
  return next;
}

/** The section and project links of the last run that the engine reports as rejected (all of them on overflow). */
export function rejectedLinks(links: PendingLink[], runId: string | null, reports: RejectedWrite[]): PendingLink[] {
  if (reports.some((r) => r.reason === "overflow")) return links;
  return links.filter((l) =>
    reports.some((r) => r.tag === runId && r.kind === "set-prop" && r.key === l.key && (l.blockId !== undefined ? r.block === l.blockId : r.page === l.slug)),
  );
}
