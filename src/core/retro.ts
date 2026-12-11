import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CATCHABLE_BY_VALUES, type CatchableBy } from "./review.js";
import type { RiskLevel } from "./slice.js";

export type TelemetryMode = "local" | "custom" | "public-anonymous" | "off";

export interface TelemetryConfig {
  readonly mode: TelemetryMode;
  readonly customTarget?: string;
}

/** Where a run's token counts came from. */
export type RetroTokenSource = "t3-sqlite" | "none" | "error";

/**
 * Token fields a writer records: counts read from T3's SQLite DB, or the reason there are none.
 * An unmeasured run carries no counts, so a 0 in retro.jsonl always means a measured 0.
 */
export type RecordedRetroTokens =
  | {
      readonly tokenSource: "t3-sqlite";
      readonly tokensInput: number;
      readonly tokensCached: number;
      readonly tokensOutput: number;
    }
  | {
      readonly tokenSource: "none" | "error";
      /** Local retro only; never sent as public telemetry. */
      readonly tokenError: string;
    };

/** Rows written before `tokenSource` existed read back as "unknown": their zeros may mean "not measured". */
export type LoadedRetroTokens = RecordedRetroTokens | { readonly tokenSource: "unknown" };

export const MAX_TOKEN_ERROR_LENGTH = 500;

/** Trims and caps a token reason; a blank one becomes an explicit "No reason was recorded". */
export function normalizeTokenError(value: unknown): string {
  const text = typeof value === "string" ? value.trim().slice(0, MAX_TOKEN_ERROR_LENGTH) : "";
  return text || "No reason was recorded";
}

export interface RetroRunFields {
  readonly runId: string;
  readonly timestamp: string;
  readonly status: "approved" | "escalate";
  readonly risk: RiskLevel;
  readonly verifyAttempts: number;
  readonly reviewRounds: number;
  readonly crossModel: boolean;
  readonly securityCheckRan: boolean;
  readonly triggeredSkills: readonly string[];
  /** Wall time from the run's first durable step to the record-retro step. */
  readonly durationMs: number;
  readonly escalationReason?: string;
  /** Bundled/repo principle leaves injected during the run. Local retro only; never sent as public telemetry. */
  readonly activePrinciples?: readonly string[];
  readonly principleDecisionCount?: number;
  /** Short agent-written notes on principles applied. Free text: local retro only, stripped from public telemetry. */
  readonly principleDecisions?: readonly string[];
  /** Counts of review findings tagged by lowest deterministic tool that could have caught them. */
  readonly catchableByCounts?: Readonly<Partial<Record<CatchableBy, number>>>;
}

/** A retro row as written. */
export type RetroRunRecord = RetroRunFields & RecordedRetroTokens;

/** A retro row as read back from retro.jsonl, which may predate `tokenSource`. */
export type LoadedRetroRunRecord = RetroRunFields & LoadedRetroTokens;

export const MAX_PRINCIPLE_DECISIONS = 20;
export const MAX_PRINCIPLE_DECISION_LENGTH = 200;

/** Keeps only non-empty strings, trimmed, length-capped and count-capped, so agent output cannot bloat retro.jsonl. */
export function normalizePrincipleDecisions(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().slice(0, MAX_PRINCIPLE_DECISION_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_PRINCIPLE_DECISIONS);
}

/**
 * Strictly allowlisted numeric/enum payload safe for opt-in aggregate telemetry.
 * Free-text strings (code, diffs, prompts, repo names, paths, PII) can never pass.
 */
export type PublicTelemetryEvent = {
  /** 2: token counts are present only when `tokenSource` is "t3-sqlite". */
  readonly schemaVersion: 2;
  readonly status: "approved" | "escalate";
  readonly risk: RiskLevel;
  readonly verifyAttempts: number;
  readonly reviewRounds: number;
  readonly crossModel: boolean;
  readonly securityCheckRan: boolean;
  readonly triggeredSkillCount: number;
  readonly durationMs: number;
} & (
  | {
      readonly tokenSource: "t3-sqlite";
      readonly tokensInput: number;
      readonly tokensCached: number;
      readonly tokensOutput: number;
    }
  | { readonly tokenSource: "none" | "error" }
);

/** Token totals over the runs whose tokens were measured, and a count of the rest by why they are unknown. */
export interface RetroTokenCoverage {
  readonly measuredRuns: number;
  readonly unmeasuredRuns: { readonly none: number; readonly error: number; readonly unknown: number };
  readonly input: number;
  readonly cached: number;
  readonly output: number;
}

