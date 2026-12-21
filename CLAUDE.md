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
| `hook.ts` | `onOp` push of a single changed task (short timeout, no pull). Records local edit times. Never touches `ctx.writes`. Reads the task before changing the doing label. |
| `hookpush.ts` | Pure: records the state a hook pushed (`hookPushed`, 24h) and applies it over the snapshot a run saves. Also the hook's own outbox (`hookSent`, written before its request, cleared by the hook once answered, settled by the next run). |
| `pending.ts` | Start of a run: restores the old base for the pulls the host reported as rejected (`ctx.writes`). Pure. |
| `outbox.ts` | Pure: settles what a lost response left behind (the outbox) before planning. |
| `trash.ts` | Pure: tells a pulled task whose block the user deleted from one whose pull the host skipped. |
| `writes.ts` | Local type shim and feature detection for `ctx.writes` (API 1.2). Remove when the SDK pin ships it. |
| `store.ts` | Per-device snapshot, sync token, project names, edit times, pending pulls, outbox and pull ledger in `ctx.storage`. |
| `config.ts` | Reads and validates config, applies defaults. |
| `model.ts` | Shared types. |
| `hash.ts` | Stable uuid from an outl block id (retry-safe `item_add`). |
| `outl/read.ts` | Reads `todoist/*` pages and blocks into `LocalState`. |
| `outl/fields.ts` | Block text/props to `TaskFields` and back. |
| `todoist/client.ts` | `ctx.net` client: `/sync` read and write, form-urlencoded bodies, 100 commands per request. |
| `todoist/fields.ts` | Todoist JSON to `RemoteTask` / `RemoteProject` / `RemoteSection`. |
| `todoist/state.ts` | Folds incremental `/sync` results into `RemoteState`. |

## The runtime model: describe, then apply

- Reads (`ctx.blocks.query`, `ctx.config.get`, `ctx.secrets.get`) are a snapshot from the start of the turn. Writes are buffered and applied after the handler returns. A block you create is not visible to a later query in the same turn. The host skips an intent when the user changed that block during the run (a stale intent), so a write is not guaranteed to land: never assume the snapshot you save describes the blocks. The engine tells you which writes it skipped: `ctx.writes.tag(label)` stamps the writes of this turn, `ctx.writes.rejected()` lists (as of the start of the turn) the ones that did not land, `ctx.writes.ack(seq)` forgets entries up to `seq` (committed only if the turn ends without throwing). It is absent before API 1.2, and a whole-batch flush failure is not reported there.
- A plugin cannot create a page's first block with `ctx.blocks.create`. Seed content with `ctx.page.appendTree(slug, tree)`, which writes the whole nested tree (with `props`) in one turn.
- `ctx.blocks.query` results carry `parent`. A deleted block still shows up in `query({})` with `page: ""`, so always query per page or filter `page === ""`.
- `Block.text` excludes prop lines and the `TODO`/`DOING`/`DONE` prefix. Compare `text` and `todo` separately. Props are plain strings.
- Pages are flat files. Do not use `/` in a slug. Titles may use `/`.

## Sync model

