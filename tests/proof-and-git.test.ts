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
