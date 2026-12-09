import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { createFsProbe, detectGenericRepo } from "../src/adapters/generic.js";
import { DEFAULT_VERIFY_TIMEOUT_MS } from "../src/core/adapter.js";
import { runDoctor } from "../src/core/doctor.js";
import { buildRepoKitPlan, type KitMode } from "../src/core/kit.js";
import { parseRatchetBaseline } from "../src/core/ratchet.js";
import { DEFAULT_HIGH_RISK_PATTERNS } from "../src/core/slice.js";

const TRIPWIRE_TEMPLATE = readFileSync(
  join(process.cwd(), "templates", "tripwire-main.yml"),
  "utf8",
);

describe("crucible init --kit (greenfield vs brownfield drop-in plan)", () => {
  it("generates strict 0-debt files in greenfield mode", () => {
    const report = runDoctor(process.cwd());
    const plan = buildRepoKitPlan(report, "greenfield", TRIPWIRE_TEMPLATE, "2026-12-08T00:00:00Z");

    assert.deepEqual(
      plan.map((f) => f.relPath),
      [".crucible.json", ".crucible/ratchets.json", ".github/workflows/crucible-tripwire.yml"],
    );

    const cfg = JSON.parse(plan[0]!.content) as {
      stranglerFig: boolean;
      principles: Record<string, boolean>;
    };
    assert.equal(cfg.stranglerFig, false);
    assert.equal(cfg.principles.fcis, true);
    assert.equal(cfg.principles.explicitStateMachines, true);

    const ratchet = parseRatchetBaseline(plan[1]!.content);
    assert.equal(ratchet.metrics.escapeHatches, 0);
    assert.equal(ratchet.metrics.directClockReads, 0);
    assert.equal(ratchet.metrics.highBlindSpots, 0);
  });

  it("freezes existing debt and enables stranglerFig in brownfield mode", () => {
    const report = runDoctor(process.cwd());
    const plan = buildRepoKitPlan(report, "brownfield", TRIPWIRE_TEMPLATE, "2026-12-08T00:00:00Z");

    const cfg = JSON.parse(plan[0]!.content) as {
      stranglerFig: boolean;
      principles: Record<string, boolean>;
    };
    assert.equal(cfg.stranglerFig, true);
    assert.equal(cfg.principles.boundedFailClosed, true);
    assert.equal(cfg.principles.fcis, undefined);

    const ratchet = parseRatchetBaseline(plan[1]!.content);
    assert.equal(ratchet.metrics.escapeHatches, report.metrics.escapeHatches);
    assert.equal(ratchet.metrics.directClockReads, report.metrics.directClockReads);
  });

  it("adapts tripwire branch to the repo's detected trunk", () => {
    const report = runDoctor(process.cwd());
    const fakeDevReport = {
      ...report,
      detected: { ...report.detected, trunk: "dev" },
    };
    const plan = buildRepoKitPlan(fakeDevReport, "brownfield", TRIPWIRE_TEMPLATE, "2026-12-08T00:00:00Z");
    assert.match(plan[2]!.content, /branches:\s*\[dev\]/);
  });

  for (const mode of ["greenfield", "brownfield"] as const satisfies readonly KitMode[]) {
    it(`scaffolds merge-by-default extendHighRiskPaths and an explicit verifyTimeoutMs (${mode})`, () => {
      const report = runDoctor(process.cwd());
      const plan = buildRepoKitPlan(report, mode, TRIPWIRE_TEMPLATE, "2026-12-08T00:00:00Z");
      const cfg = JSON.parse(plan[0]!.content) as Record<string, unknown>;

      assert.deepEqual(cfg.extendHighRiskPaths, []);
      assert.equal(cfg.verifyTimeoutMs, DEFAULT_VERIFY_TIMEOUT_MS);
      assert.equal(cfg.verifyTimeoutMs, 300_000);
      assert.equal("highRiskPaths" in cfg, false, "kit must not write the legacy highRiskPaths key");
      assert.equal("replaceHighRiskPaths" in cfg, false, "kit must never opt out of the built-in defaults");
    });

    it(`kit .crucible.json loads through the real adapter with all built-in risk paths kept (${mode})`, () => {
      const dir = mkdtempSync(join(tmpdir(), `crucible-kit-roundtrip-${mode}-`));
      try {
        const report = runDoctor(process.cwd());
        for (const item of buildRepoKitPlan(report, mode, TRIPWIRE_TEMPLATE, "2026-12-08T00:00:00Z")) {
          mkdirSync(dirname(join(dir, item.relPath)), { recursive: true });
          writeFileSync(join(dir, item.relPath), item.content);
        }

        const detected = detectGenericRepo(createFsProbe(dir));
        assert.equal(detected.configSource, "crucible.json");
        assert.deepEqual(detected.highRiskPaths, [...DEFAULT_HIGH_RISK_PATTERNS]);
        assert.equal(detected.verifyTimeoutMs, 300_000);

        // A team adds one repo-specific path: every built-in default survives alongside it.
        const cfg = JSON.parse(readFileSync(join(dir, ".crucible.json"), "utf8")) as Record<string, unknown>;
        writeFileSync(
          join(dir, ".crucible.json"),
          JSON.stringify({ ...cfg, extendHighRiskPaths: ["infra/**"], verifyTimeoutMs: 900_000 }),
        );
        const edited = detectGenericRepo(createFsProbe(dir));
        assert.deepEqual(edited.highRiskPaths, [...DEFAULT_HIGH_RISK_PATTERNS, "infra/**"]);
        assert.equal(edited.verifyTimeoutMs, 900_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("CLI `init --kit` writes the new config fields into a fresh repo and keeps them on re-run", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-kit-cli-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
      const cli = join(process.cwd(), "src", "cli.ts");
      const run = (): { written: string[]; skipped: string[] } =>
        JSON.parse(
          execFileSync(
            process.execPath,
            ["--import", "tsx", cli, "init", "--kit", "--mode", "brownfield", "--cwd", dir, "--json"],
            { encoding: "utf8", timeout: 20_000 },
          ),
        ) as { written: string[]; skipped: string[] };

      const first = run();
      assert.ok(first.written.includes(".crucible.json"));
      const cfg = JSON.parse(readFileSync(join(dir, ".crucible.json"), "utf8")) as Record<string, unknown>;
      assert.deepEqual(cfg.extendHighRiskPaths, []);
      assert.equal(cfg.verifyTimeoutMs, 300_000);
      assert.deepEqual(cfg.verify, ["npm run test"]);

      const second = run();
      assert.deepEqual(second.written, []);
      assert.ok(second.skipped.includes(".crucible.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
