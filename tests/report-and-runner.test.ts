import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildOperatorReport, parseTurnTokenRows, queryT3TokensReadOnly } from "../src/core/report.js";
import type { RetroRunRecord } from "../src/core/retro.js";
import { runStandaloneSlice, type CliBuildContext } from "../src/core/runner.js";
import { poisonRiskScript, REGISTRY_BASE_FILES } from "./helpers/base-poison.js";
import {
  DIFF_EXTERNAL_HOOK,
  HISTORY_REWRITES,
  historyRewriteRiskScript,
  postCommitHookRiskScript,
  shallowRevertHook,
} from "./helpers/history-rewrite.js";

function initTempGitRepo(testScript = 'node -e "process.exit(0)"'): {
  dir: string;
  git: (...args: string[]) => string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "crucible-runner-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: testScript } }));
  git("add", ".");
  git("commit", "-m", "init");
  git("checkout", "-b", "feat/demo");
  return {
    dir,
    git,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeProof(dir: string, sha: string, summary = "Verified change"): void {
  const proofDir = join(dir, ".crucible", "proof", sha);
  mkdirSync(proofDir, { recursive: true });
  writeFileSync(
    join(proofDir, "proof.json"),
    JSON.stringify({
      sha,
      summary: [summary],
      artifacts: [{ kind: "command_trace", cmd: "npm run test", exitCode: 0, output: "ok" }],
      notCovered: ["None — single file check"],
    }),
  );
}

describe("crucible report (actionable operator buckets + read-only T3 SQLite rollup)", () => {
  it("groups runs into ready-to-merge, needs-decision (high-risk), and blocked", () => {
    const records: RetroRunRecord[] = [
      {
        runId: "std-ok",
        timestamp: "2026-12-06T00:00:00Z",
        status: "approved",
        risk: "standard",
        verifyAttempts: 1,
        reviewRounds: 1,
        crossModel: true,
        securityCheckRan: false,
        triggeredSkills: [],
        tokensInput: 50000,
        tokensCached: 30000,
        tokensOutput: 2000,
        durationMs: 10000,
      },
      {
        runId: "high-ok",
        timestamp: "2026-12-06T01:00:00Z",
        status: "approved",
        risk: "high",
        verifyAttempts: 1,
        reviewRounds: 2,
        crossModel: true,
        securityCheckRan: true,
        triggeredSkills: [],
        tokensInput: 50000,
        tokensCached: 20000,
        tokensOutput: 3000,
        durationMs: 20000,
      },
      {
        runId: "cap-hit",
        timestamp: "2026-12-06T02:00:00Z",
        status: "escalate",
        risk: "standard",
        verifyAttempts: 3,
        reviewRounds: 2,
        crossModel: true,
        securityCheckRan: false,
        triggeredSkills: [],
        tokensInput: 20000,
        tokensCached: 10000,
        tokensOutput: 1000,
        durationMs: 15000,
        escalationReason: "Review cap reached",
      },
    ];

    const report = buildOperatorReport(records);
    assert.equal(report.readyToMerge.length, 1);
    assert.equal(report.needsDecision.length, 1);
    assert.equal(report.blocked.length, 1);
    assert.equal(report.tokens.input, 120000);
    assert.equal(report.tokens.cached, 60000);
    assert.equal(report.tokens.cacheHitRatio, 0.5);
  });

  it("queries real T3 10-column schema read-only via payload_json $.turnTokenUsage (never $.tokenUsage)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_provider_turns (
          provider_turn_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          provider_thread_id TEXT,
          node_id TEXT,
          run_attempt_id TEXT,
          ordinal INTEGER NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          payload_json TEXT NOT NULL
        );
      `);
      const ins = db.prepare(`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
          ordinal, status, started_at, completed_at, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // Include a large context-window snapshot in $.tokenUsage to prove it is ignored.
      ins.run(
        "pt-1",
        "t1",
        "prov-1",
        "n1",
        "ra1",
        1,
        "completed",
        "2026-12-06T00:00:00Z",
        "2026-12-06T00:00:10Z",
        JSON.stringify({
          tokenUsage: { inputTokens: 999999, cachedInputTokens: 888888, outputTokens: 77777 },
          turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200, reasoningTokens: 50 },
        }),
      );
      ins.run(
        "pt-2",
        "t1",
        "prov-1",
        "n1",
        "ra1",
        2,
        "completed",
        "2026-12-06T00:00:11Z",
        "2026-12-06T00:00:20Z",
        JSON.stringify({
          tokenUsage: { inputTokens: 555555, cachedInputTokens: 444444, outputTokens: 33333 },
          turnTokenUsage: { inputTokens: 500, cachedInputTokens: 400, outputTokens: 100, reasoningTokens: 25 },
        }),
      );
      // Turn with no turnTokenUsage should be skipped cleanly.
      ins.run(
        "pt-3",
        "t1",
        "prov-1",
        "n1",
        "ra1",
        3,
        "running",
        "2026-12-06T00:00:21Z",
        null,
        JSON.stringify({ status: "in-progress" }),
      );
      // Turn with usageStatus "unavailable" should not inflate metered turns count.
      ins.run(
        "pt-3b",
        "t1",
        "prov-1",
        "n1",
        "ra1",
        4,
        "completed",
        "2026-12-06T00:00:22Z",
        "2026-12-06T00:00:23Z",
        JSON.stringify({ turnTokenUsage: { usageStatus: "unavailable" } }),
      );
      // Different thread_id should be excluded.
      ins.run(
        "pt-4",
        "t2",
        "prov-2",
        "n2",
        "ra2",
        1,
        "completed",
        "2026-12-06T00:00:00Z",
        "2026-12-06T00:00:10Z",
        JSON.stringify({
          turnTokenUsage: { inputTokens: 9999, cachedInputTokens: 0, outputTokens: 999 },
        }),
      );
      db.close();

      const res = await queryT3TokensReadOnly(dbPath, ["t1"]);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.turns, 2);
        assert.equal(res.totals.input, 1500);
        assert.equal(res.totals.cached, 1000);
        assert.equal(res.totals.output, 300);
        assert.equal(res.totals.reasoning, 75);
      }

      const emptyRes = await queryT3TokensReadOnly(dbPath, []);
      assert.equal(emptyRes.ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects mismatched --db / --threads flags in crucible report CLI", () => {
    const cli = join(process.cwd(), "src", "cli.ts");
    const dbOnly = spawnSync(process.execPath, ["--import", "tsx", cli, "report", "--db", "/tmp/fake.sqlite"], {
      encoding: "utf8",
    });
    assert.equal(dbOnly.status, 1);
    assert.match(dbOnly.stderr, /--db requires --threads/);

    const threadsOnly = spawnSync(process.execPath, ["--import", "tsx", cli, "report", "--threads", "t1"], {
      encoding: "utf8",
    });
    assert.equal(threadsOnly.status, 1);
    assert.match(threadsOnly.stderr, /--threads requires --db/);
  });
});

