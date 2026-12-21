import type { PluginContext } from "@outl/plugin-sdk";
import type { Config, Direction } from "./model";

const DIRECTIONS: readonly Direction[] = ["both", "push", "pull"];

interface RawConfig {
  direction?: unknown;
  doingLabel?: unknown;
  projects?: unknown;
  namespace?: unknown;
  deleteLimit?: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Read and normalize the plugin config, applying defaults for anything missing or invalid. */
export function readConfig(ctx: PluginContext): Config {
  const raw = (ctx.config.get<RawConfig>() ?? {}) as RawConfig;

  const dir = str(raw.direction).toLowerCase();
  const direction = (DIRECTIONS as readonly string[]).includes(dir) ? (dir as Direction) : "both";

  const projects = Array.isArray(raw.projects)
    ? raw.projects.map((p) => str(p).toLowerCase()).filter((p) => p !== "")
    : [];

  const namespace = str(raw.namespace).replace(/^\/+|\/+$/g, "") || "todoist";

  const limit = typeof raw.deleteLimit === "number" && Number.isFinite(raw.deleteLimit) ? raw.deleteLimit : 5;

  return {
    direction,
    doingLabel: str(raw.doingLabel) || "doing",
    projects,
    namespace,
    deleteLimit: Math.max(0, Math.floor(limit)),
  };
}
