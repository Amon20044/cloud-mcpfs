/**
 * 24 · Knowledge base with cited answers (RAG)
 *
 * Ingest a handbook, retrieve with the drive's layered search (paths, SQLite
 * FTS5, then a bounded deep scan), pull the matching lines with their line
 * numbers, and let a model answer only from those lines, citing path:line.
 * No vector database: the drive is the index.
 *
 *   pnpm start 24-rag-knowledge-base.ts
 */
import { generateText } from "ai";
import { aiSdkModel } from "./_shared/ai-sdk.ts";
import { expect, openDrive, show, step, title } from "./_shared/drive.ts";
import { describeMode } from "./_shared/script.ts";

const drive = openDrive();
const fs = drive.vfs;

title("24 · Knowledge base with cited answers (RAG)");

step("Ingest the handbook");
const handbook: Record<string, string> = {
  "/kb/people/leave.md": "# Leave\n\nEveryone gets 24 days of paid leave a year.\nUnused leave carries over up to 5 days.\nBook leave in the HR portal at least two weeks ahead.\n",
  "/kb/people/expenses.md": "# Expenses\n\nMeals while travelling: up to 40 EUR a day.\nSubmit receipts within 30 days.\nHotels need a manager's approval above 150 EUR a night.\n",
  "/kb/eng/oncall.md": "# On-call\n\nOn-call weeks start Monday 10:00.\nPages must be acknowledged within 15 minutes.\nSwap shifts in #oncall and update the rota.\n",
  "/kb/eng/deploys.md": "# Deploys\n\nNo deploys after 16:00 on Fridays.\nEvery deploy needs a green CI run and one approval.\n",
};
await fs.batchWrite(Object.entries(handbook).map(([path, content]) => ({ path, content })), { createParents: true });
show("files", Object.keys(handbook));

const question = "How many days of leave can I carry over, and how early do I need to book it?";
show("question", question);

step("Retrieve: rank files, then pull the matching lines");
const search = await fs.search("leave carry over book", { pathPrefix: "/kb", limit: 3 });
show("ranked", search.hits.map((h) => `${h.score.toFixed(2)}  ${h.layer.padEnd(12)} ${h.path}`));

// One entry per matching line (a line can match the pattern more than once).
const context = new Set<string>();
for (const hit of search.hits.slice(0, 2)) {
  const found = await fs.searchOccurrences("leave|carr|book", { path: hit.path, regex: true, ignoreCase: true, contextLines: 0 });
  for (const m of found.matches) context.add(`${m.path}:${m.line}: ${m.text.trim()}`);
}
show("context lines", [...context]);

step("Answer from the context only, with citations");
const { model, live } = aiSdkModel([
  { say: "You can carry over up to 5 days (/kb/people/leave.md:4), and leave must be booked at least two weeks ahead in the HR portal (/kb/people/leave.md:5)." },
]);
show("model", describeMode(live));
const { text } = await generateText({
  model,
  system: "Answer only from the context. Cite every fact as path:line. If the context doesn't say, answer that you don't know.",
  prompt: `Context:\n${[...context].join("\n")}\n\nQuestion: ${question}`,
});
show("answer", text);

expect(search.hits[0]?.path === "/kb/people/leave.md", "the leave policy ranks first");
expect([...context].some((l) => l.startsWith("/kb/people/leave.md:4:")), "line 4 is in the context");
drive.close();
