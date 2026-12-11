import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ARCHITECTURE, DEFAULT_PRINCIPLES, type ResolvedPrinciplesConfig } from "../src/core/adapter.js";
import { validateReviewSubmission } from "../src/core/review.js";
import {
  appendRetroRecord,
  formatRetroSummary,
  MAX_PRINCIPLE_DECISIONS,
  MAX_PRINCIPLE_DECISION_LENGTH,
  MAX_TOKEN_ERROR_LENGTH,
  readRetroRecords,
  resolveTelemetryMode,
  sanitizeForPublicTelemetry,
  summarizeRetro,
  type RetroRunRecord,
} from "../src/core/retro.js";
import {
  formatCompactCatalog,
  getBundledPrinciplesDir,
  isCoreDiff,
  isStatefulDiff,
  loadSkillCatalog,
  loadSkillCatalogWithSources,
  parseSkillMarkdown,
  PRINCIPLE_POLICY,
  selectPolicySkills,
  selectStepSkills,
  type SkillEntry,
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
      tokenSource: "t3-sqlite",
      tokensInput: 100000,
      tokensCached: 40000,
      tokensOutput: 5000,
      durationMs: 42000,
      escalationReason: "Failed on /Users/secret/client/src/auth/patient.ts with token sk-12345",
    };

    const pub = sanitizeForPublicTelemetry(dirty);
    const serialized = JSON.stringify(pub);

    assert.doesNotMatch(serialized, /secret|client|patient|sk-12345|internal-proprietary/);
    assert.equal(pub.schemaVersion, 2);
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
    assert.equal(infPub.tokenSource === "t3-sqlite" && infPub.tokensInput, 0);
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
          JSON.stringify({ status: "approved", reviewRounds: "x", tokenSource: "t3-sqlite", tokensInput: "9e999" }),
        ].join("\n"),
      );
      const records = readRetroRecords(file);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.reviewRounds, 0);
      assert.equal(records[0]!.tokenSource === "t3-sqlite" && records[0]!.tokensInput, 0);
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
      tokenSource: "t3-sqlite",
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

const BUNDLED_NAMES = [
  "bounded-fail-closed",
  "deterministic-effects",
  "explicit-state-machines",
  "fcis",
  "root-cause-on-retry",
  "schema-derivation",
] as const;

function loadBundled(): readonly SkillEntry[] {
  return loadSkillCatalogWithSources([{ dir: getBundledPrinciplesDir(), source: "bundled" }]);
}

const ALL_OFF: ResolvedPrinciplesConfig = {
  fcis: false,
  explicitStateMachines: false,
  boundedFailClosed: false,
  deterministicEffects: false,
  schemaDerivation: false,
  rootCauseOnRetry: false,
};
const ALL_ON: ResolvedPrinciplesConfig = {
  fcis: true,
  explicitStateMachines: true,
  boundedFailClosed: true,
  deterministicEffects: true,
  schemaDerivation: true,
  rootCauseOnRetry: true,
};

function names(skills: readonly SkillEntry[]): string[] {
  return skills.map((s) => s.name).sort();
}

