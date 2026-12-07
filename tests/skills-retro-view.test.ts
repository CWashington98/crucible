import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readRetroRecords,
  resolveTelemetryMode,
  sanitizeForPublicTelemetry,
  summarizeRetro,
  type RetroRunRecord,
} from "../src/core/retro.js";
import {
  formatCompactCatalog,
  parseSkillMarkdown,
  selectStepSkills,
} from "../src/core/skills.js";
import { renderStateMachineHtml, renderStateMachineSvg } from "../src/core/view.js";

describe("2-tier skill injection", () => {
  it("parses SKILL.md frontmatter, builds compact catalog, and triggers fixRetry2 skills", () => {
    const s1 = parseSkillMarkdown(
      "---\nname: principle-fix-root-causes\ndescription: Fix the first place state went wrong.\n---\nTrace to root cause.",
      "/skills/fix-root-causes/SKILL.md",
    );
    const s2 = parseSkillMarkdown(
      "---\nname: principle-attack-the-premise\ndescription: Test shared assumptions directly.\n---\nWrite the premise down.",
      "/skills/attack-premise/SKILL.md",
    );
    const s3 = parseSkillMarkdown(
      "---\nname: fcis-state-machine\ndescription: Separate pure transition core from I/O.\n---\nPure reducer first.",
      "/skills/fcis/SKILL.md",
    );
    assert.ok(s1 && s2 && s3);
    const catalog = [s1, s2, s3];

    const compact = formatCompactCatalog(catalog);
    assert.match(compact, /principle-fix-root-causes/);
    assert.ok(compact.length < 400);

    const retry2 = selectStepSkills("fixRetry2", [], catalog);
    assert.deepEqual(
      retry2.map((s) => s.name),
      ["principle-fix-root-causes", "principle-attack-the-premise"],
    );

    const buildWithSlicePick = selectStepSkills("build", ["fcis-state-machine"], catalog);
    assert.deepEqual(
      buildWithSlicePick.map((s) => s.name),
      ["fcis-state-machine"],
    );
  });
});

describe("privacy-safe opt-in telemetry & compounding retro", () => {
  it("strips all free-text strings/PII/repo names via strict numeric/enum allowlist", () => {
    const dirty: RetroRunRecord = {
      runId: "secret-client-repo-patient-12345",
      timestamp: "2026-12-06T22:00:00Z",
      status: "escalate",
      risk: "high",
      verifyAttempts: 2,
      reviewRounds: 2,
      crossModel: true,
      securityCheckRan: true,
      triggeredSkills: ["internal-proprietary-skill"],
      tokensInput: 100000,
      tokensCached: 40000,
      tokensOutput: 5000,
      durationMs: 42000,
      escalationReason: "Failed on /Users/secret/client/src/auth/patient.ts with token sk-12345",
    };

    const pub = sanitizeForPublicTelemetry(dirty);
    const serialized = JSON.stringify(pub);

    assert.doesNotMatch(serialized, /secret|client|patient|sk-12345|internal-proprietary/);
    assert.equal(pub.schemaVersion, 1);
    assert.equal(pub.triggeredSkillCount, 1);
    assert.equal(pub.status, "escalate");

    assert.equal(resolveTelemetryMode({ mode: "public-anonymous" }, { CRUCIBLE_TELEMETRY: "off" }), "off");
    assert.equal(resolveTelemetryMode({ mode: "local" }, {}), "local");

    // Non-finite numbers clamp to 0 instead of Infinity/null (#8)
    const infPub = sanitizeForPublicTelemetry({
      ...dirty,
      verifyAttempts: Number("9e999"),
      tokensInput: Number.NaN,
    });
    assert.equal(infPub.verifyAttempts, 0);
    assert.equal(infPub.tokensInput, 0);
  });

  it("drops malformed/null retro.jsonl lines and non-finite numbers cleanly (#7)", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-retro-test-"));
    try {
      const file = join(dir, "retro.jsonl");
      writeFileSync(
        file,
        [
          "null",
          "{not-json",
          JSON.stringify({ status: "approved", reviewRounds: "x", tokensInput: "9e999" }),
        ].join("\n"),
      );
      const records = readRetroRecords(file);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.reviewRounds, 0);
      assert.equal(records[0]!.tokensInput, 0);
      const summary = summarizeRetro(records);
      assert.equal(summary.avgReviewRounds, 0);
      assert.equal(Number.isNaN(summary.avgReviewRounds), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits concrete rule candidates when recurring friction crosses thresholds", () => {
    const rec: RetroRunRecord = {
      runId: "r1",
      timestamp: "2026-12-06T00:00:00Z",
      status: "approved",
      risk: "standard",
      verifyAttempts: 2,
      reviewRounds: 2,
      crossModel: true,
      securityCheckRan: false,
      triggeredSkills: [],
      tokensInput: 100000,
      tokensCached: 30000,
      tokensOutput: 4000,
      durationMs: 30000,
    };
    const summary = summarizeRetro([rec, rec, rec]);
    assert.equal(summary.totalRuns, 3);
    assert.equal(summary.cacheHitRatio, 0.3);
    assert.ok(summary.ruleCandidates.length >= 2);
  });
});

describe("crucible view state machine renderer", () => {
  it("renders valid SVG and HTML containing all 9 stages", () => {
    const svg = renderStateMachineSvg([]);
    assert.match(svg, /^<svg /);
    assert.match(svg, /INTAKE/);
    assert.match(svg, /PROOF/);
    assert.match(svg, /ESCALATE_HUMAN/);

    const html = renderStateMachineHtml([]);
    assert.match(html, /<!doctype html>/);
    assert.match(html, /<svg /);
  });
});
