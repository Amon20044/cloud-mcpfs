/**
 * 18 · LangGraph workflow on a branch
 *
 * A `StateGraph` where every node works on the same MCPFS branch:
 * plan → write → review → (fix and review again) → merge. The branch is the
 * workflow's scratch space; main only changes in the last node, and a
 * snapshot lets you roll the whole run back.
 *
 *   pnpm start 18-langgraph-workflow.ts
 */
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { expect, openDrive, seedProject, show, showBranchDiff, step, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("18 · LangGraph workflow on a branch");

const State = Annotation.Root({
  branch: Annotation<string>,
  todos: Annotation<string[]>,
  problems: Annotation<string[]>,
  attempts: Annotation<number>,
  merged: Annotation<boolean>,
});
type S = typeof State.State;

const log = (node: string, text: string) => console.log(`    ${node.padEnd(7)} ${text}`);

async function plan(): Promise<Partial<S>> {
  const branch = "workflow/release-notes";
  fs.fork("main", branch);
  fs.snapshot("before-release-notes", { branch: "main", message: "rollback point" });
  const todos = await fs.searchOccurrences("TODO", { path: "/repo" });
  const items = todos.matches.map((m) => `${m.path}:${m.line} ${m.text.trim()}`);
  log("plan", `branch ${branch}, ${items.length} TODO to resolve`);
  return { branch, todos: items, attempts: 0 };
}

async function write(state: S): Promise<Partial<S>> {
  const attempt = state.attempts + 1;
  await fs.editFile("/repo/src/total.ts", "  // TODO: round to cents\n", "", { branch: state.branch }).catch(() => undefined);
  if (attempt === 1) {
    // First draft forgets the code change: the reviewer should catch it.
    await fs.writeFile("/repo/CHANGELOG.md", "## Unreleased\n\n- Totals are now rounded.\n", { branch: state.branch, createParents: true });
  } else {
    await fs.editFile(
      "/repo/src/total.ts",
      "  return subtotal(items) * (1 + taxRate);",
      "  return Math.round(subtotal(items) * (1 + taxRate) * 100) / 100;",
      { branch: state.branch },
    );
  }
  log("write", `attempt ${attempt}`);
  return { attempts: attempt };
}

async function review(state: S): Promise<Partial<S>> {
  const problems: string[] = [];
  const code = await fs.readText("/repo/src/total.ts", { branch: state.branch });
  if (!code.includes("Math.round")) problems.push("CHANGELOG says totals are rounded, but total() doesn't round");
  if (code.includes("TODO")) problems.push("TODO still in src/total.ts");
  log("review", problems.length ? `changes requested: ${problems.join("; ")}` : "approved");
  return { problems };
}

async function merge(state: S): Promise<Partial<S>> {
  log("merge", "approved diff:");
  await showBranchDiff(drive, "main", state.branch);
  const result = await fs.merge(state.branch, "main");
  log("merge", `${result.applied} files into main`);
  return { merged: result.ok };
}

const graph = new StateGraph(State)
  .addNode("plan", plan)
  .addNode("write", write)
  .addNode("review", review)
  .addNode("merge", merge)
  .addEdge(START, "plan")
  .addEdge("plan", "write")
  .addEdge("write", "review")
  .addConditionalEdges("review", (s: S) => (s.problems.length === 0 ? "merge" : s.attempts < 3 ? "write" : END))
  .addEdge("merge", END)
  .compile();

step("Run the graph");
const final = await graph.invoke({});

step("After the run");
show("main has the fix", (await fs.readText("/repo/src/total.ts")).includes("Math.round"));
show("rollback point", fs.listSnapshots().map((s) => s.name));

expect(final.merged && final.attempts === 2, "merged after one round of review");
drive.close();
