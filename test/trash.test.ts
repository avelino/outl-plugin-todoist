import { describe, expect, test } from "bun:test";
import type { Block } from "@outl/plugin-sdk";
import type { Snapshot } from "../src/model";
import { deletedPulls, nextLedger, trashedByTask, type PullLedger } from "../src/trash";
import type { RejectedWrite } from "../src/writes";
import { snap } from "./fixtures";

const RUN = "run-7";
const blk = (id: string, todoistId: string, page: string): Block => ({ id, text: "x", parent: null, page, todo: "TODO", props: { "todoist-id": todoistId } });
const pulled: Snapshot = { t1: snap({ blockId: "" }) };
const ledger = (trashed: string[], run = RUN): PullLedger => ({ t1: { run, trashed } });
let seq = 0;
const rej = (o: Partial<RejectedWrite> = {}): RejectedWrite => ({ seq: ++seq, tag: RUN, kind: "append-tree", page: "p", reason: "stale", message: "stale", ...o });
const proof = (o: { snapshot?: Snapshot; ledger?: PullLedger; blocks?: Block[]; reports?: RejectedWrite[]; run?: string | null } = {}) =>
  deletedPulls({ snapshot: o.snapshot ?? pulled, ledger: o.ledger ?? ledger([]), blocks: o.blocks ?? [], reports: o.reports ?? [], pendingRun: o.run === undefined ? RUN : o.run });

describe("trashedByTask", () => {
  test("lists the trashed blocks that hold a task id, and nothing else", () => {
    const blocks = [blk("a", "t1", ""), blk("b", "t1", ""), blk("c", "t2", "casa"), { id: "d", text: "y", parent: null, page: "", todo: null } as Block];
    expect(trashedByTask(blocks)).toEqual(new Map([["t1", ["a", "b"]]]));
  });
});

describe("deletedPulls", () => {
  test("a trashed block that was not in the trash when the task was pulled is the user's delete", () => {
    expect(proof({ blocks: [blk("new", "t1", "")] })).toEqual(new Set(["t1"]));
    expect(proof({ ledger: ledger(["old"]), blocks: [blk("old", "t1", ""), blk("new", "t1", "")] })).toEqual(new Set(["t1"]));
  });

  test("no trashed block, or only ones the ledger knew: no proof (a restored task is pulled again)", () => {
    expect(proof()).toEqual(new Set());
    expect(proof({ ledger: ledger(["old"]), blocks: [blk("old", "t1", "")] })).toEqual(new Set());
  });

  test("a task with no ledger entry has no proof", () => {
    expect(proof({ ledger: {}, blocks: [blk("new", "t1", "")] })).toEqual(new Set());
  });

  test("a live block holding the id, anywhere, is no deletion", () => {
    expect(proof({ blocks: [blk("new", "t1", ""), blk("moved", "t1", "elsewhere")] })).toEqual(new Set());
  });

  test("only entries still waiting for their block count", () => {
    expect(proof({ snapshot: { t1: snap({ blockId: "b1" }) }, blocks: [blk("new", "t1", "")] })).toEqual(new Set());
  });

  test("the append of that run was rejected, or the ledger overflowed: no proof", () => {
    const blocks = [blk("new", "t1", "")];
    expect(proof({ blocks, reports: [rej()] })).toEqual(new Set());
    expect(proof({ blocks, reports: [rej({ kind: "edit-text", reason: "overflow", tag: null, page: undefined })] })).toEqual(new Set());
  });

  test("a report of another run or another kind does not void the proof", () => {
    const blocks = [blk("new", "t1", "")];
    expect(proof({ blocks, reports: [rej({ tag: "run-6" }), rej({ kind: "set-prop", key: "x" })] })).toEqual(new Set(["t1"]));
    expect(proof({ blocks, ledger: ledger([], "run-3"), reports: [rej()] })).toEqual(new Set(["t1"]));
  });
});

describe("nextLedger", () => {
  const trashed = new Map([["t1", ["a"]], ["t2", ["b"]]]);

  test("records, for a task pulled now, the trash that already held it; keeps the rest while it waits", () => {
    const snapshot: Snapshot = { t1: snap({ blockId: "" }), t2: snap({ blockId: "" }), t3: snap({ blockId: "b3" }) };
    const prev: PullLedger = { t2: { run: "run-1", trashed: ["old"] }, t3: { run: "run-1", trashed: [] } };
    expect(nextLedger(prev, snapshot, ["t1"], trashed, RUN)).toEqual({ t1: { run: RUN, trashed: ["a"] }, t2: { run: "run-1", trashed: ["old"] } });
  });

  test("pulling again replaces the record", () => {
    const out = nextLedger({ t1: { run: "run-1", trashed: [] } }, { t1: snap({ blockId: "" }) }, ["t1"], trashed, RUN);
    expect(out).toEqual({ t1: { run: RUN, trashed: ["a"] } });
  });
});
