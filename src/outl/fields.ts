import type { State, TaskFields } from "../model";

const DATE_RE = /^(?:\[\[(\d{4}-\d{2}-\d{2})\]\]|(\d{4}-\d{2}-\d{2}))(?:\s+(\d{2}:\d{2}))?$/;

function parseDate(raw: string | undefined): string | null {
  const m = DATE_RE.exec((raw ?? "").trim());
  if (!m) return null;
  const date = m[1] ?? m[2];
  return m[3] ? `${date}T${m[3]}` : date;
}

/** Todoist keeps a deadline as a date: a typed time is not part of it. */
const dateOnly = (v: string | null): string | null => (v === null ? null : v.slice(0, 10));

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const [date, time] = value.split("T");
  const d = `[[${date}]]`;
  return time ? `${d} ${time}` : d;
}

function parsePriority(raw: string | undefined): TaskFields["priority"] {
  const m = /^[pP]?([1-4])$/.exec((raw ?? "").trim());
  return m ? (Number(m[1]) as TaskFields["priority"]) : 4;
}

export function parseLabels(raw: string | undefined, doingLabel: string): string[] {
  const labels = (raw ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== doingLabel);
  return [...new Set(labels)].sort();
}

export function fieldsFromBlock(
  text: string,
  todo: State,
  props: Record<string, string>,
  doingLabel: string,
): TaskFields {
  const repeat = (props.repeat ?? "").trim();
  return {
    content: text.trim(),
    state: todo,
    scheduled: parseDate(props.scheduled),
    deadline: dateOnly(parseDate(props.deadline)),
    repeat: repeat === "" ? null : repeat,
    priority: parsePriority(props.priority),
    labels: parseLabels(props.labels, doingLabel),
  };
}

export function blockText(state: State, content: string): string {
  return `${state} ${content}`;
}

/** Prop values to write for a task; null means clear the prop. */
export function fieldProps(fields: TaskFields): Record<string, string | null> {
  return {
    scheduled: formatDate(fields.scheduled),
    deadline: formatDate(fields.deadline),
    repeat: fields.repeat,
    priority: fields.priority === 4 ? null : `p${fields.priority}`,
    labels: fields.labels.length > 0 ? fields.labels.join(", ") : null,
  };
}
