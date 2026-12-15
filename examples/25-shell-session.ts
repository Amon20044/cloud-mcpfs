/**
 * 25 · A shell session for an agent
 *
 * Agents trained on terminals think in `cd`, `ls`, `head` and `find`. A
 * session gives each agent its own working directory and directory stack
 * (`pwd`, `cd`, `pushd`, `popd`), so relative paths work and two agents on
 * the same drive never move each other's cwd. This example plays a short
 * terminal transcript against the drive.
 *
 *   pnpm start 25-shell-session.ts
 */
import { bold, dim, expect, openDrive, seedProject, title } from "./_shared/drive.ts";

const drive = openDrive();
const fs = drive.vfs;
await seedProject(drive);

title("25 · A shell session for an agent");

const sh = drive.createSession({ cwd: "/repo" });
const other = drive.createSession({ cwd: "/" });

/** Run one command line and print it like a terminal. */
async function $(line: string): Promise<string> {
  const [cmd, ...args] = line.split(/\s+/);
  const p = (i = 0) => sh.resolve(args[i] ?? ".");
  console.log(`  ${dim(sh.pwd())} ${bold("$")} ${line}`);
  let out: string;
  switch (cmd) {
    case "pwd": out = sh.pwd(); break;
    case "cd": out = (sh.cd(args[0] ?? "/"), ""); break;
    case "pushd": out = sh.pushd(args[0]!).join(" "); break;
    case "popd": out = sh.popd(); break;
    case "ls": out = fs.readdir(p()).map((e) => (e.type === "dir" ? `${e.name}/` : e.name)).join("  "); break;
    case "head": out = (await fs.head(p(1), Number(args[0]?.replace("-n", "")) || 3)).content.trimEnd(); break;
    case "wc": { const w = await fs.wc(p()); out = `${w.lines} ${w.words} ${w.bytes} ${args[0]}`; break; }
    case "find": out = fs.find(p(), { pattern: args[2], type: "file" }).map((e) => e.path).join("\n"); break;
    case "du": out = fs.du(p(), { maxDepth: 1 }).map((d) => `${d.bytes}\t${d.path}`).join("\n"); break;
    case "ln": out = (fs.symlink(sh.resolve(args[1]!), sh.resolve(args[2]!)), ""); break;
    case "readlink": out = fs.readlink(p()); break;
    case "grep": out = (await fs.grep(args[0]!, { rootPath: p(1) })).map((m) => `${m.path}:${m.line}: ${m.text.trim()}`).join("\n"); break;
    default: throw new Error(`unknown command ${cmd}`);
  }
  if (out) console.log(out.split("\n").map((l) => `    ${l}`).join("\n"));
  return out;
}

await $("pwd");
await $("ls");
await $("cd src");
await $("head -n2 total.ts");
await $("wc total.ts");
await $("pushd ../docs");
await $("grep cents .");
await $("ln -s ../src/total.ts code.ts");
await $("readlink code.ts");
await $("popd");
await $("find .. -name *.md");
await $("du ..");

console.log(`\n  ${dim("another agent's session is untouched:")} ${other.pwd()}`);
expect(sh.pwd() === "/repo/src", "popd returned to src");
expect(other.pwd() === "/", "sessions are isolated");
drive.close();
