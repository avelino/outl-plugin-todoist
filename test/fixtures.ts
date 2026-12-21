import type {
  Config,
  LocalPage,
  LocalSection,
  LocalTask,
  RemoteProject,
  RemoteSection,
  RemoteTask,
  SnapshotEntry,
  TaskFields,
} from "../src/model";
import type { PlanInput } from "../src/plan";

export const UPDATED = "2026-01-01T00:00:00Z";

export const fields = (o: Partial<TaskFields> = {}): TaskFields => ({
  content: "a",
  state: "TODO",
  scheduled: null,
  deadline: null,
  repeat: null,
  priority: 4,
  labels: [],
  ...o,
});

export const config = (o: Partial<Config> = {}): Config => ({
  direction: "both",
  doingLabel: "doing",
  projects: [],
  namespace: "todoist",
  deleteLimit: 5,
  ...o,
});

export const page = (o: Partial<LocalPage> = {}): LocalPage => ({
  slug: "todoist-casa",
  title: "todoist/casa",
  path: ["casa"],
  projectId: "p1",
  archived: false,
  ...o,
});

export const section = (o: Partial<LocalSection> = {}): LocalSection => ({
  blockId: "s-b1",
  pageSlug: "todoist-casa",
  name: "Frutas",
  sectionId: null,
  ...o,
});

export const task = (o: Partial<Omit<LocalTask, "fields">> & { fields?: Partial<TaskFields> } = {}): LocalTask => ({
  blockId: "b1",
  pageSlug: "todoist-casa",
  todoistId: null,
  parentBlockId: null,
  sectionBlockId: null,
  depth: 0,
  notes: [],
  ...o,
  fields: fields(o.fields),
});

export const rproject = (o: Partial<RemoteProject> = {}): RemoteProject => ({
  id: "p1",
  name: "Casa",
  parentId: null,
  isInbox: false,
  isArchived: false,
  isDeleted: false,
  ...o,
});

export const rsection = (o: Partial<RemoteSection> = {}): RemoteSection => ({
  id: "s1",
  name: "Frutas",
  projectId: "p1",
  isDeleted: false,
  ...o,
});

export const rtask = (
  o: Partial<Omit<RemoteTask, "fields" | "placement">> & {
    fields?: Partial<TaskFields>;
    placement?: Partial<RemoteTask["placement"]>;
  } = {},
): RemoteTask => ({
  id: "t1",
  updatedAt: UPDATED,
  isRecurring: false,
  isDeleted: false,
  ...o,
  fields: fields(o.fields),
  placement: { projectId: "p1", sectionId: null, parentId: null, ...o.placement },
});

export const snap = (o: Partial<Omit<SnapshotEntry, "fields">> & { fields?: Partial<TaskFields> } = {}): SnapshotEntry => ({
  blockId: "b1",
  updatedAt: UPDATED,
  placement: { projectId: "p1", sectionId: null, parentId: null },
  ...o,
  fields: fields(o.fields),
});

/** Defaults: one linked page "casa" (p1) and its remote project; tests override what they care about. */
export function input(o: {
  pages?: LocalPage[];
  sections?: LocalSection[];
  tasks?: LocalTask[];
  projects?: RemoteProject[];
  rsections?: RemoteSection[];
  rtasks?: RemoteTask[];
  snapshot?: Record<string, SnapshotEntry>;
  config?: Partial<Config>;
  localEdits?: Record<string, number>;
  projectNames?: Record<string, string>;
  missingBlocks?: string[];
  deletedPulls?: string[];
  recurringKept?: string[];
  heldAdds?: string[];
  retryDeletes?: boolean;
} = {}): PlanInput {
  const by = <T extends { id: string }>(xs: T[]): Record<string, T> => Object.fromEntries(xs.map((x) => [x.id, x]));
  return {
    local: { pages: o.pages ?? [page()], sections: o.sections ?? [], tasks: o.tasks ?? [] },
    remote: { projects: by(o.projects ?? [rproject()]), sections: by(o.rsections ?? []), tasks: by(o.rtasks ?? []) },
    snapshot: o.snapshot ?? {},
    config: config(o.config),
    localEdits: o.localEdits ?? {},
    projectNames: o.projectNames ?? {},
    missingBlocks: new Set(o.missingBlocks ?? []),
    runId: "run1",
    relinks: [],
    deletedPulls: new Set(o.deletedPulls ?? []),
    heldAdds: new Set(o.heldAdds ?? []),
    recurringKept: o.recurringKept ?? [],
    retryDeletes: o.retryDeletes ?? true,
  };
}
