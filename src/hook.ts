import type { LogOp, PluginContext } from "@outl/plugin-sdk";
import { readConfig } from "./config";
import { stableUuid } from "./hash";
import type { TaskFields, TodoistCommand } from "./model";
import { loadStore, saveStore } from "./store";
import { syncWrite } from "./todoist/client";
import { contentArgs } from "./todoist/fields";

const HOOK_TIMEOUT_MS = 3000;
const OPS = new Set(["Edit", "SetProp", "Move"]);

/** Only the status change goes out: the next run handles everything else. */
function statusCommands(id: string, prev: TaskFields, next: TaskFields, doingLabel: string): TodoistCommand[] {
  const uuid = (type: string): string => stableUuid(`hook:${Date.now()}:${type}:${id}`);
  const out: TodoistCommand[] = [];
  if (prev.state === "DONE" && next.state !== "DONE") out.push({ type: "item_uncomplete", uuid: uuid("item_uncomplete"), args: { id } });
  const { labels } = contentArgs(next, doingLabel, prev);
  if (labels !== undefined) out.push({ type: "item_update", uuid: uuid("item_update"), args: { id, labels } });
  if (next.state === "DONE" && prev.state !== "DONE") out.push({ type: "item_close", uuid: uuid("item_close"), args: { id } });
  return out;
}

/**
 * Records when a linked block was edited locally (for conflict resolution) and pushes a
 * status change right away. Never throws: a failed push is left to the next run.
 */
export async function handleOp(ctx: PluginContext, op: LogOp): Promise<void> {
  if (!OPS.has(op.kind)) return;
  try {
    const block = await ctx.blocks.get(op.node);
    if (!block?.props?.["todoist-id"]) return;

    const store = await loadStore(ctx);
    store.localEdits[block.id] = Date.now();
    await saveStore(ctx, store);

    if (op.kind !== "Edit" || !op.todo) return;
    const config = readConfig(ctx);
    if (config.direction === "pull") return;
    const id = block.props["todoist-id"];
    const entry = store.snapshot[id];
    if (!entry || entry.fields.state === op.todo) return;
    const token = await ctx.secrets.get("token");
    if (!token) return;

    const next: TaskFields = { ...entry.fields, state: op.todo };
    const commands = statusCommands(id, entry.fields, next, config.doingLabel);
    const res = await syncWrite(ctx, token, commands, HOOK_TIMEOUT_MS);
    const rejected = commands.find((c) => res.status[c.uuid] !== "ok");
    if (rejected) {
      ctx.log.warn(`todoist rejected ${rejected.type} for ${id}, left for the next run`);
      return;
    }
    store.snapshot[id] = { ...entry, fields: next };
    await saveStore(ctx, store);
  } catch (e) {
    ctx.log.warn(`onOp push failed, left for the next run: ${e instanceof Error ? e.message : String(e)}`);
  }
}
