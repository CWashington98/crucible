import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildOperatorReport, queryT3TokensReadOnly } from "../src/core/report.js";
import type { RetroRunRecord } from "../src/core/retro.js";
import { runStandaloneSlice, type CliBuildContext } from "../src/core/runner.js";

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
