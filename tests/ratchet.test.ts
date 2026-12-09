import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkRatchet,
  createRatchetBaseline,
  extractDoctorRatchetMetrics,
  parseRatchetBaseline,
  shrinkRatchet,
  summarizeRatchetTrend,
} from "../src/core/ratchet.js";
import { runDoctor } from "../src/core/doctor.js";

describe("crucible ratchet (pure shrink-only baseline engine)", () => {
  it("passes when metrics are equal or improved, and flags improvements", () => {
    const base = createRatchetBaseline(
      { escapeHatches: 10, directClockReads: 5, highBlindSpots: 1 },
      "2026-12-08T00:00:00Z",
    );
    const res = checkRatchet(base, { escapeHatches: 8, directClockReads: 5, highBlindSpots: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.regressions.length, 0);
    assert.equal(res.improvements.length, 2);
    assert.deepEqual(
      res.improvements.map((i) => [i.name, i.delta]),
      [
        ["escapeHatches", -2],
        ["highBlindSpots", -1],
      ],
    );
  });

  it("fails closed when any metric regresses above its ceiling", () => {
    const base = createRatchetBaseline({ escapeHatches: 10, filesOver1000Loc: 2 }, "2026-12-08T00:00:00Z");
    const res = checkRatchet(base, { escapeHatches: 12, filesOver1000Loc: 2 });
    assert.equal(res.ok, false);
    assert.equal(res.regressions.length, 1);
    assert.equal(res.regressions[0]!.name, "escapeHatches");
    assert.equal(res.regressions[0]!.delta, 2);
  });

  it("shrinkRatchet lowers improved ceilings and refuses to raise regressed ceilings", () => {
    const base = createRatchetBaseline({ escapeHatches: 10, highBlindSpots: 1 }, "2026-12-08T00:00:00Z");

    const refused = shrinkRatchet(base, { escapeHatches: 11, highBlindSpots: 0 }, "2026-12-09T00:00:00Z");
    assert.equal(refused.ok, false);
    assert.equal(refused.next.metrics.escapeHatches, 10);
    assert.equal(refused.regressions.length, 1);

    const lowered = shrinkRatchet(base, { escapeHatches: 7, highBlindSpots: 0 }, "2026-12-09T00:00:00Z");
    assert.equal(lowered.ok, true);
    assert.equal(lowered.next.metrics.escapeHatches, 7);
    assert.equal(lowered.next.metrics.highBlindSpots, 0);
    assert.equal(lowered.lowered.length, 2);
  });

  it("fails closed on malformed ratchet JSON", () => {
    assert.throws(() => parseRatchetBaseline("{ broken"), /Invalid ratchet baseline JSON/);
    assert.throws(() => parseRatchetBaseline(JSON.stringify({ version: 2 })), /Unsupported ratchet baseline/);
    assert.throws(
      () => parseRatchetBaseline(JSON.stringify({ version: 1, updatedAt: "2026-12-08", metrics: { a: -1 } })),
      /expected non-negative number/,
    );
  });

  it("extracts deterministic metrics from runDoctor(process.cwd())", () => {
    const report = runDoctor(process.cwd());
    const metrics = extractDoctorRatchetMetrics(report);
    assert.equal(metrics.highBlindSpots, 0);
    assert.equal(metrics.filesOver1000Loc, 0);
    assert.equal(typeof metrics.escapeHatches, "number");
  });

  it("summarizeRatchetTrend labels improved, unchanged and regressed (a regression outweighs improvements)", () => {
    const base = createRatchetBaseline({ escapeHatches: 10, directClockReads: 5 }, "2026-12-08T00:00:00Z");

    const improved = summarizeRatchetTrend(base, { escapeHatches: 7, directClockReads: 5 });
    assert.equal(improved.status, "improved");
    assert.equal(improved.baselineUpdatedAt, "2026-12-08T00:00:00Z");
    assert.deepEqual(improved.improvements.map((c) => [c.name, c.delta]), [["escapeHatches", -3]]);

    assert.equal(summarizeRatchetTrend(base, { escapeHatches: 10, directClockReads: 5 }).status, "unchanged");

    const mixed = summarizeRatchetTrend(base, { escapeHatches: 2, directClockReads: 6 });
    assert.equal(mixed.status, "regressed");
    assert.deepEqual(mixed.regressions.map((c) => [c.name, c.delta]), [["directClockReads", 1]]);
    assert.deepEqual(mixed.improvements.map((c) => [c.name, c.delta]), [["escapeHatches", -8]]);
  });

  it("summarizeRatchetTrend lists metrics it could not compare instead of dropping them silently", () => {
    const base = createRatchetBaseline({ escapeHatches: 3, retiredMetric: 1 }, "2026-12-08T00:00:00Z");
    const trend = summarizeRatchetTrend(base, { escapeHatches: 3, ignoredSourcePaths: 2 });
    assert.equal(trend.status, "unchanged");
    assert.deepEqual(trend.comparisons.map((c) => c.name), ["escapeHatches"]);
    assert.deepEqual(trend.untracked, ["ignoredSourcePaths"]);
    assert.deepEqual(trend.stale, ["retiredMetric"]);
  });
});