describe("bundled principles pack", () => {
  it("ships six leaf principles that load as bundled and never appear in the compact catalog", () => {
    const catalog = loadBundled();
    assert.deepEqual(names(catalog), [...BUNDLED_NAMES]);
    for (const skill of catalog) {
      assert.equal(skill.disableModelInvocation, true, `${skill.name} must be a leaf`);
      assert.equal(skill.source, "bundled");
      assert.ok(skill.description.length > 0 && skill.body.length > 100, `${skill.name} has content`);
      assert.ok(skill.body.length < 2500, `${skill.name} stays concise`);
    }
    assert.equal(formatCompactCatalog(catalog), "");
    const mixed = [...catalog, parseSkillMarkdown("---\nname: free-choice\ndescription: Listed.\n---\nBody", "/s/SKILL.md")!];
    const compact = formatCompactCatalog(mixed);
    assert.match(compact, /free-choice/);
    assert.doesNotMatch(compact, /fcis|bounded-fail-closed|root-cause-on-retry/);
  });

  it("keeps each file's triggers: line in step with the policy table that actually selects it", () => {
    for (const policy of PRINCIPLE_POLICY) {
      const file = join(getBundledPrinciplesDir(), policy.skill, "SKILL.md");
      const frontmatter = readFileSync(file, "utf8").split(/\r?\n---/)[0]!;
      const line = frontmatter.match(/^triggers:\s*(.+)$/m)?.[1];
      assert.ok(line, `${policy.skill} documents its triggers`);
      assert.deepEqual(
        line.split(",").map((t) => t.trim()),
        [...policy.triggers],
        `${policy.skill} triggers match PRINCIPLE_POLICY`,
      );
    }
    assert.deepEqual(PRINCIPLE_POLICY.map((p) => p.skill).sort(), [...BUNDLED_NAMES]);
  });

  it("carries no third-party or private names", () => {
    for (const name of BUNDLED_NAMES) {
      const text = readFileSync(join(getBundledPrinciplesDir(), name, "SKILL.md"), "utf8");
      assert.doesNotMatch(text, /onehearthealth|hermes|smsmarketing|mobileapp|copyright|\(c\)/i);
    }
  });

  it("parses disable-model-invocation true, false and absent", () => {
    const parse = (fm: string) => parseSkillMarkdown(`---\nname: x\n${fm}\n---\nBody`, "/x/SKILL.md")!;
    assert.equal(parse("disable-model-invocation: true").disableModelInvocation, true);
    assert.equal(parse("disable-model-invocation: false").disableModelInvocation, false);
    assert.equal("disableModelInvocation" in parse("description: d"), false);
  });

  it("lets a repo skill override a bundled one and keeps loadSkillCatalog backward compatible", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-skills-"));
    try {
      const repoDir = join(dir, "repo");
      const globalDir = join(dir, "global");
      mkdirSync(join(repoDir, "fcis"), { recursive: true });
      mkdirSync(join(globalDir, "fcis"), { recursive: true });
      mkdirSync(join(globalDir, "schema-derivation"), { recursive: true });
      writeFileSync(join(repoDir, "fcis", "SKILL.md"), "---\nname: fcis\ndescription: Repo rule.\n---\nRepo-owned FCIS rule.");
      writeFileSync(join(globalDir, "fcis", "SKILL.md"), "---\nname: fcis\ndescription: Global rule.\n---\nGlobal FCIS rule.");
      writeFileSync(
        join(globalDir, "schema-derivation", "SKILL.md"),
        "---\nname: schema-derivation\ndescription: Global.\n---\nGlobal schema rule.",
      );

      const catalog = loadSkillCatalogWithSources([
        { dir: repoDir, source: "repo" },
        { dir: globalDir, source: "global" },
        { dir: getBundledPrinciplesDir(), source: "bundled" },
      ]);
      const byName = new Map(catalog.map((c) => [c.name, c]));
      assert.equal(byName.get("fcis")?.source, "repo");
      assert.equal(byName.get("fcis")?.body, "Repo-owned FCIS rule.");
      assert.equal(byName.get("schema-derivation")?.source, "global");
      assert.equal(byName.get("fcis")?.disableModelInvocation, undefined);
      assert.equal(byName.get("explicit-state-machines")?.source, "bundled");
      assert.equal(catalog.length, BUNDLED_NAMES.length);

      const plain = loadSkillCatalog([repoDir]);
      assert.equal(plain.length, 1);
      assert.equal("source" in plain[0]!, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stateful and core diff detection", () => {
  it("matches statefulPaths and corePaths globs", () => {
    const arch = { corePaths: ["src/core/**"], statefulPaths: ["**/machines/**", "src/flow/*.ts"] };
    assert.equal(isStatefulDiff(["README.md", "src/app/machines/job.ts"], arch), true);
    assert.equal(isStatefulDiff(["src/flow/a.ts"], arch), true);
    assert.equal(isStatefulDiff(["src/flow/deep/a.ts", "src/core/x.ts"], arch), false);
    assert.equal(isCoreDiff(["src/core/x.ts"], arch), true);
    assert.equal(isCoreDiff(["src/app/x.ts"], arch), false);
    assert.equal(isCoreDiff(["src/core/x.ts"], DEFAULT_ARCHITECTURE), false);
  });

  it("falls back to filename hints only when explicitStateMachines is on and no statefulPaths are set", () => {
    const none = DEFAULT_ARCHITECTURE;
    const on = { explicitStateMachines: true };
    assert.equal(isStatefulDiff(["src/core/graph.ts"], none), false);
    assert.equal(isStatefulDiff(["src/core/graph.ts"], none, { explicitStateMachines: false }), false);
    assert.equal(isStatefulDiff(["src/core/graph.ts"], none, on), true);
    assert.equal(isStatefulDiff(["pkg/job_state.py", "lib/OrderWorkflow.swift"], none, on), true);
    assert.equal(isStatefulDiff(["src/core/graph.test.ts", "tests/graph.ts", "docs/state.md"], none, on), false);
    // Explicit globs win: the heuristic never widens a configured list.
    assert.equal(isStatefulDiff(["src/core/graph.ts"], { corePaths: [], statefulPaths: ["lib/**"] }, on), false);
  });
});

describe("selectPolicySkills stage gating", () => {
  const catalog = [
    ...loadBundled(),
    parseSkillMarkdown("---\nname: principle-fix-root-causes\ndescription: d\n---\nTrace.", "/g/a/SKILL.md")!,
    parseSkillMarkdown("---\nname: formal-verification\ndescription: d\n---\nModel check.", "/g/b/SKILL.md")!,
    parseSkillMarkdown("---\nname: slice-pick\ndescription: d\n---\nPicked.", "/g/c/SKILL.md")!,
  ];
  const base = { sliceSkills: [], changedFiles: [], architecture: DEFAULT_ARCHITECTURE, catalog } as const;

  it("with defaults: bounded-fail-closed on build, root-cause-on-retry on fixRetry2, nothing for architecture", () => {
    assert.deepEqual(DEFAULT_PRINCIPLES.rootCauseOnRetry && DEFAULT_PRINCIPLES.boundedFailClosed, true);
    const build = selectPolicySkills({ ...base, trigger: "build", principles: DEFAULT_PRINCIPLES });
    assert.deepEqual(names(build.skills), ["bounded-fail-closed"]);
    const retry = selectPolicySkills({ ...base, trigger: "fixRetry2", principles: DEFAULT_PRINCIPLES });
    assert.deepEqual(names(retry.skills), ["principle-fix-root-causes", "root-cause-on-retry"]);
    const review = selectPolicySkills({ ...base, trigger: "review", principles: DEFAULT_PRINCIPLES });
    assert.deepEqual(names(review.skills), ["bounded-fail-closed"]);
  });

  it("with every toggle off: nothing is injected on any bundled stage", () => {
    for (const trigger of ["build", "statefulDiff", "review"] as const) {
      const res = selectPolicySkills({
        ...base,
        trigger,
        changedFiles: ["src/graph.ts"],
        principles: ALL_OFF,
        architecture: { corePaths: [], statefulPaths: ["src/**"] },
      });
      // Only the fixed, non-principle trigger skill can remain.
      assert.deepEqual(names(res.skills), trigger === "statefulDiff" ? ["formal-verification"] : []);
    }
    assert.deepEqual(names(selectPolicySkills({ ...base, trigger: "fixRetry2", principles: ALL_OFF }).skills), ["principle-fix-root-causes"]);
  });

  it("injects enabled toggles on the stages the policy table lists", () => {
    const arch = { corePaths: [], statefulPaths: ["src/machines/**"] };
    const input = { ...base, principles: ALL_ON, architecture: arch, changedFiles: ["src/machines/job.ts"] };
    assert.deepEqual(names(selectPolicySkills({ ...input, trigger: "build" }).skills), ["bounded-fail-closed", "fcis", "schema-derivation"]);
    assert.deepEqual(
      names(selectPolicySkills({ ...input, trigger: "statefulDiff" }).skills),
      ["bounded-fail-closed", "deterministic-effects", "explicit-state-machines", "formal-verification"],
    );
    assert.deepEqual(
      names(selectPolicySkills({ ...input, trigger: "review" }).skills),
      ["bounded-fail-closed", "deterministic-effects", "explicit-state-machines", "fcis", "schema-derivation"],
    );
    assert.deepEqual(names(selectPolicySkills({ ...input, trigger: "fixRetry2" }).skills), ["principle-fix-root-causes", "root-cause-on-retry"]);
  });

  it("selects nothing on statefulDiff when the diff is not stateful", () => {
    const res = selectPolicySkills({
      ...base,
      trigger: "statefulDiff",
      principles: ALL_ON,
      architecture: { corePaths: [], statefulPaths: ["src/machines/**"] },
      changedFiles: ["src/util.ts"],
    });
    assert.deepEqual(res, { skills: [], decisions: [] });
  });

  it("limits fcis to core diffs when corePaths are listed, and applies it everywhere when none are", () => {
    const onlyFcis = { ...ALL_OFF, fcis: true };
    const withCore = { corePaths: ["src/core/**"], statefulPaths: [] };
    const touched = selectPolicySkills({ ...base, trigger: "build", principles: onlyFcis, architecture: withCore, changedFiles: ["src/core/a.ts"] });
    const untouched = selectPolicySkills({ ...base, trigger: "build", principles: onlyFcis, architecture: withCore, changedFiles: ["src/shell/a.ts"] });
    const global = selectPolicySkills({ ...base, trigger: "build", principles: onlyFcis, changedFiles: ["src/shell/a.ts"] });
    assert.deepEqual(names(touched.skills), ["fcis"]);
    assert.deepEqual(untouched.skills, []);
    assert.deepEqual(names(global.skills), ["fcis"]);
  });

  it("is deterministic, reports why each skill was chosen, and honours slice skills and repo overrides", () => {
    const override = parseSkillMarkdown("---\nname: fcis\ndescription: d\n---\nRepo rule.", "/repo/fcis/SKILL.md")!;
    const withOverride = [{ ...override, source: "repo" as const }, ...catalog.filter((c) => c.name !== "fcis")];
    const input = { ...base, catalog: withOverride, trigger: "build" as const, sliceSkills: ["slice-pick"], principles: { ...ALL_OFF, fcis: true } };
    const first = selectPolicySkills(input);
    assert.deepEqual(first, selectPolicySkills(input));
    assert.equal(first.skills.find((s) => s.name === "fcis")?.body, "Repo rule.");
    assert.deepEqual(first.decisions, [
      { skill: "slice-pick", trigger: "build", source: "repo", reason: "requested by slice" },
      { skill: "fcis", trigger: "build", source: "repo", reason: "principles.fcis enabled" },
    ]);
    assert.equal(first.decisions[0]!.source, "repo");
  });

  it("skips a toggle whose skill is missing from the catalog instead of throwing", () => {
    const res = selectPolicySkills({ ...base, catalog: [], trigger: "build", principles: ALL_ON });
    assert.deepEqual(res, { skills: [], decisions: [] });
  });
});

describe("retro principle attribution", () => {
  const record: RetroRunRecord = {
    runId: "run-1",
    timestamp: "2026-12-07T00:00:00Z",
    status: "approved",
    risk: "standard",
    verifyAttempts: 1,
    reviewRounds: 1,
    crossModel: true,
    securityCheckRan: false,
    triggeredSkills: ["fcis", "bounded-fail-closed"],
    tokenSource: "t3-sqlite",
    tokensInput: 10,
    tokensCached: 5,
    tokensOutput: 2,
    durationMs: 1000,
    activePrinciples: ["bounded-fail-closed", "fcis"],
    principleDecisionCount: 2,
    principleDecisions: ["fcis: moved clock read to shell at /Users/x/secret-client/a.ts", "bounded-fail-closed: capped poll at 5"],
  };

  it("round-trips activePrinciples, principleDecisionCount and principleDecisions through retro.jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-retro-principles-"));
    try {
      const file = join(dir, "retro.jsonl");
      appendRetroRecord(file, record);
      const [read] = readRetroRecords(file);
      assert.deepEqual(read!.activePrinciples, ["bounded-fail-closed", "fcis"]);
      assert.equal(read!.principleDecisionCount, 2);
      assert.deepEqual(read!.principleDecisions, record.principleDecisions);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps old records without the new fields readable and caps oversized attribution on read", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-retro-principles-"));
    try {
      const file = join(dir, "retro.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({ status: "approved" }),
          JSON.stringify({
            status: "escalate",
            principleDecisionCount: "bad",
            activePrinciples: ["fcis", 7],
            principleDecisions: ["x".repeat(500), 5, "  ", ...Array.from({ length: 40 }, (_, i) => `d${i}`)],
          }),
        ].join("\n"),
      );
      const [old, big] = readRetroRecords(file);
      assert.equal("activePrinciples" in old!, false);
      assert.equal("principleDecisions" in old!, false);
      assert.deepEqual(big!.activePrinciples, ["fcis"]);
      assert.equal(big!.principleDecisionCount, 0);
      assert.equal(big!.principleDecisions!.length, MAX_PRINCIPLE_DECISIONS);
      assert.equal(big!.principleDecisions![0]!.length, MAX_PRINCIPLE_DECISION_LENGTH);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips every principle field, catchableByCounts, and free-text attribution from the public telemetry event", () => {
    const withCatchable: RetroRunRecord = {
      ...record,
      catchableByCounts: { lint: 3, type: 1 },
    };
    const pub = sanitizeForPublicTelemetry(withCatchable);
    const serialized = JSON.stringify(pub);
    assert.doesNotMatch(serialized, /secret-client|capped poll|principle|fcis|bounded|catchable/i);
    assert.deepEqual(Object.keys(pub).sort(), [
      "crossModel",
      "durationMs",
      "reviewRounds",
      "risk",
      "schemaVersion",
      "securityCheckRan",
      "status",
      "tokenSource",
      "tokensCached",
      "tokensInput",
      "tokensOutput",
      "triggeredSkillCount",
      "verifyAttempts",
    ]);
    assert.equal(pub.triggeredSkillCount, 2);
  });

  it("validates catchableBy on review findings, warns/drops unknown tags, round-trips through disk, and requires recurrence for guardCandidates", () => {
    const valid = validateReviewSubmission(
      {
        reviewedSha: "abc1234",
        verdict: "request_changes",
        falsificationChecks: ["check 1", "check 2"],
        findings: [
          {
            id: "f1",
            class: "correctness_bug",
            file: "src/a.ts",
            line: 10,
            summary: "missing null check",
            trigger: "pass undefined",
            catchableBy: "type",
          },
        ],
      },
      "abc1234",
    );
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.submission.findings[0]!.catchableBy, "type");
    }

    // Unknown catchableBy must never block/fail a review: warn and strip the tag instead.
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const unknownTag = validateReviewSubmission(
        {
          reviewedSha: "abc1234",
          verdict: "request_changes",
          falsificationChecks: ["check 1", "check 2"],
          findings: [
            {
              id: "f1",
              class: "correctness_bug",
              file: "src/a.ts",
              line: 10,
              summary: "missing null check",
              trigger: "pass undefined",
              catchableBy: "x".repeat(60),
            },
          ],
        },
        "abc1234",
      );
      assert.equal(unknownTag.ok, true);
      if (unknownTag.ok) {
        assert.equal("catchableBy" in unknownTag.submission.findings[0]!, false);
      }
      assert.ok(
        warnings.some((w) => w.includes(`"${"x".repeat(40)}…"`)),
        `expected warning to truncate long unknown catchableBy at 40 chars, got: ${JSON.stringify(warnings)}`,
      );

      // Control characters / newlines in unknown catchableBy must be JSON-escaped (no log injection).
      warnings.length = 0;
      const injected = validateReviewSubmission(
        {
          reviewedSha: "abc1234",
          verdict: "request_changes",
          falsificationChecks: ["check 1", "check 2"],
          findings: [
            {
              id: "f2",
              class: "correctness_bug",
              file: "src/a.ts",
              line: 10,
              summary: "missing null check",
              trigger: "pass undefined",
              catchableBy: "\u001b[31mred\nfake-log-line",
            },
          ],
        },
        "abc1234",
      );
      assert.equal(injected.ok, true);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0]!.includes("\n"), false);
      assert.equal(warnings[0]!.includes("\u001b"), false);
      assert.ok(warnings[0]!.includes("\\u001b[31mred\\nfake-log-line"));
    } finally {
      console.warn = origWarn;
    }

    // Disk round-trip via appendRetroRecord -> readRetroRecords -> summarizeRetro
    // plus recurrence gate (count >= 2 required for guardCandidates).
    const dir = mkdtempSync(join(tmpdir(), "crucible-catchable-retro-"));
    try {
      const retroFile = join(dir, "retro.jsonl");
      appendRetroRecord(retroFile, {
        ...record,
        catchableByCounts: { lint: 5, type: 2, runtime: 1, none: 1 },
      });
      appendRetroRecord(retroFile, {
        ...record,
        catchableByCounts: { lint: 3, test: 4, none: 1 },
      });
      const reloaded = readRetroRecords(retroFile);
      assert.equal(reloaded.length, 2);
      assert.deepEqual(reloaded[0]!.catchableByCounts, { lint: 5, type: 2, runtime: 1, none: 1 });

      const summary = summarizeRetro(reloaded);
      // runtime (count=1) is excluded by the recurrence threshold (count >= 2)
      assert.deepEqual(
        summary.guardCandidates.map((g) => [g.catchableBy, g.count]),
        [
          ["lint", 8],
          ["test", 4],
          ["type", 2],
        ],
      );
      assert.equal(summary.guardCandidates[0]!.sharePct, 47.1);
      assert.ok(summary.ruleCandidates.some((c) => /Top tool-catchable review category: "lint"/.test(c)));

      // Single-occurrence-only input emits no guardCandidates
      const oneOff = summarizeRetro([{ ...record, catchableByCounts: { lint: 1, type: 1 } }]);
      assert.deepEqual(oneOff.guardCandidates, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retro token provenance: unknown tokens are never shown as 0", () => {
  const base = {
    timestamp: "2026-12-07T00:00:00Z",
    status: "approved",
    risk: "standard",
    verifyAttempts: 1,
    reviewRounds: 1,
    crossModel: true,
    securityCheckRan: false,
    triggeredSkills: [],
    durationMs: 600000,
  } as const;
  const measured: RetroRunRecord = {
    ...base,
    runId: "measured",
    tokenSource: "t3-sqlite",
    tokensInput: 1000,
    tokensCached: 800,
    tokensOutput: 50,
  };
  const noThreads: RetroRunRecord = {
    ...base,
    runId: "no-threads",
    tokenSource: "none",
    tokenError: "No agent thread IDs were captured, so token usage could not be queried",
  };
  const queryFailed: RetroRunRecord = {
    ...base,
    runId: "query-failed",
    tokenSource: "error",
    tokenError: "SQLite DB not found: /Users/secret-client/statev2.sqlite",
  };

  it("writes no token counts for an unmeasured run, only the source and the reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-retro-tokens-"));
    try {
      const file = join(dir, "retro.jsonl");
      appendRetroRecord(file, noThreads);
      const raw = JSON.parse(readFileSync(file, "utf8").trim()) as Record<string, unknown>;
      assert.equal(raw.tokenSource, "none");
      assert.match(String(raw.tokenError), /No agent thread IDs/);
      for (const key of ["tokensInput", "tokensCached", "tokensOutput"]) {
        assert.equal(key in raw, false, `${key} must not be written for an unmeasured run`);
      }
      const [read] = readRetroRecords(file);
      assert.deepEqual(read, noThreads);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads rows written before tokenSource existed as unknown, never as a measured 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-retro-tokens-"));
    try {
      const file = join(dir, "retro.jsonl");
      // Verbatim shape of a 2026-12-07 row from ~/.crucible/retro.jsonl.
      const legacy = {
        runId: "dryrun-cli-version-1796655921003",
        timestamp: "2026-12-07T15:05:21.003Z",
        status: "approved",
        risk: "standard",
        verifyAttempts: 1,
        reviewRounds: 1,
        crossModel: true,
        securityCheckRan: false,
        triggeredSkills: [],
        tokensInput: 0,
        tokensCached: 0,
        tokensOutput: 0,
        durationMs: 48,
      };
      writeFileSync(
        file,
        [
          JSON.stringify(legacy),
          JSON.stringify({ ...legacy, runId: "bogus-source", tokenSource: "guess" }),
          JSON.stringify({ ...legacy, runId: "blank-reason", tokenSource: "error", tokenError: "  " }),
          JSON.stringify({ ...legacy, runId: "long-reason", tokenSource: "none", tokenError: "x".repeat(2000) }),
        ].join("\n"),
      );
      const [old, bogus, blank, long] = readRetroRecords(file);
      assert.equal(old!.tokenSource, "unknown");
      assert.equal("tokensInput" in old!, false);
      assert.equal(old!.durationMs, 48);
      assert.equal(old!.runId, legacy.runId);
      assert.equal(bogus!.tokenSource, "unknown");
      assert.deepEqual(
        blank!.tokenSource === "error" ? blank!.tokenError : null,
        "No reason was recorded",
      );
      assert.equal(long!.tokenSource === "none" ? long!.tokenError.length : 0, MAX_TOKEN_ERROR_LENGTH);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sums only measured runs and counts the rest by why they are unknown", () => {
    const legacyUnknown = { ...base, runId: "legacy", tokenSource: "unknown" } as const;
    const summary = summarizeRetro([measured, noThreads, queryFailed, legacyUnknown]);
    assert.deepEqual(summary.tokens, {
      measuredRuns: 1,
      unmeasuredRuns: { none: 1, error: 1, unknown: 1 },
      input: 1000,
      cached: 800,
      output: 50,
    });
    assert.equal(summary.cacheHitRatio, 0.8);

    const allUnknown = summarizeRetro([noThreads, legacyUnknown]);
    assert.equal(allUnknown.cacheHitRatio, null);
    assert.equal(allUnknown.tokens.measuredRuns, 0);
  });

  it("prints unknown tokens as unknown in the crucible retro summary", () => {
    const legacyUnknown = { ...base, runId: "legacy", tokenSource: "unknown" } as const;
    const allUnknown = formatRetroSummary(summarizeRetro([noThreads, legacyUnknown, legacyUnknown])).join("\n");
    assert.match(allUnknown, /cacheHit=unknown/);
    assert.match(allUnknown, /Tokens: unknown for all 3 runs \(no agent threads: 1, query failed: 0, not recorded: 2\)/);
    assert.doesNotMatch(allUnknown, /input=0|cacheHit=0%/);

    const mixed = formatRetroSummary(summarizeRetro([measured, queryFailed])).join("\n");
    assert.match(mixed, /cacheHit=80%/);
    assert.match(
      mixed,
      /Tokens: input=1000 cached=800 output=50 from 1 of 2 runs; unknown for 1 \(no agent threads: 0, query failed: 1, not recorded: 0\)/,
    );

    const allMeasured = formatRetroSummary(summarizeRetro([measured, measured])).join("\n");
    assert.match(allMeasured, /Tokens: input=2000 cached=1600 output=100 from 2 of 2 runs$/m);
  });

  it("sends the token source as an enum in public telemetry, never the reason or a stand-in 0", () => {
    const pubNone = sanitizeForPublicTelemetry(queryFailed);
    assert.equal(pubNone.tokenSource, "error");
    assert.doesNotMatch(JSON.stringify(pubNone), /secret-client|SQLite|tokenError|tokensInput/);

    const pubMeasured = sanitizeForPublicTelemetry(measured);
    assert.equal(pubMeasured.tokenSource, "t3-sqlite");
    assert.equal(pubMeasured.tokenSource === "t3-sqlite" && pubMeasured.tokensCached, 800);
  });
});
