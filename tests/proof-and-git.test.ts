import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBaseLiveness, resolveMainRepoRoot, resolveWorkflowProject } from "../src/core/git.js";
import { loadAndValidateProof, renderHandoffBrief, validateProofBundle } from "../src/core/proof.js";
import { classifyRisk } from "../src/core/slice.js";

describe("mandatory SHA-pinned proof guard & plain-English handoff", () => {
  const headSha = "abcdef1234567890";

  it("rejects stale SHA, prose-only bundles, and missing notCovered", () => {
    const stale = validateProofBundle(
      {
        sha: "oldsha000000",
        summary: ["Updated button label"],
        artifacts: [{ kind: "command_trace", cmd: "pnpm test", exitCode: 0, output: "pass" }],
        notCovered: ["Manual Safari check"],
      },
      headSha,
      () => true,
    );
    assert.equal(stale.ok, false);
    assert.match(stale.errors[0]!, /does not match current HEAD/);

    const proseOnly = validateProofBundle(
      {
        sha: headSha,
        summary: ["Looks good to me"],
        artifacts: [],
        notCovered: ["None"],
      },
      headSha,
      () => true,
    );
    assert.equal(proseOnly.ok, false);
    assert.match(proseOnly.errors[0]!, /prose alone is rejected/);

    const badRedGreen = validateProofBundle(
      {
        sha: headSha,
        summary: ["Fixed bug"],
        artifacts: [{ kind: "red_green", testCmd: "pnpm test", baseExitCode: 0, headExitCode: 0 }],
        notCovered: ["None"],
      },
      headSha,
      () => true,
    );
    assert.equal(badRedGreen.ok, false);
  });

  it("renders Ready to approve for low/standard verified PRs and Needs an engineer for high-risk or L0", () => {
    const proof = validateProofBundle(
      {
        sha: headSha,
        summary: ["Added clear empty-state message on the billing history table"],
        artifacts: [
          { kind: "red_green", testCmd: "pnpm test empty-state", baseExitCode: 1, headExitCode: 0 },
          { kind: "media", path: "after.png", caption: "Empty state rendered in dashboard" },
        ],
        notCovered: ["Mobile Safari viewport"],
      },
      headSha,
      (p) => p === "after.png",
    );
    assert.equal(proof.ok, true);

    const safeBrief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/components/EmptyState.tsx"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
    });
    assert.equal(safeBrief.verdict, "Ready to approve");
    assert.match(safeBrief.markdown, /\*\*What you need to do:\*\* Read the proof below and approve/);

    const riskyBrief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/auth/login.ts"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
    });
    assert.equal(riskyBrief.verdict, "Needs an engineer");
    assert.match(riskyBrief.markdown, /High-risk files changed/);

    const bareBrief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/app.ts"]),
      verifyPassed: true,
      hasVerifyCmds: false,
      proof,
    });
    assert.equal(bareBrief.verdict, "Needs an engineer");
    assert.match(bareBrief.markdown, /L0 bare repo/);
  });

  it("renders the plain PR layout: executive card, plain-English top, divider, then technical sections in order", () => {
    const proof = validateProofBundle(
      {
        sha: headSha,
        summary: ["Added clear empty-state message on the billing history table", "Message hides once rows exist"],
        artifacts: [
          { kind: "command_trace", cmd: "pnpm test", exitCode: 0, output: "ok" },
          { kind: "red_green", testCmd: "pnpm test empty-state", baseExitCode: 1, headExitCode: 0 },
        ],
        notCovered: ["Mobile Safari viewport"],
      },
      headSha,
      () => true,
    );
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/components/EmptyState.tsx"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
      reviews: [{ reviewer: "codex", verdict: "approve", note: "no findings | clean" }],
      affectedAudience: "Customers viewing billing history",
      liveNow: "No. Ships with the next release.",
      examples: [
        {
          scenario: "A new customer opens billing history",
          before: "A blank table",
          after: "A message saying there are no invoices yet",
        },
      ],
    });
    const lines = brief.markdown.split("\n");

    assert.match(lines[0]!, /^\*\*What you need to do:\*\* /);
    assert.equal(
      lines[2],
      "| Who is affected | Live for users now? | Merge risk | Can we undo cleanly? |",
    );
    assert.equal(lines[3], "| --- | --- | --- | --- |");
    assert.equal(
      lines[4],
      "| Customers viewing billing history | No. Ships with the next release. | Standard | Yes. Reverting the merge undoes it. |",
    );
    assert.equal(
      lines[6],
      "**What this change does:** Added clear empty-state message on the billing history table",
    );

    const order = [
      "**What you need to do:**",
      "| Who is affected |",
      "**What this change does:**",
      "**Concrete examples:**",
      "| Real-world scenario | Before | After |",
      "**Merge risk:** Standard.",
      "\n---\n",
      "## How it works",
      "## Proof it works",
      "- [x] Verify unit:",
      "- [ ] Verify live:",
      "## Technical detail",
      "<details>",
      "**What changed**",
      "**Deliberately excluded / known limits**",
      "</details>",
      "## Reviews",
    ].map((marker) => brief.markdown.indexOf(marker));
    assert.ok(order.every((i) => i >= 0), `missing section in order: ${order.join(",")}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);

    assert.match(
      brief.markdown,
      /\| A new customer opens billing history \| A blank table \| A message saying there are no invoices yet \|/,
    );
    assert.match(brief.markdown, /Status: Verified for commit `abcdef123456`/);
    assert.match(brief.markdown, /- \[x\] Verify unit: run `pnpm test`; it should exit 0\./);
    assert.match(brief.markdown, /- \[x\] Verify unit: run `pnpm test empty-state`/);
    assert.match(brief.markdown, /- Mobile Safari viewport/);
    assert.match(brief.markdown, /\| codex \| approve \| no findings \\\| clean \|/);
    assert.doesNotMatch(brief.markdown, /### /);
  });

  it("keeps file paths out of the plain-English part above the divider, even for high-risk changes", () => {
    const proof = validateProofBundle(
      {
        sha: headSha,
        summary: ["Login now locks out after five bad passwords"],
        artifacts: [{ kind: "command_trace", cmd: "pnpm test", exitCode: 0, output: "ok" }],
        notCovered: ["None — full scope verified"],
      },
      headSha,
      () => true,
    );
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/auth/login.ts"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
    });
    const [above, below] = brief.markdown.split("\n---\n") as [string, string];
    assert.doesNotMatch(above, /src\/auth\/login\.ts/);
    assert.match(above, /\*\*Merge risk:\*\* High\./);
    assert.match(above, /Ask an engineer/);
    assert.match(below, /High-risk files changed: Touched 1 high-risk file\(s\): src\/auth\/login\.ts/);
  });

  it("fills the executive card and examples with honest defaults when none are given", () => {
    const proof = validateProofBundle(
      {
        sha: headSha,
        summary: ["Fixed typo"],
        artifacts: [{ kind: "media", path: "shot.png", caption: "Settings page after the fix" }],
        notCovered: ["None — full scope verified"],
      },
      headSha,
      () => true,
    );
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["docs/readme.md"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
    });
    assert.match(brief.markdown, /\| Not stated \| Not stated \| Low \| Yes\. Reverting the merge undoes it\. \|/);
    assert.match(brief.markdown, /\| \*\(No examples provided yet\)\* \| — \| — \|/);
    assert.match(brief.markdown, /- \[x\] Verify live: Settings page after the fix \(`shot\.png`\)/);
    assert.match(brief.markdown, /Status: Verified for commit `abcdef123456`/);
    assert.doesNotMatch(brief.markdown, /nothing to run until a valid proof bundle/);
    assert.match(brief.markdown, /- \[ \] Verify unit: no automated command was recorded/);
  });

  it("keeps file paths and schema jargon from proof errors below the divider", () => {
    const proof = { ok: false, errors: ["Missing proof file .crucible/proof/abcdef123456/proof.json"] };
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["docs/readme.md"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
    });
    const [above, below] = brief.markdown.split("\n---\n") as [string, string];
    assert.doesNotMatch(above, /\.crucible|proof\.json/);
    assert.match(above, /The proof that this change works is missing or incomplete\./);
    assert.match(below, /Proof check failed: Missing proof file \.crucible\/proof\/abcdef123456\/proof\.json/);
    assert.match(brief.verdictReasons.join("\n"), /proof\.json/);
  });

  it("does not claim verified when local verification failed despite a valid proof bundle", () => {
    const proof = validateProofBundle(
      {
        sha: headSha,
        summary: ["Fixed it"],
        artifacts: [{ kind: "command_trace", cmd: "pnpm test", exitCode: 0, output: "ok" }],
        notCovered: ["None"],
      },
      headSha,
      () => true,
    );
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["docs/readme.md"]),
      verifyPassed: false,
      hasVerifyCmds: true,
      proof,
    });
    assert.equal(brief.verdict, "Needs an engineer");
    assert.match(brief.markdown, /Status: Not verified for commit `abcdef123456`/);
    assert.match(brief.markdown, /- \[ \] Verify unit: run `pnpm test`/);
    assert.doesNotMatch(brief.markdown, /\[x\]/);
  });

  it("explains an engineer handoff and an empty reviews table without a valid proof", () => {
    const proof = validateProofBundle({ sha: "stale" }, headSha, () => true);
    const brief = renderHandoffBrief({
      headSha,
      base: "main",
      risk: classifyRisk(["src/auth/login.ts"]),
      verifyPassed: true,
      hasVerifyCmds: true,
      proof,
      prTemplatePath: ".github/pull_request_template.md",
    });
    assert.equal(brief.verdict, "Needs an engineer");
    assert.match(brief.markdown, /\*\*What you need to do:\*\* Hand this to an engineer/);
    assert.match(brief.markdown, /\*\*Merge risk:\*\* High\./);
    assert.match(brief.markdown, /No plain-English summary has been provided yet/);
    assert.match(brief.markdown, /Status: Not verified for commit `abcdef123456`/);
    assert.match(brief.markdown, /- \[ \] Verify live:/);
    assert.match(brief.markdown, /\(none yet\)/);
    assert.match(brief.markdown, /PR template \(`\.github\/pull_request_template\.md`\)/);
  });
});

describe("git base-branch liveness check", () => {
  it("accepts trunk and live stacked parent, but refuses an already-merged dead parent branch", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-git-test-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      writeFileSync(join(dir, "a.txt"), "v1\n");
      git("add", ".");
      git("commit", "-m", "init");

      // Create a parent branch, commit, and merge it into main (making parent dead)
      git("checkout", "-b", "feat/merged-parent");
      writeFileSync(join(dir, "p.txt"), "parent\n");
      git("add", ".");
      git("commit", "-m", "parent");
      git("checkout", "main");
      git("merge", "--no-ff", "feat/merged-parent", "-m", "merge parent");

      // Create a live unmerged stacked parent
      git("checkout", "-b", "feat/live-parent");
      writeFileSync(join(dir, "live.txt"), "live\n");
      git("add", ".");
      git("commit", "-m", "live parent");

      assert.equal(checkBaseLiveness(dir, "main", "main").ok, true);
      assert.equal(checkBaseLiveness(dir, "feat/live-parent", "main").ok, true);

      const dead = checkBaseLiveness(dir, "feat/merged-parent", "main");
      assert.equal(dead.ok, false);
      assert.match(dead.reason, /already merged/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("silent-stdout command_trace proofs", () => {
  const SHA = "a".repeat(40);
  const bundle = (artifacts: unknown[]) => ({
    sha: SHA,
    summary: ["ok"],
    artifacts,
    notCovered: ["None"],
  });
  const exists = (existing: Record<string, number>) => (p: string, opts?: { allowEmpty?: boolean }) => {
    const size = existing[p];
    return size !== undefined && (size > 0 || opts?.allowEmpty === true);
  };

  it("accepts an empty output string when exitCode is 0 (tsc --noEmit, go vet)", () => {
    const res = validateProofBundle(
      bundle([{ kind: "command_trace", cmd: "tsc --noEmit", exitCode: 0, output: "" }]),
      SHA,
      exists({}),
    );
    assert.equal(res.ok, true, res.errors.join("; "));
  });

  it("accepts a 0-byte logFile for a command_trace but not a missing one", () => {
    const art = { kind: "command_trace", cmd: "go vet ./...", exitCode: 0, logFile: "vet.log" };
    assert.equal(validateProofBundle(bundle([art]), SHA, exists({ "vet.log": 0 })).ok, true);
    const missing = validateProofBundle(bundle([art]), SHA, exists({}));
    assert.equal(missing.ok, false);
    assert.match(missing.errors.join(";"), /output string .* or an existing logFile/);
  });

  it("still rejects a command_trace with neither output nor logFile, and a non-zero exit code", () => {
    const none = validateProofBundle(bundle([{ kind: "command_trace", cmd: "tsc", exitCode: 0 }]), SHA, exists({}));
    assert.equal(none.ok, false);
    const nonString = validateProofBundle(
      bundle([{ kind: "command_trace", cmd: "tsc", exitCode: 0, output: 0 }]),
      SHA,
      exists({}),
    );
    assert.equal(nonString.ok, false);
    const failed = validateProofBundle(
      bundle([{ kind: "command_trace", cmd: "tsc", exitCode: 2, output: "" }]),
      SHA,
      exists({}),
    );
    assert.equal(failed.ok, false);
    assert.match(failed.errors.join(";"), /exitCode === 0/);
  });

  it("keeps rejecting 0-byte media files", () => {
    const art = { kind: "media", path: "shot.png", caption: "screen" };
    assert.equal(validateProofBundle(bundle([art]), SHA, exists({ "shot.png": 0 })).ok, false);
    assert.equal(validateProofBundle(bundle([art]), SHA, exists({ "shot.png": 10 })).ok, true);
  });

  it("loads a proof from disk whose command_trace log is 0 bytes but whose media is not allowed to be", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-proof-silent-"));
    try {
      const proofDir = join(dir, ".crucible", "proof", SHA);
      mkdirSync(proofDir, { recursive: true });
      writeFileSync(join(proofDir, "tsc.log"), "");
      writeFileSync(join(proofDir, "empty.png"), "");
      const write = (artifacts: unknown[]) =>
        writeFileSync(join(proofDir, "proof.json"), JSON.stringify(bundle(artifacts)));

      write([{ kind: "command_trace", cmd: "tsc --noEmit > tsc.log", exitCode: 0, logFile: "tsc.log" }]);
      assert.equal(loadAndValidateProof(dir, SHA).ok, true);

      write([{ kind: "media", path: "empty.png", caption: "broken" }]);
      assert.equal(loadAndValidateProof(dir, SHA).ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worktree-aware project resolution", () => {
  function setup(): { main: string; wt: string; sub: string; plain: string; cleanup: () => void } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "crucible-wtroot-")));
    const main = join(root, "main-repo");
    const wt = join(root, "linked-wt");
    const plain = join(root, "not-git");
    mkdirSync(main);
    mkdirSync(plain);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: main, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    mkdirSync(join(main, "pkg"));
    writeFileSync(join(main, "pkg", "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-m", "init");
    git("worktree", "add", wt, "-b", "feat/x");
    mkdirSync(join(wt, "pkg", "deep"), { recursive: true });
    return { main, wt, sub: join(main, "pkg"), plain, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("resolveMainRepoRoot maps main checkout, linked worktree (and subdirs) to the main root, non-git to null", () => {
    const { main, wt, plain, cleanup } = setup();
    try {
      assert.equal(resolveMainRepoRoot(main), main);
      assert.equal(resolveMainRepoRoot(wt), main);
      assert.equal(resolveMainRepoRoot(join(wt, "pkg", "deep")), main);
      assert.equal(resolveMainRepoRoot(plain), null);
    } finally {
      cleanup();
    }
  });

  it("resolveMainRepoRoot returns the toplevel for a bare repository", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "crucible-bare-")));
    try {
      execFileSync("git", ["init", "--bare", "-b", "main", root], { stdio: "ignore" });
      const resolved = resolveMainRepoRoot(root);
      // A bare repo has no work tree, so there is nothing to remap; it must not throw or invent a parent.
      assert.ok(resolved === null || resolved === root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveWorkflowProject defaults to the main root and only remaps existing worktree paths", () => {
    const { main, wt, sub, plain, cleanup } = setup();
    try {
      assert.equal(resolveWorkflowProject(wt), main);
      assert.equal(resolveWorkflowProject(wt, "  "), main);
      assert.equal(resolveWorkflowProject(main), main);
      assert.equal(resolveWorkflowProject(plain), plain);

      assert.equal(resolveWorkflowProject(wt, wt), main);
      assert.equal(resolveWorkflowProject(wt, main), main);
      // A subdirectory of a normal checkout is the caller's explicit choice.
      assert.equal(resolveWorkflowProject(main, sub), sub);
      // Non-path T3 project ids and slugs pass through untouched, even from inside a worktree.
      assert.equal(resolveWorkflowProject(wt, "proj_01HXYZ"), "proj_01HXYZ");
      assert.equal(resolveWorkflowProject(wt, " my-project "), "my-project");
      // An existing path outside git stays as given.
      assert.equal(resolveWorkflowProject(wt, plain), plain);
    } finally {
      cleanup();
    }
  });
});
