import { describe, expect, test } from "bun:test";
import type { TodoistCommand } from "../src/model";
import { encodeForm, getTask, syncRead, syncWrite, TodoistError } from "../src/todoist/client";
import { fakeCtx } from "./fake-ctx";

const isSync = (url: string) => url === "https://api.todoist.com/api/v1/sync";
const cmd = (n: number): TodoistCommand => ({ type: "item_close", uuid: `u${n}`, args: { id: String(n) } });

describe("encodeForm", () => {
  test("percent-encodes keys and values", () => {
    expect(encodeForm({ a: "x y", b: '["p"]' })).toBe("a=x%20y&b=%5B%22p%22%5D");
  });
});

describe("syncRead", () => {
  test("posts a form to /sync", async () => {
    const ctx = fakeCtx({
      net: [{ match: isSync, status: 200, body: { full_sync: true, sync_token: "tok2", items: [{ id: "1" }], projects: [], sections: [] } }],
    });
    const res = await syncRead(ctx, "T", "*", 15000);
    expect(res).toEqual({ fullSync: true, syncToken: "tok2", items: [{ id: "1" } as never], projects: [], sections: [] });
    const [req] = ctx.requests;
    expect(req.url).toBe("https://api.todoist.com/api/v1/sync");
    expect(req.opts.method).toBe("POST");
    expect(req.opts.headers).toEqual({ Authorization: "Bearer T", "Content-Type": "application/x-www-form-urlencoded" });
    expect(req.opts.body).toContain("sync_token=*");
    expect(req.opts.body).toContain(`resource_types=${encodeURIComponent('["projects","sections","items"]')}`);
    expect(req.opts.timeoutMs).toBe(15000);
  });

  test("tolerates missing arrays", async () => {
    const ctx = fakeCtx({ net: [{ match: isSync, status: 200, body: { sync_token: "t" } }] });
    const res = await syncRead(ctx, "T", "t0", 3000);
    expect(res).toEqual({ fullSync: false, syncToken: "t", items: [], projects: [], sections: [] });
  });
});

describe("syncWrite", () => {
  test("chunks 150 commands into 100 + 50 and merges", async () => {
    const ctx = fakeCtx({
      net: [
        { match: isSync, status: 200, body: { sync_status: { u0: "ok" }, temp_id_mapping: { t1: "11" } } },
        { match: isSync, status: 200, body: { sync_status: { u100: { error: "boom", error_code: 22 } }, temp_id_mapping: { t2: "22" } } },
      ],
    });
    const res = await syncWrite(ctx, "T", Array.from({ length: 150 }, (_, i) => cmd(i)), 15000);
    expect(ctx.requests).toHaveLength(2);
    const sizes = ctx.requests.map((r) => JSON.parse(decodeURIComponent((r.opts.body as string).match(/commands=([^&]*)/)![1])).length);
    expect(sizes).toEqual([100, 50]);
    expect(res.status).toEqual({ u0: "ok", u100: { error: "boom", error_code: 22 } });
    expect(res.tempIds).toEqual({ t1: "11", t2: "22" });
  });

  test("no commands makes no request", async () => {
    const ctx = fakeCtx();
    expect(await syncWrite(ctx, "T", [], 15000)).toEqual({ status: {}, tempIds: {} });
    expect(ctx.requests).toHaveLength(0);
  });

  test("throws TodoistError with retryAfter on 429", async () => {
    const ctx = fakeCtx({ net: [{ match: isSync, status: 429, body: '{"error_extra":{"retry_after":30}}' }] });
    const err = await syncWrite(ctx, "T", [cmd(1)], 15000).catch((e) => e);
    expect(err).toBeInstanceOf(TodoistError);
    expect(err.status).toBe(429);
    expect(err.retryAfter).toBe(30);
  });

  test("non-JSON error body still throws with null retryAfter", async () => {
    const ctx = fakeCtx({ net: [{ match: isSync, status: 500, body: "oops" }] });
    const err = await syncRead(ctx, "T", "*", 15000).catch((e) => e);
    expect(err).toBeInstanceOf(TodoistError);
    expect(err.status).toBe(500);
    expect(err.retryAfter).toBeNull();
  });
});

describe("getTask", () => {
  test("returns the item", async () => {
    const ctx = fakeCtx({ net: [{ match: (u) => u === "https://api.todoist.com/api/v1/tasks/9", status: 200, body: { id: "9" } }] });
    expect(await getTask(ctx, "T", "9", 3000)).toEqual({ id: "9" } as never);
    expect(ctx.requests[0].opts.method).toBe("GET");
    expect(ctx.requests[0].opts.timeoutMs).toBe(3000);
  });

  test("404 is null", async () => {
    const ctx = fakeCtx({ net: [{ match: () => true, status: 404, body: {} }] });
    expect(await getTask(ctx, "T", "9", 3000)).toBeNull();
  });

  test("other errors throw", async () => {
    const ctx = fakeCtx({ net: [{ match: () => true, status: 403, body: {} }] });
    await expect(getTask(ctx, "T", "9", 3000)).rejects.toBeInstanceOf(TodoistError);
  });
});
