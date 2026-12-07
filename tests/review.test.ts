import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runReviewLoop,
  selectReviewer,
  validateReviewSubmission,
  type ReviewDriver,
  type ReviewPacket,
} from "../src/core/review.js";
import type { ProofBundle } from "../src/core/proof.js";
import { classifyRisk, type SliceBrief } from "../src/core/slice.js";

const brief: SliceBrief = {
  slug: "fix-retry-jitter",
  outcome: "Bounded exponential backoff adds jitter so retries do not thunder-herd",
};

function makeProof(sha: string): ProofBundle {
  return {
    sha,
    summary: ["Added bounded jitter to retry backoff"],
    artifacts: [{ kind: "command_trace", cmd: "pnpm test", exitCode: 0, output: "ok" }],
    notCovered: ["Multi-region load test"],
  };
}

describe("crucible review engine (delta loop, round cap, SHA pin, security pass)", () => {
  it("prefers cross-model reviewer and falls back cleanly to single-provider adversarial mode", () => {
    const cross = selectReviewer(
      { provider: "antigravity", model: "gemini-4-neon" },
      [
        { provider: "antigravity", model: "gemini-4-neon" },
        { provider: "codexHub", model: "gpt-6.2-sol" },
      ],
    );
    assert.equal(cross.crossModel, true);
    assert.equal(cross.mode, "cross-model");
    assert.equal(cross.reviewer.provider, "codexHub");

    const single = selectReviewer(
      { provider: "claude", model: "claude-opus-5-5" },
      [{ provider: "claude", model: "claude-opus-5-5" }],
    );
    assert.equal(single.crossModel, false);
    assert.equal(single.mode, "single-provider-adversarial");

    // Unknown builder provider must never claim crossModel: true (B1)
    const unknownBuilder = selectReviewer(
      { provider: "unknown", model: "unknown" },
      [{ provider: "claude", model: "claude-opus-5-5" }],
    );
    assert.equal(unknownBuilder.crossModel, false);
    assert.equal(unknownBuilder.mode, "single-provider-adversarial");
  });

  it("runs round 1 full diff, fixes, runs round 2 delta-only, and pins marker to final HEAD", async () => {
    const packetsSeen: ReviewPacket[] = [];
    let securityCalls = 0;

    const driver: ReviewDriver = {
      async runSecurityCheck() {
        securityCalls++;
        return { passed: true, issues: [] };
      },
      async runReviewer(packet) {
        packetsSeen.push(packet);
        if (packet.round === 1) {
          return {
            reviewedSha: packet.headSha,
            verdict: "request_changes",
            falsificationChecks: ["Checked zero-delay boundary", "Checked max-delay cap"],
            findings: [
              {
                id: "F1",
                class: "correctness_bug",
                file: "src/retry.ts",
                line: 14,
                summary: "Negative jitter can return delay < 0",
                trigger: "Math.random() === 0 with baseDelay === 1",
              },
            ],
          };
        }
        return {
          reviewedSha: packet.headSha,
          verdict: "approve",
          falsificationChecks: ["Verified clamp >= 0 on delta", "Verified callers unchanged"],
          findings: [],
        };
      },
      async applyFixes() {
        return { newHeadSha: "sha-2", newProof: makeProof("sha-2") };
      },
    };

    const result = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-1",
        initialProof: makeProof("sha-1"),
        brief,
        risk: classifyRisk(["src/retry.ts"]),
        builder: { provider: "antigravity", model: "gemini-4-neon" },
        availableReviewers: [{ provider: "codexHub", model: "gpt-6.2-sol" }],
      },
      driver,
    );

    assert.equal(result.status, "approved");
    if (result.status === "approved") {
      assert.equal(result.record.headSha, "sha-2");
      assert.equal(result.record.roundsUsed, 2);
      assert.equal(result.record.crossModel, true);
      assert.equal(result.record.securityCheckRan, false);
      assert.match(result.record.marker, /sha=sha-2/);
    }
    assert.equal(securityCalls, 0, "Standard risk should not trigger security check");
    assert.equal(packetsSeen[0]!.isDelta, false);
    assert.equal(packetsSeen[0]!.diffRange, "main...sha-1");
    assert.equal(packetsSeen[1]!.isDelta, true);
    assert.equal(packetsSeen[1]!.diffRange, "sha-1..sha-2");
  });

  it("escalates if fixer produces a no-op commit (F1) and enforces round cap with ledger count (F5)", async () => {
    const noop = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-1",
        initialProof: makeProof("sha-1"),
        brief,
        risk: classifyRisk(["src/retry.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runReviewer(packet) {
          return {
            reviewedSha: packet.headSha,
            verdict: "request_changes",
            falsificationChecks: ["Check 1", "Check 2"],
            findings: [
              {
                id: "F1",
                class: "correctness_bug",
                file: "src/retry.ts",
                line: 5,
                summary: "Bug",
                trigger: "input=0",
              },
            ],
          };
        },
        async applyFixes() {
          return { newHeadSha: "sha-1", newProof: makeProof("sha-1") };
        },
      },
    );
    assert.equal(noop.status, "escalate");
    if (noop.status === "escalate") assert.match(noop.reason, /no new commit/);

    let calls = 0;
    const capRes = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-1",
        initialProof: makeProof("sha-1"),
        brief,
        risk: classifyRisk(["src/retry.ts"]),
        builder: { provider: "claude", model: "claude-opus-5-5" },
        availableReviewers: [{ provider: "claude", model: "claude-opus-5-5" }],
        maxRounds: 2,
      },
      {
        async runReviewer(packet) {
          calls++;
          return {
            reviewedSha: packet.headSha,
            verdict: "request_changes",
            falsificationChecks: ["Check 1", "Check 2"],
            findings: [
              {
                id: `F${calls}`,
                class: "proof_gap",
                file: "src/retry.ts",
                line: 5,
                summary: "Still missing proof",
                trigger: "Run test without network",
              },
            ],
          };
        },
        async applyFixes() {
          return { newHeadSha: `sha-${calls + 1}`, newProof: makeProof(`sha-${calls + 1}`) };
        },
      },
    );

    assert.equal(capRes.status, "escalate");
    assert.equal(calls, 2);
    if (capRes.status === "escalate") assert.match(capRes.reason, /2 open finding/);
  });

  it("re-runs security check on every high-risk head (F2) and escalates if missing (F3)", async () => {
    const missingSec = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-auth",
        initialProof: makeProof("sha-auth"),
        brief,
        risk: classifyRisk(["src/auth/token.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runReviewer() {
          throw new Error("Should escalate before reviewer when security check is missing");
        },
        async applyFixes() {
          throw new Error("Should not run");
        },
      },
    );
    assert.equal(missingSec.status, "escalate");
    if (missingSec.status === "escalate") assert.match(missingSec.reason, /not configured/);

    const checkedShas: string[] = [];
    const rechecked = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-1",
        initialProof: makeProof("sha-1"),
        brief,
        risk: classifyRisk(["src/auth/token.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runSecurityCheck(packet) {
          checkedShas.push(packet.headSha);
          return { passed: true, issues: [] };
        },
        async runReviewer(packet) {
          if (packet.round === 1) {
            return {
              reviewedSha: packet.headSha,
              verdict: "request_changes",
              falsificationChecks: ["Check 1", "Check 2"],
              findings: [
                {
                  id: "F1",
                  class: "correctness_bug",
                  file: "src/auth/token.ts",
                  line: 9,
                  summary: "Expiry check off-by-one",
                  trigger: "now === exp",
                },
              ],
            };
          }
          return {
            reviewedSha: packet.headSha,
            verdict: "approve",
            falsificationChecks: ["Check 1", "Check 2"],
            findings: [],
          };
        },
        async applyFixes() {
          return { newHeadSha: "sha-2", newProof: makeProof("sha-2") };
        },
      },
    );

    assert.equal(rechecked.status, "approved");
    assert.deepEqual(checkedShas, ["sha-1", "sha-2"]);

    // Failed security check escalates immediately (B3)
    const failedSec = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-auth",
        initialProof: makeProof("sha-auth"),
        brief,
        risk: classifyRisk(["src/auth/token.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runSecurityCheck() {
          return { passed: false, issues: ["JWT signature check bypassed"] };
        },
        async runReviewer() {
          throw new Error("Should not reach reviewer after failed security check");
        },
        async applyFixes() {
          throw new Error("Should not apply fixes");
        },
      },
    );
    assert.equal(failedSec.status, "escalate");
    if (failedSec.status === "escalate") {
      assert.match(failedSec.reason, /Security check flagged/);
    }

    // Standard -> high-risk fix commit triggers security check on round 2 (R2-1)
    let escalatedSecRan = false;
    const escalatedRisk = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-std",
        initialProof: makeProof("sha-std"),
        brief,
        risk: classifyRisk(["src/ui.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runSecurityCheck() {
          escalatedSecRan = true;
          return { passed: true, issues: [] };
        },
        async runReviewer(packet) {
          if (packet.round === 1) {
            return {
              reviewedSha: packet.headSha,
              verdict: "request_changes",
              falsificationChecks: ["Check 1", "Check 2"],
              findings: [
                {
                  id: "F1",
                  class: "correctness_bug",
                  file: "src/ui.ts",
                  line: 4,
                  summary: "Needs auth guard",
                  trigger: "unauthenticated click",
                },
              ],
            };
          }
          return {
            reviewedSha: packet.headSha,
            verdict: "approve",
            falsificationChecks: ["Check 1", "Check 2"],
            findings: [],
          };
        },
        async applyFixes() {
          return {
            newHeadSha: "sha-auth-fix",
            newProof: makeProof("sha-auth-fix"),
            newRisk: classifyRisk(["src/ui.ts", "src/auth/guard.ts"]),
          };
        },
      },
    );
    assert.equal(escalatedRisk.status, "approved");
    assert.equal(escalatedSecRan, true);

    // Risk is monotonic: a fixer returning lower risk cannot skip high-risk security recheck
    const downgradeChecked: string[] = [];
    const noDowngrade = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-hi-1",
        initialProof: makeProof("sha-hi-1"),
        brief,
        risk: classifyRisk(["src/auth/token.ts"]),
        builder: { provider: "a", model: "m1" },
        availableReviewers: [{ provider: "b", model: "m2" }],
      },
      {
        async runSecurityCheck(packet) {
          downgradeChecked.push(packet.headSha);
          return { passed: true, issues: [] };
        },
        async runReviewer(packet) {
          if (packet.round === 1) {
            return {
              reviewedSha: packet.headSha,
              verdict: "request_changes",
              falsificationChecks: ["Check 1", "Check 2"],
              findings: [
                {
                  id: "F1",
                  class: "correctness_bug",
                  file: "src/auth/token.ts",
                  line: 4,
                  summary: "Fix needed",
                  trigger: "expired token",
                },
              ],
            };
          }
          return {
            reviewedSha: packet.headSha,
            verdict: "approve",
            falsificationChecks: ["Check 1", "Check 2"],
            findings: [],
          };
        },
        async applyFixes() {
          return {
            newHeadSha: "sha-hi-2",
            newProof: makeProof("sha-hi-2"),
            newRisk: classifyRisk(["src/ui.ts"]),
          };
        },
      },
    );
    assert.equal(noDowngrade.status, "approved");
    assert.deepEqual(downgradeChecked, ["sha-hi-1", "sha-hi-2"]);
    if (noDowngrade.status === "approved") {
      assert.equal(noDowngrade.record.securityCheckRan, true);
    }
  });

  it("rejects stale SHA, style nits, empty request_changes (F4), <2 falsification checks (F7), and missing id (F8)", () => {
    const bad = validateReviewSubmission(
      {
        reviewedSha: "stale-sha",
        verdict: "approve",
        falsificationChecks: ["Only one check"],
        findings: [
          {
            class: "style_nit",
            file: "a.ts",
            line: 1,
            summary: "Rename var",
            trigger: "style",
          },
        ],
      },
      "head-sha",
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.ok(bad.errors.some((e) => /Stale review SHA/.test(e)));
      assert.ok(bad.errors.some((e) => /at least two/.test(e)));
      assert.ok(bad.errors.some((e) => /non-empty id/.test(e)));
      assert.ok(bad.errors.some((e) => /disallowed class/.test(e)));
    }

    const emptyReq = validateReviewSubmission(
      {
        reviewedSha: "head-sha",
        verdict: "request_changes",
        falsificationChecks: ["Check 1", "Check 2"],
        findings: [],
      },
      "head-sha",
    );
    assert.equal(emptyReq.ok, false);
    if (!emptyReq.ok) {
      assert.ok(emptyReq.errors.some((e) => /at least one blocking finding/.test(e)));
    }
  });

  it("accepts approve with findings: [] and non-empty nits, but still rejects approve with blocking findings", () => {
    const withNits = validateReviewSubmission(
      {
        reviewedSha: "head-sha",
        verdict: "approve",
        falsificationChecks: ["Check 1", "Check 2"],
        findings: [],
        nits: ["Prefer a named constant here", "Typo in comment"],
      },
      "head-sha",
    );
    assert.equal(withNits.ok, true);
    if (withNits.ok) {
      assert.deepEqual(withNits.submission.nits, ["Prefer a named constant here", "Typo in comment"]);
    }

    const approveWithFinding = validateReviewSubmission(
      {
        reviewedSha: "head-sha",
        verdict: "approve",
        falsificationChecks: ["Check 1", "Check 2"],
        findings: [
          { id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "bug", trigger: "x" },
        ],
        nits: ["minor"],
      },
      "head-sha",
    );
    assert.equal(approveWithFinding.ok, false);
    if (!approveWithFinding.ok) {
      assert.ok(approveWithFinding.errors.some((e) => /Cannot approve/.test(e)));
    }

    const badNits = validateReviewSubmission(
      {
        reviewedSha: "head-sha",
        verdict: "approve",
        falsificationChecks: ["Check 1", "Check 2"],
        findings: [],
        nits: [42, ""],
      },
      "head-sha",
    );
    assert.equal(badNits.ok, false);
    if (!badNits.ok) {
      assert.ok(badNits.errors.some((e) => /nits/.test(e)));
    }
  });
});
