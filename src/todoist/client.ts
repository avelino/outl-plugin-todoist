import type { FetchOptions, FetchResponse, PluginContext } from "@outl/plugin-sdk";
import type { TodoistCommand } from "../model";
import type { TodoistItem, TodoistProjectJson, TodoistSectionJson } from "./fields";

const BASE = "https://api.todoist.com/api/v1";
const MAX_COMMANDS = 100;

export interface SyncReadResult {
  fullSync: boolean;
  syncToken: string;
  items: TodoistItem[];
  projects: TodoistProjectJson[];
  sections: TodoistSectionJson[];
}
export interface SyncWriteResult {
  status: Record<string, "ok" | { error: string; error_code?: number }>;
  tempIds: Record<string, string>;
}

export class TodoistError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number | null,
  ) {
    super(message);
    this.name = "TodoistError";
  }
}

/** application/x-www-form-urlencoded by hand: Boa has no URLSearchParams. */
export function encodeForm(params: Record<string, string>): string {
  return Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join("&");
}

async function errorFrom(res: FetchResponse, what: string): Promise<TodoistError> {
  let retryAfter: number | null = null;
  let detail = "";
  try {
    detail = await res.text();
    const n = Number(JSON.parse(detail)?.error_extra?.retry_after);
    if (Number.isFinite(n)) retryAfter = n;
  } catch {
    // body is not JSON: keep the raw text as detail
  }
  if (retryAfter === null) {
    const h = Number(res.headers["retry-after"] ?? res.headers["Retry-After"]);
    if (Number.isFinite(h)) retryAfter = h;
  }
  return new TodoistError(`todoist ${what}: HTTP ${res.status} ${detail.slice(0, 200)}`.trim(), res.status, retryAfter);
}

async function postSync<T>(ctx: PluginContext, token: string, params: Record<string, string>, timeoutMs: number): Promise<T> {
  const opts: FetchOptions = {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeForm(params),
    timeoutMs,
  };
  const res = await ctx.net.fetch(`${BASE}/sync`, opts);
  if (!res.ok) throw await errorFrom(res, "sync");
  return res.json<T>();
}

interface RawRead {
  full_sync?: boolean;
  sync_token: string;
  items?: TodoistItem[];
  projects?: TodoistProjectJson[];
  sections?: TodoistSectionJson[];
}

export async function syncRead(ctx: PluginContext, token: string, syncToken: string, timeoutMs: number): Promise<SyncReadResult> {
  const raw = await postSync<RawRead>(
    ctx,
    token,
    { sync_token: syncToken, resource_types: JSON.stringify(["projects", "sections", "items"]) },
    timeoutMs,
  );
  return {
    fullSync: raw.full_sync === true,
    syncToken: raw.sync_token,
    items: raw.items ?? [],
    projects: raw.projects ?? [],
    sections: raw.sections ?? [],
  };
}

export async function syncWrite(ctx: PluginContext, token: string, commands: TodoistCommand[], timeoutMs: number): Promise<SyncWriteResult> {
  const out: SyncWriteResult = { status: {}, tempIds: {} };
  for (let i = 0; i < commands.length; i += MAX_COMMANDS) {
    const raw = await postSync<{ sync_status?: SyncWriteResult["status"]; temp_id_mapping?: Record<string, string> }>(
      ctx,
      token,
      { sync_token: "*", resource_types: "[]", commands: JSON.stringify(commands.slice(i, i + MAX_COMMANDS)) },
      timeoutMs,
    );
    Object.assign(out.status, raw.sync_status);
    Object.assign(out.tempIds, raw.temp_id_mapping);
  }
  return out;
}

export async function getTask(ctx: PluginContext, token: string, id: string, timeoutMs: number): Promise<TodoistItem | null> {
  const res = await ctx.net.fetch(`${BASE}/tasks/${encodeURIComponent(id)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await errorFrom(res, "get task");
  return res.json<TodoistItem>();
}
