import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { effortDirective, resolveEffort, type AgentStage } from "../src/core/effort.js";
import type { RiskLevel } from "../src/core/slice.js";

describe("stage/risk effort routing", () => {
  const table: readonly [AgentStage, RiskLevel, string][] = [
    ["build", "low", "medium"],
    ["build", "standard", "medium"],
    ["build", "high", "high"],
    ["review-fix", "low", "medium"],
    ["review-fix", "high", "high"],
    ["review", "low", "medium"],
    ["review", "standard", "high"],
    ["review", "high", "high"],
    ["security-check", "low", "high"],
    ["security-check", "high", "high"],
  ];

  for (const [stage, risk, expected] of table) {
    it(`${stage} at ${risk} risk uses ${expected} effort`, () => {
      assert.equal(resolveEffort(stage, risk), expected);
    });
  }

  it("never gives a reviewer less effort than the builder it is judging", () => {
    const rank = { low: 0, medium: 1, high: 2 } as const;
    for (const risk of ["low", "standard", "high"] as const) {
      assert.ok(rank[resolveEffort("review", risk)] >= rank[resolveEffort("build", risk)], risk);
    }
  });

  it("renders a one-line directive", () => {
    assert.equal(effortDirective("high"), "Reasoning effort: high.");
  });
});
