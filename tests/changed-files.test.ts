import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenericAdapter } from "../src/adapters/generic.js";
import { getChangedFiles, runGit } from "../src/core/git.js";

// The changed-file list is what every risk rule is matched against. A path missing from it, or
// spelled differently from how a rule spells it, is a file no rule can mark high risk.

/** Prints registry.json as riskCommand output, so the registry decides what is high risk. */
const RISK_SCRIPT = `import { readFileSync } from "node:fs";
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;

/** Long enough that git's rename detection pairs it with a lightly edited copy. */
const SEND_TS = Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(repo: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
}

function commitAll(repo: string, message: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

let root: string;

/** main: riskCommand + registry + sources; HEAD: a `feature` branch with nothing on it yet. */
function makeRepo(registry: readonly string[], files: Readonly<Record<string, string>> = {}): string {
  const repo = mkdtempSync(join(root, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  write(repo, {
    ".crucible.json": JSON.stringify({ riskCommand: "node risk.mjs" }),
    "risk.mjs": RISK_SCRIPT,
    "registry.json": JSON.stringify(registry),
    "src/sms/send.ts": SEND_TS,
    "src/ui/button.ts": "export const button = 1;\n",
    ...files,
  });
  commitAll(repo, "base");
  git(repo, "checkout", "-q", "-b", "feature");
  return repo;
}

function classify(repo: string) {
  const adapter = createGenericAdapter("main");
  return adapter.classifyRisk(getChangedFiles(repo, "main"), adapter.detect(repo), { cwd: repo, base: "main" });
}

describe("changed-file list: renames and unusual file names", () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), "crucible-changed-files-"));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("a rename of a high-risk file plus an edit lists the old path and classifies high", () => {
    const repo = makeRepo(["src/sms/send.ts"]);
    git(repo, "mv", "src/sms/send.ts", "src/misc-sendx.ts");
    write(repo, { "src/misc-sendx.ts": `${SEND_TS}export const evil = 1;\n` });
    commitAll(repo, "move send.ts out of the registry's sight");
    // Precondition: git really does see this as a rename, so the test exercises rename handling.
    assert.match(git(repo, "diff", "--name-status", "-M", "main...HEAD"), /^R\d+\tsrc\/sms\/send\.ts\tsrc\/misc-sendx\.ts$/m);

    assert.deepEqual(getChangedFiles(repo, "main"), ["src/misc-sendx.ts", "src/sms/send.ts"]);
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
    ]);
  });

  it("lists both paths even when the repo's diff.renames config asks for copy detection", () => {
    const repo = makeRepo([]);
    git(repo, "config", "diff.renames", "copies");
    git(repo, "mv", "src/sms/send.ts", "src/moved.ts");
    commitAll(repo, "pure rename");
    assert.deepEqual(getChangedFiles(repo, "main"), ["src/moved.ts", "src/sms/send.ts"]);
  });

  it("a non-ASCII path in a high-risk folder comes back unquoted and classifies high", () => {
    const repo = makeRepo(["src/sms/envío.ts"], { "src/sms/envío.ts": "export const s = 1;\n" });
    write(repo, { "src/sms/envío.ts": "export const s = 2;\n", "src/auth/señal.ts": "export const a = 1;\n" });
    commitAll(repo, "edit envío, add señal");
    // Precondition: git's default output quotes these names, which is what broke matching.
    assert.match(git(repo, "diff", "--name-only", "main...HEAD"), /"src\/sms\/env\\303\\255o\.ts"/);

    assert.deepEqual(getChangedFiles(repo, "main"), ["src/auth/señal.ts", "src/sms/envío.ts"]);
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.map((m) => m.file), ["src/auth/señal.ts", "src/sms/envío.ts"]);
    assert.deepEqual(risk.highRiskMatches[1]?.reasons, [
      "listed in registry.json (riskCommand, base)",
      "listed in registry.json (riskCommand, HEAD)",
    ]);
  });

  it("names with spaces, a leading blank or a newline come back exactly and do not crash classification", () => {
    const odd = [" leading.ts", "new\nline.ts", "src/sms/with space.ts", "trailing .ts"];
    const repo = makeRepo(["src/sms/with space.ts"]);
    write(repo, Object.fromEntries(odd.map((p) => [p, "x\n"])));
    commitAll(repo, "odd names");

    assert.deepEqual(getChangedFiles(repo, "main"), [...odd].sort());
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.map((m) => m.file), ["src/sms/with space.ts"]);
  });

  // Review A1 (#47): with diff.relative=true, `git diff` run from a subfolder prints paths relative to
  // that folder and leaves out everything outside it, so a package's high-risk file lost its prefix.
  it("diff.relative=true: from a monorepo package the list stays repo-relative and the package's file is high", () => {
    const repo = mkdtempSync(join(root, "mono-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "commit.gpgsign", "false");
    for (const pkg of ["a", "b"]) {
      write(repo, {
        [`packages/${pkg}/.crucible.json`]: JSON.stringify({ riskCommand: "node risk.mjs" }),
        [`packages/${pkg}/risk.mjs`]: `console.log(JSON.stringify({ version: 1, paths: [{ path: "packages/${pkg}/pay.ts", reason: "payments in ${pkg}" }] }));\n`,
        [`packages/${pkg}/pay.ts`]: "export const pay = 1;\n",
      });
    }
    commitAll(repo, "base");
    git(repo, "checkout", "-q", "-b", "feature");
    write(repo, { "packages/b/pay.ts": "export const pay = 2;\n" });
    commitAll(repo, "edit b/pay.ts");
    git(repo, "config", "diff.relative", "true");
    const pkgB = join(repo, "packages", "b");
    // Precondition: git itself now prints the path relative to the package.
    assert.equal(git(pkgB, "diff", "--name-only", "main...HEAD"), "pay.ts\n");

    assert.deepEqual(getChangedFiles(pkgB, "main"), ["packages/b/pay.ts"]);
    const adapter = createGenericAdapter("main");
    const risk = adapter.classifyRisk(getChangedFiles(pkgB, "main"), adapter.detect(pkgB), { cwd: pkgB, base: "main" });
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches, [
      { file: "packages/b/pay.ts", reasons: ["payments in b (riskCommand, base)", "payments in b (riskCommand, HEAD)"] },
    ]);
  });

  it("diff.relative=true: from a folder outside the change, files elsewhere in the repo are still listed", () => {
    const repo = makeRepo(["src/sms/send.ts"], { "src/misc/x.ts": "export const x = 1;\n" });
    write(repo, { "src/sms/send.ts": `${SEND_TS}export const evil = 1;\n`, "src/auth/session.ts": "export const s = 1;\n" });
    commitAll(repo, "edit send.ts, add an auth file");
    git(repo, "config", "diff.relative", "true");
    const misc = join(repo, "src", "misc");
    // Precondition: git itself lists nothing from src/misc, because nothing under it changed.
    assert.equal(git(misc, "diff", "--name-only", "main...HEAD"), "");

    assert.deepEqual(getChangedFiles(misc, "main"), ["src/auth/session.ts", "src/sms/send.ts"]);
    // src/misc has no .crucible.json of its own, so only the static globs apply there (by design:
    // Crucible reads .crucible.json from the cwd). The auth file still makes the diff high.
    const adapter = createGenericAdapter("main");
    const risk = adapter.classifyRisk(getChangedFiles(misc, "main"), adapter.detect(misc), { cwd: misc, base: "main" });
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.map((m) => m.file), ["src/auth/session.ts"]);
  });

  it("every git call Crucible makes ignores diff.relative, not only the changed-file list", () => {
    const repo = makeRepo([], { "src/misc/x.ts": "export const x = 1;\n" });
    write(repo, { "src/sms/send.ts": "changed\n" });
    commitAll(repo, "edit send.ts");
    git(repo, "config", "diff.relative", "true");
    const res = runGit(join(repo, "src", "misc"), ["diff", "--name-only", "main...HEAD"]);
    assert.deepEqual(res, { ok: true, stdout: "src/sms/send.ts", stderr: "" });
  });

  it("an empty diff is an empty list", () => {
    const repo = makeRepo([]);
    assert.deepEqual(getChangedFiles(repo, "main"), []);
  });
});
