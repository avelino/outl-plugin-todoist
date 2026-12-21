import type { Block } from "@outl/plugin-sdk";
import type { Snapshot } from "./model";
import type { RejectedWrite } from "./writes";

/** For a task pulled as a new block: the run that appended it, and the trashed blocks that already held its id then. */
export interface PullLedger {
  [taskId: string]: { run: string; trashed: string[] };
}

/** Trashed blocks (`page: ""`, props kept) that hold a Todoist task id, per task id. */
export function trashedByTask(blocks: Block[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const b of blocks) {
    const id = b.page === "" ? b.props?.["todoist-id"] : undefined;
    if (id) out.set(id, [...(out.get(id) ?? []), b.id]);
  }
  return out;
}

/**
 * Tasks the user deleted right after they were pulled. The snapshot has no block id for them (the
 * block did not exist when the run saved), so a missing block is not visible as such. The proof is
 * a trashed block holding the task id that was not in the trash when the task was pulled. No proof
 * (and the task is pulled again) when a live block holds the id anywhere, when that run's append was
 * reported as rejected, or when the host's ledger overflowed.
 */
export function deletedPulls(a: { snapshot: Snapshot; ledger: PullLedger; blocks: Block[]; reports: RejectedWrite[]; pendingRun: string | null }): Set<string> {
  const trashed = trashedByTask(a.blocks);
  const live = new Set(a.blocks.flatMap((b) => (b.page !== "" && b.props?.["todoist-id"] ? [b.props["todoist-id"]] : [])));
  const overflow = a.reports.some((r) => r.reason === "overflow");
  const appendRejected = a.reports.some((r) => r.kind === "append-tree" && r.tag === a.pendingRun);
  const out = new Set<string>();
  for (const [id, entry] of Object.entries(a.snapshot)) {
    const known = a.ledger[id];
    if (entry.blockId !== "" || !known || live.has(id) || overflow) continue;
    if (appendRejected && known.run === a.pendingRun) continue;
    if ((trashed.get(id) ?? []).some((b) => !known.trashed.includes(b))) out.add(id);
  }
  return out;
}

/** The ledger to save: a record for each task pulled now, the old ones only while their entry still waits for a block. */
export function nextLedger(prev: PullLedger, snapshot: Snapshot, pulled: string[], trashed: Map<string, string[]>, runId: string): PullLedger {
  const out: PullLedger = {};
  for (const [id, e] of Object.entries(snapshot)) if (e.blockId === "" && prev[id]) out[id] = prev[id];
  for (const id of pulled) if (snapshot[id]?.blockId === "") out[id] = { run: runId, trashed: trashed.get(id) ?? [] };
  return out;
}
