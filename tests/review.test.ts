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
            falsificationChecks: ["Checked zero-delay boundary"],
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
          falsificationChecks: ["Verified clamp >= 0 on delta"],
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

  it("enforces round cap in code and escalates instead of looping forever", async () => {
    let calls = 0;
    const driver: ReviewDriver = {
      async runReviewer(packet) {
        calls++;
        return {
          reviewedSha: packet.headSha,
          verdict: "request_changes",
          falsificationChecks: ["Checked edge case"],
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
    };

    const res = await runReviewLoop(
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
      driver,
    );

    assert.equal(res.status, "escalate");
    assert.equal(calls, 2);
  });

  it("rejects stale SHA approvals and style-nit findings, and runs security-check on high risk", async () => {
    const bad = validateReviewSubmission(
      {
        reviewedSha: "stale-sha",
        verdict: "approve",
        falsificationChecks: ["Checked"],
        findings: [
          {
            id: "N1",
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
      assert.ok(bad.errors.some((e) => /disallowed class/.test(e)));
    }

    let securityRan = false;
    const secResult = await runReviewLoop(
      {
        base: "main",
        initialHeadSha: "sha-auth",
        initialProof: makeProof("sha-auth"),
        brief,
        risk: classifyRisk(["src/auth/token.ts"]),
        builder: { provider: "antigravity", model: "gemini-4-neon" },
        availableReviewers: [{ provider: "claudeHub", model: "claude-opus-5-5" }],
      },
      {
        async runSecurityCheck() {
          securityRan = true;
          return { passed: false, issues: ["JWT signature verification bypassed"] };
        },
        async runReviewer() {
          throw new Error("Should escalate on security check before approval");
        },
        async applyFixes() {
          throw new Error("Should not apply fixes");
        },
      },
    );

    assert.equal(securityRan, true);
    assert.equal(secResult.status, "escalate");
    if (secResult.status === "escalate") {
      assert.match(secResult.reason, /Security check flagged/);
    }
  });
});
