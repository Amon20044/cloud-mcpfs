/**
 * 05 · Search
 *
 * Four ways to find things: ranked layered search (path, tree, full-text index,
 * deep scan), grep, occurrence search with context, and find by name.
 *
 *   pnpm start 05-search.ts
 */
import { expect, openDrive, seedProject, show, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("05 · Search");

step("Layered search: ranked hits with the layer that found them");
const result = await fs.search("round cents", { cwd: "/repo", limit: 5 });
show("hits", result.hits.map((h) => `${h.score.toFixed(2)}  ${h.layer}  ${h.path}`));
show("layers run", result.layersRun);

step("Narrow by extension and exclude globs");
const onlyTs = await fs.search("subtotal", { cwd: "/repo", extensions: [".ts"], exclude: ["**/*.test.ts"] });
show("ts only", onlyTs.hits.map((h) => h.path));

step("grep: every matching line");
const grep = await fs.grep("taxRate", { rootPath: "/repo", glob: "**/*.ts" });
show("grep taxRate", grep.map((m) => `${m.path}:${m.line}  ${m.text.trim()}`));

step("Occurrences with surrounding context, for an agent deciding where to edit");
const occ = await fs.searchOccurrences("TODO", { rootPath: "/repo", contextLines: 1 });
show("TODO", { files: occ.filesMatched, matches: occ.totalMatches, first: occ.matches[0] });

step("find by name");
show("*.md", fs.find("/repo", { pattern: "*.md", type: "file" }).map((d) => d.name));

expect(result.hits.some((h) => h.path === "/repo/docs/tax.md"), "search found the tax doc");
expect(onlyTs.hits.every((h) => h.path.endsWith(".ts") && !h.path.endsWith(".test.ts")), "filters held");
expect(grep.length >= 2, "grep found taxRate");
drive.close();
