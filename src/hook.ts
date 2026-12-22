import type { LogOp, PluginContext } from "@outl/plugin-sdk";
import { readConfig } from "./config";
import { closeUuid, stableUuid } from "./hash";
import type { Snapshot, TaskFields, TodoistCommand } from "./model";
import { HOOK_TIMEOUT_MS, idled, recordHookPush, withClosing, withoutSettled, type HookPushes } from "./hookpush";
import { loadStore } from "./store";
import { getTask, syncWrite } from "./todoist/client";
import { remoteTaskFromItem, type TodoistItem } from "./todoist/fields";

const OPS = new Set(["Edit", "SetProp", "Move"]);

const cmd = (type: string, id: string, args: Record<string, unknown> = {}, uuid?: string): TodoistCommand => ({ type, uuid: uuid ?? stableUuid(`hook:${Date.now()}:${type}:${id}`), args: { id, ...args } });

async function send(ctx: PluginContext, token: string, id: string, commands: TodoistCommand[]): Promise<boolean> {
  if (commands.length === 0) return true;
  const res = await syncWrite(ctx, token, commands, HOOK_TIMEOUT_MS);
  const rejected = commands.find((c) => res.status[c.uuid] !== "ok");
  if (rejected) ctx.log.warn(`todoist rejected ${rejected.type} for ${id}, left for the next run`);
  return !rejected;
}

/**
 * The doing label change, built on the labels Todoist holds now and never on the snapshot's: a label
 * added there since the last run must survive. A reopened task may still carry the label from before
 * it was closed, so reopening reads too.
 */
async function labelCommands(ctx: PluginContext, token: string, id: string, prev: TaskFields, next: TaskFields, doingLabel: string, known: TodoistItem | null): Promise<TodoistCommand[] | null> {
  const reopened = prev.state === "DONE" && next.state !== "DONE";
  if (!reopened && (prev.state === "DOING") === (next.state === "DOING")) return [];
  const item = known ?? (await getTask(ctx, token, id, HOOK_TIMEOUT_MS));
  if (!item) {
    ctx.log.warn(`todoist has no task ${id}, left for the next run`);
    return null;
  }
  const labels = item.labels ?? [];
  if (labels.includes(doingLabel) === (next.state === "DOING")) return [];
  const kept = labels.filter((l) => l !== doingLabel);
  return [cmd("item_update", id, { labels: next.state === "DOING" ? [...kept, doingLabel] : kept })];
}

/**
 * A recurring task is closed only if Todoist still shows the date the block showed: if not, that
 * occurrence was already counted, and the run puts the block right. It is never reopened.
 * A read that fails or finds nothing sends nothing.
 */
async function recurringOccurrence(ctx: PluginContext, token: string, id: string, shown: TaskFields, unseen: boolean, doingLabel: string): Promise<TodoistItem | null> {
  const item = await getTask(ctx, token, id, HOOK_TIMEOUT_MS);
  // Created from outl with no date: the plugin has not seen the date Todoist gave it.
  if (item && ((unseen && shown.scheduled === null) || remoteTaskFromItem(item, doingLabel).fields.scheduled === shown.scheduled)) return item;
  ctx.log.warn(`todoist ${item ? "moved the date of" : "has no"} task ${id}, close left for the next run`);
  return null;
}

/**
 * Only the status change goes out: the next run handles everything else. True when all of it landed.
 * `onClosing` gets the date of the occurrence of a recurring task before its close is sent.
 */