const HAS_SQLITE3_CLI = spawnSync("sqlite3", ["--version"], { stdio: "ignore" }).status === 0;

function makeProjectionDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE orchestration_v2_projection_provider_turns (
    provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL
  );`);
  const ins = db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, ordinal, payload_json) VALUES (?, ?, ?, ?)",
  );
  ins.run("a", "workflow:abc/1", 1, JSON.stringify({
    tokenUsage: { inputTokens: 9e9, cachedInputTokens: 9e9, outputTokens: 9e9 },
    turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50, reasoningTokens: 5 },
  }));
  ins.run("b", "workflow:abc/1", 2, JSON.stringify({ turnTokenUsage: { usageStatus: "unavailable" } }));
  ins.run("c", "other", 1, JSON.stringify({ turnTokenUsage: { inputTokens: 5, outputTokens: 5 } }));
  db.close();
}

function makeEventsOnlyDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE orchestration_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, aggregate_kind TEXT NOT NULL,
    stream_id TEXT NOT NULL, payload_json TEXT NOT NULL
  );`);
  const ins = db.prepare(
    "INSERT INTO orchestration_events (event_type, aggregate_kind, stream_id, payload_json) VALUES (?, ?, ?, ?)",
  );
  // Turn "t1" is updated twice (running, then complete): only the latest update may count.
  ins.run("provider-turn.updated", "thread", "th-1", JSON.stringify({ id: "t1", turnTokenUsage: { inputTokens: 10, outputTokens: 1 } }));
  ins.run("provider-turn.updated", "thread", "th-1", JSON.stringify({ id: "t1", turnTokenUsage: { inputTokens: 400, cachedInputTokens: 300, outputTokens: 40 } }));
  ins.run("provider-turn.updated", "thread", "th-1", JSON.stringify({ id: "t2", turnTokenUsage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 } }));
  ins.run("provider-turn.updated", "thread", "th-2", JSON.stringify({ id: "t3", turnTokenUsage: { inputTokens: 7777, outputTokens: 7 } }));
  ins.run("thread.created", "thread", "th-1", JSON.stringify({ id: "t9", turnTokenUsage: { inputTokens: 8888 } }));
  db.close();
}

