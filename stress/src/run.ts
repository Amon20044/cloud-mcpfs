/**
 * Cloud MCPFS randomised stress test.
 *
 *   node --experimental-strip-types stress/src/run.ts [options]
 *
 * Each seed builds a fresh engine with a randomly chosen configuration, then runs a
 * random sequence of file, branch, snapshot, gc and fault-injection operations while
 * a reference model predicts what the filesystem must contain. Any difference is a
 * finding. Findings are shrunk to a short replayable trace and, in hunt mode,
 * attributed to an open known issue by switching that issue's feature off.
 *
 * Options:
 *   --seeds N            number of seeds to run (default 20)
 *   --start-seed S       first seed (default: random, printed)
 *   --seed S             run exactly one seed
 *   --ops N              operations per seed (default 400)
 *   --mcp-calls N        MCP protocol fuzz calls per seed (default 150)
 *   --avoid open|none    step around open known issues (default open) or hunt them (none)
 *   --time-budget SEC    stop starting new seeds after SEC seconds (default: unlimited)
 *   --skip-slow          leave out checks that take minutes per seed (fork chains 200+ deep,
 *                        trees 60+ folders deep); the per-PR job uses this, the nightly soak runs everything
 *   --shrink-budget SEC  time allowed to shrink each failing trace (default 30)
 *   --out DIR            write report.json, summary.md and traces/ (default stress/out)
 *   --replay FILE        replay a saved trace and report whether it still fails
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fuzzMcp, type McpFuzzStats } from "./mcp-fuzz.ts";
import { ALL_FEATURES, Finding, Harness, describe, pickProfile, type EngineProfile, type Features, type Op } from "./ops.ts";
import { Rng } from "./rng.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

interface KnownIssue {
  status: "open" | "fixed";
  feature: keyof Features;
  title: string;
}

interface Failure {
  seed: number;
  kind: string;
  message: string;
  opIndex: number;
  op: Op | { t: "mcp" };
  profile: EngineProfile;
  traceLength: number;
  shrunkTrace?: Op[];
  attributedTo?: string;
}

function parseArgs(argv: string[]) {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const num = (name: string, d: number) => (get(name) !== undefined ? Number(get(name)) : d);
  const single = get("seed");
  return {
    seeds: single !== undefined ? 1 : num("seeds", 20),
    startSeed: single !== undefined ? Number(single) : get("start-seed") !== undefined ? Number(get("start-seed")) : (Date.now() ^ (process.pid << 16)) >>> 0,
    ops: num("ops", 400),
    mcpCalls: num("mcp-calls", 150),
    avoid: (get("avoid") ?? "open") as "open" | "none",
    timeBudgetMs: num("time-budget", 0) * 1000,
    shrinkBudgetMs: num("shrink-budget", 30) * 1000,
    out: get("out") ?? join(HERE, "..", "out"),
    replay: get("replay"),
    skipSlow: argv.includes("--skip-slow"),
  };
}

/** Checks that make a seed take minutes rather than seconds: fork chains 256 deep and trees 60+ folders deep make every later whole-tree check slow. */
const SLOW_FEATURES: (keyof Features)[] = ["deepForks", "deepPaths"];

function loadKnownIssues(): Record<string, KnownIssue> {
  return JSON.parse(readFileSync(join(HERE, "..", "known-issues.json"), "utf8")).issues;
}

function featuresAvoiding(issues: Record<string, KnownIssue>, ids: string[]): Features {
  const f = { ...ALL_FEATURES };
  for (const id of ids) f[issues[id]!.feature] = false;
  return f;
}

/** Runs one generated seed. Returns the failure (with the full trace) or null. */
async function runSeed(seed: number, ops: number, mcpCalls: number, features: Features): Promise<{ failure: Failure | null; trace: Op[]; mcp?: McpFuzzStats }> {
  const rng = new Rng(seed);
  const profile = pickProfile(rng);
  const h = new Harness(profile, features);
  const trace: Op[] = [];
  for (let i = 0; i < ops; i++) {
    const op = h.generate(rng);
    trace.push(op);
    try {
      await h.apply(op);
      h.afterOp(op);
    } catch (err) {
      const f = err instanceof Finding ? err : new Finding("crash", `harness error: ${describe(err)}`);
      return { failure: { seed, kind: f.kind, message: f.message, opIndex: i, op, profile, traceLength: trace.length }, trace };
    }
  }
  try {
    await h.verifyAll();
  } catch (err) {
    const f = err instanceof Finding ? err : new Finding("crash", describe(err));
    return { failure: { seed, kind: f.kind, message: `final verify: ${f.message}`, opIndex: ops, op: { t: "verify" }, profile, traceLength: trace.length }, trace };
  }
  try {
    const mcp = await fuzzMcp(new Rng(seed ^ 0x5bd1e995), mcpCalls, features);
    return { failure: null, trace, mcp };
  } catch (err) {
    const f = err instanceof Finding ? err : new Finding("crash", describe(err));
    return { failure: { seed, kind: f.kind, message: f.message, opIndex: -1, op: { t: "mcp" }, profile, traceLength: 0 }, trace };
  }
}