export interface GuardCandidate {
  readonly catchableBy: Exclude<CatchableBy, "none">;
  readonly count: number;
  readonly sharePct: number;
}

export interface RetroSummary {
  readonly totalRuns: number;
  readonly approvedRuns: number;
  readonly escalatedRuns: number;
  readonly avgReviewRounds: number;
  /** Cached / input over measured runs; null when no run has measured input tokens. */
  readonly cacheHitRatio: number | null;
  readonly tokens: RetroTokenCoverage;
  readonly ruleCandidates: readonly string[];
  /** Recurring tool-catchable finding categories ranked descending for Layer 1-5 guard PRs. */
  readonly guardCandidates: readonly GuardCandidate[];
}

function safeNonNegInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function resolveTelemetryMode(
  config: TelemetryConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TelemetryMode {
  if (env.CRUCIBLE_TELEMETRY?.toLowerCase() === "off" || env.DO_NOT_TRACK === "1") {
    return "off";
  }
  return config.mode;
}

export function sanitizeForPublicTelemetry(record: RetroRunRecord): PublicTelemetryEvent {
  const status: "approved" | "escalate" = record.status === "approved" ? "approved" : "escalate";
  const risk: RiskLevel =
    record.risk === "low" || record.risk === "high" ? record.risk : "standard";

  const event = {
    schemaVersion: 2 as const,
    status,
    risk,
    verifyAttempts: safeNonNegInt(record.verifyAttempts),
    reviewRounds: safeNonNegInt(record.reviewRounds),
    crossModel: Boolean(record.crossModel),
    securityCheckRan: Boolean(record.securityCheckRan),
    triggeredSkillCount: Array.isArray(record.triggeredSkills) ? record.triggeredSkills.length : 0,
    durationMs: safeNonNegInt(record.durationMs),
  };
  // tokenError is free text (paths, DB errors), so only the enum crosses this boundary.
  return record.tokenSource === "t3-sqlite"
    ? {
        ...event,
        tokenSource: "t3-sqlite",
        tokensInput: safeNonNegInt(record.tokensInput),
        tokensCached: safeNonNegInt(record.tokensCached),
        tokensOutput: safeNonNegInt(record.tokensOutput),
      }
    : { ...event, tokenSource: record.tokenSource === "none" ? "none" : "error" };
}

export function resolveCustomTargetPath(
  raw: string,
  cwd: string = process.cwd(),
  home: string = homedir(),
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "Custom target path must be non-empty" };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return {
      ok: false,
      reason: "Remote URLs are not yet supported for --custom-target; pass a local file path instead",
    };
  }
  const expanded =
    trimmed === "~" ? home : trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) : trimmed;
  return { ok: true, path: resolve(cwd, expanded) };
}

export function loadTelemetryConfig(configPath: string): TelemetryConfig {
  if (!existsSync(configPath)) return { mode: "local" };
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      telemetry?: { mode?: unknown; customTarget?: unknown };
    };
    const mode = parsed?.telemetry?.mode;
    if (mode === "local" || mode === "custom" || mode === "public-anonymous" || mode === "off") {
      const rawTarget =
        typeof parsed.telemetry?.customTarget === "string"
          ? parsed.telemetry.customTarget
          : undefined;
      if (mode === "custom") {
        if (!rawTarget) return { mode: "local" };
        const resolved = resolveCustomTargetPath(rawTarget);
        if (!resolved.ok) return { mode: "local" };
        return { mode: "custom", customTarget: resolved.path };
      }
      return { mode };
    }
  } catch {
    // Fall back to safe local-only default.
  }
  return { mode: "local" };
}

