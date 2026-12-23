# Changelog

## Unreleased

- esbuild goes to 0.28.2, which clears the dev server advisory GHSA-67mh-4wv8-2f99. The bundle now declares the two `TodoistError` class fields.
- CI pins actions by commit SHA, runs with a read-only token, a 10 minute timeout and a frozen lockfile, and runs `bun test`.

## 0.2.1

- A conflict between an outl edit and a Todoist edit of the same field goes to the newer edit again. The plugin's engine (Boa) cannot parse Todoist's `updated_at` (6 fractional digits): it read as NaN, so Todoist won every such conflict. Times are now cut to milliseconds before parsing (`parseTime`), measured in the engine.
- A deadline is a date. A time typed in `deadline::` is ignored for sync (Todoist stores the date and drops the time), so with `direction: push` it is no longer sent every run. The prop text in the block is not rewritten.
- Editing `repeat::` and `scheduled::` in one go no longer loses the date. A recurrence text new to Todoist always goes alone (Todoist validates it that way and may move the date), the date stays in the block and is owed: the run after sends it with the stored text, language and timezone (`dateOwed` in the snapshot, `dateLater` in the outbox). The same holds for a one-off task with a date that gains a repeat.
- A new block with `repeat::` is added without a due, and the recurrence text goes in an `item_update` of its own on the same request (before the close of a DONE block). A text Todoist refuses no longer fails the add, so the task is created and the text is retried as an edit. With a date too, the date is owed: the base keeps no date and the entry carries `dateOwed` (the next run sends it with the stored text). A block with a date and no repeat still sends the date in the add.
- The close of a recurring task has one uuid per occurrence (`closeUuid(id, date)`), in the run and in the hook. Todoist answers a resent uuid with "ok" and does not advance, so a retry, the hook and a second device closing the same date advance once. Non-recurring closes keep their per-run uuid.
- A full read that lags behind the cache no longer reverts a task. It replaces a cached task only if its `updated_at` is not older, so a stale read does not pull an old edit back into the block, reopen a closed task or bring a deleted one back. Known limit: run 0 has no cache, so a task created inside the lag shows up at the next full read.

## 0.2.0

