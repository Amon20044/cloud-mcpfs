#!/usr/bin/env node
// Opens every packed tarball and checks it is installable: built entry points are inside
// and no `workspace:` dependency leaked into the published package.json.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "dist-pack";
const tarballs = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
if (tarballs.length === 0) {
  console.error(`::error::no tarballs in ${dir}`);
  process.exit(1);
}
let failed = false;
for (const file of tarballs) {
  const path = join(dir, file);
  const entries = new Set(execFileSync("tar", ["tzf", path], { encoding: "utf8" }).split("\n").filter(Boolean));
  const pkg = JSON.parse(execFileSync("tar", ["xzOf", path, "package/package.json"], { encoding: "utf8" }));
  const problems = [];
  const targets = [pkg.main, pkg.types, ...Object.values(pkg.bin ?? {})].filter(Boolean);
  for (const t of targets) {
    const rel = `package/${String(t).replace(/^\.\//, "")}`;
    if (!entries.has(rel)) problems.push(`missing ${rel}`);
  }
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [dep, range] of Object.entries(pkg[field] ?? {})) {
      if (String(range).startsWith("workspace:")) problems.push(`${field}.${dep} is still '${range}'`);
    }
  }
  if (!entries.has("package/LICENSE")) problems.push("LICENSE not packed");
  if (problems.length) {
    failed = true;
    for (const p of problems) console.error(`::error::${file}: ${p}`);
  } else {
    console.log(`ok ${file} (${entries.size} files)`);
  }
}
process.exit(failed ? 1 : 0);