async function pushStatus(ctx: PluginContext, token: string, id: string, prev: TaskFields, unseen: boolean, next: TaskFields, doingLabel: string, onClosing: (date: string | null) => Promise<void>): Promise<boolean> {
  const recurring = prev.repeat !== null;
  // A recurring task completed before is open again with a new date: the base saying DONE is no reason not to close this occurrence.
  const closing = next.state === "DONE" && (prev.state !== "DONE" || recurring);
  const known = recurring && closing ? await recurringOccurrence(ctx, token, id, prev, unseen, doingLabel) : null;
  if (recurring && closing && !known) return false;
  const date = known ? remoteTaskFromItem(known, doingLabel).fields.scheduled : null;
  if (known) await onClosing(date);
  // A completed task may not be readable: reopen it first, then read what labels it holds.
  if (!recurring && prev.state === "DONE" && next.state !== "DONE" && !(await send(ctx, token, id, [cmd("item_uncomplete", id)]))) return false;
  const labels = await labelCommands(ctx, token, id, prev, next, doingLabel, known);
  if (!labels) return false;
  return send(ctx, token, id, [...labels, ...(closing ? [cmd("item_close", id, {}, known ? closeUuid(id, date) : undefined)] : [])]);
}

/**
 * Records when a linked block was edited locally (for conflict resolution) and pushes a
 * status change right away. Never throws: a failed push is left to the next run.
 */
export async function handleOp(ctx: PluginContext, op: LogOp): Promise<void> {
  if (!OPS.has(op.kind)) return;
  let busy: { id: string; at: number } | null = null;
  try {
    const block = await ctx.blocks.get(op.node);
    if (!block?.props?.["todoist-id"]) return;

    // Write only the key this hook owns, read fresh: a run may be saving the rest while this awaits.
    const edits = (await ctx.storage.get<Record<string, number>>("localEdits")) ?? {};
    edits[block.id] = Date.now();
    await ctx.storage.set("localEdits", edits);

    const store = await loadStore(ctx);

    if (op.kind !== "Edit" || !op.todo) return;
    const config = readConfig(ctx);
    if (config.direction === "pull") return;
    const id = block.props["todoist-id"];
    const entry = store.snapshot[id];
    // A recurring task is judged by its date (see pushStatus): its state in the snapshot says nothing about this occurrence.
    if (!entry || (entry.fields.state === op.todo && entry.fields.repeat === null)) return;
    const token = await ctx.secrets.get("token");
    if (!token) return;

    const next: TaskFields = { ...entry.fields, state: op.todo };
    // Recorded before the request: if the answer never comes back, the next run still knows what was sent.
    const at = Date.now();
    await ctx.storage.set("hookSent", recordHookPush((await ctx.storage.get<HookPushes>("hookSent")) ?? {}, id, block.id, next.state, at, true));
    busy = { id, at };
    let closed: string | null | undefined;
    const landed = await pushStatus(ctx, token, id, entry.fields, entry.updatedAt === "", next, config.doingLabel, async (date) => {
      closed = date;
      await ctx.storage.set("hookSent", withClosing((await ctx.storage.get<HookPushes>("hookSent")) ?? {}, id, at, date));
    });
    const sent = (await ctx.storage.get<HookPushes>("hookSent")) ?? {};
    await ctx.storage.set("hookSent", withoutSettled(sent, { [id]: { blockId: block.id, state: next.state, at } }));
    if (!landed) return;
    const snapshot = (await ctx.storage.get<Snapshot>("snapshot")) ?? {};
    // A base with no date takes the one that was closed: the next tick is then judged by it.
    if (snapshot[id]) snapshot[id] = { ...snapshot[id], fields: { ...snapshot[id].fields, state: next.state, scheduled: snapshot[id].fields.scheduled ?? closed ?? null } };
    await ctx.storage.set("snapshot", snapshot);
    // A run that is awaiting the network will save its own copy of the snapshot over this one.
    const pushes = (await ctx.storage.get<HookPushes>("hookPushed")) ?? {};
    await ctx.storage.set("hookPushed", recordHookPush(pushes, id, block.id, next.state, Date.now(), false, closed));
  } catch (e) {
    // Not on the wire any more, so a run is free to close this tick itself if the request never landed.
    if (busy) await ctx.storage.set("hookSent", idled((await ctx.storage.get<HookPushes>("hookSent")) ?? {}, busy.id, busy.at)).catch(() => undefined);
    ctx.log.warn(`onOp push failed, left for the next run: ${e instanceof Error ? e.message : String(e)}`);
  }
}
