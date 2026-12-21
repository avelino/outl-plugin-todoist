import type { OutboxEntry, Snapshot, State } from "./model";

/** What the `onOp` hook pushed for one task: only the state, and when. */
export interface HookPush {
  blockId: string;
  state: State;
  at: number; // ms
  /** The hook is still reading or sending for this push. A push the hook gave up on is not busy: it may or may not have landed. */
  busy?: boolean;
  /** A close of a recurring task: the date of the occurrence, known once the hook read the task (see `OutboxEntry.closing`). */
  closing?: string | null;
}
export type HookPushes = Record<string, HookPush>;

/** The hook's request timeout. */
export const HOOK_TIMEOUT_MS = 3000;

/** A busy hook push younger than this is on the wire: a read and a write, each up to the timeout. Older, its hook is gone. */
export const IN_FLIGHT_MS = 2 * HOOK_TIMEOUT_MS + 500;

/** A run never spans more than minutes: older records are of no use to it. */
const KEEP_MS = 24 * 3600 * 1000;

/** The hook's own storage key, pruned as it is written so it cannot grow without bound. */
export function recordHookPush(all: HookPushes, id: string, blockId: string, state: State, now: number, busy = false, closing?: string | null): HookPushes {
  const out: HookPushes = {};
  for (const [k, p] of Object.entries(all)) if (now - p.at < KEEP_MS) out[k] = p;
  out[id] = { blockId, state, at: now, ...(busy ? { busy } : {}), ...(closing === undefined ? {} : { closing }) };
  return out;
}

/** The hook read the task and is about to close this occurrence. */
export function withClosing(all: HookPushes, id: string, at: number, closing: string | null): HookPushes {
  const p = all[id];
  return p && p.at === at ? { ...all, [id]: { ...p, closing } } : all;
}

/** The hook gave up on a push (an error): it stays recorded for the next run to settle, but nothing is on the wire. */
export function idled(all: HookPushes, id: string, at: number): HookPushes {
  const p = all[id];
  if (!p || p.at !== at) return all;
  const { busy: _busy, ...rest } = p;
  return { ...all, [id]: rest };
}

/** The hook's pushes whose answer was never seen (`hookSent`), as the outbox entries a run settles. */
export function hookSentEntries(sent: HookPushes): OutboxEntry[] {
  return Object.entries(sent).map(([id, p]) => ({ kind: "push", id, blockId: p.blockId, fields: { state: p.state }, placement: null, ...(p.closing === undefined ? {} : { closing: p.closing }) }));
}

/** Forget what a run settled, and only that: a push the hook made since stays. */
export function withoutSettled(now: HookPushes, settled: HookPushes): HookPushes {
  return Object.fromEntries(Object.entries(now).filter(([id, p]) => settled[id]?.at !== p.at));
}

/**
 * A hook push that landed while a run awaited the network is newer than the snapshot the run built from
 * its earlier load: keep its state. A task the run sent a state for itself keeps the run's value (which
 * request Todoist applied last is unknown, and the next run converges either way). `applied`: the tasks whose
 * state came from the hook; a pull of that state the host skipped must not put the old base back over it.
 */
export function applyHookPushes(snapshot: Snapshot, pushes: HookPushes, startedAt: number, sentState: Set<string>): { snapshot: Snapshot; applied: Set<string> } {
  const out: Snapshot = { ...snapshot };
  const applied = new Set<string>();
  for (const [id, p] of Object.entries(pushes)) {
    const entry = out[id];
    if (p.at < startedAt || sentState.has(id) || !entry || entry.blockId !== p.blockId) continue;
    out[id] = { ...entry, fields: { ...entry.fields, state: p.state } };
    applied.add(id);
  }
  return { snapshot: out, applied };
}
