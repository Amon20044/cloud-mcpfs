#!/usr/bin/env node
// Fails the release when the tag (v1.2.3) does not match every publishable package's version.
import { readFileSync } from "node:fs";

const tag = process.argv[2] ?? "";
const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (!m) {
  console.error(`::error::'${tag}' is not a release tag like v1.2.3 or v1.2.3-rc.1`);
  process.exit(1);
}
const version = m[1];
const packages = ["core", "sdk", "cli"];
let bad = 0;
for (const name of packages) {
  const pkg = JSON.parse(readFileSync(`packages/${name}/package.json`, "utf8"));
  if (pkg.version !== version) {
    console.error(`::error file=packages/${name}/package.json::${pkg.name} is ${pkg.version}, tag says ${version}`);
    bad++;
  }
}
if (bad) process.exit(1);
console.log(`release ${version}: ${packages.map((p) => `@cloud-mcpfs/${p}`).join(", ")} agree`);
