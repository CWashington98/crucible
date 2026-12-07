import { existsSync } from "node:fs";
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
 * Queries `$.turnTokenUsage` inside `payload_json` (never the cumulative
 * context-window snapshot `$.tokenUsage`) using parameterized placeholders.
 * Dynamically imports `node:sqlite` so non-SQLite commands stay compatible
 * with Node 22.0–22.12 without requiring `--experimental-sqlite`.
 */
export async function queryT3TokensReadOnly(
  dbPath: string,
  threadIds: readonly string[],
): Promise<
  | { readonly ok: true; readonly totals: TokenTotals; readonly turns: number }
  | { readonly ok: false; readonly error: string }
> {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `SQLite DB not found: ${dbPath}` };
  }
  const cleanIds = threadIds.map((id) => id.trim()).filter(Boolean);
  if (cleanIds.length === 0) {
    return { ok: false, error: "At least one thread ID is required when querying a T3 SQLite DB" };
  }

  let db: { prepare: (sql: string) => { all: (...params: string[]) => unknown[] }; close: () => void } | null = null;
  try {
    let DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => {
      prepare: (sql: string) => { all: (...params: string[]) => unknown[] };
      close: () => void;
    };
    try {
      ({ DatabaseSync } = await import("node:sqlite"));
    } catch (importErr) {
      return {
        ok: false,
        error: `Failed to load node:sqlite (${(importErr as Error).message}). Upgrade to Node >=22.13 or pass --experimental-sqlite.`,
      };
    }

    db = new DatabaseSync(dbPath, { readOnly: true });
    const placeholders = cleanIds.map(() => "?").join(", ");
    const stmt = db.prepare(
      `SELECT json_extract(payload_json, '$.turnTokenUsage') AS turn_usage_json FROM orchestration_v2_projection_provider_turns WHERE thread_id IN (${placeholders})`,
    );
    const rawRows = stmt.all(...cleanIds) as { turn_usage_json?: unknown }[];

    const parsed = rawRows.flatMap((r) => {
      if (typeof r.turn_usage_json !== "string") return [];
      try {
        const u = JSON.parse(r.turn_usage_json) as Record<string, unknown>;
        if (u.usageStatus === "unavailable") return [];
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