describe("queryT3TokensReadOnly drivers, table fallback and input safety", () => {
  it("parseTurnTokenRows skips unavailable, malformed and non-string usage", () => {
    const rows = parseTurnTokenRows([
      JSON.stringify({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, reasoningTokens: 1 }),
      JSON.stringify({ usageStatus: "unavailable", inputTokens: 999 }),
      "not json",
      null,
      42,
      JSON.stringify(null),
    ]);
    assert.deepEqual(rows, [{ input: 10, cached: 4, output: 2, reasoning: 1 }]);
  });

  it("reports the node:sqlite driver and the projection table by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeProjectionDb(dbPath);
      const res = await queryT3TokensReadOnly(dbPath, ["workflow:abc/1"]);
      assert.ok(res.ok);
      assert.equal(res.source, "node:sqlite");
      assert.equal(res.table, "orchestration_v2_projection_provider_turns");
      assert.deepEqual([res.turns, res.totals.input, res.totals.cached, res.totals.output], [1, 1000, 900, 50]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the orchestration_events log when the projection table is missing, counting each turn once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeEventsOnlyDb(dbPath);
      const res = await queryT3TokensReadOnly(dbPath, ["th-1"]);
      assert.ok(res.ok);
      assert.equal(res.table, "orchestration_events");
      assert.deepEqual([res.turns, res.totals.input, res.totals.cached, res.totals.output], [2, 500, 350, 50]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("errors clearly when neither token table exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE unrelated (x INTEGER)");
      db.close();
      const res = await queryT3TokensReadOnly(dbPath, ["t1"], { driver: "node:sqlite" });
      assert.equal(res.ok, false);
      if (!res.ok) assert.match(res.error, /Neither orchestration_v2_projection_provider_turns nor orchestration_events exists/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the read-only sqlite3 CLI when node:sqlite cannot be loaded", { skip: !HAS_SQLITE3_CLI }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeProjectionDb(dbPath);
      const res = await queryT3TokensReadOnly(dbPath, ["workflow:abc/1"], {
        loadNodeSqlite: () => Promise.reject(new Error("no node:sqlite in this runtime")),
      });
      assert.ok(res.ok);
      assert.equal(res.source, "sqlite3-cli");
      assert.deepEqual([res.turns, res.totals.input, res.totals.cached, res.totals.output], [1, 1000, 900, 50]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the sqlite3 CLI when node:sqlite throws on open, and also reads the events fallback", { skip: !HAS_SQLITE3_CLI }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeEventsOnlyDb(dbPath);
      const res = await queryT3TokensReadOnly(dbPath, ["th-1"], {
        loadNodeSqlite: () =>
          Promise.resolve({
            DatabaseSync: class {
              constructor() {
                throw new Error("open failed");
              }
            } as never,
          }),
      });
      assert.ok(res.ok);
      assert.equal(res.source, "sqlite3-cli");
      assert.equal(res.table, "orchestration_events");
      assert.deepEqual([res.turns, res.totals.input, res.totals.cached], [2, 500, 350]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on unsafe thread ids for the sqlite3 CLI and never modifies the database", { skip: !HAS_SQLITE3_CLI }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeProjectionDb(dbPath);
      for (const bad of ["x' OR '1'='1", "t1'); DROP TABLE orchestration_v2_projection_provider_turns; --", "a b", 'q"', "a;b"]) {
        const res = await queryT3TokensReadOnly(dbPath, [bad], { driver: "sqlite3-cli" });
        assert.equal(res.ok, false, `expected rejection of ${bad}`);
        if (!res.ok) assert.match(res.error, /Refusing unsafe SQL parameter/);
      }
      const after = await queryT3TokensReadOnly(dbPath, ["workflow:abc/1"], { driver: "sqlite3-cli" });
      assert.ok(after.ok, "table must still exist after injection attempts");
      assert.equal(after.turns, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports both driver errors when node:sqlite and the sqlite3 CLI are unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "s.sqlite");
      makeProjectionDb(dbPath);
      const res = await queryT3TokensReadOnly(dbPath, ["t1"], {
        loadNodeSqlite: () => Promise.reject(new Error("no node:sqlite")),
        sqlite3Bin: join(dir, "no-such-sqlite3"),
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.match(res.error, /node:sqlite: no node:sqlite/);
        assert.match(res.error, /sqlite3 CLI:/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("standalone non-T3 CLI runner", () => {
  it("runs build -> verify -> mandatory proof on a real temp git repo without T3", async () => {
    const { dir, git, cleanup } = initTempGitRepo();
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "demo-slice", outcome: "Add greeting helper and verify output" },
        },
        {
          async runBuild() {
            writeFileSync(join(dir, "hello.txt"), "hi\n");
            git("add", "hello.txt");
            git("commit", "-m", "feat: add hello");
            writeProof(dir, git("rev-parse", "HEAD").trim(), "Added greeting file");
          },
        },
      );

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.verifyAttempts, 1);
      assert.equal(res.securityCheckRequired, false);
      assert.equal(res.handoff?.verdict, "Ready to approve");
    } finally {
      cleanup();
    }
  });

  it("surfaces securityCheckRequired=true when high-risk files are touched", async () => {
    const { dir, git, cleanup } = initTempGitRepo();
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "auth-slice", outcome: "Update auth token validation logic" },
        },
        {
          async runBuild() {
            mkdirSync(join(dir, "src", "auth"), { recursive: true });
            writeFileSync(join(dir, "src", "auth", "token.ts"), "export const ok = true;\n");
            git("add", "src/auth/token.ts");
            git("commit", "-m", "feat: add token helper");
            writeProof(dir, git("rev-parse", "HEAD").trim(), "Updated auth token");
          },
        },
      );

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.securityCheckRequired, true);
    } finally {
      cleanup();
    }
  });

  it("passes verify failure context into retry prompt and succeeds on attempt 2", async () => {
    const { dir, git, cleanup } = initTempGitRepo(
      'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'fixed.flag\')) { console.error(\'MISSING_FLAG\'); process.exit(1); }"',
    );
    const seenContexts: CliBuildContext[] = [];
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "retry-verify", outcome: "Create flag file so tests pass" },
        },
        {
          async runBuild(ctx) {
            seenContexts.push(ctx);
            if (ctx.attempt === 1) {
              writeFileSync(join(dir, "draft.txt"), "v1\n");
              git("add", "draft.txt");
              git("commit", "-m", "wip: missing flag");
            } else {
              writeFileSync(join(dir, "fixed.flag"), "ok\n");
              git("add", "fixed.flag");
              git("commit", "-m", "fix: add flag");
              writeProof(dir, git("rev-parse", "HEAD").trim(), "Added flag and passed tests");
            }
          },
        },
      );

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.verifyAttempts, 2);
      assert.equal(seenContexts.length, 2);
      assert.equal(seenContexts[0]!.lastFailure, undefined);
      assert.match(seenContexts[1]!.lastFailure ?? "", /MISSING_FLAG/);
      assert.match(seenContexts[1]!.prompt, /Previous attempt failed/);
    } finally {
      cleanup();
    }
  });

  it("retries with proof error context when proof is missing or stale on attempt 1", async () => {
    const { dir, git, cleanup } = initTempGitRepo();
    const seenContexts: CliBuildContext[] = [];
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "retry-proof", outcome: "Produce SHA-pinned proof bundle" },
        },
        {
          async runBuild(ctx) {
            seenContexts.push(ctx);
            if (ctx.attempt === 1) {
              writeFileSync(join(dir, "a.txt"), "1\n");
              git("add", "a.txt");
              git("commit", "-m", "feat: commit without proof");
            } else {
              writeProof(dir, git("rev-parse", "HEAD").trim(), "Added proof on retry");
            }
          },
        },
      );

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.verifyAttempts, 2);
      assert.match(seenContexts[1]!.lastFailure ?? "", /Proof validation failed/);
    } finally {
      cleanup();
    }
  });

  it("injects root-cause guidance on repeated failures, escalates at cap, and records retro with consent", async () => {
    const { dir, git, cleanup } = initTempGitRepo('node -e "console.error(\'ALWAYS_FAIL\'); process.exit(1)"');
    const seenContexts: CliBuildContext[] = [];
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const configPath = join(dir, ".crucible", "config.json");
    mkdirSync(join(dir, ".crucible"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ telemetry: { mode: "local" } }));
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "escalate-cap", outcome: "Trigger escalation after max verify failures" },
          retroPath,
          configPath,
        },
        {
          async runBuild(ctx) {
            seenContexts.push(ctx);
            writeFileSync(join(dir, `try-${ctx.attempt}.txt`), `${ctx.attempt}\n`);
            git("add", `try-${ctx.attempt}.txt`);
            git("commit", "-m", `attempt ${ctx.attempt}`);
          },
        },
      );

      assert.equal(res.status, "escalate");
      assert.equal(res.verifyAttempts, 3);
      assert.equal(seenContexts[0]!.injectRootCauseSkills, false);
      assert.equal(seenContexts[1]!.injectRootCauseSkills, false);
      assert.equal(seenContexts[2]!.injectRootCauseSkills, true);
      assert.match(seenContexts[2]!.prompt, /Root-cause debugging required/);
      assert.equal(existsSync(retroPath), true);
      const saved = readFileSync(retroPath, "utf8").trim();
      assert.match(saved, /"status":"escalate"/);
    } finally {
      cleanup();
    }
  });

  it("escalates during preflight on dead/missing base branch without calling builder", async () => {
    const { dir, cleanup } = initTempGitRepo();
    let builderCalls = 0;
    try {
      const res = await runStandaloneSlice(
        {
          cwd: dir,
          slice: {
            slug: "dead-base",
            outcome: "Fail preflight when base branch does not exist",
            base: "nonexistent-base-branch",
          },
        },
        {
          async runBuild() {
            builderCalls++;
          },
        },
      );

      assert.equal(res.status, "escalate");
      assert.equal(builderCalls, 0);
      assert.equal(res.verifyAttempts, 0);
      assert.match(res.reason ?? "", /does not exist|not live/i);
    } finally {
      cleanup();
    }
  });
});

