import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateMergeGate, hasShaMarkerInTexts, type MergeGateInput } from "../src/core/merge.js";

function baseInput(overrides: Partial<MergeGateInput> = {}): MergeGateInput {
  return {
    prNumber: 42,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headSha: "abcdef1234567890",
    checks: [{ name: "verify", status: "COMPLETED", conclusion: "SUCCESS" }],
    hasApprovedReview: true,
    hasShaReviewMarker: false,
    ...overrides,
  };
}

describe("crucible merge (exact-HEAD-SHA free merge gate)", () => {
  it("passes when PR is open, clean, checks are green, and review evidence exists", () => {
    const res = evaluateMergeGate(baseInput());
    assert.equal(res.ok, true);
    assert.equal(res.passedChecks, 1);
    assert.equal(res.reviewEvidence, "github-approval");
    assert.deepEqual(res.reasons, []);
  });

  it("accepts a SHA-pinned proof/review marker when GitHub approval is absent", () => {
    const marker = hasShaMarkerInTexts("abcdef1234567890", [
      "Status: verified by tests, for commit abcdef123456.",
    ]);
    assert.equal(marker, true);
    const res = evaluateMergeGate(
      baseInput({ hasApprovedReview: false, hasShaReviewMarker: marker }),
    );
    assert.equal(res.ok, true);
    assert.equal(res.reviewEvidence, "sha-marker");
  });

  it("rejects stale SHA markers that do not match HEAD", () => {
    const marker = hasShaMarkerInTexts("abcdef1234567890", [
      "Status: verified by tests, for commit 999999999999.",
    ]);
    assert.equal(marker, false);
  });

  it("fails closed on draft PRs, conflicts, zero checks, pending/failing checks, and missing review", () => {
    assert.equal(evaluateMergeGate(baseInput({ isDraft: true })).ok, false);
    assert.equal(evaluateMergeGate(baseInput({ mergeable: "CONFLICTING" })).ok, false);
    assert.equal(evaluateMergeGate(baseInput({ state: "MERGED" })).ok, false);
    assert.equal(evaluateMergeGate(baseInput({ checks: [] })).ok, false);
    assert.equal(
      evaluateMergeGate(baseInput({ checks: [{ name: "ci", status: "IN_PROGRESS", conclusion: null }] })).ok,
      false,
    );
    assert.equal(
      evaluateMergeGate(baseInput({ checks: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }] })).ok,
      false,
    );
    assert.equal(
      evaluateMergeGate(baseInput({ hasApprovedReview: false, hasShaReviewMarker: false })).ok,
      false,
    );
  });
});
