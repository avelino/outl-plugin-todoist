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
  due?: { date: string; is_recurring?: boolean; string?: string; lang?: string | null; timezone?: string | null } | null;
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
      deadline: item.deadline?.date.slice(0, 10) ?? null,
      repeat: recurring ? (item.due?.string ?? null) : null,
      priority: priorityFromApi(item.priority),
      labels,
    },
    placement: { projectId: item.project_id, sectionId: item.section_id ?? null, parentId: item.parent_id ?? null } satisfies Placement,
    updatedAt: item.updated_at ?? "",
    isRecurring: recurring,
    isDeleted: item.is_deleted === true,
    ...(item.due ? { due: { string: item.due.string ?? null, lang: item.due.lang ?? null, timezone: item.due.timezone ?? null } } : {}),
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
  // The text always goes alone: Todoist validates it that way, and the date follows once the text is the base.
  if (f.repeat) return { string: f.repeat };
  return { date: withSeconds(f.scheduled as string) };
}

/** The recurrence text of a new task: it goes in an update of its own after the add, so a refused text cannot take the add with it. */
export const firstDueArg = (f: TaskFields): Record<string, unknown> => ({ string: f.repeat });

/** The recurrence text is new to Todoist: it goes alone, and the date waits for the run after. */
const firstRecurrence = (f: TaskFields, r: RemoteTask | null): boolean => f.repeat !== null && f.repeat !== (r?.fields.repeat ?? null);

/** The date the block holds that a text-only due would let Todoist move: false when nothing is owed. */
export function dateOwed(f: TaskFields, r: RemoteTask | null): boolean {
  return firstRecurrence(f, r) && f.scheduled !== null && (!r || !r.isRecurring || f.scheduled !== r.fields.scheduled);
}

/**
 * The due of a task Todoist already holds as recurring. A date alone would end the recurrence, and
 * Todoist reads a date that comes without its language or timezone in the user's own, so both go back.
 * Text changed: the text alone (Todoist parses it and refuses what it cannot read, the old recurrence
 * stays). No text to send: no due at all.
 */
function recurringDueArg(f: TaskFields, prev: TaskFields, r: RemoteTask): Record<string, unknown> | undefined {
  if (!f.repeat) return undefined;
  const keep: Record<string, unknown> = {};
  if (r.due?.lang) keep.lang = r.due.lang;
  if (r.due?.timezone) keep.timezone = r.due.timezone;
  if (f.repeat !== prev.repeat) return { string: f.repeat, ...keep };
  if (f.scheduled === prev.scheduled || !f.scheduled) return undefined;
  return { string: f.repeat, date: withSeconds(f.scheduled), is_recurring: true, ...keep };
}

function labelsArg(f: TaskFields, doingLabel: string): string[] {
  return f.state === "DOING" && !f.labels.includes(doingLabel) ? [...f.labels, doingLabel] : f.labels;
}

/**
 * Args for item_add (prev null: every key, `due` only when set and with no recurrence text: see `firstDueArg`) or item_update
 * (only keys that differ from prev). TODO/DOING <-> DONE is item_close/item_uncomplete,
 * not expressed here: state only decides the doing label. `remote`: the task as Todoist holds it, for
 * the due of one that already recurs.
 */
export function contentArgs(fields: TaskFields, doingLabel: string, prev: TaskFields | null, remote?: RemoteTask): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const deadline = fields.deadline ? { date: fields.deadline } : null;
  const labels = labelsArg(fields, doingLabel);
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

  if (!prev || fields.content !== prev.content) out.content = fields.content;
  if (prev && remote?.isRecurring) {
    const due = recurringDueArg(fields, prev, remote);
    if (due) out.due = due;
  } else {
    const due = dueArg(fields);
    if (!prev ? due !== null && !fields.repeat : !same(due, dueArg(prev))) out.due = due;
  }
  if (!prev || fields.priority !== prev.priority) out.priority = priorityToApi(fields.priority);
  if (!prev || !same(labels, labelsArg(prev, doingLabel))) out.labels = labels;
  if (!prev || fields.deadline !== prev.deadline) out.deadline = deadline;
  return out;
}

/** Todoist sends 6 fractional digits; ISO 8601 parsing only promises 3, so cut to milliseconds. */
export function parseTime(iso: string): number {
  return Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));
}