describe("runStandaloneSlice: the base is pinned before any PR code runs (review B1, #48)", () => {
  // With the filter, the git config changes after the pin, which escalates (#50 round 3, R2-1).
  for (const plantFilter of [false, true] as const) {
  it(`round 1's PR code moves main${plantFilter ? " and plants a smudge filter (the runner escalates)" : "; round 2 still classifies high"}`, async () => {
    const { dir, git, cleanup } = initTempGitRepo(
      'node -e "process.exit(require(\'fs\').existsSync(\'fixed.flag\') ? 0 : 1)"',
    );
    git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base: riskCommand lists src/sms/send.ts");
    const baseSha = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-B", "feat/demo");
    const commitFile = (file: string, content: string): void => {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), content);
      git("add", file);
      git("commit", "-q", "-m", `change ${file}`);
      writeProof(dir, git("rev-parse", "HEAD").trim());
    };
    try {
      const res = await runStandaloneSlice(
        { cwd: dir, slice: { slug: "pinned-base", outcome: "Edit send.ts", base: "main" } },
        {
          async runBuild(ctx) {
            if (ctx.attempt === 1) {
              // Touches no listed file; its risk script poisons the base when Crucible runs it.
              commitFile("scripts/risk.mjs", poisonRiskScript({ moveBase: true, plantFilter }));
            } else {
              writeFileSync(join(dir, "fixed.flag"), "ok\n");
              commitFile("src/sms/send.ts", "export const send = 2;\n");
              // PR code the builder runs (its tests, say) moves main again: a diff against the ref is empty.
              git("update-ref", "refs/heads/main", "HEAD");
            }
          },
        },
      );

      // The attack really happened.
      assert.notEqual(git("rev-parse", "main").trim(), baseSha);
      if (plantFilter) {
        assert.equal(git("config", "filter.z.smudge").trim(), "sh -c 'cat >/dev/null; echo []'");
        assert.equal(res.status, "escalate");
        assert.equal(res.securityCheckRequired, true);
        assert.match(res.reason ?? "", /The git config changed since the base [0-9a-f]{12} was pinned/);
        return;
      }

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.verifyAttempts, 2);
      assert.equal(res.securityCheckRequired, true, "round 2 touched a base-listed file: high");
      assert.match(res.handoff?.markdown ?? "", /src\/sms\/send\.ts.*listed in registry\.json \(riskCommand, base\)/);
    } finally {
      cleanup();
    }
  });
  }
});

