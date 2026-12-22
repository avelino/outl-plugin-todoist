import type { Conflict, Direction, Placement, State, TaskFields } from "./model";
import { parseTime } from "./todoist/fields";

type Side = { fields: TaskFields; placement: Placement };

export interface MergeInput {
  todoistId: string;
  base: Side | null;
  local: Side;
  remote: Side & { updatedAt: string };
  localEditedAt: number | null; // ms, from onOp
  direction: Direction;
  /** The remote task is recurring: Todoist owns its occurrence (state, date, repeat text). */
  recurring: boolean;
  /** The base was written by an add: the plugin has not read this task from Todoist since. */
  baseUnseen?: boolean;
}

export interface MergeResult {
  /** The agreed value; becomes the new base. */
  merged: Side;
  /** Fields where merged != remote. */
  pushFields: (keyof TaskFields)[];
  pushPlacement: boolean;
  /** Fields where merged != local. */
  pullFields: (keyof TaskFields)[];
  pullPlacement: boolean;
  conflicts: Conflict[];
  /** A recurring task was ticked in outl but Todoist moved its date since: no close was sent, the block goes back. */
  completionNotSent: boolean;
}

const FIELDS: (keyof TaskFields)[] = [
  "content",
  "state",
  "scheduled",
  "deadline",
  "repeat",
  "priority",
  "labels",
];

const STATE_RANK: Record<State, number> = { TODO: 0, DOING: 1, DONE: 2 };

/** Fields of a recurring task that merge three-way in every direction: a completion has no other answer to "what happens to the block". */
const OCCURRENCE: readonly string[] = ["state", "scheduled", "repeat"];

/** "Nothing there": a value that is no value (an absent prop, the default priority). */
const absent = (v: unknown): boolean => v === null || v === "" || (Array.isArray(v) && v.length === 0) || v === 4;

export function norm(field: string, v: unknown): string {
  if (field === "placement") {
    // A subtask takes its section from its parent, and Todoist cannot move it to another one.
    const p = v as Placement;
    return JSON.stringify(p.parentId ? { ...p, sectionId: null } : p);
  }
  return JSON.stringify(field === "labels" ? [...(v as string[])].sort() : v);
}

/** Three-way merge of one task. Pure. */
export function mergeTask(input: MergeInput): MergeResult {
  const { base, local, remote, direction } = input;
  const conflicts: Conflict[] = [];
  const remoteMs = parseTime(remote.updatedAt);
  const outlNewer = input.localEditedAt !== null && input.localEditedAt > remoteMs;

  let completionNotSent = false;

  // A DONE closes a recurring task only if the occurrence the user saw is still the open one.
  // Otherwise Todoist already counted it (or moved on): its state wins, the block goes back to TODO.
  function recurringDone(r: State): State {
    // A task created from outl with a repeat and no date: Todoist dated it after the add, and the plugin has not seen that date, so nothing moved.
    const undated = base !== null && input.baseUnseen === true && base.fields.scheduled === null;
    const seen = base !== null && base.fields.state !== "DONE" && (undated || base.fields.scheduled === remote.fields.scheduled);
    if (seen) return "DONE";
    completionNotSent = base !== null && base.fields.state !== "DONE";
    return r;
  }

  // Returns the agreed value for one field (placement counts as one field).
  function pick<T>(name: string, l: T, r: T, b: T | undefined): T {
    const recurring = input.recurring && OCCURRENCE.includes(name);
    if (direction === "push" && !recurring) return l;
    if (direction === "pull") return r;
    const ln = norm(name, l);
    const rn = norm(name, r);
    if (ln === rn) return l;
    if (recurring && name !== "state" && absent(l)) return r; // absence is not a change
    if (recurring && name === "state" && (l as State) === "DONE" && (r as State) !== "DONE") return recurringDone(r as State) as T;
    if (b !== undefined) {
      const bn = norm(name, b);
      if (ln !== bn && rn === bn) return l;
      if (rn !== bn && ln === bn) return r;
    } else if (name !== "content" && name !== "state" && name !== "placement") {
      if (absent(l) !== absent(r)) return absent(l) ? r : l;
    }
    const outlWins = name === "state" ? STATE_RANK[l as State] > STATE_RANK[r as State] : outlNewer;
    conflicts.push({
      todoistId: input.todoistId,
      field: name,
      local: l,
      remote: r,
      winner: outlWins ? "outl" : "todoist",
    });
    return outlWins ? l : r;
  }

  const mergedFields = { ...local.fields } as Record<string, unknown>;
  for (const f of FIELDS) {
    mergedFields[f] = pick<unknown>(f, local.fields[f], remote.fields[f], base?.fields[f]);
  }
  const placement = pick<Placement>("placement", local.placement, remote.placement, base?.placement);
  const fieldsOut = mergedFields as unknown as TaskFields;

  const differs = (f: keyof TaskFields, other: TaskFields) =>
    norm(f, fieldsOut[f]) !== norm(f, other[f]);

  return {
    merged: { fields: fieldsOut, placement },
    pushFields: FIELDS.filter((f) => differs(f, remote.fields)),
    pushPlacement: norm("placement", placement) !== norm("placement", remote.placement),
    pullFields: FIELDS.filter((f) => differs(f, local.fields)),
    pullPlacement: norm("placement", placement) !== norm("placement", local.placement),
    conflicts,
    completionNotSent,
  };
}
