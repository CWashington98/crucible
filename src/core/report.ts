import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { summarizeRetroTokens, type LoadedRetroRunRecord } from "./retro.js";

export type ActionableBucket = "ready-to-merge" | "blocked" | "needs-decision";

export interface ActionableItem {
  readonly runId: string;
  readonly bucket: ActionableBucket;
  readonly risk: LoadedRetroRunRecord["risk"];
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

export type TokenQuerySource = "node:sqlite" | "sqlite3-cli";

export type TokenQueryResult =
  | {
      readonly ok: true;
      readonly totals: TokenTotals;
      readonly turns: number;
      readonly source: TokenQuerySource;
      /** Which table the usage rows came from. */
      readonly table: "orchestration_v2_projection_provider_turns" | "orchestration_events";
    }
  | { readonly ok: false; readonly error: string };

export interface TokenQueryOptions {
  /** Force one driver instead of trying node:sqlite first. */
  readonly driver?: "auto" | TokenQuerySource;
  /** Test seam: replaces the dynamic `import("node:sqlite")`. */
  readonly loadNodeSqlite?: () => Promise<NodeSqliteModule>;
  /** Path or name of the sqlite3 executable (defaults to `sqlite3` on PATH). */
  readonly sqlite3Bin?: string;
}

interface NodeSqliteModule {
  readonly DatabaseSync: new (
    path: string,
    opts?: { readOnly?: boolean },
  ) => {
    prepare: (sql: string) => { all: (...params: string[]) => unknown[] };
    close: () => void;
  };
}

/** Runs one read-only SELECT with string parameters and returns its rows. */
type RowReader = (sql: string, params: readonly string[]) => readonly Record<string, unknown>[];

const PROJECTION_TABLE = "orchestration_v2_projection_provider_turns";
const EVENTS_TABLE = "orchestration_events";

/** Thread IDs are interpolated into SQL on the CLI path, so anything outside this set is refused. */
const SAFE_THREAD_ID = /^[a-zA-Z0-9:_./%-]+$/;

/**
 * Turns raw `$.turnTokenUsage` JSON strings into numeric rows. Rows with
 * `usageStatus: "unavailable"` and unparseable rows are skipped.
 */
export function parseTurnTokenRows(
  rawUsageJson: readonly unknown[],
): readonly { input: unknown; cached: unknown; output: unknown; reasoning: unknown }[] {
  return rawUsageJson.flatMap((raw) => {
    if (typeof raw !== "string") return [];
    try {
      const u = JSON.parse(raw) as Record<string, unknown> | null;
      if (!u || typeof u !== "object" || u.usageStatus === "unavailable") return [];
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
}

function turnUsageSql(table: typeof PROJECTION_TABLE | typeof EVENTS_TABLE, placeholders: string): string {
  if (table === PROJECTION_TABLE) {
    return `SELECT json_extract(payload_json, '$.turnTokenUsage') AS turn_usage_json FROM ${PROJECTION_TABLE} WHERE thread_id IN (${placeholders})`;
  }
  // The event log keeps every update of a turn; count only the latest update per turn id.
  return (
    `SELECT json_extract(e.payload_json, '$.turnTokenUsage') AS turn_usage_json FROM ${EVENTS_TABLE} e ` +
    `WHERE e.event_type = 'provider-turn.updated' AND e.aggregate_kind = 'thread' AND e.stream_id IN (${placeholders}) ` +
    `AND e.sequence = (SELECT MAX(e2.sequence) FROM ${EVENTS_TABLE} e2 WHERE e2.event_type = 'provider-turn.updated' ` +
    `AND e2.aggregate_kind = 'thread' AND e2.stream_id = e.stream_id ` +
    `AND json_extract(e2.payload_json, '$.id') = json_extract(e.payload_json, '$.id'))`
  );
}

function readTurnUsage(
  read: RowReader,
  cleanIds: readonly string[],
): {
  readonly table: typeof PROJECTION_TABLE | typeof EVENTS_TABLE;
  readonly rows: ReturnType<typeof parseTurnTokenRows>;
} {
  const hasTable = (name: string): boolean =>
    read("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]).length > 0;
  const table = hasTable(PROJECTION_TABLE) ? PROJECTION_TABLE : EVENTS_TABLE;
  if (table === EVENTS_TABLE && !hasTable(EVENTS_TABLE)) {
    throw new Error(`Neither ${PROJECTION_TABLE} nor ${EVENTS_TABLE} exists in this database`);
  }
  const placeholders = cleanIds.map(() => "?").join(", ");
  const rows = read(turnUsageSql(table, placeholders), cleanIds);
  return { table, rows: parseTurnTokenRows(rows.map((r) => r.turn_usage_json)) };
}

async function nodeSqliteReader(
  dbPath: string,
  load: () => Promise<NodeSqliteModule>,
): Promise<{ readonly read: RowReader; readonly close: () => void }> {
  const { DatabaseSync } = await load();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return {
    read: (sql, params) => db.prepare(sql).all(...params) as Record<string, unknown>[],
    close: () => db.close(),
  };
}

/** Reads through the `sqlite3` CLI in read-only mode; parameters are inlined after validation. */
function sqlite3CliReader(dbPath: string, bin: string): RowReader {
  if (dbPath.startsWith("-")) {
    throw new Error(`Refusing database path that looks like a CLI option: ${dbPath}`);
  }
  return (sql, params) => {
    let i = 0;
    const inlined = sql.replace(/\?/g, () => {
      const value = params[i++];
      if (value === undefined || !SAFE_THREAD_ID.test(value)) {
        throw new Error(`Refusing unsafe SQL parameter for sqlite3 CLI: ${JSON.stringify(value)}`);
      }
      return `'${value}'`;
    });
    const stdout = execFileSync(bin, ["-readonly", "-json", dbPath, inlined], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return stdout ? (JSON.parse(stdout) as Record<string, unknown>[]) : [];
  };
}

/**
 * Reads per-turn token usage from a T3 SQLite DB strictly read-only.
 * Queries `$.turnTokenUsage` inside `payload_json` (never the cumulative
 * context-window snapshot `$.tokenUsage`). Prefers the projection table and
 * falls back to the event log when the projection table is absent.
 * Dynamically imports `node:sqlite` so non-SQLite commands stay compatible
 * with Node 22.0–22.12 without requiring `--experimental-sqlite`; when that
 * driver is unavailable or throws, it retries through the read-only `sqlite3` CLI.
 */
export async function queryT3TokensReadOnly(
  dbPath: string,
  threadIds: readonly string[],
  opts: TokenQueryOptions = {},
): Promise<TokenQueryResult> {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `SQLite DB not found: ${dbPath}` };
  }
  const cleanIds = threadIds.map((id) => id.trim()).filter(Boolean);
  if (cleanIds.length === 0) {
    return { ok: false, error: "At least one thread ID is required when querying a T3 SQLite DB" };
  }

  const driver = opts.driver ?? "auto";
  const finish = (source: TokenQuerySource, usage: ReturnType<typeof readTurnUsage>): TokenQueryResult => ({
    ok: true,
    totals: aggregateTokenRows(usage.rows),
    turns: usage.rows.length,
    source,
    table: usage.table,
  });

  let nodeError: string | undefined;
  if (driver !== "sqlite3-cli") {
    let handle: Awaited<ReturnType<typeof nodeSqliteReader>> | null = null;
    try {
      handle = await nodeSqliteReader(
        dbPath,
        opts.loadNodeSqlite ?? (() => import("node:sqlite") as unknown as Promise<NodeSqliteModule>),
      );
      return finish("node:sqlite", readTurnUsage(handle.read, cleanIds));
    } catch (err) {
      nodeError = (err as Error).message;
    } finally {
      handle?.close();
    }
    if (driver === "node:sqlite") {
      return { ok: false, error: `Failed to query T3 SQLite DB via node:sqlite: ${nodeError}` };
    }
  }

  try {
    const read = sqlite3CliReader(dbPath, opts.sqlite3Bin ?? "sqlite3");
    return finish("sqlite3-cli", readTurnUsage(read, cleanIds));
  } catch (err) {
    const cliError = (err as Error).message;
    return {
      ok: false,
      error: nodeError
        ? `Failed to query T3 SQLite DB (node:sqlite: ${nodeError}; sqlite3 CLI: ${cliError})`
        : `Failed to query T3 SQLite DB via sqlite3 CLI: ${cliError}`,
    };
  }
}

export function buildOperatorReport(
  records: readonly LoadedRetroRunRecord[],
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

  // Runs whose tokens were never measured add nothing; they are not counted as 0-token runs.
  const measured = summarizeRetroTokens(records);
  const tokens = overrideTokens ?? aggregateTokenRows([measured]);

  return {
    totalRuns: records.length,
    readyToMerge,
    blocked,
    needsDecision,
    tokens,
  };
}
