import type { PluginContext } from "@outl/plugin-sdk";

// Local shim for `ctx.writes` (outl API 1.2). The SDK pinned in package.json predates it.
// Remove this file and import the types from "@outl/plugin-sdk" once the pin includes `WritesApi`.
export type WriteKind =
  | "edit-text"
  | "create-under"
  | "create-after"
  | "move"
  | "toggle-todo"
  | "delete"
  | "ensure-page"
  | "instantiate-template"
  | "append-tree"
  | "set-prop";
export type RejectReason = "stale" | "denied" | "failed" | "abandoned" | "overflow";
export interface RejectedWrite {
  seq: number;
  tag: string | null;
  kind: WriteKind;
  block?: string;
  page?: string;
  key?: string;
  reason: RejectReason;
  message: string;
}
export interface WritesApi {
  /** Stamps later writes of this turn. Resets every turn. */
  tag(label: string | null): void;
  /** Writes the host did not apply, as of the start of the turn, in seq order. */
  rejected(): RejectedWrite[];
  /** Forget every entry with seq <= upToSeq. Committed only when the turn ends without throwing. */
  ack(upToSeq: number): void;
}

/** `ctx.writes`, or undefined on a host older than API 1.2 (no released host skips stale writes). */
export function writesOf(ctx: PluginContext): WritesApi | undefined {
  const w = (ctx as PluginContext & { writes?: Partial<WritesApi> }).writes;
  return typeof w?.rejected === "function" ? (w as WritesApi) : undefined;
}