export function recordRetroWithConsent(
  record: RetroRunRecord,
  opts: {
    readonly retroPath: string;
    readonly configPath: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): { readonly mode: TelemetryMode; readonly localWritten: boolean; readonly customWritten: boolean } {
  const cfg = loadTelemetryConfig(opts.configPath);
  const mode = resolveTelemetryMode(cfg, opts.env ?? process.env);

  if (mode === "off") {
    return { mode, localWritten: false, customWritten: false };
  }

  appendRetroRecord(opts.retroPath, record);
  let customWritten = false;

  if (mode === "custom" && cfg.customTarget) {
    const sanitized = sanitizeForPublicTelemetry(record);
    mkdirSync(dirname(cfg.customTarget), { recursive: true });
    appendFileSync(cfg.customTarget, `${JSON.stringify(sanitized)}\n`, "utf8");
    customWritten = true;
  }

  return { mode, localWritten: true, customWritten };
}

export function appendRetroRecord(filePath: string, record: RetroRunRecord): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function normalizeCatchableByCounts(
  raw: unknown,
): Readonly<Partial<Record<CatchableBy, number>>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<CatchableBy, number>> = {};
  let hasAny = false;
  for (const key of CATCHABLE_BY_VALUES) {
    const count = safeNonNegInt(obj[key]);
    if (count > 0) {
      out[key] = count;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function normalizeRetroTokens(obj: Record<string, unknown>): LoadedRetroTokens {
  switch (obj.tokenSource) {
    case "t3-sqlite":
      return {
        tokenSource: "t3-sqlite",
        tokensInput: safeNonNegInt(obj.tokensInput),
        tokensCached: safeNonNegInt(obj.tokensCached),
        tokensOutput: safeNonNegInt(obj.tokensOutput),
      };
    case "none":
    case "error":
      return { tokenSource: obj.tokenSource, tokenError: normalizeTokenError(obj.tokenError) };
    default:
      return { tokenSource: "unknown" };
  }
}

function normalizeRetroRecord(raw: unknown): LoadedRetroRunRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.status !== "approved" && obj.status !== "escalate") return null;

  const risk: RiskLevel = obj.risk === "low" || obj.risk === "high" ? obj.risk : "standard";
  const catchableByCounts = normalizeCatchableByCounts(obj.catchableByCounts);
  return {
    runId: typeof obj.runId === "string" ? obj.runId : "unknown",
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : "",
    status: obj.status,
    risk,
    verifyAttempts: safeNonNegInt(obj.verifyAttempts),
    reviewRounds: safeNonNegInt(obj.reviewRounds),
    crossModel: Boolean(obj.crossModel),
    securityCheckRan: Boolean(obj.securityCheckRan),
    triggeredSkills: Array.isArray(obj.triggeredSkills)
      ? obj.triggeredSkills.filter((s): s is string => typeof s === "string")
      : [],
    ...normalizeRetroTokens(obj),
    durationMs: safeNonNegInt(obj.durationMs),
    ...(typeof obj.escalationReason === "string" ? { escalationReason: obj.escalationReason } : {}),
    ...(Array.isArray(obj.activePrinciples)
      ? { activePrinciples: obj.activePrinciples.filter((s): s is string => typeof s === "string") }
      : {}),
    ...(obj.principleDecisionCount !== undefined
      ? { principleDecisionCount: safeNonNegInt(obj.principleDecisionCount) }
      : {}),
    ...(Array.isArray(obj.principleDecisions)
      ? { principleDecisions: normalizePrincipleDecisions(obj.principleDecisions) }
      : {}),
    ...(catchableByCounts ? { catchableByCounts } : {}),
  };
}

export function readRetroRecords(filePath: string): readonly LoadedRetroRunRecord[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const normalized = normalizeRetroRecord(JSON.parse(line));
        return normalized ? [normalized] : [];
      } catch {
        return [];
      }
    });
}

export function summarizeRetroTokens(records: readonly LoadedRetroRunRecord[]): RetroTokenCoverage {
  const unmeasuredRuns = { none: 0, error: 0, unknown: 0 };
  let measuredRuns = 0;
  let input = 0;
  let cached = 0;
  let output = 0;
  for (const r of records) {
    if (r.tokenSource === "t3-sqlite") {
      measuredRuns++;
      input += safeNonNegInt(r.tokensInput);
      cached += safeNonNegInt(r.tokensCached);
      output += safeNonNegInt(r.tokensOutput);
    } else {
      unmeasuredRuns[r.tokenSource]++;
    }
  }
  return { measuredRuns, unmeasuredRuns, input, cached, output };
}