/** Replays a concrete trace; ops whose preconditions no longer hold are skipped. */
async function replay(trace: Op[], profile: EngineProfile, features: Features): Promise<Finding | null> {
  const h = new Harness(profile, features);
  for (const op of trace) {
    try {
      const applied = await h.apply(op);
      if (applied) h.afterOp(op);
    } catch (err) {
      return err instanceof Finding ? err : new Finding("crash", describe(err));
    }
  }
  return null;
}

/** Delta debugging (ddmin) over the trace, keeping the same kind of finding. */
async function shrink(trace: Op[], profile: EngineProfile, features: Features, kind: string, budgetMs: number): Promise<Op[]> {
  const deadline = Date.now() + budgetMs;
  const stillFails = async (t: Op[]) => (await replay(t, profile, features))?.kind === kind;
  let cur = trace;
  let n = 2;
  while (cur.length >= 2 && Date.now() < deadline) {
    const size = Math.ceil(cur.length / n);
    let reduced = false;
    for (let i = 0; i < n && Date.now() < deadline; i++) {
      const candidate = [...cur.slice(0, i * size), ...cur.slice((i + 1) * size)];
      if (candidate.length && (await stillFails(candidate))) {
        cur = candidate;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= cur.length) break;
      n = Math.min(n * 2, cur.length);
    }
  }
  return cur;
}

