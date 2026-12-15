#!/usr/bin/env node
// Prints the CHANGELOG.md section for a tag (v1.2.3 -> "## 1.2.3 ..."), or a short fallback.
// Headings are matched by plain string comparison, never by a pattern built from the tag.
import { existsSync, readFileSync } from "node:fs";

const tag = process.argv[2] ?? "";
const version = tag.startsWith("v") ? tag.slice(1) : tag;
const log = existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "";
const lines = log.split("\n");

/** "## 1.2.3 - 2026-12-15" and "## [1.2.3] - ..." both give "1.2.3"; anything else gives null. */
function headingVersion(line) {
  if (!line.startsWith("## ")) return null;
  let rest = line.slice(3).trimStart();
  if (rest.startsWith("[")) rest = rest.slice(1);
  const token = rest.split(/[\s\]]/, 1)[0];
  return token || null;
}

const start = version ? lines.findIndex((l) => headingVersion(l) === version) : -1;
if (start < 0) {
  console.log(`Release ${tag}. No CHANGELOG.md section was found for ${version}; see the commits since the previous tag.`);
  process.exit(0);
}
let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
if (end < 0) end = lines.length;
console.log(lines.slice(start + 1, end).join("\n").trim());
