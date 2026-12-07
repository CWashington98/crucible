import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RiskLevel } from "./slice.js";

export type TelemetryMode = "local" | "custom" | "public-anonymous" | "off";

export interface TelemetryConfig {
  readonly mode: TelemetryMode;
  readonly customTarget?: string;
}

export interface RetroRunRecord {
  readonly runId: string;
  readonly timestamp: string;
  readonly status: "approved" | "escalate";
  readonly risk: RiskLevel;
  readonly verifyAttempts: number;
  readonly reviewRounds: number;
  readonly crossModel: boolean;
  readonly securityCheckRan: boolean;
  readonly triggeredSkills: readonly string[];
  readonly tokensInput: number;
  readonly tokensCached: number;
  readonly tokensOutput: number;
  readonly durationMs: number;
  readonly escalationReason?: string;
}

/**
 * Strictly allowlisted numeric/enum payload safe for opt-in aggregate telemetry.
 * Free-text strings (code, diffs, prompts, repo names, paths, PII) can never pass.
 */
export interface PublicTelemetryEvent {
  readonly schemaVersion: 1;
  readonly status: "approved" | "escalate";
  readonly risk: RiskLevel;
  readonly verifyAttempts: number;
  readonly reviewRounds: number;
  readonly crossModel: boolean;
  readonly securityCheckRan: boolean;
  readonly triggeredSkillCount: number;
  readonly tokensInput: number;
  readonly tokensCached: number;
  readonly tokensOutput: number;
  readonly durationMs: number;
}

export interface RetroSummary {
  readonly totalRuns: number;
  readonly approvedRuns: number;
  readonly escalatedRuns: number;
  readonly avgReviewRounds: number;
  readonly cacheHitRatio: number;
  readonly ruleCandidates: readonly string[];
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

  return {
    schemaVersion: 1,
    status,
    risk,
    verifyAttempts: Math.max(0, Math.floor(Number(record.verifyAttempts) || 0)),
    reviewRounds: Math.max(0, Math.floor(Number(record.reviewRounds) || 0)),
    crossModel: Boolean(record.crossModel),
    securityCheckRan: Boolean(record.securityCheckRan),
    triggeredSkillCount: Array.isArray(record.triggeredSkills) ? record.triggeredSkills.length : 0,
    tokensInput: Math.max(0, Math.floor(Number(record.tokensInput) || 0)),
    tokensCached: Math.max(0, Math.floor(Number(record.tokensCached) || 0)),
    tokensOutput: Math.max(0, Math.floor(Number(record.tokensOutput) || 0)),
    durationMs: Math.max(0, Math.floor(Number(record.durationMs) || 0)),
  };
}

export function appendRetroRecord(filePath: string, record: RetroRunRecord): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

export function readRetroRecords(filePath: string): readonly RetroRunRecord[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as RetroRunRecord];
      } catch {
        return [];
      }
    });
}

export function summarizeRetro(records: readonly RetroRunRecord[]): RetroSummary {
  const totalRuns = records.length;
  const approvedRuns = records.filter((r) => r.status === "approved").length;
  const escalatedRuns = totalRuns - approvedRuns;

  const totalRounds = records.reduce((sum, r) => sum + r.reviewRounds, 0);
  const totalInput = records.reduce((sum, r) => sum + r.tokensInput, 0);
  const totalCached = records.reduce((sum, r) => sum + r.tokensCached, 0);

  const avgReviewRounds = totalRuns > 0 ? Number((totalRounds / totalRuns).toFixed(2)) : 0;
  const cacheHitRatio = totalInput > 0 ? Number((totalCached / totalInput).toFixed(3)) : 0;

  const ruleCandidates: string[] = [];
  if (totalRuns >= 3 && avgReviewRounds > 1.8) {
    ruleCandidates.push(
      "Review rounds averaging >1.8: tighten SliceBrief scope or add deterministic FC/IS checks before review.",
    );
  }
  const retryHeavy = records.filter((r) => r.verifyAttempts >= 2).length;
  if (totalRuns >= 3 && retryHeavy / totalRuns >= 0.4) {
    ruleCandidates.push(
      "40%+ of runs needed >=2 verify attempts: add faster Tier A slice test commands in .crucible.json.",
    );
  }
  if (totalRuns >= 3 && totalInput > 0 && cacheHitRatio < 0.5) {
    ruleCandidates.push(
      "Prompt cache hit ratio <50%: ensure builder thread is resumed across verify-fix retries and prune unused global skills.",
    );
  }

  return {
    totalRuns,
    approvedRuns,
    escalatedRuns,
    avgReviewRounds,
    cacheHitRatio,
    ruleCandidates,
  };
}
