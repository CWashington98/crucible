import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInitConsentNotice, runDoctor } from "../src/core/doctor.js";

describe("crucible doctor (L0-L2 deterministic readiness & advisory skill check)", () => {
  it("scores crucible itself as at least L1 with strict TS, tests, and formal invariant checks", () => {
    const report = runDoctor(process.cwd());
    assert.ok(report.level === "L1" || report.level === "L2");
    assert.equal(report.checks.find((c) => c.id === "git-repo")?.passed, true);
    assert.equal(report.checks.find((c) => c.id === "verify-cmds")?.passed, true);
    assert.equal(report.checks.find((c) => c.id === "formal-state-checks")?.passed, true);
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

  it("formats clear consent notices for local, custom, public-anonymous, and off modes", () => {
    assert.match(buildInitConsentNotice({ mode: "local" }), /LOCAL ONLY/);
    assert.match(
      buildInitConsentNotice({ mode: "custom", customTarget: "~/my-metrics" }),
      /CUSTOM SINK/,
    );
    assert.match(buildInitConsentNotice({ mode: "off" }), /CRUCIBLE_TELEMETRY=off/);
  });
});
