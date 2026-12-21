import type { Conflict, Placement, State, TaskFields } from "./model";

type Side = { fields: TaskFields; placement: Placement };

export interface MergeInput {
  todoistId: string;
  base: Side | null;
  local: Side;
  remote: Side & { updatedAt: string };
  localEditedAt: number | null; // ms, from onOp
  direction: "both" | "push" | "pull";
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

function norm(field: string, v: unknown): string {
  return JSON.stringify(field === "labels" ? [...(v as string[])].sort() : v);
}

/** Three-way merge of one task. Pure. */
export function mergeTask(input: MergeInput): MergeResult {
  const { base, local, remote, direction } = input;
  const conflicts: Conflict[] = [];
  const remoteMs = Date.parse(remote.updatedAt);
  const outlNewer = input.localEditedAt !== null && input.localEditedAt > remoteMs;

  // Returns the agreed value for one field (placement counts as one field).
  function pick<T>(name: string, l: T, r: T, b: T | undefined): T {
    if (direction === "push") return l;
    if (direction === "pull") return r;
    const ln = norm(name, l);
    const rn = norm(name, r);
    if (ln === rn) return l;
    if (b !== undefined) {
      const bn = norm(name, b);
      if (ln !== bn && rn === bn) return l;
      if (rn !== bn && ln === bn) return r;
    }
    let outlWins = outlNewer;
    if (name === "state") {
      outlWins = STATE_RANK[l as State] > STATE_RANK[r as State];
    }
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
  };
}
