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

## Config

Set with `outl plugin config`, or in a client's plugin settings.

| Key | Default | Meaning |
|---|---|---|
| `token` | none | Todoist API token (secret) |
| `direction` | `both` | `both`, `push` (outl to Todoist only) or `pull` (Todoist to outl only) |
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

- Task deleted in Todoist: the block goes to the outl trash.
- Block deleted in outl, or moved off `todoist/*` pages: the task is deleted in Todoist.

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
