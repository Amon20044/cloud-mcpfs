/**
 * 06 · Agent memory
 *
 * Long-term memory as plain files: four tiers (episodic, semantic, procedural,
 * working), ranked recall, provenance when a fact is replaced, and a session
 * branch that is merged back only when the session is done.
 *
 *   pnpm start 06-agent-memory.ts
 */
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const memory = drive.memory;
const fs = drive.vfs;

title("06 · Agent memory");

step("Remember facts in different tiers");
const tz = await memory.remember({
  tier: "semantic",
  key: "user timezone",
  content: "The user works from Bengaluru, India (UTC+05:30).",
  tags: ["profile"],
  source: "user said so",
  confidence: 1,
});
await memory.remember({
  tier: "procedural",
  key: "deploy checklist",
  content: "Before deploying the Worker: run pnpm test, check the bundle size, then wrangler deploy.",
  tags: ["ops"],
});
await memory.remember({
  tier: "episodic",
  key: "standup 2026-12-15",
  content: "Discussed the gc bug and the stress tests. The user wants examples for LangChain.",
});
show("stored at", tz.path);
show("memory tree", fs.tree("/memory"));

step("Recall: ranked search over the memory tree");
const recall = await memory.recall("deploy worker");
show("hits", recall.hits.map((h) => `${h.score.toFixed(2)}  ${h.path}`));

step("Replace an outdated fact; both files keep a link to each other");
const moved = await memory.supersede(tz.path, {
  tier: "semantic",
  key: "user timezone 2027",
  content: "From January the user works from Lisbon (UTC+00:00).",
  source: "user said so",
});
show("old file points to", fs.getXattr(moved.oldPath, "memory.superseded_by"));

step("Work in a session branch, then consolidate into main");
const session = memory.startSession("planning-chat");
await memory.remember({ tier: "working", key: "draft plan", content: "Ship examples, then README.", branch: session.branch });
show("main sees the draft?", memory.list({ tier: "working" }).length > 0);
const { checkpoint, merge } = await memory.consolidateSession(session.branch);
show("consolidated", { checkpoint: checkpoint.name, ok: merge.ok, applied: merge.applied });
show("main sees the draft now?", memory.list({ tier: "working" }).length > 0);

expect(recall.hits[0]?.path.includes("procedural"), "the checklist ranked first");
expect(memory.list({ tier: "working" }).length === 1, "session memory merged");
drive.close();
