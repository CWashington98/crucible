import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { RetroRunRecord } from "./retro.js";

export type ActionableBucket = "ready-to-merge" | "blocked" | "needs-decision";

export interface ActionableItem {
  readonly runId: string;
  readonly bucket: ActionableBucket;
  readonly risk: RetroRunRecord["risk"];
  readonly reviewRounds: number;
  readonly reason: string;
}

export interface TokenTotals {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheHitRatio: number;
}

export interface OperatorReport {
  readonly totalRuns: number;
  readonly readyToMerge: readonly ActionableItem[];
  readonly blocked: readonly ActionableItem[];
  readonly needsDecision: readonly ActionableItem[];
  readonly tokens: TokenTotals;
}

function safeInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function aggregateTokenRows(
  rows: readonly {
    readonly input?: unknown;
    readonly cached?: unknown;
    readonly output?: unknown;
    readonly reasoning?: unknown;
  }[],
): TokenTotals {
  let input = 0;
  let cached = 0;
  let output = 0;
  let reasoning = 0;

  for (const row of rows) {
    input += safeInt(row.input);
    cached += safeInt(row.cached);
    output += safeInt(row.output);
    reasoning += safeInt(row.reasoning);
  }

  const cacheHitRatio = input > 0 ? Number((cached / input).toFixed(3)) : 0;
  return { input, cached, output, reasoning, cacheHitRatio };
}

/**
 * Reads per-turn token usage from a T3 SQLite DB strictly read-only.
 * Uses parameterized placeholders so thread IDs can never inject SQL.
 */
export function queryT3TokensReadOnly(
  dbPath: string,
  threadIds: readonly string[],
): { readonly ok: true; readonly totals: TokenTotals; readonly turns: number } | { readonly ok: false; readonly error: string } {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `SQLite DB not found: ${dbPath}` };
  }
  if (threadIds.length === 0) {
    return { ok: true, totals: aggregateTokenRows([]), turns: 0 };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const placeholders = threadIds.map(() => "?").join(", ");
    const stmt = db.prepare(
      `SELECT token_usage_json FROM orchestration_v2_projection_provider_turns WHERE thread_id IN (${placeholders})`,
    );
    const rawRows = stmt.all(...threadIds) as { token_usage_json?: unknown }[];

    const parsed = rawRows.flatMap((r) => {
      if (typeof r.token_usage_json !== "string") return [];
      try {
        const u = JSON.parse(r.token_usage_json) as Record<string, unknown>;
        return [
          {
            input: u.inputTokens ?? u.input ?? 0,
            cached: u.cachedInputTokens ?? u.cached ?? u.cacheReadInputTokens ?? 0,
            output: u.outputTokens ?? u.output ?? 0,
            reasoning: u.reasoningTokens ?? u.reasoning ?? 0,
          },
        ];
      } catch {
        return [];
      }
    });

    return { ok: true, totals: aggregateTokenRows(parsed), turns: parsed.length };
  } catch (err) {
    return { ok: false, error: `Failed to query T3 SQLite DB: ${(err as Error).message}` };
  } finally {
    db?.close();
  }
}

export function buildOperatorReport(
  records: readonly RetroRunRecord[],
  overrideTokens?: TokenTotals,
): OperatorReport {
  const readyToMerge: ActionableItem[] = [];
  const blocked: ActionableItem[] = [];
  const needsDecision: ActionableItem[] = [];

  for (const r of records) {
    if (r.status === "approved") {
      if (r.risk === "high") {
        needsDecision.push({
          runId: r.runId,
          bucket: "needs-decision",
          risk: r.risk,
          reviewRounds: r.reviewRounds,
          reason: "Approved high-risk change — requires engineer sign-off before merge",
        });
      } else {
        readyToMerge.push({
          runId: r.runId,
          bucket: "ready-to-merge",
          risk: r.risk,
          reviewRounds: r.reviewRounds,
          reason: `Approved in ${r.reviewRounds} review round(s)`,
        });
      }
    } else {
      blocked.push({
        runId: r.runId,
        bucket: "blocked",
        risk: r.risk,
        reviewRounds: r.reviewRounds,
        reason: r.escalationReason ?? "Escalated for engineer review",
      });
    }
  }

  const tokens =
    overrideTokens ??
    aggregateTokenRows(
      records.map((r) => ({
        input: r.tokensInput,
        cached: r.tokensCached,
        output: r.tokensOutput,
      })),
    );

  return {
    totalRuns: records.length,
    readyToMerge,
    blocked,
    needsDecision,
    tokens,
  };
}
