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
}
export type Snapshot = Record<string, SnapshotEntry>; // keyed by Todoist task id

export interface TodoistCommand {
  type: string;
  uuid: string;
  temp_id?: string;
  args: Record<string, unknown>;
}

export type OutlIntent =
  | { kind: "edit"; blockId: string; text: string }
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
  counts: { created: number; updated: number; deleted: number; closed: number };
  /** Next project-name base (Todoist project id -> name agreed at this sync). */
  projectNames: Record<string, string>;
}
