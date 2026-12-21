import type { PluginContext } from "@outl/plugin-sdk";
import type { OutlIntent, SyncPlan } from "./model";
import { syncWrite } from "./todoist/client";

export interface ApplyResult {
  failedUuids: string[];
  tempIds: Record<string, string>;
}

/** Send the commands, then emit every outl intent. Writes are buffered by the host and land after the handler returns. */
export async function applyPlan(ctx: PluginContext, token: string, plan: SyncPlan, timeoutMs: number): Promise<ApplyResult> {
  const result: ApplyResult = { failedUuids: [], tempIds: {} };
  if (plan.commands.length > 0) {
    const res = await syncWrite(ctx, token, plan.commands, timeoutMs);
    result.tempIds = res.tempIds;
    for (const c of plan.commands) {
      const s = res.status[c.uuid];
      if (s === "ok") continue;
      result.failedUuids.push(c.uuid);
      ctx.log.warn(`todoist rejected ${c.type} ${c.uuid}: ${typeof s === "object" ? s.error : "no status"}`);
    }
  }
  const failed = new Set(result.failedUuids);
  for (const intent of plan.intents) await emit(ctx, intent, result.tempIds, failed);
  return result;
}

async function emit(ctx: PluginContext, intent: OutlIntent, tempIds: Record<string, string>, failed: Set<string>): Promise<void> {
  switch (intent.kind) {
    case "edit":
      return ctx.blocks.edit(intent.blockId, intent.ifFailed && failed.has(intent.ifFailed.uuid) ? intent.ifFailed.text : intent.text);
    case "setProp":
      return ctx.blocks.setProp(intent.blockId, intent.key, intent.value);
    case "setPageProp":
      return ctx.page.setProp(intent.slug, intent.key, intent.value);
    case "appendToPage":
      // appendTree creates the page; an empty tree needs an explicit create.
      return intent.tree.length > 0 ? ctx.page.appendTree(intent.slug, intent.tree) : ctx.page.create(intent.slug);
    case "appendToBlock":
      return ctx.blocks.appendTree(intent.blockId, intent.tree);
    case "move":
      return ctx.blocks.move(intent.blockId, intent.target);
    case "delete":
      return ctx.blocks.delete(intent.blockId);
    case "setPropFromTemp": {
      const id = tempIds[intent.tempId];
      if (!id) return ctx.log.warn(`no todoist id for temp ${intent.tempId}, skipping ${intent.key} on block ${intent.blockId}`);
      return ctx.blocks.setProp(intent.blockId, intent.key, id);
    }
    case "setPagePropFromTemp": {
      const id = tempIds[intent.tempId];
      if (!id) return ctx.log.warn(`no todoist id for temp ${intent.tempId}, skipping ${intent.key} on page ${intent.slug}`);
      return ctx.page.setProp(intent.slug, intent.key, id);
    }
  }
}
