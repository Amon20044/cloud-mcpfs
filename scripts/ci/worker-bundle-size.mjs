#!/usr/bin/env node
// Reports the Worker bundle size in the job summary and fails over budget.
// Cloudflare's limit is 3 MiB gzipped on the free plan and 10 MiB on paid plans;
// the default budget leaves headroom under the free limit. Override with WORKER_BUNDLE_BUDGET_KIB.
import { appendFileSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const file = process.argv[2];
const raw = readFileSync(file);
const gz = gzipSync(raw, { level: 9 });
const budgetKiB = Number(process.env.WORKER_BUNDLE_BUDGET_KIB ?? 1024);
const kib = (n) => (n / 1024).toFixed(1);
const line = `Worker bundle: ${kib(raw.length)} KiB raw, ${kib(gz.length)} KiB gzip (budget ${budgetKiB} KiB gzip)`;
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${line}\n`);
if (gz.length > budgetKiB * 1024) {
  console.error(`::error::${line}`);
  process.exit(1);
}
