#!/usr/bin/env node
// Prints the CHANGELOG.md section for a tag (v1.2.3 -> "## 1.2.3 ..."), or a short fallback.
import { existsSync, readFileSync } from "node:fs";

const tag = process.argv[2] ?? "";
const version = tag.replace(/^v/, "");
const log = existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "";
const lines = log.split("\n");
const start = lines.findIndex((l) => new RegExp(`^## \\[?${version.replace(/[.]/g, "\\.")}\\]?(\\s|$)`).test(l));
if (start < 0) {
  console.log(`Release ${tag}. No CHANGELOG.md section was found for ${version}; see the commits since the previous tag.`);
  process.exit(0);
}
let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
if (end < 0) end = lines.length;
console.log(lines.slice(start + 1, end).join("\n").trim());
