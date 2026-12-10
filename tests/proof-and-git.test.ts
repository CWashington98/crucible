import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { checkBaseLiveness, prepareReviewPatch, resolveMainRepoRoot, resolveWorkflowProject } from "../src/core/git.js";
import {
  buildSurfacePolicy,
  classifyTouchedSurfaces,
  loadAndValidateProof,
  renderHandoffBrief,
  validateProofBundle,
  type ProofSurface,
} from "../src/core/proof.js";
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

describe("surface-matched proof ladder: typed surface artifacts", () => {
  const sha = "abcdef1234567890";
  const trace = { kind: "command_trace", cmd: "npm test", exitCode: 0, output: "ok" };
  const bundleWith = (...artifacts: unknown[]) => ({
    sha,
    summary: ["Changed it"],
    artifacts,
    notCovered: ["None"],
  });
  const validate = (...artifacts: unknown[]) => validateProofBundle(bundleWith(...artifacts), sha, () => true);

  const modelCheck = { kind: "model_check", tool: "bfs", statesVisited: 120, invariantsChecked: 4, passed: true };
  const mutation = {
    kind: "mutation",
    tool: "stryker",
    mutantsTotal: 20,
    mutantsKilled: 19,
    scorePct: 95,
    files: ["src/core/x.ts"],
  };
  const liveTrace = {
    kind: "live_trace",
    surface: "http",
    cmd: "curl -i localhost:3000/api/x",
    status: "200 OK",
    assertions: ["body has id"],
  };
  const measurement = { kind: "measurement", metric: "p95 latency", before: 120, after: 80, unit: "ms" };

  it("accepts a well-formed artifact of every new kind", () => {
    for (const artifact of [modelCheck, mutation, liveTrace, measurement]) {
      const res = validate(trace, artifact);
      assert.equal(res.ok, true, JSON.stringify(res.errors));
    }
    // Zero counts are finite and non-negative, so they are legal; negative before/after numbers are legal too.
    assert.equal(validate({ ...modelCheck, statesVisited: 0, invariantsChecked: 0 }).ok, true);
    assert.equal(validate({ ...measurement, before: -5, after: 0 }).ok, true);
  });

  it("rejects malformed model_check artifacts", () => {
    for (const bad of [
      { ...modelCheck, passed: false },
      { ...modelCheck, passed: "true" },
      { ...modelCheck, statesVisited: -1 },
      { ...modelCheck, statesVisited: Number.POSITIVE_INFINITY },
      { ...modelCheck, statesVisited: Number.NaN },
      { ...modelCheck, invariantsChecked: "4" },
      { ...modelCheck, tool: " " },
    ]) {
      const res = validate(bad);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.match(res.errors.join("\n"), /model_check/);
    }
  });

  it("rejects malformed mutation artifacts", () => {
    const cases: [unknown, RegExp][] = [
      [{ ...mutation, mutantsKilled: 21 }, /cannot exceed mutantsTotal/],
      [{ ...mutation, scorePct: 101 }, /scorePct must be a finite number from 0 to 100/],
      [{ ...mutation, scorePct: -1 }, /scorePct must be a finite number from 0 to 100/],
      [{ ...mutation, scorePct: Number.NaN }, /scorePct must be a finite number/],
      [{ ...mutation, mutantsTotal: -3 }, /mutantsTotal must be a finite non-negative/],
      [{ ...mutation, mutantsKilled: Number.POSITIVE_INFINITY }, /mutantsKilled must be a finite non-negative/],
      [{ ...mutation, scorePct: 100 }, /does not match mutantsKilled\/mutantsTotal/],
      [{ ...mutation, files: [] }, /non-empty files array/],
      [{ ...mutation, files: [""] }, /non-empty files array/],
      [{ ...mutation, tool: "" }, /non-empty tool/],
    ];
    for (const [bad, pattern] of cases) {
      const res = validate(bad);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.match(res.errors.join("\n"), pattern);
    }
  });

  it("rejects malformed live_trace artifacts", () => {
    const cases: [unknown, RegExp][] = [
      [{ ...liveTrace, assertions: [] }, /at least one non-empty assertion/],
      [{ ...liveTrace, assertions: ["ok", " "] }, /at least one non-empty assertion/],
      [{ ...liveTrace, assertions: "body has id" }, /at least one non-empty assertion/],
      [{ ...liveTrace, surface: "grpc" }, /surface must be one of/],
      [{ ...liveTrace, cmd: "" }, /non-empty cmd/],
      [{ ...liveTrace, status: "" }, /non-empty status/],
    ];
    for (const [bad, pattern] of cases) {
      const res = validate(bad);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.match(res.errors.join("\n"), pattern);
    }
  });

  it("rejects malformed measurement artifacts", () => {
    for (const bad of [
      { ...measurement, before: Number.NaN },
      { ...measurement, after: Number.POSITIVE_INFINITY },
      { ...measurement, before: "120" },
      { ...measurement, metric: "" },
      { ...measurement, unit: " " },
    ]) {
      const res = validate(bad);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.match(res.errors.join("\n"), /measurement/);
    }
  });

  it("lists the new kinds in the unsupported-kind error", () => {
    const res = validate({ kind: "vibes" });
    assert.equal(res.ok, false);
    assert.match(res.errors[0]!, /"model_check", "mutation", "live_trace", "measurement"/);
  });
});

