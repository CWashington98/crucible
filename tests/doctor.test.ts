import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInitConsentNotice, runDoctor } from "../src/core/doctor.js";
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
