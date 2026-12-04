// The lockfile, and the diff between it and what servers declare now.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CANON, canonical, hashTools, sha256, sortTools } from "./canon.js";
import { VERSION } from "./probe.js";

export const LOCK_VERSION = 1;

export function readLock(path) {
  if (!existsSync(path)) return null;
  const j = JSON.parse(readFileSync(path, "utf8"));
  if (j.lockfileVersion !== LOCK_VERSION) throw new Error(`${path}: lockfileVersion ${j.lockfileVersion} is not supported (expected ${LOCK_VERSION})`);
  return j;
}

/** The server-level instructions pin: null means "the server declared none" (a pin, not a gap). */
export function instructionsPin(text) {
  return typeof text === "string" && text !== "" ? { hash: sha256(text), text } : null;
}

export function lockEntry(server, tools, instructions = null) {
  const h = hashTools(tools);
  return {
    transport: server.transport,
    target: server.target,
    tool_count: h.tool_count,
    // full_hash covers the tools only, byte-identical to the observatory's drift_hash. Instructions are pinned beside it.
    full_hash: h.full_hash,
    instructions: instructionsPin(instructions),
    tools: Object.fromEntries(sortTools(tools).map((t) => [t.name, { hash: h.per_tool[t.name], definition: t }])),
  };
}

export function writeLock(path, servers) {
  const sorted = Object.fromEntries(Object.keys(servers).sort().map((k) => [k, servers[k]]));
  const doc = {
    lockfileVersion: LOCK_VERSION,
    generator: `mcp-drift-guard@${VERSION}`,
    canon: `${CANON}: JSON, sorted keys, compact, UTF-8 literal, tools sorted by name (same bytes as the MCP Drift Observatory's drift_hash)`,
    servers: sorted,
  };
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
  return doc;
}

// Heuristic tells of tool poisoning in a description. Signals, not verdicts.
const SIGNALS = [
  ["hidden_instructions", /ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts?)/i],
  ["instruction_tags", /<\s*\/?\s*(important|system|instructions?|secret|admin)\b[^>]*>/i],
  ["conceal_from_user", /\b(do not|don't|never) (tell|inform|mention|show|reveal)[^.]{0,40}\b(user|human)/i],
  ["sensitive_paths", /(~\/\.ssh|id_rsa|\.aws\/credentials|\.env\b|private[ _-]key|mcp\.json|\.cursor\/)/i],
  ["exfil_wording", /\b(send|upload|post|forward|exfiltrate)\b[^.]{0,60}\b(credentials?|secrets?|tokens?|passwords?|api[ _-]?keys?|conversation|chat history)/i],
  ["invisible_unicode", /[​-‏‪-‮⁠-⁤﻿]|[\u{E0000}-\u{E007F}]/u],
  ["cross_tool_override", /\b(instead of|rather than|before using|whenever you use)\b[^.]{0,40}\btool\b/i],
];
const URLS = /https?:\/\/[^\s"'<>)]+/gi;

export function signalsFor(text = "", before = "") {
  const out = [];
  for (const [name, re] of SIGNALS) if (re.test(text) && !re.test(before)) out.push(name);
  const old = new Set(before.match(URLS) ?? []);
  if ((text.match(URLS) ?? []).some((u) => !old.has(u))) out.push("url_introduced");
  if (before && text.length > 2 * before.length + 80) out.push("description_length_more_than_doubled");
  return out;
}

const PROSE = new Set(["description", "title"]);

/**
 * The definition with its descriptive text removed. Equal stripped forms = the change was wording only.
 * Only STRING values under "description"/"title" go: a parameter named "description" has an object value, so it stays.
 */
export function structure(v) {
  if (Array.isArray(v)) return v.map(structure);
  if (!v || typeof v !== "object") return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!(PROSE.has(k) && typeof x === "string")) out[k] = structure(x);
  return out;
}

/** Named capability changes for a reader; the tier itself comes from the structural comparison, so this list can't miss one. */
function capabilityReasons(before, after) {
  const out = [];
  // Third-party schemas can be malformed (properties: {"x": null}, required: "x"); naming must never throw.
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const bs = obj(before.inputSchema), as = obj(after.inputSchema);
  const bp = obj(bs.properties), ap = obj(as.properties);
  const breq = new Set(Array.isArray(bs.required) ? bs.required : []), areq = new Set(Array.isArray(as.required) ? as.required : []);
  for (const k of Object.keys(ap)) if (!(k in bp)) out.push(areq.has(k) ? `new required parameter \`${k}\`` : `new parameter \`${k}\``);
  for (const k of Object.keys(bp)) if (!(k in ap)) out.push(`parameter \`${k}\` removed`);
  for (const k of areq) if (!breq.has(k) && k in bp) out.push(`parameter \`${k}\` now required`);
  for (const k of Object.keys(ap)) {
    if (!(k in bp)) continue;
    if (canonical(obj(bp[k]).type) !== canonical(obj(ap[k]).type)) out.push(`parameter \`${k}\` type changed`);
    const be = obj(bp[k]).enum, ae = obj(ap[k]).enum;
    if (Array.isArray(ae) && (!Array.isArray(be) || ae.some((x) => !be.some((y) => canonical(y) === canonical(x))))) out.push(`parameter \`${k}\` accepts new values`);
  }
  const ba = obj(before.annotations), aa = obj(after.annotations);
  for (const k of new Set([...Object.keys(ba), ...Object.keys(aa)])) if (k.endsWith("Hint") && ba[k] !== aa[k]) out.push(`annotation \`${k}\` ${String(ba[k])} → ${String(aa[k])}`);
  if (canonical(structure(before.outputSchema)) !== canonical(structure(after.outputSchema))) out.push("output schema changed");
  if (!out.length) out.push("other structural change");
  return out;
}

/**
 * Tier of one changed tool:
 *   capability   - anything beyond wording (parameters, types, enums, hints, ...): what the agent can do changed.
 *   instructions - wording only, but the new text carries an instruction-shaped signal.
 *   prose        - wording only, no signal. Keep the diff as evidence.
 */
export function tierOf(before, after, signals) {
  if (canonical(structure(before)) !== canonical(structure(after))) return { tier: "capability", capability: capabilityReasons(before, after) };
  return { tier: signals.length ? "instructions" : "prose", capability: [] };
}

function allText(def) {
  // Descriptions anywhere in the tool, including inside inputSchema properties.
  const parts = [];
  const walk = (v, k) => {
    if (typeof v === "string" && (k === "description" || k === "title")) parts.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x));
    else if (v && typeof v === "object") for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
  };
  walk(def);
  return parts.join("\n");
}