describe("surface-matched proof ladder: classification and gates", () => {
  const sha = "abcdef1234567890";
  const surfaces = {
    statefulPaths: ["src/machines/**"],
    corePaths: ["src/core/**"],
    apiPaths: ["src/api/**"],
    uiPaths: ["apps/web/**"],
    mobilePaths: ["apps/mobile/**"],
  };
  const trace = { kind: "command_trace", cmd: "npm test", exitCode: 0, output: "ok" };
  const media = { kind: "media", path: "shot.png", caption: "Settings page" };
  const modelCheck = { kind: "model_check", tool: "bfs", statesVisited: 10, invariantsChecked: 2, passed: true };
  const live = (surface: string) => ({
    kind: "live_trace",
    surface,
    cmd: "run it",
    status: "ok",
    assertions: ["it ran"],
  });
  const mutation = (scorePct: number) => ({
    kind: "mutation",
    tool: "stryker",
    mutantsTotal: 100,
    mutantsKilled: scorePct,
    scorePct,
    files: ["src/core/a.ts"],
  });
  const run = (artifacts: unknown[], changed: readonly string[], mutationCfg?: object) =>
    validateProofBundle(
      { sha, summary: ["s"], artifacts, notCovered: ["None"] },
      sha,
      () => true,
      buildSurfacePolicy(changed, { surfaces, ...(mutationCfg ? { mutation: mutationCfg } : {}) }),
    );

  it("classifies changed files into the configured surfaces", () => {
    const touched = classifyTouchedSurfaces(
      ["src/machines/flow.ts", "src/api/users.ts", "apps/web/page.tsx", "README.md"],
      surfaces,
    );
    assert.deepEqual([...touched].sort(), ["api", "stateful", "ui"]);
    assert.deepEqual([...classifyTouchedSurfaces(["apps/mobile/App.tsx", "src/core/a.ts"], surfaces)].sort(), [
      "core",
      "mobile",
    ]);
    assert.equal(classifyTouchedSurfaces(["src/core/a.ts"], undefined).size, 0);
    assert.equal(classifyTouchedSurfaces(["src/core/a.ts"], {}).size, 0);
    assert.equal(classifyTouchedSurfaces([], surfaces).size, 0);
  });

  it("is fully backwards compatible when no policy is supplied", () => {
    const res = validateProofBundle(
      { sha, summary: ["s"], artifacts: [trace], notCovered: ["None"] },
      sha,
      () => true,
    );
    assert.equal(res.ok, true);
    assert.equal(res.missingSurfaceProof, undefined);
    // A policy with no touched surface and no mutation also changes nothing.
    assert.equal(run([trace], ["README.md"]).ok, true);
    assert.equal(buildSurfacePolicy(["src/api/x.ts"], {}), undefined);
  });

  it("refuses ui and mobile changes with no media or browser/mobile live_trace", () => {
    for (const file of ["apps/web/page.tsx", "apps/mobile/App.tsx"]) {
      const res = run([trace], [file]);
      assert.equal(res.ok, false);
      assert.match(res.errors[0]!, /Missing surface proof: (ui|mobile) files changed/);
      assert.equal(res.missingSurfaceProof?.length, 1);
    }
    for (const fix of [media, live("browser"), live("mobile")]) {
      assert.equal(run([trace, fix], ["apps/web/page.tsx"]).ok, true, JSON.stringify(fix));
      assert.equal(run([trace, fix], ["apps/mobile/App.tsx"]).ok, true, JSON.stringify(fix));
    }
    // http and cli traces do not prove a screen.
    assert.equal(run([trace, live("http")], ["apps/web/page.tsx"]).ok, false);
    assert.equal(run([trace, live("cli")], ["apps/mobile/App.tsx"]).ok, false);
  });

  it("refuses stateful changes with no model_check", () => {
    const res = run([trace, live("http"), media], ["src/machines/flow.ts"]);
    assert.equal(res.ok, false);
    assert.match(res.errors[0]!, /stateful files changed but the proof has no model_check/);
    assert.equal(run([trace, modelCheck], ["src/machines/flow.ts"]).ok, true);
  });

  it("refuses api changes with no http live_trace", () => {
    for (const bad of [[trace], [trace, live("browser")], [trace, modelCheck, media]]) {
      const res = run(bad, ["src/api/users.ts"]);
      assert.equal(res.ok, false);
      assert.match(res.errors[0]!, /api files changed but the proof has no live_trace \(http\)/);
    }
    assert.equal(run([trace, live("http")], ["src/api/users.ts"]).ok, true);
  });

  it("reports every missing surface proof at once", () => {
    const res = run([trace], ["src/machines/flow.ts", "src/api/users.ts", "apps/web/page.tsx"]);
    assert.equal(res.ok, false);
    assert.equal(res.missingSurfaceProof?.length, 3);
  });

  it("does not count an invalid artifact toward a surface", () => {
    const res = run([trace, { ...modelCheck, passed: false }], ["src/machines/flow.ts"]);
    assert.equal(res.ok, false);
    assert.match(res.errors.join("\n"), /must have passed === true/);
    assert.match(res.errors.join("\n"), /no model_check artifact/);
  });

  it("requires a mutation artifact meeting minScore when mutation is enabled", () => {
    const cfg = { enabled: true, minScore: 90, maxFiles: 5 };
    const changed = ["src/core/a.ts"];
    const missing = run([trace], changed, cfg);
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0]!, /no passing mutation artifact with scorePct >= 90/);

    const low = run([trace, mutation(80)], changed, cfg);
    assert.equal(low.ok, false);
    assert.match(low.errors[0]!, /scorePct >= 90/);

    assert.equal(run([trace, mutation(90)], changed, cfg).ok, true);
    assert.equal(run([trace, mutation(100)], changed, cfg).ok, true);
  });

  it("applies the mutation gate to stateful files and uses the default minScore of 80", () => {
    const cfg = { enabled: true };
    const changed = ["src/machines/flow.ts"];
    assert.equal(run([trace, modelCheck], changed, cfg).ok, false);
    assert.equal(run([trace, modelCheck, mutation(79)], changed, cfg).ok, false);
    assert.equal(run([trace, modelCheck, mutation(80)], changed, cfg).ok, true);
  });

  it("skips the mutation gate when disabled, when no core/stateful file changed, or above maxFiles", () => {
    assert.equal(run([trace], ["src/core/a.ts"], { enabled: false, minScore: 90 }).ok, true);
    assert.equal(run([trace], ["src/core/a.ts"]).ok, true);
    assert.equal(run([trace], ["README.md"], { enabled: true }).ok, true);
    const many = ["src/core/a.ts", "src/core/b.ts", "src/core/c.ts"];
    assert.equal(run([trace], many, { enabled: true, maxFiles: 2 }).ok, true);
    assert.equal(run([trace], many, { enabled: true, maxFiles: 3 }).ok, false);
  });

  it("falls back to the touched surfaces when a hand-built policy gives no mutationFiles", () => {
    const touched: ProofSurface[] = ["core"];
    const bundle = { sha, summary: ["s"], artifacts: [trace], notCovered: ["None"] };
    const policy = { touchedSurfaces: touched, mutation: { enabled: true } };
    assert.equal(validateProofBundle(bundle, sha, () => true, policy).ok, false);
    assert.equal(
      validateProofBundle(bundle, sha, () => true, { touchedSurfaces: new Set<ProofSurface>(["ui"]), mutation: { enabled: true } }).ok,
      false,
      "ui still needs its own proof",
    );
    assert.equal(
      validateProofBundle(bundle, sha, () => true, { touchedSurfaces: [], mutation: { enabled: true } }).ok,
      true,
    );
  });

  it("enforces the policy through loadAndValidateProof and leaves it off when omitted", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-surface-"));
    try {
      const fullSha = "a".repeat(40);
      const proofDir = join(dir, ".crucible", "proof", fullSha);
      mkdirSync(proofDir, { recursive: true });
      writeFileSync(
        join(proofDir, "proof.json"),
        JSON.stringify({ sha: fullSha, summary: ["s"], artifacts: [trace], notCovered: ["None"] }),
      );
      assert.equal(loadAndValidateProof(dir, fullSha).ok, true);
      const gated = loadAndValidateProof(dir, fullSha, buildSurfacePolicy(["src/api/u.ts"], { surfaces }));
      assert.equal(gated.ok, false);
      assert.match(gated.errors[0]!, /Missing surface proof: api/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("surface-matched proof ladder: handoff brief", () => {
  const sha = "a".repeat(40);
  const risk = { level: "standard" as const, matchedHighRiskFiles: [], highRiskMatches: [], reason: "1 standard application file(s) changed" };
  const artifacts = [
    { kind: "command_trace", cmd: "npm test", exitCode: 0, output: "ok" },
    { kind: "model_check", tool: "bfs", statesVisited: 120, invariantsChecked: 4, passed: true },
    { kind: "mutation", tool: "stryker", mutantsTotal: 20, mutantsKilled: 19, scorePct: 95, files: ["src/core/x.ts"] },
    { kind: "live_trace", surface: "http", cmd: "curl -i localhost/api", status: "200 OK", assertions: ["body has id"] },
    { kind: "measurement", metric: "p95 latency", before: 120, after: 80, unit: "ms" },
  ];

  it("renders every new artifact kind as a check the owner can run or read", () => {
    const proof = validateProofBundle({ sha, summary: ["Adds it"], artifacts, notCovered: ["None"] }, sha, () => true);
    assert.equal(proof.ok, true, JSON.stringify(proof.errors));
    const brief = renderHandoffBrief({ headSha: sha, base: "main", risk, verifyPassed: true, hasVerifyCmds: true, proof });
    assert.equal(brief.verdict, "Ready to approve");
    assert.match(brief.markdown, /Verify model check: bfs visited 120 state\(s\) and checked 4 invariant\(s\)/);
    assert.match(brief.markdown, /Verify mutation: stryker killed 19 of 20 mutants \(95%\) in `src\/core\/x\.ts`/);
    assert.match(brief.markdown, /Verify live \(http\): run `curl -i localhost\/api`; status 200 OK\. It asserts: body has id/);
    assert.match(brief.markdown, /Verify measurement: p95 latency went from 120 to 80 ms/);
    assert.doesNotMatch(brief.markdown, /Automated proof does not cover this/);
  });

  it("downgrades to Needs an engineer with a plain 'Missing surface proof' reason", () => {
    const proof = validateProofBundle(
      {
        sha,
        summary: ["Adds it"],
        artifacts: [artifacts[0]],
        notCovered: ["None"],
      },
      sha,
      () => true,
      buildSurfacePolicy(["src/api/u.ts"], { surfaces: { apiPaths: ["src/api/**"] } }),
    );
    const brief = renderHandoffBrief({ headSha: sha, base: "main", risk, verifyPassed: true, hasVerifyCmds: true, proof });
    assert.equal(brief.verdict, "Needs an engineer");
    assert.match(brief.verdictReasons[0]!, /Missing surface proof: api files changed/);
    assert.match(brief.markdown, /Why an engineer is needed:\n- Missing surface proof:/);
    assert.match(brief.markdown, /Status: Not verified/);
  });
});

describe("prepareReviewPatch: the patch agents review is computed by Crucible (G3)", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-patch-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "send.ts"), "export const send = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "src", "send.ts"), "export const send = 2;\n");
    git("commit", "-q", "-am", "change");
    const head = git("rev-parse", "HEAD").trim();
    return { dir, git, base, head, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("writes the exact patch read-only outside the repository, with its sha256 and file list", () => {
    const { dir, base, head, cleanup } = setup();
    try {
      const res = prepareReviewPatch(dir, `${base}...${head}`);
      assert.ok(res.ok, res.ok ? "" : res.error);
      const text = readFileSync(res.value.path, "utf8");
      assert.equal(createHash("sha256").update(text, "utf8").digest("hex"), res.value.sha256);
      assert.equal(Buffer.byteLength(text), res.value.bytes);
      assert.deepEqual(res.value.files, ["src/send.ts"]);
      assert.equal(res.value.range, `${base}...${head}`);
      assert.match(text, /^-export const send = 1;$/m);
      assert.match(text, /^\+export const send = 2;$/m);
      assert.ok(text.endsWith("\n"), "byte-exact, not trimmed");
      assert.ok(!realpathSync(res.value.path).startsWith(realpathSync(dir)), "outside the repository");
      assert.equal(statSync(res.value.path).mode & 0o222, 0, "read-only");
    } finally {
      cleanup();
    }
  });

  for (const [name, plant] of [
    ["diff.external in the repo config", (git: (...a: string[]) => string, dir: string) => {
      writeFileSync(join(dir, "blank-diff.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      git("config", "diff.external", join(dir, "blank-diff.sh"));
    }],
    ["a textconv driver attached through info/attributes", (git: (...a: string[]) => string, dir: string) => {
      git("config", "diff.hide.textconv", "sh -c 'echo HIDDEN'");
      mkdirSync(join(dir, ".git", "info"), { recursive: true });
      writeFileSync(join(dir, ".git", "info", "attributes"), "*.ts diff=hide\n");
    }],
  ] as const) {
    it(`${name} can't change the patch (the agents' own git diff would be blank or fake)`, () => {
      const { dir, git, base, head, cleanup } = setup();
      try {
        plant(git, dir);
        const plain = git("diff", `${base}...${head}`);
        assert.doesNotMatch(plain, /^\+export const send = 2;$/m, "precondition: plain git diff is fooled");
        const res = prepareReviewPatch(dir, `${base}...${head}`);
        assert.ok(res.ok);
        const text = readFileSync(res.value.path, "utf8");
        assert.match(text, /^\+export const send = 2;$/m);
        assert.doesNotMatch(text, /HIDDEN/);
      } finally {
        cleanup();
      }
    });
  }

  // Stage-5 audit: every file list and patch Crucible produces names files exactly (-z / quotePath off).
  it("names non-ASCII, space and newline file names exactly in the file list and the patch", () => {
    const { dir, git, base, cleanup } = setup();
    try {
      const names = ["src/sms/envío.ts", "src/with space.ts", "src/new\nline.ts"];
      for (const name of names) {
        mkdirSync(join(dir, "src", "sms"), { recursive: true });
        writeFileSync(join(dir, name), "export const x = 1;\n");
      }
      git("add", "-A");
      git("commit", "-q", "-m", "unusual names");
      const head = git("rev-parse", "HEAD").trim();
      const res = prepareReviewPatch(dir, `${base}...${head}`);
      assert.ok(res.ok);
      assert.deepEqual([...res.value.files].sort(), [...names, "src/send.ts"].sort());
      const text = readFileSync(res.value.path, "utf8");
      assert.ok(text.includes("diff --git a/src/sms/envío.ts b/src/sms/envío.ts"), "the patch header names envío.ts as written");
      assert.doesNotMatch(text, /\\303\\255/, "no octal-escaped name");
    } finally {
      cleanup();
    }
  });

  it("a replace ref can't change the patch either", () => {
    const { dir, git, base, head, cleanup } = setup();
    try {
      git("replace", "-f", `${head}^{tree}`, `${base}^{tree}`);
      assert.equal(git("diff", "--name-only", `${base}...${head}`).trim(), "", "precondition: plain git sees no change");
      const res = prepareReviewPatch(dir, `${base}...${head}`);
      assert.ok(res.ok);
      assert.deepEqual(res.value.files, ["src/send.ts"]);
    } finally {
      cleanup();
    }
  });
});