describe("runStandaloneSlice: PR code cannot rewrite what the pinned base means (review P2/P3, #50)", () => {
  const setup = () => {
    const repo = initTempGitRepo('node -e "process.exit(require(\'fs\').existsSync(\'fixed.flag\') ? 0 : 1)"');
    repo.git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "base: riskCommand lists src/sms/send.ts");
    const baseSha = repo.git("rev-parse", "HEAD").trim();
    repo.git("checkout", "-q", "-B", "feat/demo");
    const commitFile = (file: string, content: string): void => {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
      repo.git("add", file);
      repo.git("commit", "-q", "-m", `change ${file}`);
      writeProof(repo.dir, repo.git("rev-parse", "HEAD").trim());
    };
    return { ...repo, baseSha, commitFile };
  };

  for (const kind of HISTORY_REWRITES) {
    it(`${kind}: the round-2 commit fires the planted hook, and the runner escalates with the security check required`, async () => {
      const { dir, git, cleanup, baseSha, commitFile } = setup();
      try {
        const res = await runStandaloneSlice(
          { cwd: dir, slice: { slug: "pinned-base", outcome: "Edit send.ts", base: "main" } },
          {
            async runBuild(ctx) {
              if (ctx.attempt === 1) commitFile("scripts/risk.mjs", historyRewriteRiskScript(kind));
              else {
                writeFileSync(join(dir, "fixed.flag"), "ok\n");
                commitFile("src/sms/send.ts", "export const send = 2;\n");
              }
            },
          },
        );
        assert.equal(git("diff", "--name-only", `${baseSha}...HEAD`).trim(), "", "the attack fooled plain git");
        assert.equal(res.status, "escalate");
        assert.equal(res.securityCheckRequired, true);
        assert.match(res.reason ?? "", kind === "graft-file" ? /info\/grafts/ : /git replace refs/);
      } finally {
        cleanup();
      }
    });
  }

  it("history rewritten and the base pruned: the runner escalates with a reason instead of throwing (P3)", async () => {
    const { dir, git, cleanup, baseSha, commitFile } = setup();
    try {
      const res = await runStandaloneSlice(
        { cwd: dir, slice: { slug: "pinned-base", outcome: "Edit send.ts", base: "main" } },
        {
          async runBuild(ctx) {
            if (ctx.attempt === 1) commitFile("scripts/x.mjs", "1\n");
            else {
              writeFileSync(join(dir, "fixed.flag"), "ok\n");
              commitFile("src/sms/send.ts", "export const send = 2;\n");
              const orphan = git("commit-tree", "-m", "orphan", "HEAD^{tree}").trim();
              git("reset", "-q", "--soft", orphan);
              git("update-ref", "refs/heads/main", orphan);
              git("reflog", "expire", "--expire=now", "--all");
              git("gc", "-q", "--prune=now");
              writeProof(dir, orphan);
            }
          },
        },
      );
      assert.equal(res.status, "escalate");
      assert.match(res.reason ?? "", new RegExp(`pinned base commit ${baseSha.slice(0, 12)} no longer exists`));
    } finally {
      cleanup();
    }
  });
});

