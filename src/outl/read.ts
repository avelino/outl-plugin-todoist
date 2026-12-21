import type { Block, Page, PluginContext } from "@outl/plugin-sdk";
import type { Config, LocalPage, LocalSection, LocalState, LocalTask, Snapshot } from "../model";
import { fieldsFromBlock } from "./fields";

function pathUnder(namespace: string, title: string): string[] | null {
  const prefix = `${namespace.toLowerCase()}/`;
  if (!title.toLowerCase().startsWith(prefix)) return null;
  const path = title.slice(prefix.length).split("/").map((s) => s.trim()).filter((s) => s !== "");
  return path.length > 0 ? path : null;
}

/** The project path of a synced page, or null when the page is out of scope. */
function scopedPath(p: Page, namespace: string): string[] | null {
  if (p.kind === "journal" || p.props?.["todoist-archived"] === "true") return null;
  return pathUnder(namespace, p.title);
}

/** Scan every live namespace page and return its pages, section blocks and task blocks. */
export async function readLocal(ctx: PluginContext, config: Config): Promise<LocalState> {
  const state: LocalState = { pages: [], sections: [], tasks: [] };
  for (const p of await ctx.page.list()) {
    const path = scopedPath(p, config.namespace);
    if (!path) continue;
    if (config.projects.length > 0 && !config.projects.includes(path[0].toLowerCase())) continue;
    const page: LocalPage = {
      slug: p.slug,
      title: p.title,
      path,
      projectId: p.props?.["todoist-project-id"] || null,
      archived: false,
    };
    state.pages.push(page);
    scanPage(page, await ctx.blocks.query({ page: p.slug }), config.doingLabel, state);
  }
  return state;
}

function scanPage(page: LocalPage, blocks: Block[], doingLabel: string, out: LocalState): void {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const hasTaskChild = new Set<string>();
  for (const b of blocks) if (b.todo != null && b.parent) hasTaskChild.add(b.parent);

  const sectionIds = new Set<string>();
  for (const b of blocks) {
    if (b.todo != null) continue;
    const marked = b.props?.["todoist-section-id"];
    if (marked || (page.projectId && b.parent == null && hasTaskChild.has(b.id))) {
      sectionIds.add(b.id);
      const section: LocalSection = { blockId: b.id, pageSlug: page.slug, name: b.text.trim(), sectionId: marked || null };
      out.sections.push(section);
    }
  }

  for (const b of blocks) {
    if (b.todo == null) continue;
    let parentBlockId: string | null = null;
    let sectionBlockId: string | null = null;
    let depth = 0;
    const seen = new Set<string>([b.id]);
    for (let a = b.parent ? byId.get(b.parent) : undefined; a && !seen.has(a.id); a = a.parent ? byId.get(a.parent) : undefined) {
      seen.add(a.id);
      if (a.todo != null) {
        parentBlockId ??= a.id;
        depth++;
      } else if (sectionBlockId == null && sectionIds.has(a.id)) {
        sectionBlockId = a.id;
      }
    }
    const task: LocalTask = {
      blockId: b.id,
      pageSlug: page.slug,
      todoistId: b.props?.["todoist-id"] || null,
      fields: fieldsFromBlock(b.text, b.todo, b.props ?? {}, doingLabel),
      parentBlockId,
      sectionBlockId,
      depth,
    };
    out.tasks.push(task);
  }
}

/**
 * For snapshot entries whose block was not scanned (`scanned`), look the block up directly.
 * missing: the block is gone. offScope: it still exists but moved out of the synced namespace
 * (or onto an archived page). Both sets hold snapshot block ids (what plan.ts consumes).
 */
export async function probeSnapshotBlocks(
  ctx: PluginContext,
  snapshot: Snapshot,
  namespace: string,
  scanned: ReadonlySet<string> = new Set(),
): Promise<{ missing: Set<string>; offScope: Set<string> }> {
  const missing = new Set<string>();
  const offScope = new Set<string>();
  const pages = new Map((await ctx.page.list()).map((p) => [p.slug, p]));
  for (const entry of Object.values(snapshot)) {
    if (!entry.blockId || scanned.has(entry.blockId)) continue;
    const block = await ctx.blocks.get(entry.blockId);
    if (!block) {
      missing.add(entry.blockId);
      continue;
    }
    const p = pages.get(block.page);
    if (!p || !scopedPath(p, namespace)) {
      offScope.add(entry.blockId);
    }
  }
  return { missing, offScope };
}
