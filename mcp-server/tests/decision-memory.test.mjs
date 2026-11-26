import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initDb } from "../dist/db.js";
import { registerTools } from "../dist/tools/index.js";

async function fixture(t) {
  const db = initDb(":memory:");
  const server = new McpServer({ name: "memory-test", version: "1" });
  const client = new Client({ name: "test-client", version: "1" });
  registerTools(server, db, ".");
  const [peer, host] = InMemoryTransport.createLinkedPair();
  await server.connect(host);
  await client.connect(peer);
  t.after(async () => { await client.close(); await server.close(); db.close(); });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const store = (title, extra = {}) => call("store_finding", {
    title, content: title, type: "decision", source_pair: "audit",
    source_file: "decisions.md#" + title, ...extra,
  });
  return { db, call, store };
}

test("current recall cites the correction and history traverses duplicates and multiple revisions", async (t) => {
  const { call, store } = await fixture(t);
  const old = await store("Kyoto deploy via legacy runner");
  const duplicate = await store("Kyoto legacy runner approval");
  const first = await store("Kyoto deploy via managed runner", { supersedes: [old.id, duplicate.id] });
  const decision = {
    title: "Kyoto staging is manual", content: "The release owner starts Kyoto staging.",
    rationale: "Owner review", source_file: "decisions.md#kyoto", source_pair: "audit", supersedes: [first.id],
  };
  const latest = await call("store_decision", decision);
  const retry = await call("store_decision", decision);
  assert.equal(retry.id, latest.id);
  const recall = await call("recall_context", { task_description: "Kyoto" });
  assert.deepEqual(recall.decisions.map((r) => [r.id, r.source_file, r.source_pair]), [
    [latest.id, "decisions.md#kyoto", "audit"],
  ]);
  assert.deepEqual((await call("search_memory", { query: "Kyoto" })).results.map((r) => r.id), [latest.id]);
  assert.deepEqual((await call("list_recent", {})).results.map((r) => r.id), [latest.id]);
  const historySearch = await call("search_memory", { query: "legacy", include_history: true });
  assert.deepEqual(historySearch.results.map((r) => r.status), ["superseded", "superseded"]);
  for (const id of [old.id, latest.id]) {
    const detail = await call("get_detail", { id, include_history: true });
    assert.deepEqual(detail.history.map((r) => [r.id, r.superseded_by, r.status]), [
      [old.id, first.id, "superseded"], [duplicate.id, first.id, "superseded"],
      [first.id, latest.id, "superseded"], [latest.id, null, "current"],
    ]);
  }
  assert.equal((await call("restore_finding", { id: old.id })).restored, false);
  assert.equal((await call("get_detail", { id: old.id })).superseded_by, first.id);
});

test("invalid or competing corrections leave no partial links or orphan revision", async (t) => {
  const { db, call, store } = await fixture(t);
  const old = await store("Meal policy");
  const other = await store("Evening policy");
  await assert.rejects(store("Missing evidence", { source_file: " ", supersedes: [old.id] }), /source_file/);
  await assert.rejects(store("Invalid ids", { supersedes: [old.id, 999] }), /999/);
  await assert.rejects(store("Meal policy", { supersedes: [old.id] }), /itself/);
  await store("Venue policy", { supersedes: [old.id] });
  await assert.rejects(store("Outdated policy", { supersedes: [other.id, old.id] }), /superseded/);
  assert.equal((await call("get_detail", { id: other.id })).status, "current");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM findings").get().n, 3);
});

test("search, recall, and detail track reads while decay uses the explicit verification date", async (t) => {
  const { db, call, store } = await fixture(t);
  const { id } = await store("Ramen decision");
  db.prepare(`UPDATE findings SET last_reinforced = datetime('now', '-42 days'),
    accessed_at = '2000-01-01', updated_at = '2000-01-01' WHERE id = ?`).run(id);
  const row = () => db.prepare("SELECT * FROM findings WHERE id = ?").get(id);
  const before = row();
  await call("recall_context", { task_description: "Ramen" });
  await call("search_memory", { query: "Ramen" });
  await call("get_detail", { id });
  const read = row();
  assert.equal(read.access_count, before.access_count + 3);
  assert.notEqual(read.accessed_at, before.accessed_at);
  assert.equal(read.last_reinforced, before.last_reinforced);
  assert.equal(read.updated_at, before.updated_at);
  assert.equal(read.confidence_score, before.confidence_score);
  await call("run_decay", {});
  assert.ok(row().confidence_score < 0.9);
  await call("reinforce_finding", { id });
  assert.notEqual(row().last_reinforced, before.last_reinforced);
  db.prepare("UPDATE findings SET last_reinforced = '2000-01-01' WHERE id = ?").run(id);
  await call("run_decay", {});
  assert.equal((await call("get_detail", { id })).status, "archived");
  assert.equal((await call("restore_finding", { id })).restored, true);
  assert.equal((await call("get_detail", { id })).status, "current");
});
