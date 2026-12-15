#!/usr/bin/env node
// Folds the per-PR notes in changes/*.md into CHANGELOG.md under a new version heading.
// Usage: pnpm changelog 1.1.0
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error("usage: pnpm changelog <semver>");
  process.exit(1);
}
const SECTIONS = ["Security", "Added", "Changed", "Fixed", "Removed"];
const dir = "changes";
const files = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md").sort();
const bySection = new Map(SECTIONS.map((s) => [s, []]));
for (const f of files) {
  for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
    const m = /^\*\*(\w+):\*\*\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    if (!bySection.has(m[1])) throw new Error(`${f}: unknown section '${m[1]}'`);
    bySection.get(m[1]).push(m[2]);
  }
}
const date = new Date().toISOString().slice(0, 10);
let block = `## ${version} - ${date}\n`;
for (const [section, notes] of bySection) {
  if (notes.length) block += `\n### ${section}\n\n${notes.map((n) => `- ${n}`).join("\n")}\n`;
}
const log = readFileSync("CHANGELOG.md", "utf8");
const marker = "## Unreleased";
const at = log.indexOf(marker);
if (at < 0) throw new Error("CHANGELOG.md has no '## Unreleased' heading");
const insertAt = at + marker.length;
writeFileSync("CHANGELOG.md", `${log.slice(0, insertAt)}\n\nSee \`changes/\` for notes not yet released.\n\n${block}${log.slice(insertAt).replace(/^\s*\n?See `changes\/` for notes not yet released\.\n/, "")}`);
for (const f of files) rmSync(join(dir, f));
console.log(`CHANGELOG.md: ${version} with ${files.length} note file(s)`);
