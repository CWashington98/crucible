import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runDoctor } from "../src/core/doctor.js";
import { buildRepoKitPlan } from "../src/core/kit.js";
import { parseRatchetBaseline } from "../src/core/ratchet.js";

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
});
