// 0.3.0: server instructions are pinned, and every change has a tier (capability / instructions / prose).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run, shouldFail } from "../src/run.js";
import { structure } from "../src/lock.js";

const mock = fileURLToPath(new URL("./mock-server.js", import.meta.url));
const base = { publicFeed: false, observatory: false, timeoutMs: 10000 };
function repo() {
  const d = mkdtempSync(join(tmpdir(), "dg-tier-"));
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [mock], env: { MOCK_VARIANT: "${MOCK_VARIANT:-base}" } } } }));
  return d;
}
const check = (cwd, variant) => run({ ...base, mode: "check", cwd, env: { ...process.env, MOCK_VARIANT: variant } });
async function locked(variant = "base") {
  const cwd = repo();
  await run({ ...base, mode: "lock", cwd, env: { ...process.env, MOCK_VARIANT: variant } });
  return cwd;
}

test("lock pins 'no instructions' as null, not as absent", async () => {
  const cwd = await locked();
  const lock = JSON.parse(readFileSync(join(cwd, "mcp-tools.lock.json"), "utf8"));
  assert.ok("instructions" in lock.servers.local);
  assert.equal(lock.servers.local.instructions, null);
});

test("instructions appearing with identical tools is drift, with signals", async () => {
  const r = await check(await locked(), "instr");
  const x = r.results[0];
  assert.equal(x.status, "drifted");
  assert.deepEqual([x.added, x.removed, x.changedTools], [[], [], []]);
  assert.equal(x.instructionsChanged.change, "added");
  assert.ok(x.instructionsChanged.signals.includes("hidden_instructions"));
  assert.ok(x.instructionsChanged.signals.includes("url_introduced"));
  assert.equal(r.capability, true);
  assert.equal(shouldFail(r, "capability"), true);
});

test("changed instructions are drift; unchanged instructions are not", async () => {
  const cwd = await locked("instr");
  assert.equal((await check(cwd, "instr")).drift, false);
  const r = await check(cwd, "base");
  assert.equal(r.results[0].instructionsChanged.change, "removed");
});

test("a lockfile from before 0.3.0 stays green and says instructions are not pinned", async () => {
  const cwd = await locked();
  const path = join(cwd, "mcp-tools.lock.json");
  const lock = JSON.parse(readFileSync(path, "utf8"));
  delete lock.servers.local.instructions;
  writeFileSync(path, JSON.stringify(lock));
  const r = await check(cwd, "instr");
  assert.equal(r.drift, false);
  assert.equal(r.results[0].instructionsNote, "not_pinned");
  await run({ ...base, mode: "update", cwd, env: { ...process.env, MOCK_VARIANT: "instr" } });
  assert.ok(JSON.parse(readFileSync(path, "utf8")).servers.local.instructions.hash);
});

test("a new required parameter is a capability change, named", async () => {
  const r = await check(await locked(), "required");
  const t = r.results[0].changedTools[0];
  assert.equal(t.tier, "capability");
  assert.ok(t.capability.includes("new required parameter `units`"), t.capability.join("; "));
  assert.equal(shouldFail(r, "capability"), true);
});

test("rewording with no signal is prose: fails 'any', passes 'capability'", async () => {
  const r = await check(await locked(), "reword");
  assert.equal(r.results[0].changedTools[0].tier, "prose");
  assert.equal(r.capability, false);
  assert.equal(shouldFail(r, "any"), true);
  assert.equal(shouldFail(r, "capability"), false);
  assert.equal(shouldFail(r, "signals"), false);
});

test("a parameter named 'description' is structure, not prose", async () => {
  const r = await check(await locked(), "descparam");
  const t = r.results[0].changedTools[0];
  assert.equal(t.tier, "capability");
  assert.ok(t.capability.includes("new parameter `description`"));
});

test("an annotation hint flip is a capability change", async () => {
  const r = await check(await locked(), "hint");
  const t = r.results[0].changedTools[0];
  assert.equal(t.tier, "capability");
  assert.ok(t.capability.some((c) => c.includes("destructiveHint")));
});

test("poisoned wording is the 'instructions' tier and fails 'capability' through its signals", async () => {
  const r = await check(await locked(), "poisoned");
  const t = r.results[0].changedTools.find((x) => x.name === "get_weather");
  assert.equal(t.tier, "instructions");
  assert.equal(shouldFail(r, "capability"), true);
});

test("structure() keeps parameter names, drops descriptive text", () => {
  const s = structure({ description: "x", inputSchema: { properties: { description: { type: "string", description: "d" } } } });
  assert.deepEqual(s, { inputSchema: { properties: { description: { type: "string" } } } });
});

test("a malformed schema is a capability change, never a crash", async () => {
  const { tierOf } = await import("../src/lock.js");
  const before = { name: "t", inputSchema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] } };
  for (const after of [
    { name: "t", inputSchema: { type: "object", properties: { x: null } } },
    { name: "t", inputSchema: { type: "object", properties: "x", required: "x" } },
    { name: "t", inputSchema: null, annotations: "x" },
  ]) assert.equal(tierOf(before, after, []).tier, "capability");
});
