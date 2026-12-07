import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildOperatorReport, queryT3TokensReadOnly } from "../src/core/report.js";
import type { RetroRunRecord } from "../src/core/retro.js";
import { runStandaloneSlice } from "../src/core/runner.js";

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

  it("queries T3 SQLite read-only and matches hand-summed per-thread token totals", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-sqlite-"));
    try {
      const dbPath = join(dir, "statev2.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_provider_turns (
          thread_id TEXT NOT NULL,
          token_usage_json TEXT
        );
      `);
      const ins = db.prepare(
        "INSERT INTO orchestration_v2_projection_provider_turns (thread_id, token_usage_json) VALUES (?, ?)",
      );
      ins.run("t1", JSON.stringify({ inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200, reasoningTokens: 50 }));
      ins.run("t1", JSON.stringify({ inputTokens: 500, cachedInputTokens: 400, outputTokens: 100, reasoningTokens: 25 }));
      ins.run("t2", JSON.stringify({ inputTokens: 9999, cachedInputTokens: 0, outputTokens: 999 }));
      db.close();

      const res = queryT3TokensReadOnly(dbPath, ["t1"]);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.turns, 2);
        assert.equal(res.totals.input, 1500);
        assert.equal(res.totals.cached, 1000);
        assert.equal(res.totals.output, 300);
        assert.equal(res.totals.reasoning, 75);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("standalone non-T3 CLI runner", () => {
  it("runs build -> verify -> mandatory proof on a real temp git repo without T3", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-runner-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "demo", scripts: { test: "node -e \"process.exit(0)\"" } }),
      );
      git("add", ".");
      git("commit", "-m", "init");
      git("checkout", "-b", "feat/demo");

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
            const sha = git("rev-parse", "HEAD").trim();
            const proofDir = join(dir, ".crucible", "proof", sha);
            mkdirSync(proofDir, { recursive: true });
            writeFileSync(
              join(proofDir, "proof.json"),
              JSON.stringify({
                sha,
                summary: ["Added greeting file"],
                artifacts: [{ kind: "command_trace", cmd: "npm run test", exitCode: 0, output: "ok" }],
                notCovered: ["None — single file check"],
              }),
            );
          },
        },
      );

      assert.equal(res.status, "ready-for-review");
      assert.equal(res.verifyAttempts, 1);
      assert.equal(res.handoff?.verdict, "Ready to approve");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
