import type { PluginContext } from "@outl/plugin-sdk";
import type { RemoteState, Snapshot } from "./model";
import { emptyRemote } from "./todoist/state";

export interface Store {
  syncToken: string;
  remote: RemoteState;
  snapshot: Snapshot;
  localEdits: Record<string, number>; // blockId -> ms of the last local edit
  runCount: number;
  projectNames: Record<string, string>; // project id -> name agreed at the last sync
}

export async function loadStore(ctx: PluginContext): Promise<Store> {
  const get = async <T>(key: string, fallback: T): Promise<T> => (await ctx.storage.get<T>(key)) ?? fallback;
  return {
    syncToken: await get("syncToken", "*"),
    remote: await get("remote", emptyRemote()),
    snapshot: await get("snapshot", {}),
    localEdits: await get("localEdits", {}),
    runCount: await get("runCount", 0),
    projectNames: await get("projectNames", {}),
  };
}

export async function saveStore(ctx: PluginContext, store: Store): Promise<void> {
  for (const key of Object.keys(store) as (keyof Store)[]) await ctx.storage.set(key, store[key]);
}
