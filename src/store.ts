import type { PluginContext } from "@outl/plugin-sdk";
import type { OutboxEntry, PendingLink, PendingPull, RemoteState, Snapshot } from "./model";
import { emptyRemote } from "./todoist/state";
import type { PullLedger } from "./trash";

export interface Store {
  syncToken: string;
  remote: RemoteState;
  snapshot: Snapshot;
  localEdits: Record<string, number>; // blockId -> ms of the last local edit
  runCount: number;
  projectNames: Record<string, string>; // project id -> name agreed at the last sync
  pending: PendingPull[]; // writes of the last run, to match against what the host reports as rejected
  pendingLinks: PendingLink[]; // section and project links of the same run
  pendingRun: string | null; // the run id that tagged those writes
  pulledTrash: PullLedger; // per task pulled as a new block: the trash it was pulled next to
  outbox: OutboxEntry[]; // what the last request carried; still here when its answer never came back
  recurringKept: string[]; // recurring tasks whose block is gone and that the plugin left alone, so that it says so once
  schema: number; // 2: `remote` tasks keep their due text, language and timezone
}

export const SCHEMA = 2;

export async function loadStore(ctx: PluginContext): Promise<Store> {
  const get = async <T>(key: string, fallback: T): Promise<T> => (await ctx.storage.get<T>(key)) ?? fallback;
  return {
    syncToken: await get("syncToken", "*"),
    remote: await get("remote", emptyRemote()),
    snapshot: await get("snapshot", {}),
    localEdits: await get("localEdits", {}),
    runCount: await get("runCount", 0),
    projectNames: await get("projectNames", {}),
    pending: await get("pending", []),
    pendingLinks: await get("pendingLinks", []),
    pendingRun: await get("pendingRun", null),
    pulledTrash: await get("pulledTrash", {}),
    outbox: await get("outbox", []),
    recurringKept: await get("recurringKept", []),
    schema: await get("schema", 1),
  };
}

export async function saveStore(ctx: PluginContext, store: Store): Promise<void> {
  for (const key of Object.keys(store) as (keyof Store)[]) await ctx.storage.set(key, store[key]);
}