function opSummary(op: Op | { t: "mcp" }): string {
  return JSON.stringify(op, (k, v) => (k === "c" || k === "cs" ? undefined : v));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const issues = loadKnownIssues();
  const openIds = Object.entries(issues).filter(([, i]) => i.status === "open").map(([id]) => id);
  const avoided = args.avoid === "open" ? openIds : [];
  const features = featuresAvoiding(issues, avoided);
  if (args.skipSlow) for (const k of SLOW_FEATURES) features[k] = false;
  mkdirSync(join(args.out, "traces"), { recursive: true });

  if (args.replay) {
    const saved = JSON.parse(readFileSync(args.replay, "utf8")) as { profile: EngineProfile; features: Features; trace: Op[] };
    const f = await replay(saved.trace, saved.profile, saved.features);
    console.log(f ? `still fails: [${f.kind}] ${f.message}` : "passes");
    process.exit(f ? 1 : 0);
  }

  console.log(`cloud-mcpfs stress: seeds ${args.startSeed}..${args.startSeed + args.seeds - 1}, ${args.ops} ops + ${args.mcpCalls} MCP calls each, mode ${args.avoid === "open" ? `pr (avoiding ${avoided.join(", ") || "nothing"})` : "hunt"}${args.skipSlow ? `, skipping slow checks (${SLOW_FEATURES.join(", ")})` : ""}`);
  const started = Date.now();
  const failures: Failure[] = [];
  const internal = new Map<string, number>();
  let seedsRun = 0;
  let opsRun = 0;
  let mcpRun = 0;

  // PR mode: every seed runs with all open issues stepped around; any finding is new.
  // Hunt mode: the seeds are shared out over the open issues; each issue gets runs with
  // only its own feature switched on, to show whether it still reproduces. A finding
  // that survives switching that feature off is a new bug.
  const plan: { seed: number; focus: string | null; features: Features }[] = [];
  for (let k = 0; k < args.seeds; k++) {
    const seed = (args.startSeed + k) >>> 0;
    if (args.avoid === "open" || openIds.length === 0) plan.push({ seed, focus: null, features });
    else {
      const focus = openIds[k % openIds.length]!;
      plan.push({ seed, focus, features: featuresAvoiding(issues, openIds.filter((id) => id !== focus)) });
    }
  }
  const reproduced = new Set<string>();

  for (const { seed, focus, features: f } of plan) {
    if (args.timeBudgetMs && Date.now() - started > args.timeBudgetMs) break;
    if (focus && reproduced.has(focus)) continue; // one reproduction per issue is enough
    const t0 = Date.now();
    const { failure, trace, mcp } = await runSeed(seed, args.ops, args.mcpCalls, f);
    seedsRun++;
    opsRun += trace.length;
    if (mcp) {
      mcpRun += mcp.calls;
      for (const e of mcp.internalErrors) {
        const key = `${e.tool}: ${e.message.replace(/'[^']*'/g, "'…'").replace(/\d+/g, "N")}`;
        internal.set(key, (internal.get(key) ?? 0) + 1);
      }
    }
    const label = focus ? `seed ${seed} [${focus}]` : `seed ${seed}`;
    if (!failure) {
      console.log(`  ${label}: ok (${Date.now() - t0} ms)`);
      continue;
    }
    console.log(`  ${label}: FAIL at op ${failure.opIndex} [${failure.kind}] ${failure.message}`);

    if (failure.op.t !== "mcp") {
      failure.shrunkTrace = await shrink(trace.slice(0, failure.opIndex + 1), failure.profile, f, failure.kind, args.shrinkBudgetMs);
      console.log(`    shrunk ${failure.traceLength} ops -> ${failure.shrunkTrace.length}`);
    }
    if (focus) {
      const without = featuresAvoiding(issues, openIds);
      const again = failure.op.t === "mcp" ? (await runSeed(seed, 0, args.mcpCalls, without)).failure : await replay(failure.shrunkTrace ?? trace, failure.profile, without);
      if (!again) {
        failure.attributedTo = focus;
        reproduced.add(focus);
        console.log(`    ${focus} still reproduces (${issues[focus]!.title})`);
      } else {
        console.log(`    still fails with ${focus} switched off: NEW BUG`);
      }
    }
    writeFileSync(
      join(args.out, "traces", `seed-${seed}.json`),
      JSON.stringify({ seed, kind: failure.kind, message: failure.message, attributedTo: failure.attributedTo ?? null, profile: failure.profile, features: f, trace: failure.shrunkTrace ?? trace }, null, 2),
    );
    failures.push(failure);
  }

  const unexplained = failures.filter((f) => !f.attributedTo);
  const report = {
    startSeed: args.startSeed,
    seedsRun,
    opsRun,
    mcpCalls: mcpRun,
    mode: args.avoid === "open" ? "pr" : "hunt",
    avoided,
    reproduced: [...reproduced],
    durationMs: Date.now() - started,
    failures: failures.map(({ shrunkTrace, ...f }) => ({ ...f, op: opSummary(f.op), shrunkLength: shrunkTrace?.length ?? null })),
    internalErrors: [...internal].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count),
  };
  writeFileSync(join(args.out, "report.json"), JSON.stringify(report, null, 2));

  const md: string[] = [];
  md.push(`## Stress test (${report.mode} mode)`);
  md.push("");
  md.push(`${seedsRun} seeds from ${args.startSeed}, ${opsRun} filesystem ops, ${mcpRun} MCP calls in ${(report.durationMs / 1000).toFixed(1)} s.`);
  if (avoided.length) md.push(`Stepping around open issues: ${avoided.join(", ")}.`);
  md.push("");
  if (!failures.length) md.push("No findings.");
  else {
    md.push("| Seed | Finding | Op | Shrunk trace | Known issue |");
    md.push("| --- | --- | --- | --- | --- |");
    for (const f of failures) {
      // Keep full detail in the private JSON trace. Only plain text enters a Markdown table.
      const message = f.message.slice(0, 160).replace(/[^a-zA-Z0-9 .,:(?)/=_+-]/g, " ");
      const operation = opSummary(f.op).slice(0, 80).replace(/[^a-zA-Z0-9 .,:(?)/=_+-]/g, " ");
      md.push(`| ${f.seed} | ${f.kind}: ${message} | ${operation} | ${f.shrunkTrace ? `${f.shrunkTrace.length} ops` : "n/a"} | ${f.attributedTo ?? "**new**"} |`);
    }
    md.push("");
    md.push("Replay one with `node --experimental-strip-types stress/src/run.ts --replay stress/out/traces/seed-<seed>.json` (traces are in the workflow artifact).");
  }
  if (args.avoid === "none") {
    md.push("");
    md.push("| Open issue | Still reproduces? |");
    md.push("| --- | --- |");
    for (const id of openIds) {
      const tried = plan.some((p) => p.focus === id);
      md.push(`| ${id} ${issues[id]!.title} | ${reproduced.has(id) ? "yes" : tried ? "**not reproduced**, check whether it is fixed" : "not tried (raise --seeds)"} |`);
    }
  }
  if (report.internalErrors.length) {
    md.push("");
    md.push(`<details><summary>${report.internalErrors.length} kinds of internal error reached MCP clients (not failing the run)</summary>\n`);
    for (const e of report.internalErrors.slice(0, 25)) md.push(`- ${e.count}× ${e.message}`);
    md.push("\n</details>");
  }
  const summary = md.join("\n") + "\n";
  writeFileSync(join(args.out, "summary.md"), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log("\n" + summary);

  const fail = args.avoid === "open" ? failures.length > 0 : unexplained.length > 0;
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