export function summarizeRetro(records: readonly LoadedRetroRunRecord[]): RetroSummary {
  const totalRuns = records.length;
  const approvedRuns = records.filter((r) => r.status === "approved").length;
  const escalatedRuns = totalRuns - approvedRuns;

  const totalRounds = records.reduce((sum, r) => sum + safeNonNegInt(r.reviewRounds), 0);
  const tokens = summarizeRetroTokens(records);

  const avgReviewRounds = totalRuns > 0 ? Number((totalRounds / totalRuns).toFixed(2)) : 0;
  const cacheHitRatio = tokens.input > 0 ? Number((tokens.cached / tokens.input).toFixed(3)) : null;

  const ruleCandidates: string[] = [];
  if (totalRuns >= 3 && avgReviewRounds > 1.8) {
    ruleCandidates.push(
      "Review rounds averaging >1.8: tighten SliceBrief scope or add deterministic FC/IS checks before review.",
    );
  }
  const retryHeavy = records.filter((r) => safeNonNegInt(r.verifyAttempts) >= 2).length;
  if (totalRuns >= 3 && retryHeavy / totalRuns >= 0.4) {
    ruleCandidates.push(
      "40%+ of runs needed >=2 verify attempts: add faster Tier A slice test commands in .crucible.json.",
    );
  }
  if (tokens.measuredRuns >= 3 && cacheHitRatio !== null && cacheHitRatio < 0.5) {
    ruleCandidates.push(
      "Prompt cache hit ratio <50%: ensure builder thread is resumed across verify-fix retries and prune unused global skills.",
    );
  }

  const catchableTotals: Record<CatchableBy, number> = {
    type: 0,
    lint: 0,
    test: 0,
    runtime: 0,
    structure: 0,
    none: 0,
  };
  let taggedFindingsTotal = 0;
  for (const r of records) {
    if (!r.catchableByCounts) continue;
    for (const key of CATCHABLE_BY_VALUES) {
      const c = safeNonNegInt(r.catchableByCounts[key]);
      if (c > 0) {
        catchableTotals[key] += c;
        taggedFindingsTotal += c;
      }
    }
  }

  const guardCandidates: GuardCandidate[] = (
    ["type", "lint", "test", "runtime", "structure"] as const
  )
    .filter((k) => catchableTotals[k] >= 2)
    .map((k) => ({
      catchableBy: k,
      count: catchableTotals[k],
      sharePct:
        taggedFindingsTotal > 0 ? Number(((catchableTotals[k] / taggedFindingsTotal) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.catchableBy.localeCompare(b.catchableBy));

  if (guardCandidates.length > 0) {
    const top = guardCandidates[0]!;
    ruleCandidates.push(
      `Top tool-catchable review category: "${top.catchableBy}" (${top.count} findings, ${top.sharePct}% of tagged) — add a deterministic ${top.catchableBy} guard PR.`,
    );
  }

  return {
    totalRuns,
    approvedRuns,
    escalatedRuns,
    avgReviewRounds,
    cacheHitRatio,
    tokens,
    ruleCandidates,
    guardCandidates,
  };
}

/** "80%", or "unknown" when no run has measured tokens. */
export function formatCacheHit(ratio: number | null): string {
  return ratio === null ? "unknown" : `${Math.round(ratio * 100)}%`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The `crucible retro` text output. Unmeasured tokens print as unknown, never as 0. */
export function formatRetroSummary(summary: RetroSummary): readonly string[] {
  const lines = [
    `Runs: ${summary.totalRuns} (approved=${summary.approvedRuns}, escalated=${summary.escalatedRuns}) · avgReviewRounds=${summary.avgReviewRounds} · cacheHit=${formatCacheHit(summary.cacheHitRatio)}`,
  ];
  const t = summary.tokens;
  const unmeasured = t.unmeasuredRuns.none + t.unmeasuredRuns.error + t.unmeasuredRuns.unknown;
  const why = `(no agent threads: ${t.unmeasuredRuns.none}, query failed: ${t.unmeasuredRuns.error}, not recorded: ${t.unmeasuredRuns.unknown})`;
  if (summary.totalRuns > 0 && t.measuredRuns === 0) {
    lines.push(`Tokens: unknown for all ${plural(summary.totalRuns, "run")} ${why}`);
  } else if (t.measuredRuns > 0) {
    const measured = `Tokens: input=${t.input} cached=${t.cached} output=${t.output} from ${t.measuredRuns} of ${plural(summary.totalRuns, "run")}`;
    lines.push(unmeasured > 0 ? `${measured}; unknown for ${unmeasured} ${why}` : measured);
  }
  if (summary.ruleCandidates.length > 0) {
    lines.push("", "Rule candidates:", ...summary.ruleCandidates.map((c) => `  - ${c}`));
  }
  return lines;
}
