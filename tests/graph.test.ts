import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkInvariants,
  createInitialState,
  transition,
  TRANSITION_TABLE,
  type RunEvent,
  type RunState,
} from "../src/core/graph.js";

describe("graph state machine (formal model check + transition rules)", () => {
  it("preserves all safety invariants across every reachable state (BFS model check)", () => {
    const start = createInitialState({ maxVerifyFailures: 2, maxReviewRounds: 2 });
    const events: readonly RunEvent[] = [
      { type: "SLICE_ACCEPTED" },
      { type: "PREFLIGHT_OK", baseLive: true },
      { type: "PREFLIGHT_OK", baseLive: false },
      { type: "PREFLIGHT_FAILED", reason: "dead base" },
      { type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: false },
      { type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: true },
      { type: "VERIFY_PASSED" },
      { type: "VERIFY_FAILED", reason: "unit test failed" },
      { type: "PROOF_PASSED", proofSha: "sha-1" },
      { type: "PROOF_PASSED", proofSha: "sha-2" },
      { type: "PROOF_PASSED", proofSha: "sha-stale" },
      { type: "PROOF_FAILED", reason: "missing screenshot" },
      { type: "REVIEW_APPROVED", reviewedSha: "sha-1" },
      { type: "REVIEW_APPROVED", reviewedSha: "sha-2" },
      { type: "REVIEW_APPROVED", reviewedSha: "sha-stale" },
      { type: "REVIEW_FINDINGS", blockingCount: 1 },
      { type: "INTEGRATED" },
      { type: "RETRO_RECORDED" },
      { type: "CIRCUIT_BREAKER", reason: "revert detected" },
    ];

    const visited = new Set<string>();
    const queue: RunState[] = [start];
    visited.add(JSON.stringify(start));

    let explored = 0;
    let reachedIntegrate = false;

    while (queue.length > 0) {
      const current = queue.shift()!;
      explored++;
      assert.deepEqual(
        checkInvariants(current),
        [],
        `Invariant violation in state ${JSON.stringify(current)}`,
      );
      if (current.stage === "INTEGRATE") reachedIntegrate = true;

      for (const ev of events) {
        const res = transition(current, ev);
        if (!res.ok) continue;
        const key = JSON.stringify(res.next);
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(res.next);
        }
      }
    }

    assert.ok(explored > 30, `Expected broad state-space exploration, got ${explored}`);
    assert.ok(reachedIntegrate, "Happy path must be able to reach INTEGRATE");
    assert.ok(TRANSITION_TABLE.length >= 14);
  });

  it("injects root-cause skills on verify fail #2 and escalates on fail #3", () => {
    let s = createInitialState({ maxVerifyFailures: 2, maxReviewRounds: 2 });
    const step = (ev: RunEvent) => {
      const res = transition(s, ev);
      assert.ok(res.ok, res.ok ? "" : res.reason);
      s = res.next;
      return res.effects;
    };

    step({ type: "SLICE_ACCEPTED" });
    step({ type: "PREFLIGHT_OK", baseLive: true });
    step({ type: "BUILD_COMPLETED", headSha: "aaa", highRiskTouched: false });

    const fail1Effects = step({ type: "VERIFY_FAILED", reason: "lint" });
    assert.equal(s.stage, "BUILD");
    assert.deepEqual(fail1Effects, [{ type: "RESUME_BUILDER" }]);

    step({ type: "BUILD_COMPLETED", headSha: "bbb", highRiskTouched: false });
    const fail2Effects = step({ type: "VERIFY_FAILED", reason: "still failing" });
    assert.equal(s.stage, "BUILD");
    assert.deepEqual(fail2Effects, [
      { type: "RESUME_BUILDER" },
      { type: "INJECT_ROOT_CAUSE_SKILLS" },
    ]);

    step({ type: "BUILD_COMPLETED", headSha: "ccc", highRiskTouched: false });
    const fail3Effects = step({ type: "VERIFY_FAILED", reason: "third failure" });
    assert.equal(s.stage, "ESCALATE_HUMAN");
    assert.equal(fail3Effects[0]?.type, "NOTIFY_HUMAN");
  });

  it("triggers RUN_SECURITY_CHECK on high-risk diffs and enforces review cap", () => {
    let s = createInitialState({ maxReviewRounds: 2 });
    const step = (ev: RunEvent) => {
      const res = transition(s, ev);
      assert.ok(res.ok);
      s = res.next;
      return res.effects;
    };

    step({ type: "SLICE_ACCEPTED" });
    step({ type: "PREFLIGHT_OK", baseLive: true });
    step({ type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: true });
    step({ type: "VERIFY_PASSED" });

    const proofEffects = step({ type: "PROOF_PASSED", proofSha: "sha-1" });
    assert.equal(s.stage, "REVIEW");
    assert.deepEqual(proofEffects, [{ type: "RUN_SECURITY_CHECK" }]);

    // Round 1 findings loop back to BUILD and invalidate prior evidence
    step({ type: "REVIEW_FINDINGS", blockingCount: 2 });
    assert.equal(s.stage, "BUILD");
    assert.equal(s.verifyPassed, false);
    assert.equal(s.proofPassed, false);

    // Round 2 findings hit cap (2) and escalate
    step({ type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: true });
    step({ type: "VERIFY_PASSED" });
    step({ type: "PROOF_PASSED", proofSha: "sha-2" });
    step({ type: "REVIEW_FINDINGS", blockingCount: 1 });
    assert.equal(s.stage, "ESCALATE_HUMAN");
  });

  it("injects root-cause skills on PROOF_FAILED when total failures reach 2", () => {
    let s = createInitialState({ maxVerifyFailures: 2, maxReviewRounds: 2 });
    const step = (ev: RunEvent) => {
      const res = transition(s, ev);
      assert.ok(res.ok);
      s = res.next;
      return res.effects;
    };

    step({ type: "SLICE_ACCEPTED" });
    step({ type: "PREFLIGHT_OK", baseLive: true });
    step({ type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: false });
    step({ type: "VERIFY_FAILED", reason: "test failed" });

    step({ type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: false });
    step({ type: "VERIFY_PASSED" });
    const proofFailEffects = step({ type: "PROOF_FAILED", reason: "missing artifact" });
    assert.equal(s.stage, "BUILD");
    assert.deepEqual(proofFailEffects, [
      { type: "RESUME_BUILDER" },
      { type: "INJECT_ROOT_CAUSE_SKILLS" },
    ]);
  });
});
