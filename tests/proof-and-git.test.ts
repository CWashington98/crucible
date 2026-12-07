import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBaseLiveness } from "../src/core/git.js";
import { renderHandoffBrief, validateProofBundle } from "../src/core/proof.js";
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

  it("renders the plain PR layout: 3-line top block, sections in order, collapsible technical detail, reviews table", () => {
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
    });
    const lines = brief.markdown.split("\n");

    assert.match(lines[0]!, /^\*\*What you need to do:\*\* /);
    assert.equal(
      lines[1],
      "**What this change does:** Added clear empty-state message on the billing history table",
    );
    assert.match(lines[2]!, /^\*\*Merge risk:\*\* Standard\. /);

    const order = [
      "## How it works",
      "## Proof it works",
      "**Evidence**",
      "**Verify it yourself**",
      "<details>",
      "## Technical detail",
      "**What changed**",
      "**Deliberately excluded / known limits**",
      "</details>",
      "## Reviews",
    ].map((marker) => brief.markdown.indexOf(marker));
    assert.ok(order.every((i) => i >= 0), `missing section in order: ${order.join(",")}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);

    assert.match(brief.markdown, /- Run `pnpm test` on `abcdef123456`; it should exit 0\./);
    assert.match(brief.markdown, /- Run `pnpm test empty-state` on/);
    assert.match(brief.markdown, /- Mobile Safari viewport/);
    assert.match(brief.markdown, /\| codex \| approve \| no findings \\\| clean \|/);
    assert.doesNotMatch(brief.markdown, /### /);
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
