import { norm } from "./merge";
import type { LocalState, OutboxEntry, Placement, RemoteState, RemoteTask, Snapshot, TaskFields } from "./model";

/** A placement ref that was a temp id in the run that wrote the entry: any real id stands for it. */
export const TEMP_REF = "?";

const hasTemp = (p: Placement): boolean => p.projectId === TEMP_REF || p.sectionId === TEMP_REF || p.parentId === TEMP_REF;

const samePlacement = (a: Placement, b: Placement): boolean => a.projectId === b.projectId && a.sectionId === b.sectionId && a.parentId === b.parentId;

/** Does the remote task sit where an add put it? A temp ref matches any real ref; a subtask's section comes from its parent. */
function placedAs(sent: Placement, r: Placement): boolean {
  const ref = (s: string | null, real: string | null): boolean => (s === TEMP_REF ? real !== null : s === real);
  return ref(sent.projectId, r.projectId) && ref(sent.parentId, r.parentId) && (sent.parentId !== null || ref(sent.sectionId, r.sectionId));
}

/** The sent placement with each temp ref replaced by what the remote task shows. */
function resolved(sent: Placement, r: Placement): Placement {
  const ref = (s: string | null, real: string | null): string | null => (s === TEMP_REF ? real : s);
  return { projectId: ref(sent.projectId, r.projectId) as string, sectionId: ref(sent.sectionId, r.sectionId), parentId: ref(sent.parentId, r.parentId) };
}

/** A push that landed: for each field the remote now holds as sent, the sent value is the base. */
function settlePush(e: OutboxEntry, snapshot: Snapshot, remote: RemoteState): void {
  const entry = snapshot[e.id];
  const r = remote.tasks[e.id];
  // A pulled task has no block id in its entry until the next run saves, and the hook may push in between.
  if (!entry || !r || r.isDeleted || (entry.blockId !== "" && entry.blockId !== e.blockId)) return;
  const fields: Record<string, unknown> = { ...entry.fields };
  for (const [k, v] of Object.entries(e.fields)) {
    // A recurring task is always open again, so the state it shows proves nothing was sent. A base that says DONE
    // means this occurrence is counted: losing that closes the next one.
    if (k === "state" && r.isRecurring && entry.fields.state === "DONE") continue;
    if (norm(k, r.fields[k as keyof TaskFields]) === norm(k, v)) fields[k] = v;
  }
  // The base has no date, so nothing in it tells that the closed occurrence is over: it takes the date that was closed.
  // A task that recurs only in Todoist was closed as a plain one, with no date noted: counted, or it could advance twice.
  const closing = e.closing === undefined && e.fields.state === "DONE" && entry.fields.repeat === null ? null : e.closing;
  // A date sent with the close may advance back to the very date the base holds: a task that changed since took both.
  const datedToo = "scheduled" in e.fields && r.updatedAt !== entry.updatedAt;
  if (closing !== undefined && r.isRecurring && (entry.fields.scheduled === null || datedToo)) {
    if (closing === null) fields.state = "DONE";
    else fields.scheduled = closing;
  }
  const placement = e.placement && !hasTemp(e.placement) && samePlacement(e.placement, r.placement) ? e.placement : entry.placement;
  // The text landed and the date did not go with it: Todoist may have re-anchored it, so the block's date is still owed.
  const owed = e.dateLater && r.isRecurring && norm("repeat", r.fields.repeat) === norm("repeat", e.fields.repeat) ? { dateOwed: true as const } : {};
  snapshot[e.id] = { ...entry, fields: fields as unknown as TaskFields, placement, ...owed };
}

/**
 * Priority and labels, which Todoist keeps as sent, tell two tasks of the same content apart. Only a
 * preference: Todoist may have edited the task before the retry, and then it is still the one.
 */
const sameSentFields = (sent: TaskFields, r: TaskFields): boolean => norm("priority", sent.priority) === norm("priority", r.priority) && norm("labels", sent.labels) === norm("labels", r.labels);

/**
 * What a lost response leaves behind. The task a lost `item_add` created is told apart by what was
 * sent (content and placement), never by what the block says now: the user may have typed on since.
 * A task that is deleted now is a candidate only once Todoist has proved the add landed: the task was
 * created and deleted between two syncs, and its block follows the delete.
 */
function candidates(e: OutboxEntry, snapshot: Snapshot, remote: RemoteState, linked: Set<string>, taken: Set<string>): RemoteTask[] {
  const sent = e.fields as TaskFields;
  const place = e.placement as Placement;
  return Object.values(remote.tasks)
    .filter((r) => (e.landed || !r.isDeleted) && !linked.has(r.id) && !taken.has(r.id) && !snapshot[r.id] && r.fields.content === sent.content && placedAs(place, r.placement))
    .sort((a, b) => Number(sameSentFields(sent, b.fields)) - Number(sameSentFields(sent, a.fields)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The previous run sent commands and never saw the answer. For a pushed task whose remote value
 * equals the sent one the sent value becomes the base, so an edit made since is pushed, not
 * a conflict. For a created task the new remote task is linked to its block, with the sent values as
 * base, and the add is not sent again. `unmatched`: adds with no such remote task (the request never arrived,
 * or the task is out of sight) whose block is still there.
 */
export function settleOutbox(a: { entries: OutboxEntry[]; snapshot: Snapshot; remote: RemoteState; local: LocalState }): { snapshot: Snapshot; unmatched: OutboxEntry[] } {
  const snapshot: Snapshot = { ...a.snapshot };
  const linked = new Set(a.local.tasks.flatMap((t) => (t.todoistId ? [t.todoistId] : [])));
  const blocksWithId = new Set(a.local.tasks.filter((t) => t.todoistId).map((t) => t.blockId));
  const taken = new Set<string>();
  const unmatched: OutboxEntry[] = [];
  for (const e of a.entries) if (e.kind === "push") settlePush(e, snapshot, a.remote);
  const adds = a.entries.filter((e) => e.kind === "add").sort((x, y) => (x.blockId < y.blockId ? -1 : x.blockId > y.blockId ? 1 : 0));
  for (const e of adds) {
    if (blocksWithId.has(e.blockId) || Object.values(snapshot).some((s) => s.blockId === e.blockId)) continue;
    const r = candidates(e, snapshot, a.remote, linked, taken)[0];
    if (!r) {
      if (a.local.tasks.some((t) => t.blockId === e.blockId)) unmatched.push(e);
      continue;
    }
    taken.add(r.id);
    // The due went in its own command: it may not have landed, or Todoist may have moved the date. Its base is what it holds.
    const sent = e.fields as TaskFields;
    const fields = sent.repeat !== null ? { ...sent, scheduled: r.fields.scheduled, repeat: r.fields.repeat } : sent;
    snapshot[r.id] = { blockId: e.blockId, fields, placement: resolved(e.placement as Placement, r.placement), updatedAt: r.updatedAt };
  }
  return { snapshot, unmatched };
}

/**
 * What to keep in storage while the request is out: what earlier requests left unsettled (adds as first
 * sent, pushes too: a second lost answer must not erase the first) and this plan's entries.
 */
export function mergeOutbox(carried: OutboxEntry[], planned: OutboxEntry[]): OutboxEntry[] {
  const again = new Set(carried.filter((e) => e.kind === "add").map((e) => e.blockId));
  const kept = new Set(carried.map((e) => JSON.stringify(e)));
  return [...carried, ...planned.filter((e) => !(e.kind === "add" && again.has(e.blockId)) && !kept.has(JSON.stringify(e)))];
}
