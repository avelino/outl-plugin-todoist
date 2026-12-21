import type { Placement, RemoteProject, RemoteSection, RemoteTask, State, TaskFields } from "../model";

/** Todoist API v1 JSON shapes, only the fields the plugin reads. */
export interface TodoistItem {
  id: string;
  content: string;
  project_id: string;
  section_id?: string | null;
  parent_id?: string | null;
  labels?: string[];
  priority?: number; // 1 = default ... 4 = most urgent (UI p1)
  due?: { date: string; is_recurring?: boolean; string?: string } | null;
  deadline?: { date: string } | null;
  checked: boolean;
  is_deleted?: boolean;
  updated_at?: string;
}
export interface TodoistProjectJson {
  id: string;
  name: string;
  parent_id?: string | null;
  inbox_project?: boolean;
  is_archived?: boolean;
  is_deleted?: boolean;
}
export interface TodoistSectionJson {
  id: string;
  name: string;
  project_id: string;
  is_deleted?: boolean;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** "YYYY-MM-DD" stays; floating stays; an instant (Z or offset) becomes local "YYYY-MM-DDTHH:MM". */
function scheduledFromDue(date: string): string {
  if (!date.includes("T")) return date;
  if (/(Z|[+-]\d\d:?\d\d)$/.test(date)) {
    const d = new Date(date);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return date.slice(0, 16);
}

const priorityFromApi = (p: number | undefined): TaskFields["priority"] => {
  const ui = 5 - (p ?? 1);
  return (ui >= 1 && ui <= 4 ? ui : 4) as TaskFields["priority"];
};
const priorityToApi = (p: TaskFields["priority"]): number => 5 - p;

export function remoteTaskFromItem(item: TodoistItem, doingLabel: string): RemoteTask {
  const labels = [...new Set(item.labels ?? [])].filter((l) => l !== doingLabel).sort();
  const state: State = item.checked ? "DONE" : (item.labels ?? []).includes(doingLabel) ? "DOING" : "TODO";
  const recurring = item.due?.is_recurring === true;
  return {
    id: item.id,
    fields: {
      content: item.content,
      state,
      scheduled: item.due ? scheduledFromDue(item.due.date) : null,
      deadline: item.deadline?.date ?? null,
      repeat: recurring ? (item.due?.string ?? null) : null,
      priority: priorityFromApi(item.priority),
      labels,
    },
    placement: { projectId: item.project_id, sectionId: item.section_id ?? null, parentId: item.parent_id ?? null } satisfies Placement,
    updatedAt: item.updated_at ?? "",
    isRecurring: recurring,
    isDeleted: item.is_deleted === true,
  };
}

export function remoteProjectFromJson(p: TodoistProjectJson): RemoteProject {
  return {
    id: p.id,
    name: p.name,
    parentId: p.parent_id ?? null,
    isInbox: p.inbox_project === true,
    isArchived: p.is_archived === true,
    isDeleted: p.is_deleted === true,
  };
}

export function remoteSectionFromJson(s: TodoistSectionJson): RemoteSection {
  return { id: s.id, name: s.name, projectId: s.project_id, isDeleted: s.is_deleted === true };
}

const withSeconds = (scheduled: string): string => (scheduled.includes("T") ? `${scheduled}:00` : scheduled);

function dueArg(f: TaskFields): Record<string, unknown> | null {
  if (!f.scheduled && !f.repeat) return null;
  if (f.repeat) {
    return f.scheduled
      ? { string: f.repeat, date: withSeconds(f.scheduled), is_recurring: true }
      : { string: f.repeat };
  }
  return { date: withSeconds(f.scheduled as string) };
}

function labelsArg(f: TaskFields, doingLabel: string): string[] {
  return f.state === "DOING" && !f.labels.includes(doingLabel) ? [...f.labels, doingLabel] : f.labels;
}

/**
 * Args for item_add (prev null: every key, `due` only when set) or item_update
 * (only keys that differ from prev). TODO/DOING <-> DONE is item_close/item_uncomplete,
 * not expressed here: state only decides the doing label.
 */
export function contentArgs(fields: TaskFields, doingLabel: string, prev: TaskFields | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const due = dueArg(fields);
  const deadline = fields.deadline ? { date: fields.deadline } : null;
  const labels = labelsArg(fields, doingLabel);
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

  if (!prev || fields.content !== prev.content) out.content = fields.content;
  if (!prev ? due !== null : !same(due, dueArg(prev))) out.due = due;
  if (!prev || fields.priority !== prev.priority) out.priority = priorityToApi(fields.priority);
  if (!prev || !same(labels, labelsArg(prev, doingLabel))) out.labels = labels;
  if (!prev || fields.deadline !== prev.deadline) out.deadline = deadline;
  return out;
}