- Per-device snapshot (last synced value of each field, keyed by `todoist-id`) in `ctx.storage`. Every field is merged three-way: outl vs snapshot vs Todoist.
- Project renames are three-way against the stored `projectNames`.
- The planner (`plan.ts`) is pure. All I/O lives in `sync.ts`, `apply.ts`, `hook.ts` and the two readers. Test the planner with fixtures, no fake runtime.
- Conflicts: state takes the most advanced (DONE > DOING > TODO). Other fields: last edit wins, Todoist wins without a local edit time.
- Pulled writes are matched against the engine's reports, never against block values: a value that is not in the block may be one the user changed after the pull landed. Each run stamps its writes with a run id (`ctx.writes.tag`) and saves `PendingPull` (per block: the pulled fields, the move target, the `todoist-id` link, and `prev`, the entry before the run) with that id in `pendingRun`. At the start of the next run `restoreRejected` takes the `ctx.writes.rejected()` reports with that tag and, per report matched by block + kind (+ prop key), restores `prev` for the fields, placement or link it covers (any rejection with no `prev` drops the entry, except a `todoist-id` link that did not land: the entry stays with its block and the planner writes the link again, so the task Todoist already has is neither recreated nor pulled as a second block). Reports of another run are ignored. An `overflow` report rejects every pending pull. Ack what was read only after the store is saved, so a failed run is redelivered; `onOp` never acks. A field the block already holds as pulled, or that the snapshot no longer holds as the run wrote it (a hook push), is not restored. A mirrored delete is a `PendingPull` with `deleted`: a rejected block delete puts its entry back. A host without `ctx.writes` restores nothing (no released host skips a stale write; one that did without reporting it would let a skipped pull of a recurring date come back as an edit, and the fix belongs in the engine, not in a guess from the block value). The three-way merge then sees both sides honestly. Section (`todoist-section-id`) and project page (`todoist-project-id`) links are kept in `pendingLinks` the same way and written again when rejected. A block that took a pull keeps its `localEdits` time, and a run merges in the edit times `onOp` recorded while it awaited the network (the hook writes only its own storage keys).
- Deletes are mirrored, capped by `deleteLimit`, and only on proof. To Todoist: the snapshot block is gone (`ctx.blocks.get` null) and no live block holds the id, or a trashed block (`page === ""`) proves the user deleted a pulled task. A block that moved to another page, a renamed page, a changed `namespace` or an archived project is out of sight, never a delete. To outl: Todoist reported `is_deleted`. A 404 from `GET /tasks/{id}` is not proof (a completed task may answer it): the task stays out of sight. A mirrored delete never takes live children or the user's notes with it: they move out first. A skipped delete comes back through `ctx.writes` (the entry is restored); only a host without `ctx.writes` retries a block that holds a dead id with no entry. A failed or empty read of one side blocks deletes.
- A full read is followed by an incremental one with the stored token, so deletes and completions between the two requests are not lost. A token still `*` after a failed run moves on anyway: a full read never lists a delete.
- Dedup keeps, per task id, the block with more children and notes, then the lowest id (both read from shared blocks, never from this device's snapshot). What the dropped block holds (children, notes) moves under the keeper before it is deleted, so a delete never takes the keeper with it.
- A pull records only the fields it pulled. One `edit` writes content and state, but `PendingPull.fields` holds just the ones that changed, so a rejection restores the base of those and no other.
- A task pulled as a new block has a snapshot entry with `blockId: ""` until the next run links the block. If the user deletes the block in between, the planner would pull it again. The host keeps deleted blocks (`page: ""`, props kept), so the proof is a trashed block holding that task id that was not in the trash when the task was pulled. `pulledTrash` records, per pulled task, the trash that already held its id and the run that pulled it. Proof: delete the task in Todoist like any deleted block (`deleteLimit`, only when pushing). No proof when a live block holds the id, when that run's `append-tree` was reported rejected, or on an `overflow` report: pull again. The whole-workspace `query({})` runs only when a pulled task waits for its block or this run pulls one.
- The outbox (`ctx.storage` key `outbox`) is written before every write request and replaced when the run saves its store. For each task the run pushes or creates it holds the block and the fields and placement that were sent (a placement ref that was a temp id of the run is `TEMP_REF`). If the response never came back the next run finds it and, before planning, `settleOutbox` takes the sent value as base for every field the remote now holds as sent, and links the task a lost `item_add` created by what was sent (content and placement, preferring the task with the sent priority and labels), never by what the block says now, so an edit made since is pushed and nothing is added twice. Todoist answers a resent uuid with "ok" and no temp id: such an add stays in the outbox with `landed`, is not sent again (the block and its descendants wait) and is linked when its task shows up. A deleted task matches only a landed add, and its block follows the delete. The outbox has no check of its own for a recurring close whose answer was lost (the task stays open with its date moved on): the planner guard `recurringDone` covers it, because the date no longer matches the base. Unsettled `push` entries of earlier runs are kept in the outbox until a run saves, so two lost answers in a row settle together. The hook's pushes (`hookSent`) are settled the same way. Do not put args in the uuid and do not prefer the block this device knows when deduping: two devices would delete each other's block.
- A failed command takes back the base only of what it pushed (the outbox entry says which fields), so a pull of the same run that landed keeps its base.
- Snapshot placements never keep the temp ids of a run: they are replaced with the real ids when the run saves.
- A parent counts for placement only if its task is live in Todoist. A zombie block (id Todoist no longer lists, no snapshot entry) is never deleted on a guess. Placements that close a cycle give way to Todoist's. `onOp` records what it pushed in `hookPushed`; a run keeps it unless it sent that state itself.
- Recurring tasks (Todoist owns the occurrence): absence of `scheduled::`/`repeat::` is no change (`merge.ts`). `recurringDueArg` (`todoist/fields.ts`) sends a date change as `{string, date, is_recurring: true, lang, timezone}`, a text change as the text alone, and `plan.ts` emits `due` in its own `item_update` (`item_update:due` kind in `takeBack`). A DONE closes only if `base` exists, `base.state !== DONE` and `base.scheduled === remote.scheduled` (`recurringDone`); otherwise the remote state wins, the block resets to TODO with `ifFailed` on the close uuid, and `completionNotSent` is counted. Never `item_uncomplete`, never `item_delete` (`recurringKept`). For recurring tasks `state`, `scheduled` and `repeat` merge three-way even with `direction: push`. `sync.ts` drops the run's close when the hook closed the same task after the read, or is still closing it (a `hookSent` push marked `busy` and younger than `IN_FLIGHT_MS`; the hook clears `busy` when it gives up, so the run then closes the tick itself) (`withoutHookClosed`). A base with no `scheduled` that an add wrote (`updatedAt` empty: the plugin has not read the task since) is not a moved date, in the planner guard (`baseUnseen`) and in the hook. A close records the date it closed (`OutboxEntry.closing`, `HookPush.closing`; null: Todoist chose a date the plugin has not seen). Where the base has no date (or the date went out with the close and the task changed since), `settlePush`, the hook and the planner's `prev` put that date in the base, so the date guard decides and nothing is guessed; with no date known the base says DONE. A base that says DONE is never settled back by a sent TODO/DOING: a recurring task always shows open. A task kept because its block was deleted stays kept (`recurringKept`, passed to the planner) even after its repeat is turned off, and a kept pulled entry gets the block id `trashed:<task id>` so it stops waiting for a block (no whole-workspace query each run). A DONE block is never linked by text to an open task (`adoptTasks`). Store keys `schema` (forces one full read for old stores) and `recurringKept`. Known limits: a due made recurring in Todoist between a run's read and its send is overwritten by a date that run sends (no conditional write); two devices in the same second can double close; a refused recurrence text is retried every run; a hook close still on the wire when a run starts is left to the hook, and if that request fails the block goes back to TODO and is ticked again; a fixed-timezone task shows its hour in the host time zone, and a date edit made in another zone is sent with the typed hour and the task zone.
- Save the snapshot only for Todoist commands reported `ok`, and take back per command type. A failed fetch ends the run with no writes on the other side.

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
- [ ] Smoke test: `outl plugin install . --yes`, then `outl plugin run run.avelino.todoist todoist-sync` without a token prints the setup hint. Use a throwaway account for live runs, never a real one. The token is in the OS keychain by plugin id, so a temp workspace on a machine that has one syncs with that account: change `id` in a copy of `plugin.json` to run without it.
- [ ] CHANGELOG updated.
- [ ] `@outl/plugin-sdk` stays pinned to a published version if you touched APIs.