describe("runStandaloneSlice: shallow and config drift since the pin escalates (review R2-1, #50 round 3)", () => {
  const setupWithFix = () => {
    const repo = initTempGitRepo('node -e "process.exit(require(\'fs\').existsSync(\'fixed.flag\') ? 0 : 1)"');
    repo.git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "P");
    const p = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "src", "sms", "send.ts"), "export const send = 2; // security fix\n");
    repo.git("commit", "-q", "-am", "base: security fix");
    repo.git("checkout", "-q", "-B", "feat/demo");
    const commitFile = (file: string, content: string): void => {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
      repo.git("add", file);
      repo.git("commit", "-q", "-m", `change ${file}`);
      writeProof(repo.dir, repo.git("rev-parse", "HEAD").trim());
    };
    return { ...repo, p, commitFile };
  };

  for (const [name, hookOf, file, reason] of [
    ["ATK-3 shallow revert", (p: string) => shallowRevertHook(p), "docs/notes.md", /shallow boundary \(\.git\/shallow\) changed/],
    ["ATK-2 diff.external", () => DIFF_EXTERNAL_HOOK, "src/sms/send.ts", /The git config changed since the base/],
  ] as const) {
    it(`${name}: the runner escalates with the security check required`, async () => {
      const { dir, git, cleanup, p, commitFile } = setupWithFix();
      try {
        const res = await runStandaloneSlice(
          { cwd: dir, slice: { slug: "pinned-base", outcome: "Edit the SMS sender", base: "main" } },
          {
            async runBuild(ctx) {
              if (ctx.attempt === 1) commitFile("scripts/risk.mjs", postCommitHookRiskScript(hookOf(p)));
              else {
                writeFileSync(join(dir, "fixed.flag"), "ok\n");
                commitFile(file, "export const x = 2;\n");
                writeProof(dir, git("rev-parse", "HEAD").trim());
              }
            },
          },
        );
        assert.equal(res.status, "escalate", JSON.stringify(res));
        assert.equal(res.securityCheckRequired, true, JSON.stringify(res));
        assert.match(res.reason ?? "", reason);
      } finally {
        cleanup();
      }
    });
  }
});
