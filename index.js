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
        deadline: item.deadline?.date ?? null,
        repeat: recurring ? item.due?.string ?? null : null,
        priority: priorityFromApi(item.priority),
        labels
      },
      placement: { projectId: item.project_id, sectionId: item.section_id ?? null, parentId: item.parent_id ?? null },
      updatedAt: item.updated_at ?? "",
      isRecurring: recurring,
      isDeleted: item.is_deleted === true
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
    if (f.repeat) {
      return f.scheduled ? { string: f.repeat, date: withSeconds(f.scheduled), is_recurring: true } : { string: f.repeat };
    }
    return { date: withSeconds(f.scheduled) };
  }
  function labelsArg(f, doingLabel) {
    return f.state === "DOING" && !f.labels.includes(doingLabel) ? [...f.labels, doingLabel] : f.labels;
  }
  function contentArgs(fields, doingLabel, prev) {
    const out = {};
    const due = dueArg(fields);
    const deadline = fields.deadline ? { date: fields.deadline } : null;
    const labels = labelsArg(fields, doingLabel);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!prev || fields.content !== prev.content) out.content = fields.content;
    if (!prev ? due !== null : !same(due, dueArg(prev))) out.due = due;
    if (!prev || fields.priority !== prev.priority) out.priority = priorityToApi(fields.priority);
    if (!prev || !same(labels, labelsArg(prev, doingLabel))) out.labels = labels;
    if (!prev || fields.deadline !== prev.deadline) out.deadline = deadline;
    return out;
  }

  // src/todoist/state.ts
  var emptyRemote = () => ({ projects: {}, sections: {}, tasks: {} });
  function foldSync(prev, res, doingLabel) {
    const next = res.fullSync ? { projects: {}, sections: {}, tasks: {} } : { projects: { ...prev.projects }, sections: { ...prev.sections }, tasks: { ...prev.tasks } };
    if (res.fullSync) {
      for (const t of Object.values(prev.tasks)) if (t.fields.state === "DONE") next.tasks[t.id] = t;
    }
    for (const p of res.projects) next.projects[p.id] = remoteProjectFromJson(p);
    for (const s of res.sections) next.sections[s.id] = remoteSectionFromJson(s);
    for (const i of res.items) next.tasks[i.id] = remoteTaskFromItem(i, doingLabel);
    return next;
  }

  // src/store.ts
  async function loadStore(ctx) {
    const get = async (key, fallback) => await ctx.storage.get(key) ?? fallback;
    return {
      syncToken: await get("syncToken", "*"),
      remote: await get("remote", emptyRemote()),
      snapshot: await get("snapshot", {}),
      localEdits: await get("localEdits", {}),
      runCount: await get("runCount", 0),
      projectNames: await get("projectNames", {})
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
  var HOOK_TIMEOUT_MS = 3e3;
  var OPS = /* @__PURE__ */ new Set(["Edit", "SetProp", "Move"]);
  function statusCommands(id, prev, next, doingLabel) {
    const uuid = (type) => stableUuid(`hook:${Date.now()}:${type}:${id}`);
    const out = [];
    if (prev.state === "DONE" && next.state !== "DONE") out.push({ type: "item_uncomplete", uuid: uuid("item_uncomplete"), args: { id } });
    const { labels } = contentArgs(next, doingLabel, prev);
    if (labels !== void 0) out.push({ type: "item_update", uuid: uuid("item_update"), args: { id, labels } });
    if (next.state === "DONE" && prev.state !== "DONE") out.push({ type: "item_close", uuid: uuid("item_close"), args: { id } });
    return out;
  }
  async function handleOp(ctx, op) {
    if (!OPS.has(op.kind)) return;
    try {
      const block = await ctx.blocks.get(op.node);
      if (!block?.props?.["todoist-id"]) return;
      const store = await loadStore(ctx);
      store.localEdits[block.id] = Date.now();
      await saveStore(ctx, store);
      if (op.kind !== "Edit" || !op.todo) return;
      const config = readConfig(ctx);
      if (config.direction === "pull") return;
      const id = block.props["todoist-id"];
      const entry = store.snapshot[id];
      if (!entry || entry.fields.state === op.todo) return;
      const token = await ctx.secrets.get("token");
      if (!token) return;
      const next = { ...entry.fields, state: op.todo };
      const commands = statusCommands(id, entry.fields, next, config.doingLabel);
      const res = await syncWrite(ctx, token, commands, HOOK_TIMEOUT_MS);
      const rejected = commands.find((c) => res.status[c.uuid] !== "ok");
      if (rejected) {
        ctx.log.warn(`todoist rejected ${rejected.type} for ${id}, left for the next run`);
        return;
      }
      store.snapshot[id] = { ...entry, fields: next };
      await saveStore(ctx, store);
    } catch (e) {
      ctx.log.warn(`onOp push failed, left for the next run: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // src/apply.ts
  async function applyPlan(ctx, token, plan, timeoutMs = 15e3) {
    const result = { failedUuids: [], tempIds: {} };
    if (plan.commands.length > 0) {
      const res = await syncWrite(ctx, token, plan.commands, timeoutMs);
      result.tempIds = res.tempIds;
      result.failedUuids = plan.commands.filter((c) => res.status[c.uuid] !== "ok").map((c) => c.uuid);
      for (const c of plan.commands) {
        const s = res.status[c.uuid];
        if (s !== "ok") ctx.log.warn(`todoist rejected ${c.type} ${c.uuid}: ${typeof s === "object" ? s.error : "no status"}`);
      }
    }
    for (const intent of plan.intents) await emit(ctx, intent, result.tempIds);
    return result;
  }
  async function emit(ctx, intent, tempIds) {
    switch (intent.kind) {
      case "edit":
        return ctx.blocks.edit(intent.blockId, intent.text);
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
      deadline: parseDate(props.deadline),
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
  async function readLocal(ctx, config) {
    const state = { pages: [], sections: [], tasks: [] };
    for (const p of await ctx.page.list()) {
      if (p.kind === "journal") continue;
      const path = pathUnder(config.namespace, p.title);
      if (!path) continue;
      if (p.props?.["todoist-archived"] === "true") continue;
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
        depth
      };
      out.tasks.push(task);
    }
  }
  async function probeSnapshotBlocks(ctx, snapshot, namespace, scanned = /* @__PURE__ */ new Set()) {
    const missing = /* @__PURE__ */ new Set();
    const offScope = /* @__PURE__ */ new Set();
    const pages = new Map((await ctx.page.list()).map((p) => [p.slug, p]));
    for (const entry of Object.values(snapshot)) {
      if (!entry.blockId || scanned.has(entry.blockId)) continue;
      const block = await ctx.blocks.get(entry.blockId);
      if (!block) {
        missing.add(entry.blockId);
        continue;
      }
      const p = pages.get(block.page);
      if (!p || p.kind === "journal" || !pathUnder(namespace, p.title) || p.props?.["todoist-archived"] === "true") {
        offScope.add(entry.blockId);
      }
    }
    return { missing, offScope };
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
  function norm(field, v) {
    return JSON.stringify(field === "labels" ? [...v].sort() : v);
  }
  function mergeTask(input) {
    const { base, local, remote, direction } = input;
    const conflicts = [];
    const remoteMs = Date.parse(remote.updatedAt);
    const outlNewer = input.localEditedAt !== null && input.localEditedAt > remoteMs;
    function pick(name, l, r, b) {
      if (direction === "push") return l;
      if (direction === "pull") return r;
      const ln = norm(name, l);
      const rn = norm(name, r);
      if (ln === rn) return l;
      if (b !== void 0) {
        const bn = norm(name, b);
        if (ln !== bn && rn === bn) return l;
        if (rn !== bn && ln === bn) return r;
      }
      let outlWins = outlNewer;
      if (name === "state") {
        outlWins = STATE_RANK[l] > STATE_RANK[r];
      }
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
      conflicts
    };
  }

  // src/plan.ts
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
        counts: { created: 0, updated: 0, deleted: 0, closed: 0 },
        projectNames: { ...input.projectNames }
      },
      creates: [],
      rest: [],
      canPush: d !== "pull",
      canPull: d !== "push",
      tasks: [],
      byBlock: /* @__PURE__ */ new Map(),
      idOfBlock: /* @__PURE__ */ new Map(),
      links: /* @__PURE__ */ new Map(),
      pageProject: /* @__PURE__ */ new Map(),
      projectSlug: /* @__PURE__ */ new Map(),
      newPages: /* @__PURE__ */ new Map(),
      sectionRef: /* @__PURE__ */ new Map(),
      sectionBlock: /* @__PURE__ */ new Map(),
      newSections: /* @__PURE__ */ new Map()
    };
  }
  function emit2(c, type, owner, args) {
    const uuid = stableUuid(`${c.input.runId}:${type}:${owner}`);
    c.rest.push({ type, uuid, args });
    c.plan.commandOwners[uuid] = owner;
  }
  function localPlacement(c, t) {
    const parent = t.parentBlockId;
    return {
      projectId: c.pageProject.get(t.pageSlug) ?? "",
      sectionId: t.sectionBlockId ? c.sectionRef.get(t.sectionBlockId) ?? null : null,
      parentId: parent ? c.idOfBlock.get(parent) ?? (c.byBlock.has(parent) ? tempItem(parent) : null) : null
    };
  }
  function dedup(c) {
    const groups = /* @__PURE__ */ new Map();
    for (const t of c.input.local.tasks) {
      if (t.todoistId) groups.set(t.todoistId, [...groups.get(t.todoistId) ?? [], t]);
    }
    const dropped = /* @__PURE__ */ new Set();
    for (const g of groups.values()) {
      const sorted = [...g].sort((a, b) => a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0);
      for (const t of sorted.slice(1)) {
        dropped.add(t.blockId);
        if (c.canPull) c.plan.intents.push({ kind: "delete", blockId: t.blockId });
      }
    }
    c.tasks = c.input.local.tasks.filter((t) => !dropped.has(t.blockId));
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
    if (p.isInbox) {
      names[p.id] = remoteName;
      return;
    }
    const localName = page.path[page.path.length - 1] ?? remoteName;
    if (eq(localName, remoteName)) {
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
      const parentRef = parent ? c.pageProject.get(parent.slug) ?? parent.projectId : null;
      if (parentRef) args.parent_id = parentRef;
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
      return !(snap && snap.blockId !== "") && c.projectSlug.has(r.placement.projectId);
    });
  }
  function adoptTasks(c) {
    for (const r of unlinkedRemote(c)) {
      const slug = c.projectSlug.get(r.placement.projectId);
      const t = c.tasks.find((x) => x.pageSlug === slug && !x.todoistId && !c.idOfBlock.has(x.blockId) && eq(x.fields.content, r.fields.content));
      if (!t) continue;
      c.idOfBlock.set(t.blockId, r.id);
      c.links.set(r.id, t);
      c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: "todoist-id", value: r.id });
    }
  }
  function pushTask(c, id, m, r) {
    const f = m.merged.fields;
    const stateMoved = m.pushFields.includes("state");
    const reopening = stateMoved && f.state !== "DONE" && r.fields.state === "DONE";
    const closing = stateMoved && f.state === "DONE";
    const args = contentArgs(f, c.input.config.doingLabel, r.fields);
    if (reopening) emit2(c, "item_uncomplete", id, { id });
    if (Object.keys(args).length > 0) emit2(c, "item_update", id, { id, ...args });
    if (closing) {
      emit2(c, "item_close", id, { id });
      c.plan.counts.closed++;
    }
    if (m.pushPlacement) {
      const p = m.merged.placement;
      emit2(c, "item_move", id, { id, ...p.parentId ? { parent_id: p.parentId } : p.sectionId ? { section_id: p.sectionId } : { project_id: p.projectId } });
    }
    return closing && r.isRecurring;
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
  function pullTask(c, t, m, resetToTodo) {
    const f = m.merged.fields;
    const dirty = m.pullFields.some((k) => k === "content" || k === "state");
    if (dirty || resetToTodo) {
      c.plan.intents.push({ kind: "edit", blockId: t.blockId, text: blockText(resetToTodo ? "TODO" : f.state, f.content) });
    }
    const props = fieldProps(f);
    for (const k of m.pullFields) {
      if (k === "content" || k === "state") continue;
      c.plan.intents.push({ kind: "setProp", blockId: t.blockId, key: k, value: props[k] ?? null });
    }
    if (!m.pullPlacement) return true;
    const target = moveTarget(c, m.merged.placement);
    if (!target) return false;
    c.plan.intents.push({ kind: "move", blockId: t.blockId, target });
    return true;
  }
  function linkedTasks(c) {
    const { remote, snapshot, localEdits, config } = c.input;
    for (const [id, t] of c.links) {
      const r = remote.tasks[id];
      if (!r || r.isDeleted || !c.pageProject.has(t.pageSlug)) continue;
      const base = snapshot[id] ?? null;
      const local = { fields: t.fields, placement: localPlacement(c, t) };
      const m = mergeTask({
        todoistId: id,
        base: base && { fields: base.fields, placement: base.placement },
        local,
        remote: { fields: r.fields, placement: r.placement, updatedAt: r.updatedAt },
        localEditedAt: localEdits[t.blockId] ?? null,
        direction: config.direction
      });
      c.plan.conflicts.push(...m.conflicts);
      const before = c.rest.length + c.plan.intents.length;
      const recurringClosed = pushTask(c, id, m, r);
      const reset = recurringClosed && c.canPull;
      const placed = pullTask(c, t, m, reset);
      if (c.rest.length + c.plan.intents.length > before) c.plan.counts.updated++;
      const fields = reset ? { ...m.merged.fields, state: "TODO" } : m.merged.fields;
      c.plan.snapshot[id] = {
        blockId: t.blockId,
        fields,
        placement: placed ? m.merged.placement : base?.placement ?? local.placement,
        updatedAt: r.updatedAt
      };
    }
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
      const fresh = unlinkedRemote(c).filter((r) => !c.links.has(r.id));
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
  function localOnlyTasks(c) {
    if (!c.canPush) return;
    const doing = c.input.config.doingLabel;
    const fresh = c.tasks.map((t, i) => ({ t, i })).filter(({ t }) => !t.todoistId && !c.idOfBlock.has(t.blockId) && c.pageProject.has(t.pageSlug)).sort((a, b) => a.t.depth - b.t.depth || a.i - b.i);
    for (const { t } of fresh) {
      const temp = tempItem(t.blockId);
      const pl = localPlacement(c, t);
      const args = { ...contentArgs(t.fields, doing, null), project_id: pl.projectId };
      if (pl.parentId) args.parent_id = pl.parentId;
      else if (pl.sectionId) args.section_id = pl.sectionId;
      const uuid = stableUuid("item-add:" + t.blockId);
      c.creates.push({ type: "item_add", uuid, temp_id: temp, args });
      c.plan.commandOwners[uuid] = temp;
      c.plan.intents.push({ kind: "setPropFromTemp", blockId: t.blockId, key: "todoist-id", tempId: temp });
      if (t.fields.state === "DONE") {
        emit2(c, "item_close", temp, { id: temp });
        c.plan.counts.closed++;
      }
      c.plan.snapshot[temp] = { blockId: t.blockId, fields: t.fields, placement: pl, updatedAt: "" };
      c.plan.counts.created++;
    }
  }
  function deletes(c) {
    const { snapshot, remote, missingBlocks, offScopeBlocks, config } = c.input;
    const outl = [];
    const todoist = [];
    for (const [id, entry] of Object.entries(snapshot)) {
      const r = remote.tasks[id];
      if (!r) continue;
      if (r.isDeleted) {
        if (c.canPull) outl.push({ id, blockId: c.links.get(id)?.blockId ?? null });
      } else if (c.canPush && entry.blockId !== "" && (missingBlocks.has(entry.blockId) || offScopeBlocks.has(entry.blockId))) {
        todoist.push(id);
      }
    }
    const real = outl.filter((o) => o.blockId !== null);
    for (const o of outl.filter((x) => x.blockId === null)) delete c.plan.snapshot[o.id];
    if (real.length > config.deleteLimit) {
      c.plan.skippedDeletes.outl = real.length;
    } else {
      for (const o of real) {
        c.plan.intents.push({ kind: "delete", blockId: o.blockId });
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
    return c.plan;
  }

  // src/sync.ts
  var FULL_SYNC_EVERY = 12;
  var MAX_PROBES = 20;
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
  async function resolveVanished(ctx, token, remote, snapshot, doingLabel, timeoutMs) {
    const gone = Object.keys(snapshot).filter((id) => !remote.tasks[id]).slice(0, MAX_PROBES);
    for (const id of gone) {
      const item = await getTask(ctx, token, id, timeoutMs);
      if (item) {
        remote.tasks[id] = remoteTaskFromItem(item, doingLabel);
      } else {
        const e = snapshot[id];
        remote.tasks[id] = { id, fields: e.fields, placement: e.placement, updatedAt: e.updatedAt, isRecurring: false, isDeleted: true };
      }
    }
  }
  function nextSnapshot(plan, old, failed, tempIds) {
    const next = { ...plan.snapshot };
    const reverted = /* @__PURE__ */ new Set();
    const revertedBlocks = /* @__PURE__ */ new Set();
    for (const [uuid, owner] of Object.entries(plan.commandOwners)) {
      if (!failed.has(uuid)) continue;
      reverted.add(owner);
      for (const e of [old[owner], plan.snapshot[owner]]) if (e?.blockId) revertedBlocks.add(e.blockId);
      if (old[owner]) next[owner] = old[owner];
      else delete next[owner];
    }
    for (const [temp, id] of Object.entries(tempIds)) {
      if (!next[temp] || reverted.has(temp)) continue;
      next[id] = next[temp];
      delete next[temp];
    }
    for (const c of plan.commands) if (c.temp_id && !(c.temp_id in tempIds)) delete next[c.temp_id];
    return { snapshot: next, revertedBlocks };
  }
  function summary(plan, failed) {
    const { created, updated, closed, deleted } = plan.counts;
    let m = `Todoist: ${created} created, ${updated} updated, ${closed} closed, ${deleted} deleted`;
    if (plan.conflicts.length > 0) m += `, ${plan.conflicts.length} conflicts`;
    if (plan.skippedDeletes.outl + plan.skippedDeletes.todoist > 0) m += ", deletes skipped (limit)";
    if (failed > 0) m += `, ${failed} failed`;
    return m;
  }
  async function runSync(ctx, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 15e3;
    const token = await ctx.secrets.get("token");
    if (!token) {
      ctx.ui.notify(NO_TOKEN);
      return { ok: false, message: NO_TOKEN };
    }
    let store;
    let plan;
    let result;
    let syncToken;
    let remote;
    try {
      const config = readConfig(ctx);
      store = await loadStore(ctx);
      const full = store.runCount % FULL_SYNC_EVERY === 0;
      let base = store.remote;
      if (full && store.syncToken !== "*") {
        base = foldSync(base, await syncRead(ctx, token, store.syncToken, timeoutMs), config.doingLabel);
      }
      const res = await syncRead(ctx, token, full ? "*" : store.syncToken, timeoutMs);
      syncToken = res.syncToken;
      remote = foldSync(base, res, config.doingLabel);
      if (res.fullSync) await resolveVanished(ctx, token, remote, store.snapshot, config.doingLabel, timeoutMs);
      const local = await readLocal(ctx, config);
      const probed = await probeSnapshotBlocks(ctx, store.snapshot, config.namespace, new Set(local.tasks.map((t) => t.blockId)));
      plan = planSync({
        local,
        remote,
        snapshot: store.snapshot,
        config,
        localEdits: store.localEdits,
        projectNames: store.projectNames,
        missingBlocks: probed.missing,
        offScopeBlocks: probed.offScope,
        runId: String(Date.now())
      });
      for (const x of plan.conflicts) {
        ctx.log.warn(`conflict ${x.todoistId} ${x.field}: outl=${JSON.stringify(x.local)} todoist=${JSON.stringify(x.remote)} winner=${x.winner}`);
      }
      result = await applyPlan(ctx, token, plan, timeoutMs);
    } catch (e) {
      return failure(ctx, e);
    }
    const failed = new Set(result.failedUuids);
    const { snapshot, revertedBlocks } = nextSnapshot(plan, store.snapshot, failed, result.tempIds);
    const localEdits = { ...store.localEdits };
    for (const entry of Object.values(snapshot)) if (entry.blockId && !revertedBlocks.has(entry.blockId)) delete localEdits[entry.blockId];
    await saveStore(ctx, {
      syncToken: failed.size === 0 ? syncToken : store.syncToken,
      remote,
      snapshot,
      localEdits,
      runCount: store.runCount + 1,
      projectNames: plan.projectNames
    });
    const message = summary(plan, failed.size);
    ctx.ui.notify(message);
    return { ok: true, message };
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
