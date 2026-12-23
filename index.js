"use strict";
(() => {
  // node_modules/@outl/plugin-sdk/src/index.ts
  function definePlugin(def) {
    if (def === null || typeof def !== "object") {
      throw new TypeError("definePlugin: expected a plugin definition object");
    }
    if (typeof def.activate !== "function") {
      throw new TypeError("definePlugin: `activate` must be a function");
    }
    if (def.deactivate !== void 0 && typeof def.deactivate !== "function") {
      throw new TypeError(
        "definePlugin: `deactivate` must be a function when provided"
      );
    }
    const host = globalThis;
    host.__outl_register?.(def);
    return def;
  }

  // src/config.ts
  var DIRECTIONS = ["both", "push", "pull"];
  function str(v) {
    return typeof v === "string" ? v.trim() : "";
  }
  function readConfig(ctx) {
    const raw = ctx.config.get() ?? {};
    const dir = str(raw.direction).toLowerCase();
    const direction = DIRECTIONS.includes(dir) ? dir : "both";
    const projects = Array.isArray(raw.projects) ? raw.projects.map((p) => str(p).toLowerCase()).filter((p) => p !== "") : [];
    const namespace = str(raw.namespace).replace(/^\/+|\/+$/g, "") || "todoist";
    const limit = typeof raw.deleteLimit === "number" && Number.isFinite(raw.deleteLimit) ? raw.deleteLimit : 5;
    return {
      direction,
      doingLabel: str(raw.doingLabel) || "doing",
      projects,
      namespace,
      deleteLimit: Math.max(0, Math.floor(limit))
    };
  }

  // src/hash.ts
  var SEEDS = [2166136261, 16777619, 2654435769, 2246822507];
  function fnv1a(input, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }
  function stableUuid(input) {
    const hex = SEEDS.map((s) => fnv1a(input, s).toString(16).padStart(8, "0")).join("");
    const variant = "89ab"[parseInt(hex[16], 16) & 3];
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "4" + hex.slice(13, 16),
      variant + hex.slice(17, 20),
      hex.slice(20, 32)
    ].join("-");
  }
  var closeUuid = (id, date) => stableUuid(`close:${id}:${date ?? ""}`);

  // src/hookpush.ts
  var HOOK_TIMEOUT_MS = 3e3;
  var IN_FLIGHT_MS = 2 * HOOK_TIMEOUT_MS + 500;
  var KEEP_MS = 24 * 3600 * 1e3;
  function recordHookPush(all, id, blockId, state, now, busy = false, closing) {
    const out = {};
    for (const [k, p] of Object.entries(all)) if (now - p.at < KEEP_MS) out[k] = p;
    out[id] = { blockId, state, at: now, ...busy ? { busy } : {}, ...closing === void 0 ? {} : { closing } };
    return out;
  }
  function withClosing(all, id, at, closing) {
    const p = all[id];
    return p && p.at === at ? { ...all, [id]: { ...p, closing } } : all;
  }
  function idled(all, id, at) {
    const p = all[id];
    if (!p || p.at !== at) return all;
    const { busy: _busy, ...rest } = p;
    return { ...all, [id]: rest };
  }
  function hookSentEntries(sent) {
    return Object.entries(sent).map(([id, p]) => ({ kind: "push", id, blockId: p.blockId, fields: { state: p.state }, placement: null, ...p.closing === void 0 ? {} : { closing: p.closing } }));
  }
  function withoutSettled(now, settled) {
    return Object.fromEntries(Object.entries(now).filter(([id, p]) => settled[id]?.at !== p.at));
  }
  function applyHookPushes(snapshot, pushes, startedAt, sentState) {
    const out = { ...snapshot };
    const applied = /* @__PURE__ */ new Set();
    for (const [id, p] of Object.entries(pushes)) {
      const entry = out[id];
      if (p.at < startedAt || sentState.has(id) || !entry || entry.blockId !== p.blockId) continue;
      out[id] = { ...entry, fields: { ...entry.fields, state: p.state } };
      applied.add(id);
    }
    return { snapshot: out, applied };
  }

  // src/todoist/fields.ts
  var pad = (n) => String(n).padStart(2, "0");
  function scheduledFromDue(date) {
    if (!date.includes("T")) return date;
    if (/(Z|[+-]\d\d:?\d\d)$/.test(date)) {
      const d = new Date(date);
      if (!Number.isNaN(d.getTime())) {
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }
    }
    return date.slice(0, 16);
  }
  var priorityFromApi = (p) => {
    const ui = 5 - (p ?? 1);
    return ui >= 1 && ui <= 4 ? ui : 4;
  };
  var priorityToApi = (p) => 5 - p;
  function remoteTaskFromItem(item, doingLabel) {
    const labels = [...new Set(item.labels ?? [])].filter((l) => l !== doingLabel).sort();
    const state = item.checked ? "DONE" : (item.labels ?? []).includes(doingLabel) ? "DOING" : "TODO";
    const recurring = item.due?.is_recurring === true;
    return {
      id: item.id,
      fields: {
        content: item.content,
        state,
        scheduled: item.due ? scheduledFromDue(item.due.date) : null,
        deadline: item.deadline?.date.slice(0, 10) ?? null,
        repeat: recurring ? item.due?.string ?? null : null,
        priority: priorityFromApi(item.priority),
        labels
      },
      placement: { projectId: item.project_id, sectionId: item.section_id ?? null, parentId: item.parent_id ?? null },
      updatedAt: item.updated_at ?? "",
      isRecurring: recurring,
      isDeleted: item.is_deleted === true,
      ...item.due ? { due: { string: item.due.string ?? null, lang: item.due.lang ?? null, timezone: item.due.timezone ?? null } } : {}
    };
  }
  function remoteProjectFromJson(p) {
    return {
      id: p.id,
      name: p.name,
      parentId: p.parent_id ?? null,
      isInbox: p.inbox_project === true,
      isArchived: p.is_archived === true,
      isDeleted: p.is_deleted === true
    };
  }
  function remoteSectionFromJson(s) {
    return { id: s.id, name: s.name, projectId: s.project_id, isDeleted: s.is_deleted === true };
  }
  var withSeconds = (scheduled) => scheduled.includes("T") ? `${scheduled}:00` : scheduled;
  function dueArg(f) {
    if (!f.scheduled && !f.repeat) return null;
    if (f.repeat) return { string: f.repeat };
    return { date: withSeconds(f.scheduled) };
  }
  var firstDueArg = (f) => ({ string: f.repeat });
  var firstRecurrence = (f, r) => f.repeat !== null && f.repeat !== (r?.fields.repeat ?? null);
  function dateOwed(f, r) {
    return firstRecurrence(f, r) && f.scheduled !== null && (!r || !r.isRecurring || f.scheduled !== r.fields.scheduled);
  }
  function recurringDueArg(f, prev, r) {
    if (!f.repeat) return void 0;
    const keep = {};
    if (r.due?.lang) keep.lang = r.due.lang;
    if (r.due?.timezone) keep.timezone = r.due.timezone;
    if (f.repeat !== prev.repeat) return { string: f.repeat, ...keep };
    if (f.scheduled === prev.scheduled || !f.scheduled) return void 0;
    return { string: f.repeat, date: withSeconds(f.scheduled), is_recurring: true, ...keep };
  }
  function labelsArg(f, doingLabel) {
    return f.state === "DOING" && !f.labels.includes(doingLabel) ? [...f.labels, doingLabel] : f.labels;
  }
  function contentArgs(fields, doingLabel, prev, remote) {
    const out = {};
    const deadline = fields.deadline ? { date: fields.deadline } : null;
    const labels = labelsArg(fields, doingLabel);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!prev || fields.content !== prev.content) out.content = fields.content;
    if (prev && remote?.isRecurring) {
      const due = recurringDueArg(fields, prev, remote);
      if (due) out.due = due;
    } else {
      const due = dueArg(fields);
      if (!prev ? due !== null && !fields.repeat : !same(due, dueArg(prev))) out.due = due;
    }
    if (!prev || fields.priority !== prev.priority) out.priority = priorityToApi(fields.priority);
    if (!prev || !same(labels, labelsArg(prev, doingLabel))) out.labels = labels;
    if (!prev || fields.deadline !== prev.deadline) out.deadline = deadline;
    return out;
  }
  function parseTime(iso) {
    return Date.parse(iso.replace(/(\.\d{3})\d+/, "$1"));
  }

  // src/todoist/state.ts
  var emptyRemote = () => ({ projects: {}, sections: {}, tasks: {} });
  function newerThan(updatedAt, cached) {
    if (!cached) return true;
    const a = parseTime(updatedAt ?? "");
    const b = parseTime(cached.updatedAt);
    if (Number.isNaN(a) || Number.isNaN(b)) return !cached.isDeleted;
    return a > b || a === b && !cached.isDeleted;
  }
  function foldSync(prev, res, doingLabel) {
    const next = res.fullSync ? emptyRemote() : { projects: { ...prev.projects }, sections: { ...prev.sections }, tasks: { ...prev.tasks } };
    if (res.fullSync) {
      for (const t of Object.values(prev.tasks)) if (t.fields.state === "DONE") next.tasks[t.id] = t;
    }
    for (const p of res.projects) next.projects[p.id] = remoteProjectFromJson(p);
    for (const s of res.sections) next.sections[s.id] = remoteSectionFromJson(s);
    for (const i of res.items) {
      const cached = res.fullSync ? prev.tasks[i.id] : void 0;
      if (res.fullSync && !newerThan(i.updated_at, cached)) next.tasks[i.id] = cached;
      else next.tasks[i.id] = remoteTaskFromItem(i, doingLabel);
    }
    return next;
  }

  // src/store.ts
  var SCHEMA = 2;
  async function loadStore(ctx) {
    const get = async (key, fallback) => await ctx.storage.get(key) ?? fallback;
    return {
      syncToken: await get("syncToken", "*"),
      remote: await get("remote", emptyRemote()),
      snapshot: await get("snapshot", {}),
      localEdits: await get("localEdits", {}),
      runCount: await get("runCount", 0),
      projectNames: await get("projectNames", {}),
      pending: await get("pending", []),
      pendingLinks: await get("pendingLinks", []),
      pendingRun: await get("pendingRun", null),
      pulledTrash: await get("pulledTrash", {}),
      outbox: await get("outbox", []),
      recurringKept: await get("recurringKept", []),
      schema: await get("schema", 1)
    };
  }
  async function saveStore(ctx, store) {
    for (const key of Object.keys(store)) await ctx.storage.set(key, store[key]);
  }

  // src/todoist/client.ts
  var BASE = "https://api.todoist.com/api/v1";
  var MAX_COMMANDS = 100;
  var TodoistError = class extends Error {
    constructor(message, status, retryAfter) {
      super(message);
      this.status = status;
      this.retryAfter = retryAfter;
      this.name = "TodoistError";
    }
    status;
    retryAfter;
  };
  function encodeForm(params) {
    return Object.keys(params).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join("&");
  }
  async function errorFrom(res, what) {
    let retryAfter = null;
    let detail = "";
    try {
      detail = await res.text();
      const n = Number(JSON.parse(detail)?.error_extra?.retry_after);
      if (Number.isFinite(n)) retryAfter = n;
    } catch {
    }
    if (retryAfter === null) {
      const h = Number(res.headers["retry-after"] ?? res.headers["Retry-After"]);
      if (Number.isFinite(h)) retryAfter = h;
    }
    return new TodoistError(`todoist ${what}: HTTP ${res.status} ${detail.slice(0, 200)}`.trim(), res.status, retryAfter);
  }
  async function postSync(ctx, token, params, timeoutMs) {
    const opts = {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: encodeForm(params),
      timeoutMs
    };
    const res = await ctx.net.fetch(`${BASE}/sync`, opts);
    if (!res.ok) throw await errorFrom(res, "sync");
    return res.json();
  }
  async function syncRead(ctx, token, syncToken, timeoutMs) {
    const raw = await postSync(
      ctx,
      token,
      { sync_token: syncToken, resource_types: JSON.stringify(["projects", "sections", "items"]) },
      timeoutMs
    );
    return {
      fullSync: raw.full_sync === true,
      syncToken: raw.sync_token,
      items: raw.items ?? [],
      projects: raw.projects ?? [],
      sections: raw.sections ?? []
    };
  }
  async function syncWrite(ctx, token, commands, timeoutMs) {
    const out = { status: {}, tempIds: {} };
    for (let i = 0; i < commands.length; i += MAX_COMMANDS) {
      const raw = await postSync(
        ctx,
        token,
        { sync_token: "*", resource_types: "[]", commands: JSON.stringify(commands.slice(i, i + MAX_COMMANDS)) },
        timeoutMs
      );
      Object.assign(out.status, raw.sync_status);
      Object.assign(out.tempIds, raw.temp_id_mapping);
    }
    return out;
  }
  async function getTask(ctx, token, id, timeoutMs) {
    const res = await ctx.net.fetch(`${BASE}/tasks/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs
    });
    if (res.status === 404) return null;
    if (!res.ok) throw await errorFrom(res, "get task");
    return res.json();
  }

  // src/hook.ts
  var OPS = /* @__PURE__ */ new Set(["Edit", "SetProp", "Move"]);
  var cmd = (type, id, args = {}, uuid) => ({ type, uuid: uuid ?? stableUuid(`hook:${Date.now()}:${type}:${id}`), args: { id, ...args } });
  async function send(ctx, token, id, commands) {
    if (commands.length === 0) return true;
    const res = await syncWrite(ctx, token, commands, HOOK_TIMEOUT_MS);
    const rejected = commands.find((c) => res.status[c.uuid] !== "ok");
    if (rejected) ctx.log.warn(`todoist rejected ${rejected.type} for ${id}, left for the next run`);
    return !rejected;
  }
  async function labelCommands(ctx, token, id, prev, next, doingLabel, known) {
    const reopened = prev.state === "DONE" && next.state !== "DONE";
    if (!reopened && prev.state === "DOING" === (next.state === "DOING")) return [];
    const item = known ?? await getTask(ctx, token, id, HOOK_TIMEOUT_MS);
    if (!item) {
      ctx.log.warn(`todoist has no task ${id}, left for the next run`);
      return null;
    }
    const labels = item.labels ?? [];
    if (labels.includes(doingLabel) === (next.state === "DOING")) return [];
    const kept = labels.filter((l) => l !== doingLabel);
    return [cmd("item_update", id, { labels: next.state === "DOING" ? [...kept, doingLabel] : kept })];
  }
  async function recurringOccurrence(ctx, token, id, shown, unseen, doingLabel) {
    const item = await getTask(ctx, token, id, HOOK_TIMEOUT_MS);
    if (item && (unseen && shown.scheduled === null || remoteTaskFromItem(item, doingLabel).fields.scheduled === shown.scheduled)) return item;
    ctx.log.warn(`todoist ${item ? "moved the date of" : "has no"} task ${id}, close left for the next run`);
    return null;
  }
  async function pushStatus(ctx, token, id, prev, unseen, next, doingLabel, onClosing) {
    const recurring = prev.repeat !== null;
    const closing = next.state === "DONE" && (prev.state !== "DONE" || recurring);
    const known = recurring && closing ? await recurringOccurrence(ctx, token, id, prev, unseen, doingLabel) : null;
    if (recurring && closing && !known) return false;
    const date = known ? remoteTaskFromItem(known, doingLabel).fields.scheduled : null;
    if (known) await onClosing(date);
    if (!recurring && prev.state === "DONE" && next.state !== "DONE" && !await send(ctx, token, id, [cmd("item_uncomplete", id)])) return false;
    const labels = await labelCommands(ctx, token, id, prev, next, doingLabel, known);
    if (!labels) return false;
    return send(ctx, token, id, [...labels, ...closing ? [cmd("item_close", id, {}, known ? closeUuid(id, date) : void 0)] : []]);
  }
  async function handleOp(ctx, op) {
    if (!OPS.has(op.kind)) return;
    let busy = null;
    try {
      const block = await ctx.blocks.get(op.node);
      if (!block?.props?.["todoist-id"]) return;
      const edits = await ctx.storage.get("localEdits") ?? {};
      edits[block.id] = Date.now();
      await ctx.storage.set("localEdits", edits);
      const store = await loadStore(ctx);
      if (op.kind !== "Edit" || !op.todo) return;
      const config = readConfig(ctx);
      if (config.direction === "pull") return;
      const id = block.props["todoist-id"];
      const entry = store.snapshot[id];
      if (!entry || entry.fields.state === op.todo && entry.fields.repeat === null) return;
      const token = await ctx.secrets.get("token");
      if (!token) return;
      const next = { ...entry.fields, state: op.todo };
      const at = Date.now();
      await ctx.storage.set("hookSent", recordHookPush(await ctx.storage.get("hookSent") ?? {}, id, block.id, next.state, at, true));
      busy = { id, at };
      let closed;
      const landed = await pushStatus(ctx, token, id, entry.fields, entry.updatedAt === "", next, config.doingLabel, async (date) => {
        closed = date;
        await ctx.storage.set("hookSent", withClosing(await ctx.storage.get("hookSent") ?? {}, id, at, date));
      });
      const sent = await ctx.storage.get("hookSent") ?? {};
      await ctx.storage.set("hookSent", withoutSettled(sent, { [id]: { blockId: block.id, state: next.state, at } }));
      if (!landed) return;
      const snapshot = await ctx.storage.get("snapshot") ?? {};
      if (snapshot[id]) snapshot[id] = { ...snapshot[id], fields: { ...snapshot[id].fields, state: next.state, scheduled: snapshot[id].fields.scheduled ?? closed ?? null } };
      await ctx.storage.set("snapshot", snapshot);
      const pushes = await ctx.storage.get("hookPushed") ?? {};
      await ctx.storage.set("hookPushed", recordHookPush(pushes, id, block.id, next.state, Date.now(), false, closed));
    } catch (e) {
      if (busy) await ctx.storage.set("hookSent", idled(await ctx.storage.get("hookSent") ?? {}, busy.id, busy.at)).catch(() => void 0);
      ctx.log.warn(`onOp push failed, left for the next run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // src/apply.ts
  async function applyPlan(ctx, token, plan, timeoutMs) {
    const result = { failedUuids: [], tempIds: {} };
    if (plan.commands.length > 0) {
      const res = await syncWrite(ctx, token, plan.commands, timeoutMs);
      result.tempIds = res.tempIds;
      for (const c of plan.commands) {
        const s = res.status[c.uuid];
        if (s === "ok") continue;
        result.failedUuids.push(c.uuid);
        ctx.log.warn(`todoist rejected ${c.type} ${c.uuid}: ${typeof s === "object" ? s.error : "no status"}`);
      }
    }
    const failed = new Set(result.failedUuids);
    for (const intent of plan.intents) await emit(ctx, intent, result.tempIds, failed);
    return result;
  }
  async function emit(ctx, intent, tempIds, failed) {
    switch (intent.kind) {
      case "edit":
        return ctx.blocks.edit(intent.blockId, intent.ifFailed && failed.has(intent.ifFailed.uuid) ? intent.ifFailed.text : intent.text);
      case "setProp":
        return ctx.blocks.setProp(intent.blockId, intent.key, intent.value);
      case "setPageProp":
        return ctx.page.setProp(intent.slug, intent.key, intent.value);
      case "appendToPage":
        return intent.tree.length > 0 ? ctx.page.appendTree(intent.slug, intent.tree) : ctx.page.create(intent.slug);
      case "appendToBlock":
        return ctx.blocks.appendTree(intent.blockId, intent.tree);
      case "move":
        return ctx.blocks.move(intent.blockId, intent.target);
      case "delete":
        return ctx.blocks.delete(intent.blockId);
      case "setPropFromTemp": {
        const id = tempIds[intent.tempId];
        if (!id) return ctx.log.warn(`no todoist id for temp ${intent.tempId}, skipping ${intent.key} on block ${intent.blockId}`);
        return ctx.blocks.setProp(intent.blockId, intent.key, id);
      }
      case "setPagePropFromTemp": {
        const id = tempIds[intent.tempId];
        if (!id) return ctx.log.warn(`no todoist id for temp ${intent.tempId}, skipping ${intent.key} on page ${intent.slug}`);
        return ctx.page.setProp(intent.slug, intent.key, id);
      }
    }
  }

  // src/outl/fields.ts
  var DATE_RE = /^(?:\[\[(\d{4}-\d{2}-\d{2})\]\]|(\d{4}-\d{2}-\d{2}))(?:\s+(\d{2}:\d{2}))?$/;
  function parseDate(raw) {
    const m = DATE_RE.exec((raw ?? "").trim());
    if (!m) return null;
    const date = m[1] ?? m[2];
    return m[3] ? `${date}T${m[3]}` : date;
  }
  var dateOnly = (v) => v === null ? null : v.slice(0, 10);
  function formatDate(value) {
    if (!value) return null;
    const [date, time] = value.split("T");
    const d = `[[${date}]]`;
    return time ? `${d} ${time}` : d;
  }
  function parsePriority(raw) {
    const m = /^[pP]?([1-4])$/.exec((raw ?? "").trim());
    return m ? Number(m[1]) : 4;
  }
  function parseLabels(raw, doingLabel) {
    const labels = (raw ?? "").split(",").map((l) => l.trim()).filter((l) => l !== "" && l !== doingLabel);
    return [...new Set(labels)].sort();
  }
  function fieldsFromBlock(text, todo, props, doingLabel) {
    const repeat = (props.repeat ?? "").trim();
    return {
      content: text.trim(),
      state: todo,
      scheduled: parseDate(props.scheduled),
      deadline: dateOnly(parseDate(props.deadline)),
      repeat: repeat === "" ? null : repeat,
      priority: parsePriority(props.priority),
      labels: parseLabels(props.labels, doingLabel)
    };
  }
  function blockText(state, content) {
    return `${state} ${content}`;
  }
  function fieldProps(fields) {
    return {
      scheduled: formatDate(fields.scheduled),
      deadline: formatDate(fields.deadline),
      repeat: fields.repeat,
      priority: fields.priority === 4 ? null : `p${fields.priority}`,
      labels: fields.labels.length > 0 ? fields.labels.join(", ") : null
    };
  }

  // src/outl/read.ts
  function pathUnder(namespace, title) {
    const prefix = `${namespace.toLowerCase()}/`;
    if (!title.toLowerCase().startsWith(prefix)) return null;
    const path = title.slice(prefix.length).split("/").map((s) => s.trim()).filter((s) => s !== "");
    return path.length > 0 ? path : null;
  }
  function scopedPath(p, namespace) {
    if (p.kind === "journal" || p.props?.["todoist-archived"] === "true") return null;
    return pathUnder(namespace, p.title);
  }
  async function readLocal(ctx, config) {
    const state = { pages: [], sections: [], tasks: [] };
    for (const p of await ctx.page.list()) {
      const path = scopedPath(p, config.namespace);
      if (!path) continue;
      if (config.projects.length > 0 && !config.projects.includes(path[0].toLowerCase())) continue;
      const page = {
        slug: p.slug,
        title: p.title,
        path,
        projectId: p.props?.["todoist-project-id"] || null,
        archived: false
      };
      state.pages.push(page);
      scanPage(page, await ctx.blocks.query({ page: p.slug }), config.doingLabel, state);
    }
    return state;
  }
  function scanPage(page, blocks, doingLabel, out) {
    const byId = new Map(blocks.map((b) => [b.id, b]));
    const hasTaskChild = /* @__PURE__ */ new Set();
    for (const b of blocks) if (b.todo != null && b.parent) hasTaskChild.add(b.parent);
    const notes = /* @__PURE__ */ new Map();
    for (const b of blocks) if (b.todo == null && b.parent) notes.set(b.parent, [...notes.get(b.parent) ?? [], b.id]);
    const sectionIds = /* @__PURE__ */ new Set();
    for (const b of blocks) {
      if (b.todo != null) continue;
      const marked = b.props?.["todoist-section-id"];
      if (marked || page.projectId && b.parent == null && hasTaskChild.has(b.id)) {
        sectionIds.add(b.id);
        const section = { blockId: b.id, pageSlug: page.slug, name: b.text.trim(), sectionId: marked || null };
        out.sections.push(section);
      }
    }
    for (const b of blocks) {
      if (b.todo == null) continue;
      let parentBlockId = null;
      let sectionBlockId = null;
      let depth = 0;
      const seen = /* @__PURE__ */ new Set([b.id]);
      for (let a = b.parent ? byId.get(b.parent) : void 0; a && !seen.has(a.id); a = a.parent ? byId.get(a.parent) : void 0) {
        seen.add(a.id);
        if (a.todo != null) {
          parentBlockId ??= a.id;
          depth++;
        } else if (sectionBlockId == null && sectionIds.has(a.id)) {
          sectionBlockId = a.id;
        }
      }
      const task = {
        blockId: b.id,
        pageSlug: page.slug,
        todoistId: b.props?.["todoist-id"] || null,
        fields: fieldsFromBlock(b.text, b.todo, b.props ?? {}, doingLabel),
        parentBlockId,
        sectionBlockId,
        depth,
        notes: notes.get(b.id) ?? []
      };
      out.tasks.push(task);
    }
  }
  async function probeSnapshotBlocks(ctx, snapshot, scanned = /* @__PURE__ */ new Set()) {
    const missing = /* @__PURE__ */ new Set();
    for (const entry of Object.values(snapshot)) {
      if (!entry.blockId || scanned.has(entry.blockId)) continue;
      if (!await ctx.blocks.get(entry.blockId)) missing.add(entry.blockId);
    }
    return missing;
  }

  // src/merge.ts
  var FIELDS = [
    "content",
    "state",
    "scheduled",
    "deadline",
    "repeat",
    "priority",
    "labels"
  ];
  var STATE_RANK = { TODO: 0, DOING: 1, DONE: 2 };
  var OCCURRENCE = ["state", "scheduled", "repeat"];
  var absent = (v) => v === null || v === "" || Array.isArray(v) && v.length === 0 || v === 4;
  function norm(field, v) {
    if (field === "placement") {
      const p = v;
      return JSON.stringify(p.parentId ? { ...p, sectionId: null } : p);
    }
    return JSON.stringify(field === "labels" ? [...v].sort() : v);
  }
  function mergeTask(input) {
    const { base, local, remote, direction } = input;
    const conflicts = [];
    const remoteMs = parseTime(remote.updatedAt);
    const outlNewer = input.localEditedAt !== null && input.localEditedAt > remoteMs;
    let completionNotSent = false;
    function recurringDone(r) {
      const undated = base !== null && input.baseUnseen === true && base.fields.scheduled === null;
      const seen = base !== null && base.fields.state !== "DONE" && (undated || base.fields.scheduled === remote.fields.scheduled);
      if (seen) return "DONE";
      completionNotSent = base !== null && base.fields.state !== "DONE";
      return r;
    }
    function pick(name, l, r, b) {
      const recurring = input.recurring && OCCURRENCE.includes(name);
      if (direction === "push" && !recurring) return l;
      if (direction === "pull") return r;
      const ln = norm(name, l);
      const rn = norm(name, r);
      if (ln === rn) return l;
      if (recurring && name !== "state" && absent(l)) return r;
      if (recurring && name === "state" && l === "DONE" && r !== "DONE") return recurringDone(r);
      if (b !== void 0) {
        const bn = norm(name, b);
        if (ln !== bn && rn === bn) return l;
        if (rn !== bn && ln === bn) return r;
      } else if (name !== "content" && name !== "state" && name !== "placement") {
        if (absent(l) !== absent(r)) return absent(l) ? r : l;
      }
      const outlWins = name === "state" ? STATE_RANK[l] > STATE_RANK[r] : outlNewer;
      conflicts.push({
        todoistId: input.todoistId,
        field: name,
        local: l,
        remote: r,
        winner: outlWins ? "outl" : "todoist"
      });
      return outlWins ? l : r;
    }
    const mergedFields = { ...local.fields };
    for (const f of FIELDS) {
      mergedFields[f] = pick(f, local.fields[f], remote.fields[f], base?.fields[f]);
    }
    const placement = pick("placement", local.placement, remote.placement, base?.placement);
    const fieldsOut = mergedFields;
    const differs = (f, other) => norm(f, fieldsOut[f]) !== norm(f, other[f]);
    return {
      merged: { fields: fieldsOut, placement },
      pushFields: FIELDS.filter((f) => differs(f, remote.fields)),
      pushPlacement: norm("placement", placement) !== norm("placement", remote.placement),
      pullFields: FIELDS.filter((f) => differs(f, local.fields)),
      pullPlacement: norm("placement", placement) !== norm("placement", local.placement),
      conflicts,
      completionNotSent
    };
  }

  // src/outbox.ts
  var TEMP_REF = "?";
  var hasTemp = (p) => p.projectId === TEMP_REF || p.sectionId === TEMP_REF || p.parentId === TEMP_REF;
  var samePlacement = (a, b) => a.projectId === b.projectId && a.sectionId === b.sectionId && a.parentId === b.parentId;
  function placedAs(sent, r) {
    const ref = (s, real) => s === TEMP_REF ? real !== null : s === real;
    return ref(sent.projectId, r.projectId) && ref(sent.parentId, r.parentId) && (sent.parentId !== null || ref(sent.sectionId, r.sectionId));
  }
  function resolved(sent, r) {
    const ref = (s, real) => s === TEMP_REF ? real : s;
    return { projectId: ref(sent.projectId, r.projectId), sectionId: ref(sent.sectionId, r.sectionId), parentId: ref(sent.parentId, r.parentId) };
  }
  function settlePush(e, snapshot, remote) {
    const entry = snapshot[e.id];
    const r = remote.tasks[e.id];
    if (!entry || !r || r.isDeleted || entry.blockId !== "" && entry.blockId !== e.blockId) return;
    const fields = { ...entry.fields };
    for (const [k, v] of Object.entries(e.fields)) {
      if (k === "state" && r.isRecurring && entry.fields.state === "DONE") continue;
      if (norm(k, r.fields[k]) === norm(k, v)) fields[k] = v;
    }
    const closing = e.closing === void 0 && e.fields.state === "DONE" && entry.fields.repeat === null ? null : e.closing;
    const datedToo = "scheduled" in e.fields && r.updatedAt !== entry.updatedAt;
    if (closing !== void 0 && r.isRecurring && (entry.fields.scheduled === null || datedToo)) {
      if (closing === null) fields.state = "DONE";
      else fields.scheduled = closing;
    }
    const placement = e.placement && !hasTemp(e.placement) && samePlacement(e.placement, r.placement) ? e.placement : entry.placement;
    const owed = e.dateLater && r.isRecurring && norm("repeat", r.fields.repeat) === norm("repeat", e.fields.repeat) ? { dateOwed: true } : {};
    snapshot[e.id] = { ...entry, fields, placement, ...owed };
  }
  var sameSentFields = (sent, r) => norm("priority", sent.priority) === norm("priority", r.priority) && norm("labels", sent.labels) === norm("labels", r.labels);
  function candidates(e, snapshot, remote, linked, taken) {
    const sent = e.fields;
    const place = e.placement;
    return Object.values(remote.tasks).filter((r) => (e.landed || !r.isDeleted) && !linked.has(r.id) && !taken.has(r.id) && !snapshot[r.id] && r.fields.content === sent.content && placedAs(place, r.placement)).sort((a, b) => Number(sameSentFields(sent, b.fields)) - Number(sameSentFields(sent, a.fields)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  function settleOutbox(a) {
    const snapshot = { ...a.snapshot };
    const linked = new Set(a.local.tasks.flatMap((t) => t.todoistId ? [t.todoistId] : []));
    const blocksWithId = new Set(a.local.tasks.filter((t) => t.todoistId).map((t) => t.blockId));
    const taken = /* @__PURE__ */ new Set();
    const unmatched = [];
    for (const e of a.entries) if (e.kind === "push") settlePush(e, snapshot, a.remote);
    const adds = a.entries.filter((e) => e.kind === "add").sort((x, y) => x.blockId < y.blockId ? -1 : x.blockId > y.blockId ? 1 : 0);
    for (const e of adds) {
      if (blocksWithId.has(e.blockId) || Object.values(snapshot).some((s) => s.blockId === e.blockId)) continue;
      const r = candidates(e, snapshot, a.remote, linked, taken)[0];
      if (!r) {
        if (a.local.tasks.some((t) => t.blockId === e.blockId)) unmatched.push(e);
        continue;
      }
      taken.add(r.id);
      const sent = e.fields;
      const fields = sent.repeat !== null ? { ...sent, scheduled: r.fields.scheduled, repeat: r.fields.repeat } : sent;
      snapshot[r.id] = { blockId: e.blockId, fields, placement: resolved(e.placement, r.placement), updatedAt: r.updatedAt };
    }
    return { snapshot, unmatched };
  }
  function mergeOutbox(carried, planned) {
    const again = new Set(carried.filter((e) => e.kind === "add").map((e) => e.blockId));
    const kept = new Set(carried.map((e) => JSON.stringify(e)));
    return [...carried, ...planned.filter((e) => !(e.kind === "add" && again.has(e.blockId)) && !kept.has(JSON.stringify(e)))];
  }

  // src/pending.ts
  function rejectedOf(p, reports, runId, block) {
    const out = rejectedByReports(p, reports, runId);
    if (block) {
      for (const k of out.fields) if (norm(k, block[k]) === norm(k, p.fields[k])) out.fields.delete(k);
    }
    return out.link || out.placement || out.fields.size > 0 ? out : null;
  }
  function rejectedByReports(p, reports, runId) {
    const out = { link: false, placement: false, fields: /* @__PURE__ */ new Set() };
    if (reports.some((r) => r.reason === "overflow")) {
      out.link = p.link;
      out.placement = p.move !== null;
      for (const k of Object.keys(p.fields)) out.fields.add(k);
      return out;
    }
    for (const r of reports) {
      if (r.tag !== runId || r.block !== p.blockId) continue;
      if (r.kind === "edit-text") {
        for (const k of ["content", "state"]) if (k in p.fields) out.fields.add(k);
      } else if (r.kind === "move" && p.move) {
        out.placement = true;
      } else if (r.kind === "set-prop" && r.key === "todoist-id" && p.link) {
        out.link = true;
      } else if (r.kind === "set-prop" && r.key && r.key in p.fields) {
        out.fields.add(r.key);
      }
    }
    return out;
  }
  function restoreFields(entry, prev, keys, placement, pulled) {
    const fields = { ...entry.fields };
    for (const k of keys) if (norm(k, entry.fields[k]) === norm(k, pulled[k])) fields[k] = prev.fields[k];
    const updatedAt = prev.updatedAt === "" && fields.scheduled === null ? "" : entry.updatedAt;
    return { ...entry, fields, placement: placement ? prev.placement : entry.placement, updatedAt };
  }
  function deleteRejected(p, reports, runId) {
    return reports.some((r) => r.reason === "overflow" || r.tag === runId && r.kind === "delete" && r.block === p.blockId);
  }
  function restoreRejected(snapshot, pending, runId, reports, blocks) {
    const next = { ...snapshot };
    for (const p of pending) {
      if (p.deleted) {
        if (p.prev && !next[p.id] && deleteRejected(p, reports, runId)) next[p.id] = p.prev;
        continue;
      }
      const entry = next[p.id];
      if (!entry || entry.blockId !== p.blockId) continue;
      const bad = rejectedOf(p, reports, runId, blocks.get(p.blockId));
      if (!bad) continue;
      if (!p.prev) {
        if (!bad.link || bad.placement || bad.fields.size > 0) delete next[p.id];
      } else if (bad.link && p.prev.blockId !== entry.blockId) {
        next[p.id] = p.prev;
      } else {
        next[p.id] = restoreFields(entry, p.prev, bad.fields, bad.placement, p.fields);
      }
    }
    return next;
  }
  function rejectedLinks(links, runId, reports) {
    if (reports.some((r) => r.reason === "overflow")) return links;
    return links.filter(
      (l) => reports.some((r) => r.tag === runId && r.kind === "set-prop" && r.key === l.key && (l.blockId !== void 0 ? r.block === l.blockId : r.page === l.slug))
    );
  }

  // src/plan.ts
  var TRASHED_PREFIX = "trashed:";
  function projectTitle(namespace, path) {
    return [namespace, ...path].join("/");
  }
  function projectPath(projectId, projects) {
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    let cur = projects[projectId];
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      out.unshift(cur.isInbox ? "inbox" : cur.name);
      cur = cur.parentId ? projects[cur.parentId] : void 0;
    }
    return out;
  }
  function slugOf(title) {
    return title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }
  var ci = (s) => s.trim().toLowerCase();
  var eq = (a, b) => ci(a) === ci(b);
  var samePath = (a, b) => a.length === b.length && a.every((s, i) => eq(s, b[i]));
  var tempItem = (blockId) => stableUuid("item:" + blockId);
  function newCtx(input) {
    const d = input.config.direction;
    return {
      input,
      plan: {
        commands: [],
        intents: [],
        snapshot: { ...input.snapshot },
        commandOwners: {},
        conflicts: [],
        skippedDeletes: { outl: 0, todoist: 0 },
        counts: { created: 0, updated: 0, deleted: 0, closed: 0, notSent: 0 },
        recurringKept: [],
        pending: [],
        projectNames: { ...input.projectNames },
        pulled: [],
        outbox: []
      },
      creates: [],
      rest: [],
      canPush: d !== "pull",
      canPull: d !== "push",
      tasks: [],
      byBlock: /* @__PURE__ */ new Map(),
      idOfBlock: /* @__PURE__ */ new Map(),
      adopted: /* @__PURE__ */ new Set(),
      links: /* @__PURE__ */ new Map(),
      pageProject: /* @__PURE__ */ new Map(),
      projectSlug: /* @__PURE__ */ new Map(),
      newPages: /* @__PURE__ */ new Map(),
      sectionRef: /* @__PURE__ */ new Map(),
      sectionBlock: /* @__PURE__ */ new Map(),
      newSections: /* @__PURE__ */ new Map(),
      owed: /* @__PURE__ */ new Set()
    };
  }
  function emit2(c, type, owner, args, tag = "", fixedUuid) {
    const uuid = fixedUuid ?? stableUuid(`${c.input.runId}:${type}:${owner}${tag}`);
    c.rest.push({ type, uuid, args });
    c.plan.commandOwners[uuid] = owner;
    return uuid;
  }
  function parentRef(c, parentBlockId) {
    if (!parentBlockId) return null;
    const id = c.idOfBlock.get(parentBlockId);
    if (id) return c.input.remote.tasks[id] && !c.input.remote.tasks[id].isDeleted ? id : null;
    return c.byBlock.has(parentBlockId) ? tempItem(parentBlockId) : null;
  }
  function underDeadParent(c, t) {
    return t.parentBlockId !== null && c.idOfBlock.has(t.parentBlockId) && parentRef(c, t.parentBlockId) === null;
  }
  function localPlacement(c, t) {
    return {
      projectId: c.pageProject.get(t.pageSlug) ?? "",
      sectionId: t.sectionBlockId ? c.sectionRef.get(t.sectionBlockId) ?? null : null,
      parentId: parentRef(c, t.parentBlockId)
    };
  }
  var byBlockId = (a, b) => a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0;
  function pickKeepers(tasks) {
    const kids = /* @__PURE__ */ new Map();
    for (const t of tasks) if (t.parentBlockId) kids.set(t.parentBlockId, (kids.get(t.parentBlockId) ?? 0) + 1);
    const weight = (t) => t.notes.length + (kids.get(t.blockId) ?? 0);
    const groups = /* @__PURE__ */ new Map();
    for (const t of tasks) if (t.todoistId) groups.set(t.todoistId, [...groups.get(t.todoistId) ?? [], t]);
    const dropped = /* @__PURE__ */ new Map();
    for (const g of groups.values()) {
      const [keeper, ...rest] = [...g].sort((a, b) => weight(b) - weight(a) || byBlockId(a, b));
      for (const t of rest) dropped.set(t.blockId, keeper.blockId);
    }
    return dropped;
  }
  function moveToKeeper(c, dropped) {
    const all = c.input.local.tasks;
    const byId = new Map(all.map((t) => [t.blockId, t]));
    const above = (blockId, of) => {
      for (let b = byId.get(of)?.parentBlockId, n = 0; b && n < MAX_DEPTH; b = byId.get(b)?.parentBlockId, n++) if (b === blockId) return true;
      return false;
    };
    for (const [loser, keeper] of dropped) {
      const held = [...all.filter((t) => t.parentBlockId === loser && !dropped.has(t.blockId)).map((t) => t.blockId), ...byId.get(loser)?.notes ?? []];
      for (const blockId of held) {
        if (blockId !== keeper && !above(blockId, keeper)) c.plan.intents.push({ kind: "move", blockId, target: { toParent: keeper } });
      }
    }
    for (const loser of dropped.keys()) c.plan.intents.push({ kind: "delete", blockId: loser });
  }
  function dedup(c) {
    const dropped = pickKeepers(c.input.local.tasks);
    if (c.canPull) moveToKeeper(c, dropped);
    c.tasks = c.input.local.tasks.filter((t) => !dropped.has(t.blockId)).map((t) => t.parentBlockId && dropped.has(t.parentBlockId) ? { ...t, parentBlockId: dropped.get(t.parentBlockId) } : t);
    for (const t of c.tasks) {
      c.byBlock.set(t.blockId, t);
      if (t.todoistId) {
        c.idOfBlock.set(t.blockId, t.todoistId);
        c.links.set(t.todoistId, t);
      }
    }
  }
  function inScope(config, name) {
    return config.projects.length === 0 || config.projects.includes(ci(name));
  }
  function syncPage(c, slug, projectId) {
    c.pageProject.set(slug, projectId);
    c.projectSlug.set(projectId, slug);
  }
  function renameProject(c, p, page, path) {
    const names = c.plan.projectNames;
    const remoteName = path[path.length - 1];
    const localName = page.path[page.path.length - 1] ?? remoteName;
    if (p.isInbox || eq(localName, remoteName)) {
      names[p.id] = remoteName;
      return;
    }
    const base = c.input.projectNames[p.id];
    const localChanged = base !== void 0 && !eq(localName, base);
    const remoteChanged = base !== void 0 && !eq(remoteName, base);
    const pushName = () => {
      if (!c.canPush) return;
      emit2(c, "project_update", p.id, { id: p.id, name: localName });
      names[p.id] = localName;
    };
    const pullName = () => {
      if (!c.canPull) return;
      c.plan.intents.push({
        kind: "setPageProp",
        slug: page.slug,
        key: "title",
        value: projectTitle(c.input.config.namespace, path)
      });
      names[p.id] = remoteName;
    };
    if (localChanged && !remoteChanged) return pushName();
    if (remoteChanged && !localChanged) return pullName();
    if (c.input.config.direction === "push") return pushName();
    if (c.input.config.direction === "both") {
      c.plan.conflicts.push({ todoistId: p.id, field: "projectName", local: localName, remote: remoteName, winner: "todoist" });
    }
    pullName();
  }
  function projectsToPages(c) {
    const { local, remote, config } = c.input;
    const byProject = /* @__PURE__ */ new Map();
    for (const pg of local.pages) if (pg.projectId && !byProject.has(pg.projectId)) byProject.set(pg.projectId, pg);
    const adopted = /* @__PURE__ */ new Set();
    const relinked = /* @__PURE__ */ new Set();
    for (const l of c.input.relinks) {
      const pg = l.key === "todoist-project-id" ? local.pages.find((x) => x.slug === l.slug) : void 0;
      if (!pg || pg.projectId || pg.archived || byProject.has(l.id) || !remote.projects[l.id] || remote.projects[l.id].isDeleted) continue;
      byProject.set(l.id, pg);
      relinked.add(pg.slug);
    }
    for (const p of Object.values(remote.projects)) {
      const linkedPage = byProject.get(p.id);
      if (p.isDeleted || p.isArchived) {
        if (linkedPage && !linkedPage.archived && c.canPull) {
          c.plan.intents.push({ kind: "setPageProp", slug: linkedPage.slug, key: "todoist-archived", value: "true" });
        }
        continue;
      }
      const path = projectPath(p.id, remote.projects);
      if (!inScope(config, p.isInbox ? "inbox" : p.name)) continue;
      if (linkedPage) {
        if (linkedPage.archived) continue;
        syncPage(c, linkedPage.slug, p.id);
        if (relinked.has(linkedPage.slug)) {
          adopted.add(linkedPage.slug);
          c.plan.intents.push({ kind: "setPageProp", slug: linkedPage.slug, key: "todoist-project-id", value: p.id });
        }
        renameProject(c, p, linkedPage, path);
        continue;
      }
      const match = local.pages.find((pg) => !pg.projectId && !pg.archived && !adopted.has(pg.slug) && samePath(pg.path, path));
      if (match) {
        adopted.add(match.slug);
        c.plan.intents.push({ kind: "setPageProp", slug: match.slug, key: "todoist-project-id", value: p.id });
        syncPage(c, match.slug, p.id);
        c.plan.projectNames[p.id] = path[path.length - 1];
      } else if (c.canPull) {
        const slug = slugOf(projectTitle(config.namespace, path));
        syncPage(c, slug, p.id);
        c.newPages.set(slug, p.id);
        c.plan.projectNames[p.id] = path[path.length - 1];
      }
    }
    addProjects(c, adopted);
  }
  function addProjects(c, adopted) {
    if (!c.canPush) return;
    const { local, config } = c.input;
    const fresh = local.pages.filter((pg) => !pg.projectId && !pg.archived && !adopted.has(pg.slug) && pg.path.length > 0).filter((pg) => inScope(config, pg.path[pg.path.length - 1])).sort((a, b) => a.path.length - b.path.length);
    for (const pg of fresh) {
      const temp = stableUuid("project:" + pg.slug);
      const name = pg.path[pg.path.length - 1];
      const args = { name };
      const parent = local.pages.find((o) => o.path.length === pg.path.length - 1 && o.path.length > 0 && samePath(o.path, pg.path.slice(0, -1)));
      const parentRef2 = parent ? c.pageProject.get(parent.slug) ?? parent.projectId : null;
      if (parentRef2) args.parent_id = parentRef2;
      c.creates.push({ type: "project_add", uuid: stableUuid("project-add:" + pg.slug), temp_id: temp, args });
      c.plan.intents.push({ kind: "setPagePropFromTemp", slug: pg.slug, key: "todoist-project-id", tempId: temp });
      c.pageProject.set(pg.slug, temp);
    }
  }
  function sections(c) {
    const { local, remote } = c.input;
    for (const [slug, ref] of c.pageProject) {
      const blocks = local.sections.filter((s) => s.pageSlug === slug);
      const claimed = /* @__PURE__ */ new Set();
      for (const b of blocks) {
        const again = b.sectionId ? void 0 : c.input.relinks.find((l) => l.key === "todoist-section-id" && l.blockId === b.blockId)?.id;
        if (again && remote.sections[again] && !remote.sections[again].isDeleted && !claimed.has(again)) {
          c.sectionRef.set(b.blockId, again);
          c.sectionBlock.set(again, b.blockId);
          claimed.add(again);
          c.plan.intents.push({ kind: "setProp", blockId: b.blockId, key: "todoist-section-id", value: again });
          continue;
        }
        if (!b.sectionId) continue;
        c.sectionRef.set(b.blockId, b.sectionId);
        c.sectionBlock.set(b.sectionId, b.blockId);
        claimed.add(b.sectionId);
      }
      for (const s of Object.values(remote.sections)) {
        if (s.projectId !== ref || s.isDeleted || claimed.has(s.id)) continue;
        const b = blocks.find((x) => !x.sectionId && !c.sectionRef.has(x.blockId) && eq(x.name, s.name));
        if (b) {
          c.sectionRef.set(b.blockId, s.id);
          c.sectionBlock.set(s.id, b.blockId);
          c.plan.intents.push({ kind: "setProp", blockId: b.blockId, key: "todoist-section-id", value: s.id });
        } else if (c.canPull) {
          c.newSections.set(s.id, { slug, node: { text: s.name, props: { "todoist-section-id": s.id }, children: [] } });
        }
      }
      if (!c.canPush) continue;
      for (const b of blocks) {
        if (c.sectionRef.has(b.blockId)) continue;
        const temp = stableUuid("section:" + b.blockId);
        c.creates.push({
          type: "section_add",
          uuid: stableUuid("section-add:" + b.blockId),
          temp_id: temp,
          args: { name: b.name.trim(), project_id: ref }
        });
        c.plan.intents.push({ kind: "setPropFromTemp", blockId: b.blockId, key: "todoist-section-id", tempId: temp });
        c.sectionRef.set(b.blockId, temp);
      }
    }
  }
  function unlinkedRemote(c) {
    return Object.values(c.input.remote.tasks).filter((r) => {
      if (r.isDeleted || r.fields.state === "DONE" || c.links.has(r.id)) return false;
      const snap = c.input.snapshot[r.id];
      if (c.canPush && c.input.deletedPulls.has(r.id)) return false;
      return !(snap && snap.blockId !== "") && c.projectSlug.has(r.placement.projectId);
    });
  }
  function relinkTasks(c) {
    const owner = /* @__PURE__ */ new Map();
    for (const [id, e] of Object.entries(c.input.snapshot)) if (e.blockId !== "") owner.set(e.blockId, id);
    for (const t of c.tasks) {
      const id = owner.get(t.blockId);
      const r = id ? c.input.remote.tasks[id] : void 0;
      if (!id || !r || t.todoistId || c.links.has(id)) continue;
      c.idOfBlock.set(t.blockId, id);
      c.links.set(id, t);
      if (r.isDeleted) continue;
      c.adopted.add(id);
      c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: id });
    }
  }
  var FIELDS_NO_CONTENT = ["state", "scheduled", "deadline", "repeat", "priority", "labels"];
  function adoptTasks(c) {
    relinkTasks(c);
    for (const r of unlinkedRemote(c)) {
      const slug = c.projectSlug.get(r.placement.projectId);
      const same = c.tasks.filter((x) => x.pageSlug === slug && !x.todoistId && x.fields.state !== "DONE" && !c.idOfBlock.has(x.blockId) && eq(x.fields.content, r.fields.content));
      const t = same.find((x) => FIELDS_NO_CONTENT.every((k) => norm(k, x.fields[k]) === norm(k, r.fields[k]))) ?? same[0];
      if (!t) continue;
      c.idOfBlock.set(t.blockId, r.id);
      c.links.set(r.id, t);
      c.adopted.add(r.id);
      c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: r.id });
    }
  }
  function pushTask(c, id, m, r) {
    const f = m.merged.fields;
    const stateMoved = m.pushFields.includes("state");
    const reopening = stateMoved && f.state !== "DONE" && r.fields.state === "DONE" && !r.isRecurring;
    const closing = stateMoved && f.state === "DONE";
    const { due, ...args } = contentArgs(f, c.input.config.doingLabel, r.fields, r);
    if (reopening) {
      emit2(c, "item_uncomplete", id, { id });
      if (f.state === "TODO" && args.labels === void 0) args.labels = f.labels;
    }
    if (Object.keys(args).length > 0) emit2(c, "item_update", id, { id, ...args });
    if (due !== void 0) {
      emit2(c, "item_update", id, { id, due }, ":due");
      if (dateOwed(f, r)) c.owed.add(id);
    }
    let closed = null;
    if (closing) {
      closed = emit2(c, "item_close", id, { id }, "", r.isRecurring ? closeUuid(id, r.fields.scheduled) : void 0);
      c.plan.counts.closed++;
    }
    if (m.pushPlacement) {
      const p = m.merged.placement;
      emit2(c, "item_move", id, { id, ...p.parentId ? { parent_id: p.parentId } : p.sectionId ? { section_id: p.sectionId } : { project_id: p.projectId } });
    }
    return closing && r.isRecurring ? closed : null;
  }
  function recordPush(c, id, blockId, m, r) {
    if (m.pushFields.length === 0 && !m.pushPlacement) return;
    const sent = {};
    const owed = c.owed.has(id);
    for (const k of m.pushFields) if (!(owed && k === "scheduled")) sent[k] = m.merged.fields[k];
    const recurs = r.isRecurring || m.merged.fields.repeat !== null;
    const closing = sent.state === "DONE" && recurs ? { closing: m.merged.fields.scheduled } : {};
    c.plan.outbox.push({ kind: "push", id, blockId, fields: sent, placement: m.pushPlacement ? m.merged.placement : null, ...closing, ...owed ? { dateLater: true } : {} });
  }
  function moveTarget(c, p) {
    if (p.parentId) {
      const parent = c.links.get(p.parentId);
      return parent ? { toParent: parent.blockId } : null;
    }
    if (p.sectionId) {
      const block = c.sectionBlock.get(p.sectionId);
      return block ? { toParent: block } : null;
    }
    const slug = c.projectSlug.get(p.projectId);
    return slug && !c.newPages.has(slug) ? { toPage: slug } : null;
  }
  function pullTask(c, t, m, closed, pend) {
    const f = m.merged.fields;
    const pullContent = m.pullFields.includes("content");
    const pullState = m.pullFields.includes("state") || closed !== null;
    if (pullContent || pullState) {
      const state = closed !== null ? "TODO" : f.state;
      const ifFailed = closed !== null ? { ifFailed: { uuid: closed, text: blockText(f.state, f.content) } } : {};
      c.plan.intents.push({ kind: "edit", blockId: t.blockId, text: blockText(state, f.content), ...ifFailed });
      if (pullContent) pend.fields.content = f.content;
      if (pullState) pend.fields.state = state;
    }
    const props = fieldProps(f);
    for (const k of m.pullFields) {
      if (k === "content" || k === "state") continue;
      c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: k, value: props[k] ?? null });
      pend.fields[k] = f[k];
    }
    if (!m.pullPlacement) return true;
    const target = moveTarget(c, m.merged.placement);
    if (!target) return false;
    c.plan.intents.push({ kind: "move", blockId: t.blockId, target });
    pend.move = target;
    return true;
  }
  var owedBase = (e, r) => !e ? null : e.dateOwed && r.isRecurring ? { ...e, fields: { ...e.fields, scheduled: r.fields.scheduled } } : e;
  function mergeLinked(c) {
    const { remote, snapshot, localEdits, config } = c.input;
    const out = [];
    for (const [id, t] of c.links) {
      const r = remote.tasks[id];
      if (!r || r.isDeleted || !c.pageProject.has(t.pageSlug)) continue;
      const base = owedBase(snapshot[id], r);
      const local = { fields: t.fields, placement: localPlacement(c, t) };
      const m = mergeTask({
        todoistId: id,
        base: base && { fields: base.fields, placement: base.placement },
        local,
        remote: { fields: r.fields, placement: r.placement, updatedAt: r.updatedAt },
        localEditedAt: localEdits[t.blockId] ?? null,
        direction: config.direction,
        recurring: r.isRecurring,
        baseUnseen: base?.updatedAt === ""
      });
      c.plan.conflicts.push(...m.conflicts);
      if (m.completionNotSent) c.plan.counts.notSent++;
      if (c.canPull && underDeadParent(c, t)) m.pullPlacement = true;
      out.push({ id, t, r, base, local, m });
    }
    return out;
  }
  function parentMap(c, items) {
    const byId = new Map(items.map((x) => [x.id, x]));
    return (id) => {
      const x = byId.get(id);
      return x ? x.m.merged.placement.parentId : c.input.remote.tasks[id]?.placement.parentId ?? null;
    };
  }
  var MAX_DEPTH = 1e3;
  function onCycle(ids, parentOf) {
    return ids.filter((id) => {
      let p = parentOf(id);
      for (let n = 0; p && n < MAX_DEPTH; p = parentOf(p), n++) if (p === id) return true;
      return false;
    });
  }
  function breakCycles(c, items) {
    const parentOf = parentMap(c, items);
    const ids = items.map((x) => x.id);
    for (let n = 0; n < items.length; n++) {
      const pushed = onCycle(ids, parentOf).flatMap((id) => items.filter((x2) => x2.id === id && x2.m.pushPlacement));
      const x = pushed.sort((a, b) => a.id < b.id ? 1 : -1)[0];
      if (!x) return;
      x.m.merged = { ...x.m.merged, placement: x.r.placement };
      x.m.pushPlacement = false;
      x.m.pullPlacement = c.canPull && norm("placement", x.r.placement) !== norm("placement", x.local.placement);
    }
  }
  function sortMoves(xs, isMove, depth) {
    const slots = xs.flatMap((x, i) => isMove(x) ? [i] : []);
    const sorted = slots.map((i) => xs[i]).sort((a, b) => depth(a) - depth(b));
    const out = [...xs];
    slots.forEach((i, k) => out[i] = sorted[k]);
    return out;
  }
  function orderMoves(c, items) {
    const parentOf = parentMap(c, items);
    const depthOf = (id) => {
      let d = 0;
      for (let p = parentOf(id); p && d < MAX_DEPTH; p = parentOf(p)) d++;
      return d;
    };
    const byBlock = new Map(items.map((x) => [x.t.blockId, x.id]));
    c.rest = sortMoves(c.rest, (x) => x.type === "item_move", (x) => depthOf(c.plan.commandOwners[x.uuid]));
    c.plan.intents = sortMoves(c.plan.intents, (i) => i.kind === "move" && byBlock.has(i.blockId), (i) => depthOf(byBlock.get(i.blockId)));
  }
  function applyLinked(c, x) {
    const { id, t, r, base, local, m } = x;
    const before = c.rest.length + c.plan.intents.length;
    const closed = pushTask(c, id, m, r);
    recordPush(c, id, t.blockId, m, r);
    const reset = closed !== null;
    const counted = base && r.isRecurring && local.fields.state === "DONE" && m.merged.fields.state !== "DONE";
    const dated = base && reset && base.fields.scheduled === null ? { ...base, fields: { ...base.fields, scheduled: r.fields.scheduled } } : base;
    const prev = counted ? { ...base, fields: { ...base.fields, state: "DONE" } } : dated;
    const pend = { id, blockId: t.blockId, prev, link: c.adopted.has(id), fields: {}, move: null };
    const placed = pullTask(c, t, m, closed, pend);
    if (pend.link || pend.move || Object.keys(pend.fields).length > 0) c.plan.pending.push(pend);
    if (c.rest.length + c.plan.intents.length > before) c.plan.counts.updated++;
    const owed = c.owed.has(id);
    const fields = { ...m.merged.fields, ...reset ? { state: "TODO" } : {}, ...owed ? { scheduled: r.fields.scheduled } : {} };
    c.plan.snapshot[id] = {
      blockId: t.blockId,
      fields,
      placement: placed ? m.merged.placement : base?.placement ?? local.placement,
      updatedAt: r.updatedAt,
      ...owed ? { dateOwed: true } : {}
    };
  }
  function linkedTasks(c) {
    const items = mergeLinked(c);
    breakCycles(c, items);
    for (const x of items) applyLinked(c, x);
    orderMoves(c, items);
  }
  function remoteNode(r) {
    const props = { "todoist-id": r.id };
    for (const [k, v] of Object.entries(fieldProps(r.fields))) if (v !== null) props[k] = v;
    return { text: blockText(r.fields.state, r.fields.content), props, children: [] };
  }
  function remoteOnlyTasks(c) {
    const pageTrees = /* @__PURE__ */ new Map();
    const blockTrees = /* @__PURE__ */ new Map();
    const add = (m, key, node) => {
      m.set(key, [...m.get(key) ?? [], node]);
    };
    for (const slug of c.newPages.keys()) pageTrees.set(slug, []);
    if (c.canPull) {
      const fresh = unlinkedRemote(c);
      const nodes = new Map(fresh.map((r) => [r.id, remoteNode(r)]));
      for (const r of fresh) {
        const node = nodes.get(r.id);
        const { parentId, sectionId, projectId } = r.placement;
        const parentNode = parentId ? nodes.get(parentId) : void 0;
        const parentBlock = parentId ? c.links.get(parentId) : void 0;
        const newSection = sectionId ? c.newSections.get(sectionId) : void 0;
        const sectionBlock = sectionId ? c.sectionBlock.get(sectionId) : void 0;
        if (parentNode) parentNode.children?.push(node);
        else if (parentBlock) add(blockTrees, parentBlock.blockId, node);
        else if (newSection) newSection.node.children?.push(node);
        else if (sectionBlock) add(blockTrees, sectionBlock, node);
        else add(pageTrees, c.projectSlug.get(projectId), node);
        c.plan.snapshot[r.id] = { blockId: "", fields: r.fields, placement: r.placement, updatedAt: r.updatedAt };
        c.plan.pulled.push(r.id);
        c.plan.counts.created++;
      }
      for (const s of c.newSections.values()) add(pageTrees, s.slug, s.node);
    }
    for (const [slug, tree] of pageTrees) {
      c.plan.intents.push({ kind: "appendToPage", slug, tree });
      const projectId = c.newPages.get(slug);
      if (projectId === void 0) continue;
      const path = projectPath(projectId, c.input.remote.projects);
      c.plan.intents.push({ kind: "setPageProp", slug, key: "title", value: projectTitle(c.input.config.namespace, path) });
      c.plan.intents.push({ kind: "setPageProp", slug, key: "todoist-project-id", value: projectId });
    }
    for (const [blockId, tree] of blockTrees) c.plan.intents.push({ kind: "appendToBlock", blockId, tree });
  }
  function underHeld(c, t) {
    for (let b = t, n = 0; b && n < 100; b = b.parentBlockId ? c.byBlock.get(b.parentBlockId) : void 0, n++) {
      if (c.input.heldAdds.has(b.blockId)) return true;
    }
    return false;
  }
  function localOnlyTasks(c) {
    if (!c.canPush) return;
    const doing = c.input.config.doingLabel;
    const fresh = c.tasks.filter((t) => !t.todoistId && !c.idOfBlock.has(t.blockId) && c.pageProject.has(t.pageSlug) && !underHeld(c, t)).sort((a, b) => a.depth - b.depth);
    for (const t of fresh) {
      const temp = tempItem(t.blockId);
      const pl = localPlacement(c, t);
      const args = { ...contentArgs(t.fields, doing, null), project_id: pl.projectId };
      if (pl.parentId) args.parent_id = pl.parentId;
      else if (pl.sectionId) args.section_id = pl.sectionId;
      const uuid = stableUuid("item-add:" + t.blockId);
      c.creates.push({ type: "item_add", uuid, temp_id: temp, args });
      c.plan.commandOwners[uuid] = temp;
      c.plan.intents.push({ kind: "setPropFromTemp", blockId: t.blockId, key: "todoist-id", tempId: temp });
      if (t.fields.repeat) emit2(c, "item_update", temp, { id: temp, due: firstDueArg(t.fields) }, ":due");
      if (t.fields.state === "DONE") {
        emit2(c, "item_close", temp, { id: temp });
        c.plan.counts.closed++;
      }
      const owed = t.fields.repeat !== null && t.fields.scheduled !== null;
      c.plan.snapshot[temp] = { blockId: t.blockId, fields: owed ? { ...t.fields, scheduled: null } : t.fields, placement: pl, updatedAt: "", ...owed ? { dateOwed: true } : {} };
      c.plan.pending.push({ id: temp, blockId: t.blockId, prev: null, link: true, fields: {}, move: null });
      c.plan.outbox.push({ kind: "add", id: temp, blockId: t.blockId, fields: t.fields, placement: pl });
      c.plan.counts.created++;
    }
  }
  function rescueChildren(c, dying) {
    const survivor = (blockId) => {
      let b = c.byBlock.get(blockId);
      while (b.parentBlockId && dying.has(b.parentBlockId) && c.byBlock.has(b.parentBlockId)) b = c.byBlock.get(b.parentBlockId);
      return b.parentBlockId ? { toParent: b.parentBlockId } : b.sectionBlockId ? { toParent: b.sectionBlockId } : { toPage: b.pageSlug };
    };
    const moving = new Set(c.plan.intents.flatMap((i) => i.kind === "move" ? [i.blockId] : []));
    for (const id of dying) {
      for (const note of c.byBlock.get(id)?.notes ?? []) if (!moving.has(note)) c.plan.intents.push({ kind: "move", blockId: note, target: survivor(id) });
    }
    for (const t of c.tasks) {
      if (!t.parentBlockId || !dying.has(t.parentBlockId) || dying.has(t.blockId) || moving.has(t.blockId)) continue;
      c.plan.intents.push({ kind: "move", blockId: t.blockId, target: survivor(t.parentBlockId) });
    }
  }
  function deletes(c) {
    const { snapshot, remote, missingBlocks, config } = c.input;
    const real = [];
    let todoist = [];
    for (const [id, entry] of Object.entries(snapshot)) {
      const r = remote.tasks[id];
      if (!r) continue;
      if (r.isDeleted) {
        if (!c.canPull) continue;
        const block = c.links.get(id);
        if (block) real.push({ id, blockId: block.blockId });
        else delete c.plan.snapshot[id];
      } else if (c.canPush && entry.blockId !== "" && missingBlocks.has(entry.blockId) && !c.links.has(id)) {
        todoist.push(id);
      }
    }
    if (c.canPush) {
      for (const id of c.input.deletedPulls) if (remote.tasks[id] && !remote.tasks[id].isDeleted && !c.links.has(id)) todoist.push(id);
    }
    const kept = (id) => remote.tasks[id]?.isRecurring === true || c.input.recurringKept.includes(id);
    c.plan.recurringKept = [...new Set(todoist.filter(kept))];
    for (const id of c.plan.recurringKept) {
      const e = c.plan.snapshot[id];
      if (e?.blockId === "") c.plan.snapshot[id] = { ...e, blockId: TRASHED_PREFIX + id };
    }
    todoist = todoist.filter((id) => !kept(id));
    if (c.canPull && c.input.retryDeletes) {
      for (const [id, block] of c.links) if (!snapshot[id] && remote.tasks[id]?.isDeleted) real.push({ id, blockId: block.blockId });
    }
    if (real.length > config.deleteLimit) {
      c.plan.skippedDeletes.outl = real.length;
    } else {
      rescueChildren(c, new Set(real.map((o) => o.blockId)));
      for (const o of real) {
        c.plan.intents.push({ kind: "delete", blockId: o.blockId });
        if (snapshot[o.id]) c.plan.pending.push({ id: o.id, blockId: o.blockId, prev: snapshot[o.id], link: false, fields: {}, move: null, deleted: true });
        delete c.plan.snapshot[o.id];
        c.plan.counts.deleted++;
      }
    }
    if (todoist.length > config.deleteLimit) {
      c.plan.skippedDeletes.todoist = todoist.length;
      return;
    }
    for (const id of todoist) {
      emit2(c, "item_delete", id, { id });
      delete c.plan.snapshot[id];
      c.plan.counts.deleted++;
    }
  }
  function markTemps(c) {
    const temps = new Set(c.creates.flatMap((x) => x.temp_id ? [x.temp_id] : []));
    const ref = (id) => id !== null && temps.has(id) ? TEMP_REF : id;
    c.plan.outbox = c.plan.outbox.map((e) => {
      const p = e.placement;
      return p ? { ...e, placement: { projectId: ref(p.projectId), sectionId: ref(p.sectionId), parentId: ref(p.parentId) } } : e;
    });
  }
  function planSync(input) {
    const c = newCtx(input);
    dedup(c);
    projectsToPages(c);
    sections(c);
    adoptTasks(c);
    linkedTasks(c);
    remoteOnlyTasks(c);
    localOnlyTasks(c);
    deletes(c);
    c.plan.commands = [...c.creates, ...c.rest];
    markTemps(c);
    return c.plan;
  }

  // src/trash.ts
  function trashedByTask(blocks) {
    const out = /* @__PURE__ */ new Map();
    for (const b of blocks) {
      const id = b.page === "" ? b.props?.["todoist-id"] : void 0;
      if (id) out.set(id, [...out.get(id) ?? [], b.id]);
    }
    return out;
  }
  function deletedPulls(a) {
    const trashed = trashedByTask(a.blocks);
    const live = new Set(a.blocks.flatMap((b) => b.page !== "" && b.props?.["todoist-id"] ? [b.props["todoist-id"]] : []));
    const overflow = a.reports.some((r) => r.reason === "overflow");
    const appendRejected = a.reports.some((r) => r.kind === "append-tree" && r.tag === a.pendingRun);
    const out = /* @__PURE__ */ new Set();
    for (const [id, entry] of Object.entries(a.snapshot)) {
      const known = a.ledger[id];
      if (entry.blockId !== "" || !known || live.has(id) || overflow) continue;
      if (appendRejected && known.run === a.pendingRun) continue;
      if ((trashed.get(id) ?? []).some((b) => !known.trashed.includes(b))) out.add(id);
    }
    return out;
  }
  function nextLedger(prev, snapshot, pulled, trashed, runId) {
    const out = {};
    for (const [id, e] of Object.entries(snapshot)) if (e.blockId === "" && prev[id]) out[id] = prev[id];
    for (const id of pulled) if (snapshot[id]?.blockId === "") out[id] = { run: runId, trashed: trashed.get(id) ?? [] };
    return out;
  }

  // src/writes.ts
  function writesOf(ctx) {
    const w = ctx.writes;
    return typeof w?.rejected === "function" ? w : void 0;
  }

  // src/sync.ts
  var FULL_SYNC_EVERY = 12;
  var MAX_PROBES = 20;
  var SYNC_TIMEOUT_MS = 15e3;
  var NO_TOKEN = "No Todoist token. Run: outl plugin secret set run.avelino.todoist token";
  function failure(ctx, e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.log.error(msg);
    let why = msg;
    if (e instanceof TodoistError && e.status === 401) why = "the token was refused (401). Set a new one with: outl plugin secret set run.avelino.todoist token";
    else if (e instanceof TodoistError && e.status === 429) why = `rate limited${e.retryAfter !== null ? `, retry in ${e.retryAfter}s` : ""}`;
    const message = `Todoist sync failed: ${why}`;
    ctx.ui.notify(message);
    return { ok: false, message };
  }
  async function readRemote(ctx, token, store, doingLabel) {
    const full = store.runCount % FULL_SYNC_EVERY === 0 && !(store.runCount === 0 && store.syncToken !== "*") || store.runCount > 0 && store.schema < SCHEMA;
    const first = await syncRead(ctx, token, full ? "*" : store.syncToken, SYNC_TIMEOUT_MS);
    let remote = foldSync(store.remote, first, doingLabel);
    if (!full || store.syncToken === "*") return { remote, syncToken: first.syncToken, listedOpenOnly: first.fullSync };
    const since = await syncRead(ctx, token, store.syncToken, SYNC_TIMEOUT_MS);
    remote = foldSync(remote, since, doingLabel);
    return { remote, syncToken: since.syncToken, listedOpenOnly: true };
  }
  async function resolveVanished(ctx, token, remote, base, snapshot, doingLabel, timeoutMs) {
    const gone = Object.keys(snapshot).filter((id) => !remote.tasks[id]).slice(0, MAX_PROBES);
    for (const id of gone) {
      if (base.tasks[id]?.isDeleted) {
        remote.tasks[id] = base.tasks[id];
        continue;
      }
      const item = await getTask(ctx, token, id, timeoutMs);
      if (item) remote.tasks[id] = remoteTaskFromItem(item, doingLabel);
    }
  }
  function nextSnapshot(plan, old, failed, tempIds) {
    const next = { ...plan.snapshot };
    const revertedBlocks = /* @__PURE__ */ new Set();
    const failedTypes = /* @__PURE__ */ new Map();
    for (const c of plan.commands) {
      const owner = plan.commandOwners[c.uuid];
      if (failed.has(c.uuid) && owner !== void 0) failedTypes.set(owner, /* @__PURE__ */ new Set([...failedTypes.get(owner) ?? [], commandKind(c)]));
    }
    for (const [owner, types] of failedTypes) {
      for (const e of [old[owner], plan.snapshot[owner]]) if (e?.blockId) revertedBlocks.add(e.blockId);
      if (old[owner]) next[owner] = takeBack(old[owner], plan.snapshot[owner], plan.outbox.find((e) => e.kind === "push" && e.id === owner), types);
      else if (types.has("item_add")) delete next[owner];
      else if (next[owner]) next[owner] = afterAdd(next[owner], types);
    }
    for (const [temp, id] of Object.entries(tempIds)) {
      if (!next[temp]) continue;
      next[id] = next[temp];
      delete next[temp];
    }
    for (const c of plan.commands) if (c.temp_id && !(c.temp_id in tempIds)) delete next[c.temp_id];
    const unmapped = new Set(plan.commands.flatMap((c) => c.temp_id && !(c.temp_id in tempIds) ? [c.temp_id] : []));
    for (const [id, e] of Object.entries(next)) {
      const placement = realPlacement(e.placement, tempIds);
      if (isUnresolved(placement, unmapped)) next[id] = old[id] ? { ...e, placement: old[id].placement } : e;
      else next[id] = { ...e, placement };
    }
    return { snapshot: next, revertedBlocks };
  }
  function afterAdd(e, types) {
    const fields = { ...e.fields };
    if (types.has("item_close")) fields.state = "TODO";
    if (types.has(DUE_UPDATE)) {
      fields.scheduled = null;
      fields.repeat = null;
    }
    const out = { ...e, fields };
    if (types.has(DUE_UPDATE)) delete out.dateOwed;
    return out;
  }
  var DUE_UPDATE = "item_update:due";
  var PUSH_TYPES = /* @__PURE__ */ new Set(["item_update", DUE_UPDATE, "item_move", "item_close", "item_uncomplete"]);
  function commandKind(c) {
    return c.type === "item_update" && "due" in c.args ? DUE_UPDATE : c.type;
  }
  function carries(types, k, before, after) {
    if (k === "scheduled" || k === "repeat") return types.has(DUE_UPDATE);
    if (k !== "state") return types.has("item_update");
    const doneEdge = before === "DONE" || after === "DONE";
    return doneEdge && (types.has("item_close") || types.has("item_uncomplete")) || before === "DOING" !== (after === "DOING") && types.has("item_update");
  }
  function takeBack(old, planned, sent, types) {
    if (!planned || !sent) return old;
    const all = [...types].some((t) => !PUSH_TYPES.has(t));
    const fields = { ...planned.fields };
    for (const k of Object.keys(sent.fields)) {
      if (all || carries(types, k, old.fields.state, sent.fields.state)) fields[k] = old.fields[k];
    }
    const placement = sent.placement && (all || types.has("item_move")) ? old.placement : planned.placement;
    const { dateOwed: _planned, ...rest } = planned;
    const marker = types.has(DUE_UPDATE) ? old.dateOwed ? { dateOwed: true } : {} : planned.dateOwed ? { dateOwed: true } : {};
    return { ...rest, fields, placement, ...marker };
  }
  function realPlacement(p, tempIds) {
    const real = (id) => id === null ? null : tempIds[id] ?? id;
    return { projectId: real(p.projectId), sectionId: real(p.sectionId), parentId: real(p.parentId) };
  }
  function isUnresolved(p, unmapped) {
    return unmapped.has(p.projectId) || p.sectionId !== null && unmapped.has(p.sectionId) || p.parentId !== null && unmapped.has(p.parentId);
  }
  function nextPending(plan, snapshot, tempIds) {
    const out = [];
    for (const p of plan.pending) {
      const id = tempIds[p.id] ?? p.id;
      if (p.deleted ? !snapshot[id] : snapshot[id]?.blockId === p.blockId) out.push({ ...p, id });
    }
    return out;
  }
  function withoutState(p) {
    const { state: _state, ...fields } = p.fields;
    return { ...p, fields };
  }
  function nextLinks(intents, tempIds) {
    const out = [];
    for (const i of intents) {
      if (i.kind === "setProp" && i.key === "todoist-section-id" && i.value) out.push({ blockId: i.blockId, key: i.key, id: i.value });
      else if (i.kind === "setPropFromTemp" && i.key === "todoist-section-id" && tempIds[i.tempId]) out.push({ blockId: i.blockId, key: i.key, id: tempIds[i.tempId] });
      else if (i.kind === "setPageProp" && i.key === "todoist-project-id" && i.value) out.push({ slug: i.slug, key: i.key, id: i.value });
      else if (i.kind === "setPagePropFromTemp" && i.key === "todoist-project-id" && tempIds[i.tempId]) out.push({ slug: i.slug, key: i.key, id: tempIds[i.tempId] });
    }
    return out;
  }
  function unansweredAdds(plan, sent, failed, result) {
    const unmapped = new Set(plan.commands.flatMap((c) => c.type === "item_add" && c.temp_id && !failed.has(c.uuid) && !(c.temp_id in result.tempIds) ? [c.temp_id] : []));
    return sent.filter((e) => e.kind === "add" && (unmapped.has(e.id) || e.landed)).map((e) => ({ ...e, landed: true }));
  }
  function summary(plan, failed) {
    const { created, updated, closed, deleted } = plan.counts;
    let m = `Todoist: ${created} created, ${updated} updated, ${closed} closed, ${deleted} deleted`;
    if (plan.conflicts.length > 0) m += `, ${plan.conflicts.length} conflicts`;
    if (plan.counts.notSent > 0) m += `, ${plan.counts.notSent} completion${plan.counts.notSent > 1 ? "s" : ""} not sent (date changed in Todoist)`;
    if (plan.skippedDeletes.outl + plan.skippedDeletes.todoist > 0) m += ", deletes skipped (limit)";
    if (failed > 0) m += `, ${failed} failed`;
    return m;
  }
  async function prepare(ctx, token, writes) {
    const config = readConfig(ctx);
    const store = await loadStore(ctx);
    const local = await readLocal(ctx, config);
    const reports = writes?.rejected() ?? [];
    store.snapshot = restoreRejected(store.snapshot, store.pending, store.pendingRun, reports, new Map(local.tasks.map((t) => [t.blockId, t.fields])));
    const runId = `${Date.now()}-${store.runCount}`;
    const read = await readRemote(ctx, token, store, config.doingLabel);
    const { remote, syncToken } = read;
    if (read.listedOpenOnly) await resolveVanished(ctx, token, remote, store.remote, store.snapshot, config.doingLabel, SYNC_TIMEOUT_MS);
    const hookSent = await ctx.storage.get("hookSent") ?? {};
    const settled = settleOutbox({ entries: [...hookSentEntries(hookSent), ...store.outbox], snapshot: store.snapshot, remote, local });
    const missing = await probeSnapshotBlocks(ctx, settled.snapshot, new Set(local.tasks.map((t) => t.blockId)));
    let workspace = Object.values(store.snapshot).some((e) => e.blockId === "") ? await ctx.blocks.query({}) : null;
    const plan = planSync({
      local,
      remote,
      snapshot: settled.snapshot,
      config,
      localEdits: store.localEdits,
      projectNames: store.projectNames,
      missingBlocks: missing,
      runId,
      relinks: rejectedLinks(store.pendingLinks, store.pendingRun, reports),
      retryDeletes: !writes || reports.some((r) => r.reason === "overflow"),
      heldAdds: new Set(settled.unmatched.filter((e) => e.landed).map((e) => e.blockId)),
      recurringKept: store.recurringKept,
      deletedPulls: workspace ? deletedPulls({ snapshot: store.snapshot, ledger: store.pulledTrash, blocks: workspace, reports, pendingRun: store.pendingRun }) : /* @__PURE__ */ new Set()
    });
    if (plan.pulled.length > 0) workspace ??= await ctx.blocks.query({});
    for (const x of plan.conflicts) {
      ctx.log.warn(`conflict ${x.todoistId} ${x.field}: outl=${JSON.stringify(x.local)} todoist=${JSON.stringify(x.remote)} winner=${x.winner}`);
    }
    for (const id of plan.recurringKept.filter((k) => !store.recurringKept.includes(k))) {
      ctx.log.warn(`recurring task ${id} has no block any more: left in Todoist, a recurrence is ended there`);
    }
    return { store, plan, remote, syncToken, settled, hookSent, sent: mergeOutbox(settled.unmatched, plan.outbox), reports, runId, workspace };
  }
  async function send2(ctx, token, p, writes) {
    writes?.tag(p.runId);
    const written = mergeOutbox(p.store.outbox, p.plan.outbox);
    if (written.length > 0 || p.store.outbox.length > 0) await ctx.storage.set("outbox", written);
    if (p.store.syncToken === "*" && p.plan.commands.length > 0) {
      await ctx.storage.set("remote", p.remote);
      await ctx.storage.set("syncToken", p.syncToken);
    }
    return applyPlan(ctx, token, await withoutHookClosed(ctx, p), SYNC_TIMEOUT_MS);
  }
  async function withoutHookClosed(ctx, p) {
    const sent = await ctx.storage.get("hookSent") ?? {};
    const pushed = await ctx.storage.get("hookPushed") ?? {};
    const startedAt = Number.parseInt(p.runId, 10);
    const inFlight = (h) => h.busy === true && Date.now() - h.at < IN_FLIGHT_MS;
    const fresh = [...Object.entries(sent).filter(([id, h]) => p.hookSent[id]?.at !== h.at || inFlight(h)), ...Object.entries(pushed).filter(([, h]) => h.at >= startedAt)];
    const closed = new Map(fresh.filter(([id, h]) => h.state === "DONE" && p.remote.tasks[id]?.isRecurring).map(([id, h]) => [id, h.closing]));
    if (closed.size === 0) return p.plan;
    p.plan.pending = p.plan.pending.map((x) => {
      if (!closed.has(x.id) || !x.prev || p.settled.snapshot[x.id]?.fields.scheduled !== null) return x;
      const date = closed.get(x.id);
      return { ...x, prev: { ...x.prev, fields: { ...x.prev.fields, ...date ? { scheduled: date } : { state: "DONE" } } } };
    });
    return { ...p.plan, commands: p.plan.commands.filter((c) => !(c.type === "item_close" && closed.has(p.plan.commandOwners[c.uuid]))) };
  }
  async function nextLocalEdits(ctx, p, snapshot, revertedBlocks, startedAt) {
    const pulled = new Set(p.plan.pending.filter((x) => x.move || Object.keys(x.fields).length > 0).map((x) => x.blockId));
    const localEdits = { ...p.store.localEdits };
    for (const entry of Object.values(snapshot)) {
      if (entry.blockId && !revertedBlocks.has(entry.blockId) && !pulled.has(entry.blockId)) delete localEdits[entry.blockId];
    }
    const live = await ctx.storage.get("localEdits") ?? {};
    for (const [blockId, at] of Object.entries(live)) if (at >= startedAt) localEdits[blockId] = Math.max(at, localEdits[blockId] ?? 0);
    return localEdits;
  }
  async function finish(ctx, p, result, startedAt, writes) {
    const { store, plan } = p;
    const failed = new Set(result.failedUuids);
    const next = nextSnapshot(plan, p.settled.snapshot, failed, result.tempIds);
    const keepRun = new Set(plan.outbox.flatMap((e) => e.kind === "push" && "state" in e.fields && (!p.remote.tasks[e.id]?.isRecurring || e.fields.state === "DONE") ? [e.id] : []));
    const { snapshot, applied } = applyHookPushes(next.snapshot, await ctx.storage.get("hookPushed") ?? {}, startedAt, keepRun);
    const pending = nextPending(plan, snapshot, result.tempIds).map((x) => applied.has(x.id) ? withoutState(x) : x);
    await saveStore(ctx, {
      syncToken: failed.size === 0 || store.syncToken === "*" ? p.syncToken : store.syncToken,
      remote: p.remote,
      snapshot,
      // A rejected command keeps its local edit time, or the retry would lose to Todoist.
      localEdits: await nextLocalEdits(ctx, p, snapshot, next.revertedBlocks, startedAt),
      runCount: store.runCount + 1,
      projectNames: plan.projectNames,
      pending,
      pendingLinks: nextLinks(plan.intents, result.tempIds),
      pendingRun: p.runId,
      outbox: unansweredAdds(plan, p.sent, failed, result),
      recurringKept: plan.recurringKept,
      schema: SCHEMA,
      pulledTrash: nextLedger(store.pulledTrash, snapshot, plan.pulled, trashedByTask(p.workspace ?? []), p.runId)
    });
    await ctx.storage.set("hookSent", withoutSettled(await ctx.storage.get("hookSent") ?? {}, p.hookSent));
    if (writes && p.reports.length > 0) writes.ack(Math.max(...p.reports.map((r) => r.seq)));
    const message = summary(plan, failed.size);
    ctx.ui.notify(message);
    return { ok: true, message };
  }
  async function runSync(ctx) {
    const token = await ctx.secrets.get("token");
    if (!token) {
      ctx.ui.notify(NO_TOKEN);
      return { ok: false, message: NO_TOKEN };
    }
    const startedAt = Date.now();
    const writes = writesOf(ctx);
    let prepared;
    let result;
    try {
      prepared = await prepare(ctx, token, writes);
      result = await send2(ctx, token, prepared, writes);
    } catch (e) {
      return failure(ctx, e);
    }
    return finish(ctx, prepared, result, startedAt, writes);
  }

  // src/index.ts
  var index_default = definePlugin({
    activate(ctx) {
      ctx.commands.register("todoist-sync", async () => {
        await runSync(ctx);
      });
      ctx.ops.onOp((op) => {
        void handleOp(ctx, op);
      });
    }
  });
})();
//# sourceMappingURL=index.js.map
