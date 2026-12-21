# Todoist plugin (outl): agent guidelines

## Snapshot

An [outl](https://github.com/avelino/outl) plugin in strict TypeScript, bundled with esbuild into a single `index.js`. Syncs outl pages `<namespace>/<project path>` with Todoist projects, both ways.

- **Manifest:** `plugin.json`, id `run.avelino.todoist`, API `^1.1`, `engines.outl >=0.14.0`.
- **Entry:** `src/index.ts` registers the `todoist-sync` command (slash + toolbar) and an `onOp` hook.
- **Config:** `config.schema.json`: `direction`, `doingLabel`, `projects`, `namespace`, `deleteLimit`, and `token` (`x-outl-secret`, read with `ctx.secrets`).
- **SDK:** `@outl/plugin-sdk` pinned exactly to `0.14.0-beta.350`.
- **Network:** only `network:api.todoist.com`, base URL `https://api.todoist.com/api/v1`.

## Modules

| File | Responsibility |
|------|----------------|
| `index.ts` | Entry: registers `todoist-sync` and the `onOp` hook. |
| `sync.ts` | One run: config + token, fetch both sides, plan, apply, save store, notify. |
| `plan.ts` | Pure planner: local state + remote state + store in, `SyncPlan` out. No I/O. |
| `merge.ts` | Pure three-way merge of one task (state, fields, placement) and conflict rules. |
| `apply.ts` | Executes a `SyncPlan`: batched Todoist commands and outl intents. |
| `hook.ts` | `onOp` push of a single changed task (short timeout, no pull). Records local edit times. |
| `store.ts` | Per-device snapshot, sync token, project names, edit times in `ctx.storage`. |
| `config.ts` | Reads and validates config, applies defaults. |
| `model.ts` | Shared types. |
| `hash.ts` | Stable uuid from an outl block id (retry-safe `item_add`). |
| `outl/read.ts` | Reads `todoist/*` pages and blocks into `LocalState`. |
| `outl/fields.ts` | Block text/props to `TaskFields` and back. |
| `todoist/client.ts` | `ctx.net` client: `/sync` read and write, form-urlencoded bodies, 100 commands per request. |
| `todoist/fields.ts` | Todoist JSON to `RemoteTask` / `RemoteProject` / `RemoteSection`. |
| `todoist/state.ts` | Folds incremental `/sync` results into `RemoteState`. |

## The runtime model: describe, then apply

- Reads (`ctx.blocks.query`, `ctx.config.get`, `ctx.secrets.get`) are a snapshot from the start of the turn. Writes are buffered and applied after the handler returns. A block you create is not visible to a later query in the same turn.
- A plugin cannot create a page's first block with `ctx.blocks.create`. Seed content with `ctx.page.appendTree(slug, tree)`, which writes the whole nested tree (with `props`) in one turn.
- `ctx.blocks.query` results carry `parent`. A deleted block still shows up in `query({})` with `page: ""`, so always query per page or filter `page === ""`.
- `Block.text` excludes prop lines and the `TODO`/`DOING`/`DONE` prefix. Compare `text` and `todo` separately. Props are plain strings.
- Pages are flat files. Do not use `/` in a slug. Titles may use `/`.

## Sync model

- Per-device snapshot (last synced value of each field, keyed by `todoist-id`) in `ctx.storage`. Every field is merged three-way: outl vs snapshot vs Todoist.
- Project renames are three-way against the stored `projectNames`.
- The planner (`plan.ts`) is pure. All I/O lives in `sync.ts`, `apply.ts`, `hook.ts` and the two readers. Test the planner with fixtures, no fake runtime.
- Conflicts: state takes the most advanced (DONE > DOING > TODO). Other fields: last edit wins, Todoist wins without a local edit time.
- Deletes are mirrored, capped by `deleteLimit`. A failed or empty read of one side blocks deletes.
- Save the snapshot only for Todoist commands reported `ok`. A failed fetch ends the run with no writes on the other side.

## Boa engine caveats

Pure ECMAScript. No DOM/Web APIs: no `URLSearchParams` (build bodies with `encodeURIComponent`), no `fetch` (use `ctx.net.fetch`), no `setTimeout`, no `crypto`. Every fetch sets `timeoutMs` (15000 per run, 3000 in `onOp`). `/sync` bodies are `application/x-www-form-urlencoded`.

## Commands

```sh
bun install
bun run typecheck   # tsc --noEmit
bun test
bun run build       # esbuild -> index.js
```

## Checklist before done

- [ ] `bun run typecheck && bun test && bun run build` green.
- [ ] Smoke test: `outl plugin install . --yes`, then `outl plugin run run.avelino.todoist todoist-sync` without a token prints the setup hint. Use a throwaway account for live runs, never a real one.
- [ ] CHANGELOG updated.
- [ ] `@outl/plugin-sdk` stays pinned to a published version if you touched APIs.