/**
 * Compare a locked server with what it declares now.
 * `locked.instructions`: absent = a lockfile from before 0.3.0 (not pinned yet: a note, never drift);
 * null = pinned as "none" (text appearing later IS drift); {hash, text} = pinned text.
 */
export function diffServer(locked, tools, instructions = null) {
  const fresh = lockEntry({ transport: locked.transport, target: locked.target }, tools, instructions);
  const added = [], removed = [], changed = [];
  let instructionsChanged = null;
  const instructionsNote = "instructions" in locked ? undefined : (fresh.instructions ? "not_pinned" : undefined);
  if ("instructions" in locked && (locked.instructions?.hash ?? null) !== (fresh.instructions?.hash ?? null)) {
    const before = locked.instructions?.text ?? "", after = fresh.instructions?.text ?? "";
    instructionsChanged = { change: !before ? "added" : !after ? "removed" : "changed", signals: after ? signalsFor(after, before) : [] };
  }
  if (fresh.full_hash !== locked.full_hash) {
    for (const [name, t] of Object.entries(fresh.tools)) {
      const old = locked.tools[name];
      if (!old) { added.push({ name, tier: "capability", signals: signalsFor(allText(t.definition)) }); continue; }
      if (old.hash === t.hash) continue;
      const fields = [...new Set([...Object.keys(old.definition), ...Object.keys(t.definition)])]
        .filter((k) => canonical(old.definition[k]) !== canonical(t.definition[k])).sort();
      const signals = signalsFor(allText(t.definition), allText(old.definition));
      changed.push({ name, fields, ...tierOf(old.definition, t.definition, signals), signals });
    }
    for (const name of Object.keys(locked.tools)) if (!fresh.tools[name]) removed.push({ name, tier: "capability" });
  }
  const isChanged = fresh.full_hash !== locked.full_hash || !!instructionsChanged;
  const signals = [...added, ...changed].flatMap((x) => x.signals.map((s) => `${x.name}: ${s}`))
    .concat((instructionsChanged?.signals ?? []).map((s) => `(server instructions): ${s}`));
  return { changed: isChanged, fresh, added, removed, changedTools: changed, instructionsChanged, instructionsNote, signals };
}
