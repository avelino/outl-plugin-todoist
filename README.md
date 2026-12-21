# outl-plugin-todoist

Two-way sync between [outl](https://github.com/avelino/outl) pages and Todoist projects.

Each Todoist project becomes a page named `todoist/<project>`. Tasks are blocks with `TODO`, `DOING` or `DONE`. Edit on either side and the other follows.

## Install

```sh
bun install && bun run build   # produces index.js
outl plugin install . --yes
outl plugin secret set run.avelino.todoist token
```

Get the token in Todoist: Settings > Integrations > Developer. It is stored in the OS keychain, never in the workspace.

Then run `todoist-sync` from the slash menu, the toolbar button, or the CLI:

```sh
outl plugin run run.avelino.todoist todoist-sync
```

## Pages

- Project `Casa` is the page `todoist/Casa`. Child project `Mercado` is `todoist/Casa/Mercado`.
- The Inbox is `todoist/inbox`.
- The link is the page prop `todoist-project-id`, not the title. Renames on either side are merged against the last synced name.
- A new page titled `todoist/<name>` with no `todoist-project-id` creates the project in Todoist.
- Sections are plain blocks with the section name, and their tasks as children.
- A project deleted or archived in Todoist keeps its page, gets `todoist-archived:: true` and stops syncing. Deleting a page never deletes a project.

## Tasks

```markdown
- TODO buy milk
  deadline:: [[2026-12-24]]
  labels:: mercado, urgente
  priority:: p1
  repeat:: every saturday
  scheduled:: [[2026-12-20]] 09:00
  todoist-id:: 6Jf8VQXxpwv56VQ7
```

| outl | Todoist |
|---|---|
| block text (state prefix removed) | `content` |
| `TODO` | open, without the doing label |
| `DOING` | open, with the doing label |
| `DONE` | closed |
| `scheduled::` | due date, plus optional `HH:MM` |
| `deadline::` | deadline (date only) |
| `repeat::` | recurrence, in Todoist natural language |
| `priority:: p1..p4` | priority (p1 is the highest, a missing prop is p4) |
| `labels::` | labels, comma separated, the doing label excluded |
| child task block | subtask |
| page | project |

Moving a block to another `todoist/*` page moves the task. Non-task child blocks under a task stay in outl only.

Props the plugin writes: `todoist-id`, `todoist-project-id`, `todoist-section-id`, `todoist-archived`, `scheduled`, `deadline`, `repeat`, `priority`, `labels`.

## Recurring tasks

Todoist owns the occurrence. The plugin only follows it.

- A missing or empty `scheduled::` or `repeat::` on a recurring task is not an edit. The Todoist value comes back.
- Changing `scheduled::` sends the date with the recurrence text, language and timezone Todoist already holds, so the recurrence is not ended.
- Changing `repeat::` sends the text alone. Todoist parses it and picks the next date itself, so the date can move. A text Todoist cannot read is refused, the old recurrence stays, and the plugin tries again on every run until you fix it.
- Ticking `DONE` closes one occurrence. Todoist moves the date and the block goes back to `TODO` with the new date. One tick is one advance.
- If Todoist already moved the date before your tick was sent, the tick is not sent (it would count that occurrence twice). The block shows the new date as `TODO` and the run summary says `1 completion not sent (date changed in Todoist)`. This can also show after a lost answer or a hook close.
- With `direction: push`, `state`, `scheduled` and `repeat` of a recurring task still come back to outl. A completion has no other answer to "what happens to the block".
- The plugin never deletes a recurring task, and never reopens one. Deleting the block leaves the task in Todoist (one log line, no repeated warning). Ending a recurrence, undoing an occurrence and deleting a recurring task are done in Todoist.

Known limits: two devices that tick in the same second can still close twice. An edit you make while a run is in flight can lose to what that run sends. A task that becomes recurring in outl and is ticked before the next run is closed as a plain task. A tick whose close the hook is still sending when a run starts is left to the hook, and if that request fails the block goes back to `TODO` and you tick it again. A task with a fixed time zone shows its hour in the time zone of the machine running outl: change only the date from a machine in another zone and the hour typed there is sent with the task zone, so the hour can move. Todoist has no conditional write, so making a task recurring in the Todoist app in the second between a run's read and its send, while that same run sends a new date for it from outl, ends the new recurrence: set it again in Todoist.

## Config

Set with `outl plugin config`, or in a client's plugin settings.

| Key | Default | Meaning |
|---|---|---|
| `token` | none | Todoist API token (secret) |
| `direction` | `both` | `both`, `push` (outl to Todoist only, except the date, recurrence and completion of recurring tasks) or `pull` (Todoist to outl only) |
| `doingLabel` | `doing` | Todoist label that means `DOING` |
| `projects` | `[]` (all) | project names to sync |
| `namespace` | `todoist` | page title prefix |
| `deleteLimit` | `5` | max deletes per side in one run |

## Conflicts

The plugin keeps a snapshot of the last synced values per device. A field that changed on only one side goes to the other. When both changed:

- **State:** the most advanced wins, `DONE` over `DOING` over `TODO`. Nobody reopens a task by accident.
- **Everything else:** the side edited last wins. outl edit times come from the ops the plugin sees. With no local edit time on record, Todoist wins.

Conflicts are counted in the run summary.

## Deletes

- Task deleted in Todoist: the block goes to the outl trash. Notes you wrote under it stay, moved out to where the block was.
- Block deleted in outl: the task is deleted in Todoist, except a recurring task (see Recurring tasks).
- A block moved off `todoist/*` pages, a renamed page, a changed `namespace` or an archived project is only out of sight: nothing is deleted in Todoist.

## Safety valve

If a run would delete more than `deleteLimit` tasks on one side, it skips all deletes in that run and says so in the summary. It also never deletes when the read of the other side failed or came back empty.

## First run

The first run on a device links what exists before creating anything. A `todoist/<name>` page with no `todoist-project-id` links to the Todoist project with the same slug, if exactly one matches. Inside a linked pair, tasks with the same content (trimmed, case-insensitive) are linked one to one. Only open Todoist tasks are imported.

## How often it runs

- On demand: the `todoist-sync` command (slash menu and toolbar).
- On status change: when a synced task changes between `TODO`, `DOING` and `DONE`, only that task is pushed right away (one call, 3 s timeout, no pull).
- In the background: until the host ships plugin timers, call the CLI from cron or launchd every 5 minutes.

cron:

```cron
*/5 * * * * outl plugin run run.avelino.todoist todoist-sync
```

launchd (`~/Library/LaunchAgents/run.avelino.todoist-sync.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>run.avelino.todoist-sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/outl</string>
    <string>plugin</string><string>run</string>
    <string>run.avelino.todoist</string><string>todoist-sync</string>
  </array>
  <key>StartInterval</key><integer>300</integer>
</dict>
</plist>
```

## Development

```sh
bun install
bun run typecheck
bun test
bun run build
```

License: MIT.