- Recurring tasks keep their recurrence. A date change now sends the recurrence text, `is_recurring`, language and timezone together, and in its own `item_update`, so a refused text never blocks another edit. A text change sends the text alone. A missing `scheduled::` or `repeat::` is not an edit.
- One tick is one advance. A `DONE` closes a recurring task only if the date Todoist holds is the one the block showed. Otherwise Todoist's state wins and the block goes back to `TODO` with the new date, counted in the summary as `N completion(s) not sent (date changed in Todoist)`. The reset is written only if the close went through (`ifFailed`). The hook reads the task first and sends nothing if the date moved. A recurring task is never reopened with `item_uncomplete`.
- `state`, `scheduled` and `repeat` of a recurring task come back to outl even with `direction: push`.
- The plugin never deletes a recurring task. Its block can go, the task stays, one log line the first time (`recurringKept` in the store).
- A hook close that lands while a run awaits the network is not closed a second time by the run, and its DONE is kept as the base unless the run reset the block.
- A failed `item_update` of the date takes back only the date and the recurrence, and a failed update of the text only the text.
- Store: new keys `schema` (2) and `recurringKept`. A store saved by an older version loads and is read in full once.
- The outbox no longer needs its own check for a lost recurring close: the planner guard covers it.
- A run that starts while the hook's close is still on the wire no longer closes the same tick again (a hook push still `busy` and younger than 6.5 seconds counts; one the hook gave up on does not, so the run closes the tick itself).
- A recurring task kept because its block was deleted is not deleted when its repeat is turned off in Todoist, and a pulled one whose block was deleted before the next run stops costing a whole-workspace query on every run.
- A recurring task created from outl with `repeat::` and no date can be ticked before the next run reads the date Todoist gave it, in the run and in the hook.
- A close of a recurring task records the date it closed (`closing`, in the outbox and in the hook's records). A tick is no longer sent twice when the answer is lost, or the host drops the run's writes, on a task whose date the plugin had not seen yet, or whose date was put back one period.
- An untick that never reached Todoist no longer makes the next run close the next occurrence.
- A rejected `todoist-id` link takes back only the link, not what Todoist already took from the same run.
- A DONE block is never linked by text to an open task (it used to close it, or rewrite the line as TODO for a recurring one).

- Host-skipped writes no longer turn into local edits. A write to a block the user edited while a run was in flight is skipped by the host, but the saved snapshot said it landed, so the next run pushed the old block value over Todoist. A run now tags its writes with its run id (`ctx.writes.tag`) and keeps what it pulled (fields, state, move, `todoist-id` link) with that id. The next run reads `ctx.writes.rejected()` and puts the old base back only for the writes the engine reported, matched by tag, block, kind and prop key, then acks what it read once the store is saved. It never compares a block with the pull, so a user who put the old text back after a pull landed keeps it and it is pushed. A whole abandoned run is the same path. An overflow report treats every pending pull as rejected.
- On a host without `ctx.writes` (outl before API 1.2) nothing is restored, which is how it behaved before: no released host skips stale writes. `api ^1.1` stays in `plugin.json`.
- A mirrored delete the host skipped is retried (same `deleteLimit`) and never recreated in Todoist: through the snapshot entry it recorded, or on a host without `ctx.writes`, by deleting again a block that holds the id of a task deleted in Todoist.
- A skipped link is written again instead of forgotten: a `todoist-id` on a task created in Todoist, a `todoist-section-id` on a section header and a `todoist-project-id` on a project page. Before, a user edit to that block (a renamed header, new text) made the next run recreate the section or task and pull the old one as a second block, which dedup could resolve by deleting the user's block.
- `onOp` writes only the storage keys it owns, and a run keeps the edit times recorded while it awaited the network, so a skipped pull is not lost to a stale whole-store save.
- A block that took a pull keeps its local edit time, so a user edit made during the run still wins the next conflict.

- A task deleted right after it was pulled stays deleted. A pulled task has no block id in the snapshot until the next run, so deleting its block made the planner pull it again. The host keeps deleted blocks, so a trashed block that holds the task id and was not in the trash when the task was pulled now counts as the user's delete: it is mirrored to Todoist like any other (`deleteLimit`, push directions only). A pull the host skipped, a ledger overflow or a live block with that id leave the old behavior (pull again), and a task restored in Todoist after a mirrored delete is still pulled.
- A response that never came back no longer loses edits or duplicates tasks. Every request is recorded in an outbox before it is sent. The next run uses it: a field the remote already holds as sent takes the sent value as base (the edit made since is pushed, not a conflict), and the task a lost `item_add` created is linked to its block by what was sent, not by what the block says now. Todoist answers a resent uuid with "ok" and no temp id, so an add is never sent twice while its task is out of sight: it waits in the outbox and is linked when the task shows up, and a landed add whose task was deleted in Todoist deletes its block.
- A command that failed takes back only what it pushed. A pull of the same run that landed keeps its base, so a change made in Todoist right after is no longer mistaken for the old value.
- Snapshots no longer keep temp ids: placements saved for tasks created together with their project, section or parent now hold the real ids.
- A pulled edit records only the fields it pulled. A rejected state pull no longer rolls back the base of a content value that was pushed, and the other way round.
- The hook no longer sends a stale label list. Before it changes the doing label it reads the task in Todoist and edits only that label on top of Todoist's current ones. If the read fails or finds nothing it sends nothing, and it reads nothing when the doing label does not change. A reopened task sends its labels too (a closed task can hide the doing label). The base keeps the labels the plugin saw.
- A hook push that lands while a run awaits the network is kept. The hook records the state it pushed per task (`hookPushed`, pruned after 24 hours). The run keeps it in the snapshot unless the run sent a state for that task itself, or the block changed. A hook record never overrides a newer run.
- A block linked to an id Todoist no longer lists, with no snapshot entry, is never deleted and a 404 is not proof of a delete. A parent that is not a live remote task is not a parent for placement: the child goes to its section or project, and one move is enough (no move repeats each run). A child under a dead parent is moved out to Todoist's placement.
- A mirrored delete never takes live children or the user's notes with it: they move to the nearest surviving ancestor first.
- A mirrored delete the host skipped is recorded with the entry it removed and tried again, even when a full sync no longer lists the task.
- Placements that would close a cycle: Todoist's placement wins (the pushed parent with the greatest id on the cycle is dropped). Moves are ordered shallow first, so a parent is placed before its children.
- A subtask's section is ignored when comparing placements (it comes from its parent), which stopped a move that never settled.
- A failed command takes back only what its type carried: a failed `item_move` keeps the fields that landed, a failed `item_update` keeps the move.
- A pull the host skipped is not restored when the block already holds the pulled value, or when the snapshot no longer holds it as the run wrote it (a hook push landed on top).
- A run that fails after settling an add keeps the add in the outbox for the next one.
- Deletes need proof. A task is no longer deleted in Todoist because its block moved to another page, its page was renamed, the config `namespace` changed or its project was archived: those blocks are out of sight, and the snapshot entry stays. A missing block deletes only when no live block holds the same id (two devices that deduped differently no longer delete a live task). The README line "moved off `todoist/*` pages deletes the task" is gone.
- A restored block stays. A block the user restored from the trash after a mirrored delete landed is no longer deleted a second time: the "host skipped it" retry now needs a host that cannot report skipped writes (no `ctx.writes`, or a ledger overflow). With `ctx.writes` a skipped delete comes back through the restored snapshot entry.
- A 404 from `GET /tasks/{id}` no longer means deleted (whether a completed task answers it is undocumented). A full read is now followed by an incremental read with the stored token, so a delete or a completion between the two requests (or since the last run) is seen as what it is. A token still `*` after a run with a failed command moves on, and a first run that failed after its read keeps that read: a full read never lists a delete.
- Dedup keeps the block with more children and notes (then the lowest id), never by what this device knows. What the dropped block holds moves under the keeper before the delete, so notes survive, and a kept duplicate under a dropped parent is no longer taken down with it (it used to delete the real task in Todoist on the next run).
- The user's notes under a task deleted in Todoist move out with the children instead of going to the trash.
- A new block marked DONE whose `item_add` landed but whose `item_close` failed keeps its snapshot entry (state TODO) and the close is sent again. Before, the entry was dropped and the block, linked, looked like one the user restored once the task was deleted.
- The hook records what it sends before the request (`hookSent`) and forgets it once answered. A run settles it like the outbox, so a close whose answer was lost no longer overrides the user's flip back, and no longer advances a recurring task twice. A close on a recurring task leaves it open with its date moved on: the planner guard handles a lost answer, the outbox does not.
- Two lost answers in a row no longer lose the first: the outbox written before a request keeps the unsettled pushes of earlier runs too.
- A lost `item_add` is paired to the remote task that carries its priority and labels first (then by id), so two same-content tasks no longer swap fields. Adoption of an unlinked block pairs same-content tasks by their fields before their order.
- `runSync` is split into `prepare`, `send` and `finish`.
- Known and not fixed: a change to a completed task between the two reads of a full run (now narrowed: the incremental read after the full one covers most of it); a value that goes A to B and back to A across a lost push and an opposing edit (needs per-field edit times); an `item_add` that landed and whose task was deleted or completed in Todoist before any read saw it leaves the block unlinked, and its block and every block under it wait for the task to show up (the outbox keeps one entry per such block); an `item_add` that landed and whose task Todoist then renamed or moved to another project or section before the retry is not found (it matches by content and placement): the block stays unlinked and the task is pulled as a second block; a lost `item_add` can claim a task somebody else made with the same content and placement in between (priority and labels break the tie only when the real one is present); adopting a never-synced block takes Todoist's values for every field (a block typed with the same content as an existing task loses its own priority and dates); a hook that records an edit time while a run is saving can lose it (a few storage calls wide); a state conflict resolves to the most advanced state (a user revert of DONE to TODO loses to a Todoist completion made at the same time).
- Stores saved by the previous version load as they are.

## 0.1.0

First release. Two-way sync between outl pages and Todoist projects.

- Each Todoist project is an outl page titled `<namespace>/<project path>` (default `todoist/`). Child projects nest by title, the Inbox is `todoist/inbox`. Sections become plain blocks with their tasks as children.
- Tasks are blocks with `TODO`, `DOING` or `DONE`, at any depth. Subtasks map to child blocks.
- Synced fields: content, state, `scheduled`, `deadline`, `repeat`, `priority`, `labels`, project and parent.
- `DOING` maps to a Todoist label (config `doingLabel`, default `doing`).
- Three-way merge against a per-device snapshot. Conflicts: the most advanced state wins (DONE > DOING > TODO), any other field goes to the side edited last, Todoist wins when there is no local edit time.
- Project renames are three-way too, so a rename on either side survives.
- Deletes are mirrored, with a safety valve (`deleteLimit`, default 5 per side per run).
- First run links existing pages, projects and tasks before creating anything, so nothing is duplicated.
- Triggers: the `todoist-sync` command (slash menu and toolbar) and an `onOp` push when a synced task changes state.
- Config: `direction`, `doingLabel`, `projects`, `namespace`, `deleteLimit`. The token lives in the OS keychain.
