import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildInitConsentNotice, formatRatchetTrend, runDoctor } from "../src/core/doctor.js";
import { createRatchetBaseline, extractDoctorRatchetMetrics } from "../src/core/ratchet.js";
import {
  recordRetroWithConsent,
  resolveCustomTargetPath,
  type RetroRunRecord,
} from "../src/core/retro.js";
import { classifyRisk, ratchetRisk } from "../src/core/slice.js";

describe("crucible doctor (L0-L2 deterministic readiness & advisory skill check)", () => {
  it("scores crucible itself as at least L1 from both root and a subfolder (#4)", () => {
    const rootReport = runDoctor(process.cwd());
    assert.ok(rootReport.level === "L1" || rootReport.level === "L2");
    assert.equal(rootReport.checks.find((c) => c.id === "git-repo")?.passed, true);
    assert.equal(rootReport.checks.find((c) => c.id === "verify-cmds")?.passed, true);
    assert.equal(rootReport.checks.find((c) => c.id === "formal-state-checks")?.passed, true);

    const subReport = runDoctor(join(process.cwd(), "src"));
    assert.equal(subReport.level, rootReport.level);
    assert.equal(subReport.checks.find((c) => c.id === "git-repo")?.passed, true);
    assert.equal(rootReport.blindSpots.length, 0);
  });

  it("detects silent guardrail blind spots and codebase metrics deterministically", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-doc-blindspots-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "tests"), { recursive: true });
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      mkdirSync(join(dir, ".claude", "hooks"), { recursive: true });

      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          scripts: { lint: "eslint . --max-warnings 999", test: "vitest", "dead-code": "knip" },
          devDependencies: { knip: "^5.0.0" },
        }),
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true, noImplicitAny: false }, include: ["src/**/*.ts"] }),
      );
      writeFileSync(
        join(dir, ".eslintignore"),
        ["packages/a/", "packages/b/", "packages/c/", "packages/d/", "packages/e/"].join("\n"),
      );
      writeFileSync(
        join(dir, "eslint.config.mjs"),
        'export default [{ rules: { "@typescript-eslint/no-explicit-any": "off" } }];\n',
      );
      writeFileSync(
        join(dir, ".github", "workflows", "ci.yml"),
        "name: CI\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
      );
      writeFileSync(join(dir, ".claude", "hooks", "guard.sh"), "#!/bin/sh\necho hi\n");
      writeFileSync(
        join(dir, "src", "god.ts"),
        "export const x: any = Date.now();\n" + "export const a = 1;\n".repeat(1005),
      );
      writeFileSync(join(dir, "tests", "a.test.ts"), "export {};\n");

      const report = runDoctor(dir);
      const ids = new Set(report.blindSpots.map((b) => b.id));
      assert.ok(ids.has("tsconfig-excludes-tests"));
      assert.ok(ids.has("tsconfig-no-implicit-any-disabled"));
      assert.ok(ids.has("eslintignore-broad-source"));
      assert.ok(ids.has("eslint-any-disabled"));
      assert.ok(ids.has("lint-max-warnings-relaxed"));
      assert.ok(ids.has("knip-unwired-in-ci"));
      assert.ok(ids.has("tool-only-hooks"));
      assert.ok(ids.has("ci-runs-on-draft-prs"));
      assert.ok(ids.has("ci-missing-cancel-in-progress"));
      // High blind spots must cap readiness at L1 max even if other tools exist:
      assert.ok(report.level === "L0" || report.level === "L1");

      assert.equal(report.metrics.escapeHatches, 1);
      assert.equal(report.metrics.escapeDensityPerFile, 0.5);
      assert.equal(report.metrics.directClockReads, 1);
      assert.equal(report.metrics.clockDensityPerFile, 0.5);
      assert.equal(report.metrics.ignoredSourcePaths, 5);
      assert.equal(report.metrics.filesOver1000Loc.length, 1);
      assert.match(report.metrics.filesOver1000Loc[0]!, /src\/god\.ts/);
      assert.ok(report.gaps.some((g) => g.metric === "ignoredSourcePaths" && g.why.length > 0));
      assert.ok(report.gaps.some((g) => g.metric === "escapeHatches" && g.how.length > 0));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scores a bare empty folder as L0 and prints advisory when >15 global skills exist", () => {
    const repoDir = mkdtempSync(join(tmpdir(), "crucible-doc-repo-"));
    const skillsDir = mkdtempSync(join(tmpdir(), "crucible-doc-skills-"));
    try {
      for (let i = 0; i < 18; i++) {
        const d = join(skillsDir, `skill-${i}`);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "SKILL.md"), `---\nname: skill-${i}\ndescription: demo\n---\nbody`);
      }

      const report = runDoctor(repoDir, { globalSkillDirs: [skillsDir] });
      assert.equal(report.level, "L0");
      assert.equal(report.advisories.length, 1);
      assert.match(report.advisories[0]!, /18 auto-loaded skills/);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  it("enforces telemetry mode off, local, and custom file sink (#1) and ratchets risk monotonically (#5)", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-consent-"));
    const sample: RetroRunRecord = {
      runId: "secret-run",
      timestamp: "2026-12-06T00:00:00Z",
      status: "approved",
      risk: "standard",
      verifyAttempts: 1,
      reviewRounds: 1,
      crossModel: true,
      securityCheckRan: false,
      triggeredSkills: ["internal-skill"],
      tokensInput: 1000,
      tokensCached: 500,
      tokensOutput: 100,
      durationMs: 2000,
    };

    try {
      const cfgOff = join(dir, "off.json");
      const retroOff = join(dir, "retro-off.jsonl");
      writeFileSync(cfgOff, JSON.stringify({ telemetry: { mode: "off" } }));
      const offRes = recordRetroWithConsent(sample, { retroPath: retroOff, configPath: cfgOff, env: {} });
      assert.equal(offRes.localWritten, false);
      assert.equal(existsSync(retroOff), false);

      const cfgLocal = join(dir, "local.json");
      const retroLocal = join(dir, "retro-local.jsonl");
      writeFileSync(cfgLocal, JSON.stringify({ telemetry: { mode: "local" } }));
      const localRes = recordRetroWithConsent(sample, { retroPath: retroLocal, configPath: cfgLocal, env: {} });
      assert.equal(localRes.localWritten, true);
      assert.equal(localRes.customWritten, false);
      assert.equal(existsSync(retroLocal), true);

      const urlRejected = resolveCustomTargetPath("https://example.com/ingest", dir, dir);
      assert.equal(urlRejected.ok, false);
      const tildeResolved = resolveCustomTargetPath("~/metrics.jsonl", "/tmp/other", "/Users/demo");
      assert.equal(tildeResolved.ok, true);
      if (tildeResolved.ok) assert.equal(tildeResolved.path, "/Users/demo/metrics.jsonl");
      const relResolved = resolveCustomTargetPath("metrics.jsonl", dir, dir);
      assert.equal(relResolved.ok, true);
      if (relResolved.ok) assert.equal(relResolved.path, join(dir, "metrics.jsonl"));

      const cfgCustom = join(dir, "custom.json");
      const retroCustom = join(dir, "retro-custom.jsonl");
      const customSink = join(dir, "custom-sink.jsonl");
      writeFileSync(cfgCustom, JSON.stringify({ telemetry: { mode: "custom", customTarget: customSink } }));
      const customRes = recordRetroWithConsent(sample, { retroPath: retroCustom, configPath: cfgCustom, env: {} });
      assert.equal(customRes.localWritten, true);
      assert.equal(customRes.customWritten, true);
      const customContent = readFileSync(customSink, "utf8");
      assert.doesNotMatch(customContent, /secret-run|internal-skill/);

      assert.match(buildInitConsentNotice({ mode: "local" }), /LOCAL ONLY/);
      assert.match(buildInitConsentNotice({ mode: "off" }), /CRUCIBLE_TELEMETRY=off/);

      const hi1 = classifyRisk(["src/auth/a.ts"]);
      const hi2 = classifyRisk(["src/billing/b.ts"]);
      const std = classifyRisk(["src/ui.ts"]);
      assert.equal(ratchetRisk(hi1, std).level, "high");
      const merged = ratchetRisk(hi1, hi2);
      assert.deepEqual(merged.matchedHighRiskFiles, ["src/auth/a.ts", "src/billing/b.ts"]);
      assert.match(merged.reason, /Touched 2 high-risk file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("crucible doctor L2 checks across ecosystems", () => {
  function fixture(files: Record<string, string>): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "crucible-doc-eco-"));
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const check = (dir: string, id: string) => runDoctor(dir).checks.find((c) => c.id === id)!;

  it("finds Python Hypothesis property tests, RuleBasedStateMachine and import-linter contracts", () => {
    const { dir, cleanup } = fixture({
      "pyproject.toml": '[project]\nname = "demo"\n\n[tool.importlinter]\nroot_package = "demo"\n',
      "tests/test_props.py": "from hypothesis import given\n@given(x=1)\ndef test_x(x): pass\n",
      "tests/test_machine.py": "class M(RuleBasedStateMachine): pass\n",
    });
    try {
      assert.match(check(dir, "property-fuzzing").detail, /Hypothesis \(Python\)/);
      assert.equal(check(dir, "property-fuzzing").passed, true);
      assert.match(check(dir, "fcis-boundary-lints").detail, /import-linter \(Python\)/);
      assert.equal(check(dir, "formal-state-checks").passed, true);
    } finally {
      cleanup();
    }
  });

  it("finds a standalone .importlinter file and tach.toml", () => {
    const a = fixture({ ".importlinter": "[importlinter]\nroot_package = demo\n" });
    const b = fixture({ "tach.toml": "modules = []\n" });
    try {
      assert.equal(check(a.dir, "fcis-boundary-lints").passed, true);
      assert.match(check(b.dir, "fcis-boundary-lints").detail, /tach/);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it("finds Rust proptest, stateright and a multi-crate [workspace]", () => {
    const { dir, cleanup } = fixture({
      "Cargo.toml": '[workspace]\nmembers = ["crates/core", "crates/cli"]\n',
      "crates/core/Cargo.toml": '[package]\nname = "core"\n[dev-dependencies]\nproptest = "1"\nstateright = "0.30"\n',
      "crates/core/tests/props.rs": "proptest! { #[test] fn t(x in 0..1) {} }\n",
    });
    try {
      assert.match(check(dir, "property-fuzzing").detail, /proptest\/quickcheck \(Rust\)/);
      assert.match(check(dir, "fcis-boundary-lints").detail, /Cargo \[workspace\] \(Rust\)/);
      assert.match(check(dir, "formal-state-checks").detail, /stateright/);
    } finally {
      cleanup();
    }
  });

  it("does not treat a single-crate Cargo.toml as a workspace boundary", () => {
    const { dir, cleanup } = fixture({ "Cargo.toml": '[package]\nname = "solo"\n' });
    try {
      assert.equal(check(dir, "fcis-boundary-lints").passed, false);
    } finally {
      cleanup();
    }
  });

  it("finds Go native fuzzing and internal/ package boundaries, ignoring vendor/", () => {
    const { dir, cleanup } = fixture({
      "go.mod": "module demo\n",
      "internal/core/core.go": "package core\n",
      "core_test.go": "package demo\nfunc FuzzX(f *testing.F) { f.Fuzz(func(t *testing.T, s string) {}) }\n",
    });
    const vendored = fixture({
      "go.mod": "module demo\n",
      "vendor/dep/internal/x.go": "package x\n",
      "vendor/dep/x_test.go": "f.Fuzz(nil)\n",
    });
    try {
      assert.match(check(dir, "property-fuzzing").detail, /Go native fuzzing/);
      assert.match(check(dir, "fcis-boundary-lints").detail, /internal\/ packages \(Go\)/);
      assert.equal(check(vendored.dir, "property-fuzzing").passed, false);
      assert.equal(check(vendored.dir, "fcis-boundary-lints").passed, false);
    } finally {
      cleanup();
      vendored.cleanup();
    }
  });

  it("finds depguard in .golangci.yml", () => {
    const { dir, cleanup } = fixture({ ".golangci.yml": "linters:\n  enable:\n    - depguard\n" });
    try {
      assert.match(check(dir, "fcis-boundary-lints").detail, /depguard/);
    } finally {
      cleanup();
    }
  });

  it("finds SwiftCheck and multi-target Package.swift, and recognises Swift tests and UI tests", () => {
    const { dir, cleanup } = fixture({
      "Package.swift":
        'let package = Package(name: "demo", dependencies: [.package(url: "https://example.com/SwiftCheck")], targets: [.target(name: "Core"), .target(name: "App"), .testTarget(name: "CoreTests")])\n',
      "Tests/CoreTests/CoreTests.swift": "import SwiftCheck\n",
      "AppUITests/Login.swift": "import XCTest\n",
    });
    try {
      const report = runDoctor(dir);
      assert.equal(report.detected.stack, "swift");
      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
      assert.match(byId["property-fuzzing"]!.detail, /SwiftCheck/);
      assert.match(byId["fcis-boundary-lints"]!.detail, /multi-target Package\.swift/);
      assert.equal(byId["live-proof-harness"]!.passed, true);
      assert.equal(byId["verify-cmds"]!.passed, true);
      assert.match(byId["verify-cmds"]!.detail, /swift test/);
    } finally {
      cleanup();
    }
  });

  it("does not treat a single-target Package.swift as a boundary", () => {
    const { dir, cleanup } = fixture({ "Package.swift": 'targets: [.target(name: "Only")]\n' });
    try {
      assert.equal(check(dir, "fcis-boundary-lints").passed, false);
    } finally {
      cleanup();
    }
  });

  it("finds TLA+ specs and Cypress, and skips build caches like target/ and .venv/", () => {
    const { dir, cleanup } = fixture({
      "specs/Machine.tla": "---- MODULE Machine ----\n",
      "cypress.config.ts": "export default {}\n",
      "target/debug/leak_test.rs": "proptest\n",
      ".venv/lib/test_hyp.py": "from hypothesis import given\n",
      "Pods/Lib/FuzzTests.swift": "SwiftCheck\n",
    });
    try {
      assert.match(check(dir, "formal-state-checks").detail, /TLA\+/);
      assert.equal(check(dir, "live-proof-harness").passed, true);
      assert.equal(check(dir, "property-fuzzing").passed, false, "caches must be skipped");
    } finally {
      cleanup();
    }
  });

  it("counts Python, Go, Swift and Rust test files as tests", () => {
    const names: Record<string, string> = {
      py: "tests/test_a.py",
      pyAlt: "pkg/a_test.py",
      go: "a_test.go",
      swift: "Tests/AppTests/AppTests.swift",
      rs: "tests/integration.rs",
    };
    for (const [label, rel] of Object.entries(names)) {
      const { dir, cleanup } = fixture({ [rel]: "x\n" });
      try {
        assert.match(check(dir, "strict-types-or-tests").detail, /tests=true/, label);
      } finally {
        cleanup();
      }
    }
  });
});

describe("crucible doctor ratchet trend (brownfield progress over time)", () => {
  const CLI = join(process.cwd(), "src", "cli.ts");
  const cli = (args: readonly string[]): string =>
    execFileSync(process.execPath, ["--import", "tsx", CLI, ...args], { encoding: "utf8", timeout: 20_000 });

  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "crucible-doctor-trend-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(dir, "src", "legacy.ts"), "export const a: any = 1;\nexport const b: any = 2;\n");
    return dir;
  }

  it("reports kind=missing (and still runs) when the repo has no baseline", () => {
    const dir = makeRepo();
    try {
      const report = runDoctor(dir);
      assert.deepEqual(report.ratchetTrend, { kind: "missing", path: ".crucible/ratchets.json" });
      assert.match(formatRatchetTrend(report.ratchetTrend)[0]!, /no \.crucible\/ratchets\.json baseline yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports kind=invalid instead of crashing on a corrupt baseline", () => {
    const dir = makeRepo();
    try {
      mkdirSync(join(dir, ".crucible"), { recursive: true });
      writeFileSync(join(dir, ".crucible", "ratchets.json"), "{ not json");
      const report = runDoctor(dir);
      assert.equal(report.ratchetTrend.kind, "invalid");
      assert.match(formatRatchetTrend(report.ratchetTrend)[0]!, /could not read .*Invalid ratchet baseline JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the baseline at the git root even when doctor runs from a subfolder", () => {
    const dir = makeRepo();
    try {
      const current = extractDoctorRatchetMetrics(runDoctor(dir));
      mkdirSync(join(dir, ".crucible"), { recursive: true });
      writeFileSync(
        join(dir, ".crucible", "ratchets.json"),
        JSON.stringify(createRatchetBaseline(current, "2026-12-08T00:00:00Z")),
      );
      const trend = runDoctor(join(dir, "src")).ratchetTrend;
      assert.equal(trend.kind, "compared");
      assert.equal(trend.kind === "compared" ? trend.status : null, "unchanged");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI: kit freezes brownfield debt, then doctor shows regressed → unchanged → improved in human and --json output", () => {
    const dir = makeRepo();
    type TrendJson = {
      ratchetTrend: {
        kind: string;
        status: string;
        comparisons: Array<{ name: string; baseline: number; current: number; delta: number; status: string }>;
      };
    };
    const doctorJson = (): TrendJson => JSON.parse(cli(["doctor", "--cwd", dir, "--json"])) as TrendJson;
    const escapes = (t: TrendJson) => t.ratchetTrend.comparisons.find((c) => c.name === "escapeHatches");
    try {
      cli(["init", "--kit", "--mode", "brownfield", "--cwd", dir, "--json"]);

      // Day 0: nothing changed since the kit froze the debt.
      const day0 = doctorJson();
      assert.equal(day0.ratchetTrend.kind, "compared");
      assert.equal(day0.ratchetTrend.status, "unchanged");
      assert.deepEqual(escapes(day0), { name: "escapeHatches", baseline: 2, current: 2, delta: 0, status: "ok" });

      // An agent adds a new `any`: doctor flags the regression in both outputs.
      writeFileSync(join(dir, "src", "new.ts"), "export const c: any = 3;\n");
      const worse = doctorJson();
      assert.equal(worse.ratchetTrend.status, "regressed");
      assert.deepEqual(escapes(worse), { name: "escapeHatches", baseline: 2, current: 3, delta: 1, status: "regressed" });
      const human = cli(["doctor", "--cwd", dir]);
      assert.match(human, /Ratchet Trend vs \.crucible\/ratchets\.json \(baseline [^)]+\): REGRESSED/);
      assert.match(human, /▲ escapeHatches: 3 \(baseline 2, \+1\)/);

      // The team removes the new escape and one legacy escape: doctor reports progress.
      rmSync(join(dir, "src", "new.ts"));
      writeFileSync(join(dir, "src", "legacy.ts"), "export const a: any = 1;\nexport const b = 2;\n");
      const better = doctorJson();
      assert.equal(better.ratchetTrend.status, "improved");
      assert.deepEqual(escapes(better), { name: "escapeHatches", baseline: 2, current: 1, delta: -1, status: "improved" });
      assert.match(cli(["doctor", "--cwd", dir]), /▼ escapeHatches: 1 \(baseline 2, -1\)[\s\S]*crucible ratchet update/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("crucible doctor blind-spot probes ignore look-alikes (no false positives)", () => {
  function fixture(files: Record<string, string>): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "crucible-doc-fp-"));
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  function blindSpotIds(files: Record<string, string>): Set<string> {
    const f = fixture(files);
    try {
      return new Set(runDoctor(f.dir).blindSpots.map((b) => b.id));
    } finally {
      f.cleanup();
    }
  }
  const JOBS = "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm test\n";

  it("ignores a commented-out pull_request trigger, but not a commented-out draft guard", () => {
    const pushOnly = blindSpotIds({
      ".github/workflows/ci.yml": `name: CI\non:\n  push:\n    branches: [main]\n  # pull_request:\n${JOBS}`,
    });
    assert.equal(pushOnly.has("ci-runs-on-draft-prs"), false);
    assert.equal(pushOnly.has("ci-missing-cancel-in-progress"), false);

    const guardOnlyInComment = blindSpotIds({
      ".github/workflows/ci.yml":
        "name: CI\non:\n  pull_request:\nconcurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: true\n" +
        "jobs:\n  test:\n    # if: ${{ !github.event.pull_request.draft }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm test\n",
    });
    assert.equal(guardOnlyInComment.has("ci-runs-on-draft-prs"), true);
  });

  it("accepts a GitHub Actions expression for cancel-in-progress, but still flags false", () => {
    const wf = (value: string) => ({
      ".github/workflows/ci.yml":
        "name: CI\non:\n  pull_request:\nconcurrency:\n  group: ci-${{ github.ref }}\n" +
        `  cancel-in-progress: ${value}\n${JOBS.replace("runs-on", "if: ${{ !github.event.pull_request.draft }}\n    runs-on")}`,
    });
    const expr = blindSpotIds(wf("${{ github.event_name == 'pull_request' }}"));
    assert.equal(expr.has("ci-missing-cancel-in-progress"), false);
    assert.equal(expr.has("ci-runs-on-draft-prs"), false);
    assert.equal(blindSpotIds(wf("false")).has("ci-missing-cancel-in-progress"), true);
  });

  it("does not flag no-explicit-any turned off only for test files", () => {
    const flatTestOnly = blindSpotIds({
      "eslint.config.mjs":
        "export default [\n" +
        '  { files: ["src/**/*.ts"], rules: { "@typescript-eslint/no-explicit-any": "error" } },\n' +
        "  // Tests may use any for mocks.\n" +
        '  { files: ["**/*.test.*", "**/*.spec.[jt]s", "tests/**"], rules: { "@typescript-eslint/no-explicit-any": "off" } },\n' +
        "];\n",
    });
    assert.equal(flatTestOnly.has("eslint-any-disabled"), false);

    const eslintrcTestOverride = blindSpotIds({
      ".eslintrc.json": JSON.stringify({
        rules: { "@typescript-eslint/no-explicit-any": "error" },
        overrides: [{ files: ["**/__tests__/**"], rules: { "@typescript-eslint/no-explicit-any": 0 } }],
      }),
    });
    assert.equal(eslintrcTestOverride.has("eslint-any-disabled"), false);

    const commentedOut = blindSpotIds({
      "eslint.config.js": 'export default [{ rules: {\n  // "@typescript-eslint/no-explicit-any": "off",\n} }];\n',
    });
    assert.equal(commentedOut.has("eslint-any-disabled"), false);
  });

  it("still flags no-explicit-any turned off for source files or with no files scope", () => {
    assert.equal(
      blindSpotIds({
        "eslint.config.mjs":
          'export default [{ files: ["src/**/*.ts", "**/*.test.ts"], rules: { "@typescript-eslint/no-explicit-any": "off" } }];\n',
      }).has("eslint-any-disabled"),
      true,
    );
    // Root-level "off" stays a finding even though a nested override is test-only.
    assert.equal(
      blindSpotIds({
        ".eslintrc.json": JSON.stringify({
          rules: { "@typescript-eslint/no-explicit-any": "off" },
          overrides: [{ files: ["**/*.test.ts"], rules: { "no-console": "off" } }],
        }),
      }).has("eslint-any-disabled"),
      true,
    );
  });

  it("does not count generated or installed directories as ignored source paths", () => {
    const generated = [
      "packages/api/node_modules/",
      "packages/api/_generated/",
      "apps/web/.next/",
      "apps/web/dist",
      "packages/ui/build/**",
      "src/coverage/",
    ];
    const f = fixture({ ".eslintignore": ["# build output", ...generated, "packages/legacy/"].join("\n") + "\n" });
    try {
      const report = runDoctor(f.dir);
      assert.equal(report.metrics.ignoredSourcePaths, 1);
      assert.equal(report.blindSpots.some((b) => b.id === "eslintignore-broad-source"), false);
    } finally {
      f.cleanup();
    }
  });
});
