# Changelog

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
