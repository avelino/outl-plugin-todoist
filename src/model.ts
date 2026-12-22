import type { MoveTarget, TreeNode } from "@outl/plugin-sdk";

export type State = "TODO" | "DOING" | "DONE";
export type Direction = "both" | "push" | "pull";

export interface Config {
  direction: Direction;
  doingLabel: string;
  projects: string[]; // lowercase project names; empty = all
  namespace: string;
  deleteLimit: number;
}

/** The fields both sides share, normalized. Equality of two TaskFields is JSON equality. */
export interface TaskFields {
  content: string;
  state: State;
  scheduled: string | null; // "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM"
  deadline: string | null; // "YYYY-MM-DD"
  repeat: string | null; // Todoist due.string, only when recurring
  priority: 1 | 2 | 3 | 4; // UI notation: 1 = p1 = most urgent, 4 = default
  labels: string[]; // sorted, unique, without the doing label
}

/** Where a task sits, in Todoist ids. */
export interface Placement {
  projectId: string;
  sectionId: string | null;
  parentId: string | null;
}

export interface LocalPage {
  slug: string;
  title: string; // e.g. "todoist/casa/mercado"
  path: string[]; // title minus namespace, split on "/": ["casa", "mercado"]
  projectId: string | null; // page prop todoist-project-id
  archived: boolean; // page prop todoist-archived == "true"
}

export interface LocalSection {
  blockId: string;
  pageSlug: string;
  name: string;
  sectionId: string | null;
}

export interface LocalTask {
  blockId: string;
  pageSlug: string;
  todoistId: string | null;
  fields: TaskFields;
  parentBlockId: string | null; // nearest ancestor that is a task
  sectionBlockId: string | null; // nearest ancestor that is a section block
  depth: number; // 0 = no task ancestor
  notes: string[]; // direct children that are not tasks: the user's own notes
}

export interface LocalState {
  pages: LocalPage[];
  sections: LocalSection[];
  tasks: LocalTask[];
}

export interface RemoteProject {
  id: string;
  name: string;
  parentId: string | null;
  isInbox: boolean;
  isArchived: boolean;
  isDeleted: boolean;
}
export interface RemoteSection {
  id: string;
  name: string;
  projectId: string;
  isDeleted: boolean;
}
export interface RemoteTask {
  id: string;
  fields: TaskFields;
  placement: Placement;
  updatedAt: string; // ISO
  isRecurring: boolean;
  isDeleted: boolean;
  /** What Todoist holds for the due besides the date: a date change must send it back, or the recurrence loses it. Absent in stores saved before it existed. */
  due?: { string: string | null; lang: string | null; timezone: string | null };
}
export interface RemoteState {
  projects: Record<string, RemoteProject>;
  sections: Record<string, RemoteSection>;
  tasks: Record<string, RemoteTask>; // includes closed (state DONE) tasks we have seen
}

export interface SnapshotEntry {
  blockId: string;
  fields: TaskFields;
  placement: Placement;
  updatedAt: string;
  /** The run sent the recurrence text alone: the date the block holds is still to be sent. */
  dateOwed?: true;
}
export type Snapshot = Record<string, SnapshotEntry>; // keyed by Todoist task id

/**
 * What one run asked the host to write into a block (a pull, a move or a link), kept with the run id
 * until the next run. The host may skip a write when the user edited the block meanwhile and reports
 * it through `ctx.writes.rejected()`; the next run puts `prev` back for exactly those writes.
 */
export interface PendingPull {
  id: string; // Todoist task id (a temp id inside a plan)
  blockId: string;
  prev: SnapshotEntry | null; // the entry before this run
  link: boolean; // the run wrote the todoist-id prop
  fields: Partial<TaskFields>; // pulled fields and the value written for each
  move: MoveTarget | null; // pulled placement change
  deleted?: boolean; // the run mirrored a Todoist delete: `prev` is the entry it removed, put back if the block delete was skipped
}

/**
 * A section or project link written by one run (a `todoist-section-id` block prop or a
 * `todoist-project-id` page prop), kept with the run id. When the host reports the write as rejected,
 * the next run writes the same link again instead of recreating the section or project.
 */
export interface PendingLink {
  blockId?: string; // section block
  slug?: string; // project page
  key: "todoist-section-id" | "todoist-project-id";
  id: string; // the real Todoist id
}

/**
 * What one run was about to send for a task. Written to storage before the request and cleared when
 * the run saves its store, so a response that never came back leaves it behind for the next run.
 * A `push` carries only the fields (and the placement, when a move was sent) that differed; an `add`
 * carries everything the task was created with. A placement ref that was a temp id of that run is
 * `TEMP_REF`: it names a real thing the next run cannot recognize.
 */
export interface OutboxEntry {
  kind: "add" | "push";
  id: string; // Todoist task id; the temp id for an add
  blockId: string;
  fields: Partial<TaskFields>;
  placement: Placement | null;
  /** An add: Todoist answered a resend with "ok" and no temp id, so the first send did create the task. */
  landed?: boolean;
  /**
   * A push that closed a recurring task: the date of the occurrence it closed. Null when the recurrence went
   * out in the same request with no date, so Todoist chose one the plugin has not seen.
   */
  closing?: string | null;
  /** A push that sent the recurrence text alone: the date the block holds was not sent, and is owed. */
  dateLater?: true;
}

export interface TodoistCommand {
  type: string;
  uuid: string;
  temp_id?: string;
  args: Record<string, unknown>;
}

export type OutlIntent =
  /** `ifFailed`: a recurring close resets the block, but only once Todoist took the close; if that command failed, `text` is written instead. */
  | { kind: "edit"; blockId: string; text: string; ifFailed?: { uuid: string; text: string } }
  | { kind: "setProp"; blockId: string; key: string; value: string | null }
  | { kind: "setPageProp"; slug: string; key: string; value: string | null }
  | { kind: "appendToPage"; slug: string; tree: TreeNode[] }
  | { kind: "appendToBlock"; blockId: string; tree: TreeNode[] }
  | { kind: "move"; blockId: string; target: MoveTarget }
  | { kind: "delete"; blockId: string }
  | { kind: "setPropFromTemp"; blockId: string; key: string; tempId: string }
  | { kind: "setPagePropFromTemp"; slug: string; key: string; tempId: string };

export interface Conflict {
  todoistId: string;
  field: string;
  local: unknown;
  remote: unknown;
  winner: "outl" | "todoist";
}

export interface SyncPlan {
  commands: TodoistCommand[];
  intents: OutlIntent[];
  /** Next snapshot if every command succeeds. */
  snapshot: Snapshot;
  /** uuid -> Todoist id (or temp id) whose snapshot entry depends on that command. */
  commandOwners: Record<string, string>;
  conflicts: Conflict[];
  skippedDeletes: { outl: number; todoist: number };
  counts: { created: number; updated: number; deleted: number; closed: number; notSent: number };
  /** Recurring tasks whose block is gone: the plugin leaves the task alone (only Todoist ends a recurrence). */
  recurringKept: string[];
  /** Pulls and links whose landing the next run verifies. */
  pending: PendingPull[];
  /** Next project-name base (Todoist project id -> name agreed at this sync). */
  projectNames: Record<string, string>;
  /** Task ids appended as new blocks by this plan: their block id is unknown until the next run. */
  pulled: string[];
  /** What the commands of this plan carry, for the outbox. */
  outbox: OutboxEntry[];
}
