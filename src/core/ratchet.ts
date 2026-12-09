import type { DoctorReport } from "./doctor.js";

/** Repo-relative path of the shrink-only baseline written by `crucible ratchet init` and `crucible init --kit`. */
export const RATCHET_BASELINE_REL_PATH = ".crucible/ratchets.json";

export interface RatchetBaseline {
  readonly version: 1;
  readonly updatedAt: string;
  readonly metrics: Readonly<Record<string, number>>;
}

export type RatchetMetricStatus = "ok" | "improved" | "regressed";

export interface RatchetMetricComparison {
  readonly name: string;
  readonly baseline: number;
  readonly current: number;
  readonly delta: number;
  readonly status: RatchetMetricStatus;
}

export interface RatchetCheckResult {
  readonly ok: boolean;
  readonly comparisons: readonly RatchetMetricComparison[];
  readonly regressions: readonly RatchetMetricComparison[];
  readonly improvements: readonly RatchetMetricComparison[];
}

/**
 * Overall direction of debt since the baseline. Any regression wins over improvements,
 * because one new escape hatch is not cancelled out by removing another.
 */
export type RatchetTrendStatus = "improved" | "unchanged" | "regressed";

export interface RatchetTrend {
  readonly status: RatchetTrendStatus;
  readonly baselineUpdatedAt: string;
  readonly comparisons: readonly RatchetMetricComparison[];
  readonly regressions: readonly RatchetMetricComparison[];
  readonly improvements: readonly RatchetMetricComparison[];
  /** Measured now but missing from the baseline; `crucible ratchet update` starts tracking them. */
  readonly untracked: readonly string[];
  /** In the baseline but not measured now, so they are not compared. */
  readonly stale: readonly string[];
}

export interface RatchetShrinkResult {
  readonly ok: boolean;
  readonly next: RatchetBaseline;
  readonly lowered: readonly RatchetMetricComparison[];
  readonly regressions: readonly RatchetMetricComparison[];
}

/**
 * Extracts deterministic, countable debt metrics from a DoctorReport.
 * All metrics follow "lower is better" shrink-only semantics.
 */
export function extractDoctorRatchetMetrics(
  report: Pick<DoctorReport, "blindSpots" | "metrics">,
): Record<string, number> {
  const highBlindSpots = new Set(
    report.blindSpots.filter((b) => b.severity === "high").map((b) => b.id),
  ).size;
  const mediumBlindSpots = new Set(
    report.blindSpots.filter((b) => b.severity === "medium").map((b) => b.id),
  ).size;

  return {
    escapeHatches: report.metrics.escapeHatches,
    directClockReads: report.metrics.directClockReads,
    filesOver1000Loc: report.metrics.filesOver1000Loc.length,
    ignoredSourcePaths: report.metrics.ignoredSourcePaths,
    highBlindSpots,
    mediumBlindSpots,
  };
}

export function createRatchetBaseline(
  metrics: Readonly<Record<string, number>>,
  nowIso: string,
): RatchetBaseline {
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(metrics).sort(([a], [b]) => a.localeCompare(b))) {
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid ratchet metric "${k}": expected non-negative finite number, got ${String(v)}`);
    }
    clean[k] = v;
  }
  return { version: 1, updatedAt: nowIso, metrics: clean };
}

export function parseRatchetBaseline(raw: string): RatchetBaseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid ratchet baseline JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid ratchet baseline: root must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(`Unsupported ratchet baseline version: ${String(obj.version)}`);
  }
  if (typeof obj.updatedAt !== "string" || !obj.updatedAt) {
    throw new Error("Invalid ratchet baseline: missing updatedAt timestamp");
  }
  if (!obj.metrics || typeof obj.metrics !== "object" || Array.isArray(obj.metrics)) {
    throw new Error("Invalid ratchet baseline: metrics must be a JSON object");
  }
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj.metrics as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid ratchet baseline metric "${k}": expected non-negative number`);
    }
    metrics[k] = v;
  }
  return { version: 1, updatedAt: obj.updatedAt, metrics };
}

export function checkRatchet(
  baseline: RatchetBaseline,
  current: Readonly<Record<string, number>>,
): RatchetCheckResult {
  const names = [...new Set([...Object.keys(baseline.metrics), ...Object.keys(current)])].sort();
  const comparisons: RatchetMetricComparison[] = [];

  for (const name of names) {
    const baseVal = baseline.metrics[name];
    const currVal = current[name];
    if (baseVal === undefined || currVal === undefined) continue;
    const delta = currVal - baseVal;
    const status: RatchetMetricStatus = delta > 0 ? "regressed" : delta < 0 ? "improved" : "ok";
    comparisons.push({ name, baseline: baseVal, current: currVal, delta, status });
  }

  const regressions = comparisons.filter((c) => c.status === "regressed");
  const improvements = comparisons.filter((c) => c.status === "improved");

  return {
    ok: regressions.length === 0,
    comparisons,
    regressions,
    improvements,
  };
}

/** Compares current debt with the baseline and labels the overall direction (read-only; never gates). */
export function summarizeRatchetTrend(
  baseline: RatchetBaseline,
  current: Readonly<Record<string, number>>,
): RatchetTrend {
  const checked = checkRatchet(baseline, current);
  const status: RatchetTrendStatus =
    checked.regressions.length > 0 ? "regressed" : checked.improvements.length > 0 ? "improved" : "unchanged";
  return {
    status,
    baselineUpdatedAt: baseline.updatedAt,
    comparisons: checked.comparisons,
    regressions: checked.regressions,
    improvements: checked.improvements,
    untracked: Object.keys(current)
      .filter((k) => baseline.metrics[k] === undefined)
      .sort(),
    stale: Object.keys(baseline.metrics)
      .filter((k) => current[k] === undefined)
      .sort(),
  };
}

/**
 * Shrink-only baseline update: lowers ceilings for improved metrics and
 * refuses to raise any baseline if a metric regressed.
 */
export function shrinkRatchet(
  baseline: RatchetBaseline,
  current: Readonly<Record<string, number>>,
  nowIso: string,
): RatchetShrinkResult {
  const checked = checkRatchet(baseline, current);
  if (!checked.ok) {
    return {
      ok: false,
      next: baseline,
      lowered: [],
      regressions: checked.regressions,
    };
  }

  const nextMetrics: Record<string, number> = { ...baseline.metrics };
  for (const imp of checked.improvements) {
    nextMetrics[imp.name] = imp.current;
  }
  // Include any brand-new metrics tracked for the first time.
  for (const [k, v] of Object.entries(current)) {
    if (nextMetrics[k] === undefined && Number.isFinite(v) && v >= 0) {
      nextMetrics[k] = v;
    }
  }

  return {
    ok: true,
    next: createRatchetBaseline(nextMetrics, nowIso),
    lowered: checked.improvements,
    regressions: [],
  };
}
