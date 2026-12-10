import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRetroRecords } from "../src/core/retro.js";
import {
  buildReviewerPrompt,
  createCrucibleChangeWorkflow,
  extractThreadId,
  renderActiveSkills,
  resolveT3DbPath,
  type ChangeWorkflowPayload,
} from "../src/workflows/change.js";
import { getChangedFiles } from "../src/core/git.js";
import { parseSkillMarkdown } from "../src/core/skills.js";
import type { ReviewPacket } from "../src/core/review.js";
import { poisonRiskScript, REGISTRY_BASE_FILES } from "./helpers/base-poison.js";
import {
  DIFF_EXTERNAL_HOOK,
  HISTORY_REWRITES,
  historyRewriteRiskScript,
  INFO_ATTRIBUTES_HOOK,
  postCommitHookRiskScript,
  SELF_CLEANING_REPLACE_HOOK,
  shallowRevertHook,
} from "./helpers/history-rewrite.js";

type FakeStepEffect =
  | { readonly kind: "sync"; readonly fn: () => unknown }
  | { readonly kind: "promise"; readonly fn: () => Promise<unknown> }
  | { readonly kind: "step"; readonly name: string; readonly inner: FakeStepEffect }
  | { readonly kind: "agent"; readonly name: string; readonly spec: FakeAgentSpec };

interface FakeAgentSpec {
  readonly brief: string;
  readonly thread?: string;
  readonly project?: string;
  readonly timeout?: string;
}

interface FakeWorkflowMeta {
  readonly version: number;
  readonly payload: Record<string, unknown>;
}

function makeEffect<A>(effect: FakeStepEffect): { [Symbol.iterator](): Generator<FakeStepEffect, A, unknown> } {
  return {
    *[Symbol.iterator]() {
      return (yield effect) as A;
    },
  };
}

async function runWorkflowWithFakeRuntime(
  payload: ChangeWorkflowPayload,
  onAgent: (
    name: string,
    brief: string,
    spec: FakeAgentSpec,
  ) => {
    readonly threadId?: string;
    readonly thread?: string | { readonly threadId?: string; readonly id?: string };
    readonly value: unknown;
  },
  hooks?: {
    readonly onRegistered?: (meta: FakeWorkflowMeta) => void;
    readonly onStep?: (name: string, innerKind: FakeStepEffect["kind"]) => void;
    readonly onStepResult?: (name: string, value: unknown) => void;
  },
): Promise<{ readonly status: string; readonly verdict: string; readonly headSha: string | null; readonly brief: string }> {
  const captured: {
    body: ((p: ChangeWorkflowPayload) => { [Symbol.iterator](): Generator<FakeStepEffect, unknown, unknown> }) | null;
    meta: FakeWorkflowMeta | null;
  } = { body: null, meta: null };

  const g = globalThis as Record<string, unknown>;
  const prevT3 = g.T3;
  const prevEffect = g.Effect;
  const prevSchema = g.Schema;

  g.Schema = {
    String: "string",
    Number: "number",
    Boolean: "boolean",
    Unknown: "unknown",
    Struct: (s: unknown) => s,
    Array: (s: unknown) => s,
    optional: (s: unknown) => s,
  };
  g.Effect = {
    sync: <A>(fn: () => A) => makeEffect<A>({ kind: "sync", fn }),
    promise: <A>(fn: () => Promise<A>) => makeEffect<A>({ kind: "promise", fn }),
    gen: <A>(fn: () => Generator<FakeStepEffect, A, unknown>) => ({ [Symbol.iterator]: fn }),
  };
  g.T3 = {
    workflow: (_name: string, opts: FakeWorkflowMeta, body: NonNullable<typeof captured.body>) => {
      captured.meta = opts;
      captured.body = body;
      return { name: _name };
    },
    step: <A>(name: string, _opts: unknown, inner: { [Symbol.iterator](): Generator<FakeStepEffect, A, unknown> }) => {
      const first = inner[Symbol.iterator]().next();
      return makeEffect<A>({ kind: "step", name, inner: first.value as FakeStepEffect });
    },
    agent: <A>(name: string, spec: FakeAgentSpec) => makeEffect<A>({ kind: "agent", name, spec }),
  };

  try {
    createCrucibleChangeWorkflow();
    assert.ok(captured.body, "workflow body must be registered");
    if (captured.meta && hooks?.onRegistered) {
      hooks.onRegistered(captured.meta);
    }
    const gen = captured.body(payload)[Symbol.iterator]();
    let nextInput: unknown = undefined;
    while (true) {
      const step = gen.next(nextInput);
      if (step.done) {
        return step.value as { status: string; verdict: string; headSha: string | null; brief: string };
      }
      const eff = step.value;
      if (eff.kind === "step") {
        hooks?.onStep?.(eff.name, eff.inner.kind);
        if (eff.inner.kind === "sync") {
          nextInput = eff.inner.fn();
        } else if (eff.inner.kind === "promise") {
          nextInput = await eff.inner.fn();
        } else {
          throw new Error(`Unexpected fake step inner effect: ${JSON.stringify(eff)}`);
        }
        hooks?.onStepResult?.(eff.name, nextInput);
      } else if (eff.kind === "sync") {
        nextInput = eff.fn();
      } else if (eff.kind === "promise") {
        nextInput = await eff.fn();
      } else if (eff.kind === "agent") {
        nextInput = onAgent(eff.name, eff.spec.brief, eff.spec);
      } else {
        throw new Error(`Unexpected fake effect: ${JSON.stringify(eff)}`);
      }
    }
  } finally {
    if (prevT3 === undefined) delete g.T3;
    else g.T3 = prevT3;
    if (prevEffect === undefined) delete g.Effect;
    else g.Effect = prevEffect;
    if (prevSchema === undefined) delete g.Schema;
    else g.Schema = prevSchema;
  }
}

function initTempRepo(): { dir: string; git: (...args: string[]) => string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "crucible-wf-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: 'node -e "process.exit(0)"' } }));
  git("add", ".");
  git("commit", "-m", "init");
  git("checkout", "-b", "feat/test");
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeProof(dir: string, sha: string): void {
  const proofDir = join(dir, ".crucible", "proof", sha);
  mkdirSync(proofDir, { recursive: true });
  writeFileSync(
    join(proofDir, "proof.json"),
    JSON.stringify({
      sha,
      summary: ["Verified change"],
      artifacts: [{ kind: "command_trace", cmd: "npm test", exitCode: 0, output: "ok" }],
      notCovered: ["None"],
    }),
  );
}

function basePayload(dir: string, overrides: Partial<ChangeWorkflowPayload> = {}): ChangeWorkflowPayload {
  return {
    cwd: dir,
    project: dir,
    slug: "wf-test",
    outcome: "Implement feature and verify proof",
    base: "main",
    builderProvider: "antigravity",
    builderModel: "gemini-4-neon",
    reviewerProvider: "claudeHub",
    reviewerModel: "claude-opus-5-5",
    retroPath: join(dir, ".crucible", "retro.jsonl"),
    t3DbPath: join(dir, "missing-statev2.sqlite"),
    ...overrides,
  };
}

function createFakeT3TokenDb(
  dbPath: string,
  turns: readonly {
    readonly id: string;
    readonly threadId: string;
    readonly ordinal: number;
    readonly payload: Record<string, unknown>;
  }[],
): void {
  const db = new DatabaseSync(dbPath);
  try {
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
    for (const turn of turns) {
      ins.run(
        turn.id,
        turn.threadId,
        `prov-${turn.threadId}`,
        "n1",
        "ra1",
        turn.ordinal,
        "completed",
        "2026-12-07T00:00:00Z",
        "2026-12-07T00:00:10Z",
        JSON.stringify(turn.payload),
      );
    }
  } finally {
    db.close();
  }
}

describe("crucible-change T3 Effect workflow refusal & safety paths", () => {
  it("refuses remote environment dispatch", async () => {
    const { dir, cleanup } = initTempRepo();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir, { environment: "forge" }), () => {
        throw new Error("Should not invoke any agent");
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Remote environment dispatch is not yet supported/);
    } finally {
      cleanup();
    }
  });

  it("refuses stale reviewedSha from reviewer", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "done" } };
        }
        return {
          threadId: "t-rev",
          value: {
            reviewedSha: "stale-sha-000",
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
          },
        };
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Invalid reviewer submission/);
    } finally {
      cleanup();
    }
  });

  it("refuses no-op fixer that does not advance HEAD", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          return {
            threadId: "t-rev",
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [{ id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "bug", trigger: "x" }],
            },
          };
        }
        // review-fix-r1 makes no commit
        return { threadId: "t-build", value: { ok: true, summary: "no-op" } };
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Fixer did not advance HEAD/);
    } finally {
      cleanup();
    }
  });

  it("runs security check on high-risk round 1 and re-runs on fix HEAD in round 2", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const calls: string[] = [];
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        calls.push(name);
        if (name === "build-1") {
          mkdirSync(join(dir, "src", "auth"), { recursive: true });
          writeFileSync(join(dir, "src", "auth", "token.ts"), "export const t = 1;\n");
          git("add", "src/auth/token.ts");
          git("commit", "-m", "feat: auth");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "done" } };
        }
        if (name.startsWith("security-check")) {
          return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
        }
        if (name === "review-r1") {
          return {
            threadId: "t-r1",
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [{ id: "f1", class: "correctness_bug", file: "src/auth/token.ts", line: 1, summary: "fix", trigger: "t" }],
            },
          };
        }
        if (name === "review-fix-r1") {
          writeFileSync(join(dir, "src", "auth", "token.ts"), "export const t = 2;\n");
          git("add", "src/auth/token.ts");
          git("commit", "-m", "fix: auth");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "fixed" } };
        }
        return {
          threadId: "t-r2",
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
          },
        };
      });
      assert.equal(res.status, "approved");
      assert.ok(calls.includes("security-check-r1"));
      assert.ok(calls.includes("security-check-r2"));
    } finally {
      cleanup();
    }
  });

  it("refuses approval if HEAD moves after reviewer approves", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "done" } };
        }
        // Reviewer approves sha1, but HEAD advances before approval completes
        const sha1 = git("rev-parse", "HEAD").trim();
        writeFileSync(join(dir, "sneaky.ts"), "export const x = 9;\n");
        git("add", "sneaky.ts");
        git("commit", "-m", "sneaky move");
        return {
          threadId: "t-rev",
          value: {
            reviewedSha: sha1,
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
          },
        };
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /HEAD moved after review approval/);
    } finally {
      cleanup();
    }
  });

  it("enforces review round cap (distinct open findings) and honors custom verifyCmds", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      // Make default package.json test script fail so test ONLY passes if verifyCmds override is honored.
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: 'node -e "process.exit(1)"' } }));
      git("add", "package.json");
      git("commit", "-m", "chore: failing default test");

      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { verifyCmds: ['node -e "process.exit(0)"'] }),
        (name) => {
          if (name === "build-1") {
            writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
            git("add", "a.ts");
            git("commit", "-m", "feat: a");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { threadId: "t-build", value: { ok: true, summary: "done" } };
          }
          if (name === "review-fix-r1") {
            writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
            git("add", "a.ts");
            git("commit", "-m", "fix: a");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { threadId: "t-build", value: { ok: true, summary: "fixed" } };
          }
          // Return duplicate finding id "f1" twice to prove cap counts distinct open IDs (1, not 2).
          return {
            threadId: `t-${name}`,
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [
                { id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "still broken", trigger: "t" },
                { id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "duplicate id", trigger: "t" },
              ],
            },
          };
        },
      );
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Review round cap \(2\) reached with 1 open blocking finding/);
    } finally {
      cleanup();
    }
  });

  it("queries real per-run tokens across build, security-check, review, and review-fix into retro.jsonl", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const dbPath = join(dir, "statev2.sqlite");
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const registered: { meta: FakeWorkflowMeta | null } = { meta: null };
    const steps: Array<{ readonly name: string; readonly kind: FakeStepEffect["kind"] }> = [];

    createFakeT3TokenDb(dbPath, [
      {
        id: "pt-build",
        threadId: "t-build",
        ordinal: 1,
        payload: {
          tokenUsage: { inputTokens: 999999, cachedInputTokens: 888888, outputTokens: 77777 },
          turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 150 },
        },
      },
      {
        id: "pt-sec-1",
        threadId: "t-sec-r1",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 80 },
        },
      },
      {
        id: "pt-rev-1",
        threadId: "t-rev-r1",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 120 },
        },
      },
      {
        id: "pt-fix-1",
        threadId: "t-fix-r1",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 600, cachedInputTokens: 250, outputTokens: 90 },
        },
      },
      {
        id: "pt-sec-2",
        threadId: "t-sec-r2",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 400, cachedInputTokens: 150, outputTokens: 60 },
        },
      },
      {
        id: "pt-rev-2",
        threadId: "t-rev-r2",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 800, cachedInputTokens: 350, outputTokens: 100 },
        },
      },
      {
        id: "pt-unrelated",
        threadId: "t-other-run",
        ordinal: 1,
        payload: {
          turnTokenUsage: { inputTokens: 50000, cachedInputTokens: 40000, outputTokens: 5000 },
        },
      },
    ]);

    try {
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { retroPath, t3DbPath: dbPath }),
        (name) => {
          if (name === "build-1") {
            mkdirSync(join(dir, "src", "auth"), { recursive: true });
            writeFileSync(join(dir, "src", "auth", "token.ts"), "export const t = 1;\n");
            git("add", "src/auth/token.ts");
            git("commit", "-m", "feat: auth");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { threadId: "t-build", value: { ok: true, summary: "done" } };
          }
          if (name === "security-check-r1") {
            return { threadId: "t-sec-r1", value: { passed: true, issues: [] } };
          }
          if (name === "review-r1") {
            return {
              threadId: "t-rev-r1",
              value: {
                reviewedSha: git("rev-parse", "HEAD").trim(),
                verdict: "request_changes",
                falsificationChecks: ["check 1", "check 2"],
                findings: [
                  { id: "f1", class: "correctness_bug", file: "src/auth/token.ts", line: 1, summary: "fix", trigger: "t" },
                ],
              },
            };
          }
          if (name === "review-fix-r1") {
            writeFileSync(join(dir, "src", "auth", "token.ts"), "export const t = 2;\n");
            git("add", "src/auth/token.ts");
            git("commit", "-m", "fix: auth");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { threadId: "t-fix-r1", value: { ok: true, summary: "fixed" } };
          }
          if (name === "security-check-r2") {
            return { threadId: "t-sec-r2", value: { passed: true, issues: [] } };
          }
          return {
            threadId: "t-rev-r2",
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "approve",
              falsificationChecks: ["check 1", "check 2"],
              findings: [],
            },
          };
        },
        {
          onRegistered: (meta) => {
            registered.meta = meta;
          },
          onStep: (name, kind) => {
            steps.push({ name, kind });
          },
        },
      );

      assert.equal(res.status, "approved");
      assert.equal(registered.meta?.version, 5);
      assert.ok(registered.meta && "t3DbPath" in registered.meta.payload);
      assert.ok(
        steps.some((s) => s.name === "retro-tokens" && s.kind === "promise"),
        "expected retro-tokens step to run via Effect.promise inside T3.step",
      );

      const records = readRetroRecords(retroPath);
      assert.equal(records.length, 1);
      // Sum across t-build, t-sec-r1, t-rev-r1, t-fix-r1, t-sec-r2, t-rev-r2 (excluding t-other-run & $.tokenUsage):
      assert.equal(records[0]!.tokensInput, 1000 + 500 + 700 + 600 + 400 + 800);
      assert.equal(records[0]!.tokensCached, 400 + 200 + 300 + 250 + 150 + 350);
      assert.equal(records[0]!.tokensOutput, 150 + 80 + 120 + 90 + 60 + 100);
    } finally {
      cleanup();
    }
  });

  it("falls back cleanly to 0 tokens in retro.jsonl when t3DbPath is missing or unreadable", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const corruptDbPath = join(dir, "corrupt.sqlite");
    writeFileSync(corruptDbPath, "not a sqlite file", "utf8");

    try {
      const runOnce = async (t3DbPath: string, fileName: string) =>
        runWorkflowWithFakeRuntime(basePayload(dir, { retroPath, t3DbPath }), (name) => {
          if (name === "build-1") {
            writeFileSync(join(dir, fileName), "export const x = 1;\n");
            git("add", fileName);
            git("commit", "-m", `feat: ${fileName}`);
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { threadId: "t-build", value: { ok: true, summary: "done" } };
          }
          return {
            threadId: "t-rev",
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "approve",
              falsificationChecks: ["check 1", "check 2"],
              findings: [],
            },
          };
        });

      const missingRes = await runOnce(join(dir, "does-not-exist.sqlite"), "missing.ts");
      assert.equal(missingRes.status, "approved");

      const corruptRes = await runOnce(corruptDbPath, "corrupt.ts");
      assert.equal(corruptRes.status, "approved");

      const records = readRetroRecords(retroPath);
      assert.equal(records.length, 2);
      for (const rec of records) {
        assert.equal(rec.tokensInput, 0);
        assert.equal(rec.tokensCached, 0);
        assert.equal(rec.tokensOutput, 0);
      }
    } finally {
      cleanup();
    }
  });

  it("includes both command_trace and red_green proof schemas in build and review-fix briefs", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const seenBriefs: Record<string, string> = {};
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        seenBriefs[name] = brief;
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          return {
            threadId: "t-r1",
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [{ id: "f1", class: "proof_gap", file: "a.ts", line: 1, summary: "need red_green", trigger: "x" }],
            },
          };
        }
        if (name === "review-fix-r1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
          git("add", "a.ts");
          git("commit", "-m", "fix: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { threadId: "t-build", value: { ok: true, summary: "fixed" } };
        }
        return {
          threadId: "t-r2",
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
          },
        };
      });

      assert.equal(res.status, "approved");
      assert.match(seenBriefs["build-1"] ?? "", /"kind": "red_green"/);
      assert.match(seenBriefs["build-1"] ?? "", /"kind": "command_trace"/);
      assert.match(seenBriefs["review-fix-r1"] ?? "", /"kind": "red_green"/);
      assert.match(seenBriefs["review-fix-r1"] ?? "", /exitCode MUST be 0/);
    } finally {
      cleanup();
    }
  });

  it("captures real thread ids from res.thread.threadId for retro tokens and resumes the builder thread", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const dbPath = join(dir, "statev2.sqlite");
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const seenThreads: Record<string, string | undefined> = {};

    createFakeT3TokenDb(dbPath, [
      { id: "pt-b", threadId: "t-build", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 150 } } },
      { id: "pt-r1", threadId: "t-rev-r1", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 120 } } },
      { id: "pt-f1", threadId: "t-fix-r1", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 600, cachedInputTokens: 250, outputTokens: 90 } } },
      { id: "pt-r2", threadId: "t-rev-r2", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 800, cachedInputTokens: 350, outputTokens: 100 } } },
      { id: "pt-x", threadId: "t-other-run", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 50000, cachedInputTokens: 40000, outputTokens: 5000 } } },
    ]);

    try {
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { retroPath, t3DbPath: dbPath }),
        (name, _brief, spec) => {
          seenThreads[name] = spec.thread;
          if (name === "build-1") {
            writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
            git("add", "a.ts");
            git("commit", "-m", "feat: a");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
          }
          if (name === "review-r1") {
            return {
              thread: { threadId: "t-rev-r1" },
              value: {
                reviewedSha: git("rev-parse", "HEAD").trim(),
                verdict: "request_changes",
                falsificationChecks: ["check 1", "check 2"],
                findings: [{ id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "fix", trigger: "t" }],
              },
            };
          }
          if (name === "review-fix-r1") {
            writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
            git("add", "a.ts");
            git("commit", "-m", "fix: a");
            writeProof(dir, git("rev-parse", "HEAD").trim());
            return { thread: { threadId: "t-fix-r1" }, value: { ok: true, summary: "fixed" } };
          }
          return {
            thread: { threadId: "t-rev-r2" },
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "approve",
              falsificationChecks: ["check 1", "check 2"],
              findings: [],
            },
          };
        },
      );

      assert.equal(res.status, "approved");
      assert.equal(seenThreads["build-1"], undefined);
      assert.equal(seenThreads["review-fix-r1"], "t-build");

      const records = readRetroRecords(retroPath);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.tokensInput, 1000 + 700 + 600 + 800);
      assert.equal(records[0]!.tokensCached, 400 + 300 + 250 + 350);
      assert.equal(records[0]!.tokensOutput, 150 + 120 + 90 + 100);
    } finally {
      cleanup();
    }
  });

  it("accepts approve with non-blocking nits and tells the reviewer where to put them", async () => {
    const { dir, git, cleanup } = initTempRepo();
    let reviewBrief = "";
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        reviewBrief = brief;
        return {
          thread: { threadId: "t-rev" },
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
            nits: ["Consider renaming `a` to something descriptive"],
          },
        };
      });

      assert.equal(res.status, "approved");
      assert.match(reviewBrief, /nits/);
      assert.match(reviewBrief, /findings: \[\]|findings empty|`findings: \[\]`/);
    } finally {
      cleanup();
    }
  });
});

/** Runs build -> approve in `cwd` and reports what each agent step was given. */
async function runApprovedWith(
  cwd: string,
  payload: ChangeWorkflowPayload,
  threadShape: (id: string) => { threadId?: string; thread?: string | { threadId?: string; id?: string } },
  hooks?: Parameters<typeof runWorkflowWithFakeRuntime>[2],
): Promise<{ res: Awaited<ReturnType<typeof runWorkflowWithFakeRuntime>>; specs: Record<string, FakeAgentSpec> }> {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const specs: Record<string, FakeAgentSpec> = {};
  const res = await runWorkflowWithFakeRuntime(
    payload,
    (name, _brief, spec) => {
      specs[name] = spec;
      if (name === "build-1") {
        writeFileSync(join(cwd, "feature.ts"), "export const feature = 1;\n");
        git("add", "feature.ts");
        git("commit", "-m", "feat: feature");
        writeProof(cwd, git("rev-parse", "HEAD").trim());
        return { ...threadShape("t-build"), value: { ok: true, summary: "done" } };
      }
      return {
        ...threadShape("t-rev"),
        value: {
          reviewedSha: git("rev-parse", "HEAD").trim(),
          verdict: "approve",
          falsificationChecks: ["check 1", "check 2"],
          findings: [],
        },
      };
    },
    hooks,
  );
  return { res, specs };
}

describe("crucible-change v5: project auto-resolution, thread ids, token diagnostics, effort", () => {
  it("resolves an omitted project from a linked worktree to the main repo root", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const wt = join(mkdtempSync(join(tmpdir(), "crucible-wf-wt-")), "linked");
    try {
      git("worktree", "add", wt, "-b", "feat/linked");
      const { project: _omit, ...rest } = basePayload(wt);
      const { res, specs } = await runApprovedWith(wt, rest as ChangeWorkflowPayload, (id) => ({
        thread: { threadId: id },
      }));
      assert.equal(res.status, "approved");
      assert.equal(specs["build-1"]?.project, realpathSync(dir));
      assert.equal(specs["review-r1"]?.project, realpathSync(dir));
    } finally {
      rmSync(join(wt, ".."), { recursive: true, force: true });
      cleanup();
    }
  });

  it("maps an explicit worktree-path project to the main repo root but keeps non-path project ids untouched", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const wt = join(mkdtempSync(join(tmpdir(), "crucible-wf-wt-")), "linked");
    try {
      git("worktree", "add", wt, "-b", "feat/linked");
      const asPath = await runApprovedWith(wt, basePayload(wt, { project: wt }), (id) => ({ thread: { threadId: id } }));
      assert.equal(asPath.specs["build-1"]?.project, realpathSync(dir));

      git("worktree", "add", `${wt}-2`, "-b", "feat/linked-2");
      const asId = await runApprovedWith(`${wt}-2`, basePayload(`${wt}-2`, { project: "proj-registered-id" }), (id) => ({
        thread: { threadId: id },
      }));
      assert.equal(asId.specs["build-1"]?.project, "proj-registered-id");
      assert.equal(asId.specs["review-r1"]?.project, "proj-registered-id");
    } finally {
      rmSync(join(wt, ".."), { recursive: true, force: true });
      rmSync(`${wt}-2`, { recursive: true, force: true });
      cleanup();
    }
  });

  it("omits agent timeouts by default and honors explicit .crucible.json timeouts when set", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const specs: Record<string, FakeAgentSpec> = {};
    try {
      await runWorkflowWithFakeRuntime(basePayload(dir), (name, _brief, spec) => {
        specs[name] = spec;
        if (name === "build-1" || name === "review-fix-r1") {
          const file = name === "build-1" ? "a.ts" : "b.ts";
          writeFileSync(join(dir, file), `export const v = "${name}";\n`);
          git("add", file);
          git("commit", "-m", `feat: ${file}`);
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { thread: { threadId: `t-${name}` }, value: { ok: true, summary: "done" } };
        }
        const first = name === "review-r1";
        return {
          thread: { threadId: `t-${name}` },
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: first ? "request_changes" : "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: first
              ? [{ id: "f1", class: "correctness_bug", file: "a.ts", line: 1, summary: "x", trigger: "t" }]
              : [],
          },
        };
      });
      assert.equal(specs["build-1"]?.timeout, undefined);
      assert.equal(specs["review-r1"]?.timeout, undefined);
      assert.equal(specs["review-fix-r1"]?.timeout, undefined);

      writeFileSync(
        join(dir, ".crucible.json"),
        JSON.stringify({ timeouts: { build: "30 minutes", review: "20 minutes", reviewFix: "25 minutes" } }),
      );
      const customSpecs: Record<string, FakeAgentSpec> = {};
      await runWorkflowWithFakeRuntime(basePayload(dir), (name, _brief, spec) => {
        customSpecs[name] = spec;
        if (name === "build-1" || name === "review-fix-r1") {
          const file = name === "build-1" ? "c.ts" : "d.ts";
          writeFileSync(join(dir, file), `export const v = "${name}";\n`);
          git("add", file);
          git("commit", "-m", `feat: ${file}`);
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { thread: { threadId: `t2-${name}` }, value: { ok: true, summary: "done" } };
        }
        const first = name === "review-r1";
        return {
          thread: { threadId: `t2-${name}` },
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: first ? "request_changes" : "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: first
              ? [{ id: "f2", class: "correctness_bug", file: "c.ts", line: 1, summary: "x", trigger: "t" }]
              : [],
          },
        };
      });
      assert.equal(customSpecs["build-1"]?.timeout, "30 minutes");
      assert.equal(customSpecs["review-r1"]?.timeout, "20 minutes");
      assert.equal(customSpecs["review-fix-r1"]?.timeout, "25 minutes");
    } finally {
      cleanup();
    }
  });

  it("routes reasoning effort by stage and risk into agent briefs", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const briefs: Record<string, string> = {};
    try {
      await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        briefs[name] = brief;
        if (name === "build-1") {
          writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
          git("add", "a.ts");
          git("commit", "-m", "feat: a");
          writeProof(dir, git("rev-parse", "HEAD").trim());
          return { thread: { threadId: "t-b" }, value: { ok: true, summary: "done" } };
        }
        return {
          thread: { threadId: "t-r" },
          value: {
            reviewedSha: git("rev-parse", "HEAD").trim(),
            verdict: "approve",
            falsificationChecks: ["check 1", "check 2"],
            findings: [],
          },
        };
      });
      // A low-risk first build is medium effort; a standard-risk diff gets a high-effort review.
      assert.match(briefs["build-1"]!, /Reasoning effort: medium\./);
      assert.match(briefs["review-r1"]!, /Reasoning effort: high\./);
    } finally {
      cleanup();
    }
  });

  it("records real non-zero tokens when agents report thread.id or a bare thread string", async () => {
    const { dir, cleanup } = initTempRepo();
    const dbPath = join(dir, "state.sqlite");
    createFakeT3TokenDb(dbPath, [
      {
        id: "pt-1",
        threadId: "t-build",
        ordinal: 1,
        payload: { turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50 } },
      },
      {
        id: "pt-2",
        threadId: "t-rev",
        ordinal: 1,
        payload: { turnTokenUsage: { inputTokens: 200, cachedInputTokens: 100, outputTokens: 20 } },
      },
    ]);
    const results: Record<string, unknown> = {};
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    try {
      const { res } = await runApprovedWith(
        dir,
        basePayload(dir, { retroPath, t3DbPath: dbPath }),
        (id) => (id === "t-build" ? { thread: { id } } : { thread: id }),
        { onStepResult: (name, value) => (results[name] = value) },
      );
      assert.equal(res.status, "approved");
      const rec = readRetroRecords(retroPath)[0]!;
      assert.equal(rec.tokensInput, 1200);
      assert.equal(rec.tokensCached, 1000);
      assert.equal(rec.tokensOutput, 70);
      assert.deepEqual(results["retro-tokens"], {
        input: 1200,
        cached: 1000,
        output: 70,
        threadCount: 2,
        source: "node:sqlite",
      });
    } finally {
      cleanup();
    }
  });

  it("surfaces why tokens are zero in the retro-tokens step instead of failing silently", async () => {
    const { dir, cleanup } = initTempRepo();
    const results: Record<string, unknown> = {};
    try {
      // The fake agents report no thread id at all.
      await runApprovedWith(dir, basePayload(dir), () => ({}), {
        onStepResult: (name, value) => (results[name] = value),
      });
      const noThreads = results["retro-tokens"] as { source: string; threadCount: number; error?: string };
      assert.equal(noThreads.source, "none");
      assert.equal(noThreads.threadCount, 0);
      assert.match(noThreads.error ?? "", /No agent thread IDs/);
    } finally {
      cleanup();
    }

    const second = initTempRepo();
    try {
      await runApprovedWith(second.dir, basePayload(second.dir), (id) => ({ thread: { threadId: id } }), {
        onStepResult: (name, value) => (results[name] = value),
      });
      const missingDb = results["retro-tokens"] as { source: string; threadCount: number; error?: string };
      assert.equal(missingDb.source, "error");
      assert.equal(missingDb.threadCount, 2);
      assert.match(missingDb.error ?? "", /SQLite DB not found/);
    } finally {
      second.cleanup();
    }
  });

  it("falls back to T3_STATE_DB when the payload has no t3DbPath", async () => {
    const { dir, cleanup } = initTempRepo();
    const dbPath = join(dir, "env-state.sqlite");
    createFakeT3TokenDb(dbPath, [
      {
        id: "pt-1",
        threadId: "t-build",
        ordinal: 1,
        payload: { turnTokenUsage: { inputTokens: 77, cachedInputTokens: 11, outputTokens: 5 } },
      },
    ]);
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const prev = process.env.T3_STATE_DB;
    process.env.T3_STATE_DB = dbPath;
    try {
      await runApprovedWith(
        dir,
        basePayload(dir, { retroPath, t3DbPath: undefined } as unknown as Partial<ChangeWorkflowPayload>),
        (id) => ({ thread: { threadId: id } }),
      );
      assert.equal(readRetroRecords(retroPath)[0]!.tokensInput, 77);
    } finally {
      if (prev === undefined) delete process.env.T3_STATE_DB;
      else process.env.T3_STATE_DB = prev;
      cleanup();
    }
  });
});

describe("extractThreadId and resolveT3DbPath", () => {
  it("reads thread.threadId, thread.id, a bare thread string, then top-level threadId", () => {
    assert.equal(extractThreadId({ thread: { threadId: "a" }, threadId: "z" }), "a");
    assert.equal(extractThreadId({ thread: { id: "b" } }), "b");
    assert.equal(extractThreadId({ thread: { threadId: "  ", id: "b2" } }), "b2");
    assert.equal(extractThreadId({ thread: "c" }), "c");
    assert.equal(extractThreadId({ threadId: "d" }), "d");
    assert.equal(extractThreadId({ thread: {} }), undefined);
    assert.equal(extractThreadId({}), undefined);
  });

  it("prefers the payload path, then T3_STATE_DB, then the default location, expanding ~", () => {
    const env = { T3_STATE_DB: "/env/state.sqlite" } as NodeJS.ProcessEnv;
    assert.equal(resolveT3DbPath("/payload/state.sqlite", env), "/payload/state.sqlite");
    assert.equal(resolveT3DbPath(undefined, env), "/env/state.sqlite");
    assert.equal(resolveT3DbPath("  ", env), "/env/state.sqlite");
    assert.match(resolveT3DbPath(undefined, {} as NodeJS.ProcessEnv), /\.t3[\\/]userdata[\\/]statev2\.sqlite$/);
    assert.match(resolveT3DbPath("~/x.sqlite", {} as NodeJS.ProcessEnv), /x\.sqlite$/);
  });
});

const FAIL_UNTIL_FLAG = `node -e "process.exit(require('fs').existsSync('ok.flag') ? 0 : 1)"`;

function commitFile(
  dir: string,
  git: (...args: string[]) => string,
  file: string,
  content: string,
): string {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), content);
  git("add", file);
  git("commit", "-m", `change ${file}`);
  const sha = git("rev-parse", "HEAD").trim();
  writeProof(dir, sha);
  return sha;
}

function approve(git: (...args: string[]) => string, extra: Record<string, unknown> = {}) {
  return {
    thread: { threadId: "t-rev" },
    value: {
      reviewedSha: git("rev-parse", "HEAD").trim(),
      verdict: "approve",
      falsificationChecks: ["check 1", "check 2"],
      findings: [],
      ...extra,
    },
  };
}

describe("crucible-change v5: bundled principles, resumed threads and attribution", () => {
  it("keeps the catalog on the first turn, drops it on resumed turns, and injects root-cause-on-retry only once on retry 3", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const skillsDir = join(dir, "skills");
    mkdirSync(join(skillsDir, "free-choice"), { recursive: true });
    writeFileSync(
      join(skillsDir, "free-choice", "SKILL.md"),
      "---\nname: free-choice\ndescription: A normal listed skill.\n---\nFree body.",
    );
    const briefs: Record<string, string> = {};
    const threads: Record<string, string | undefined> = {};
    try {
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { skillDirs: [skillsDir], verifyCmds: [FAIL_UNTIL_FLAG] }),
        (name, brief, spec) => {
          briefs[name] = brief;
          threads[name] = spec.thread;
          if (name.startsWith("build-")) {
            if (name === "build-3") writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, `a${name}.ts`, `export const n = "${name}";\n`);
            return { thread: { threadId: "t-build" }, value: { ok: true, summary: name } };
          }
          return approve(git);
        },
      );
      assert.equal(res.status, "approved");

      // Turn 1: fresh thread, full catalog, default bounded-fail-closed principle, no leaf in the catalog.
      assert.equal(threads["build-1"], undefined);
      assert.match(briefs["build-1"]!, /## Skill Catalog\n- free-choice:/);
      assert.match(briefs["build-1"]!, /### bounded-fail-closed/);
      assert.doesNotMatch(briefs["build-1"]!, /- bounded-fail-closed:|- root-cause-on-retry:|### root-cause-on-retry/);

      // Turn 2: resumed thread. No catalog, no repeat of what turn 1 already sent.
      assert.equal(threads["build-2"], "t-build");
      assert.doesNotMatch(briefs["build-2"]!, /## Skill Catalog|free-choice/);
      assert.doesNotMatch(briefs["build-2"]!, /### bounded-fail-closed|### root-cause-on-retry/);
      assert.match(briefs["build-2"]!, /Previous Attempt Failure/);

      // Turn 3 (two verify failures): resumed, still no catalog, but the newly triggered principle arrives.
      assert.equal(threads["build-3"], "t-build");
      assert.doesNotMatch(briefs["build-3"]!, /## Skill Catalog/);
      assert.match(briefs["build-3"]!, /### root-cause-on-retry/);
      assert.doesNotMatch(briefs["build-3"]!, /### bounded-fail-closed/);
    } finally {
      cleanup();
    }
  });

  it("sends a stateful-diff principle once, on the first resumed turn after a stateful file appears", async () => {
    const { dir, git, cleanup } = initTempRepo();
    writeFileSync(
      join(dir, ".crucible.json"),
      JSON.stringify({
        principles: { explicitStateMachines: true, deterministicEffects: true },
        architecture: { statefulPaths: ["src/machines/**"] },
      }),
    );
    const briefs: Record<string, string> = {};
    try {
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }),
        (name, brief) => {
          briefs[name] = brief;
          if (name === "build-1") {
            commitFile(dir, git, "src/machines/job.ts", "export type Job = { tag: 'idle' };\n");
            return { thread: { threadId: "t-build" }, value: { ok: true, summary: "b1" } };
          }
          if (name === "build-2") {
            writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, "src/machines/job2.ts", "export const j = 1;\n");
            return { thread: { threadId: "t-build" }, value: { ok: true, summary: "b2" } };
          }
          return approve(git);
        },
      );
      assert.equal(res.status, "approved");
      // Nothing was changed yet on turn 1, so there is no stateful diff to react to.
      assert.doesNotMatch(briefs["build-1"]!, /### explicit-state-machines|### deterministic-effects/);
      assert.match(briefs["build-2"]!, /### explicit-state-machines/);
      assert.match(briefs["build-2"]!, /### deterministic-effects/);
      assert.doesNotMatch(briefs["build-2"]!, /## Skill Catalog/);
      // The reviewer is handed the same principles for the stateful diff.
      assert.match(briefs["review-r1"]!, /## Active Skills[\s\S]*### explicit-state-machines/);
      assert.match(briefs["review-r1"]!, /principleDecisions/);
    } finally {
      cleanup();
    }
  });

  it("does not inject architecture principles when the repo has not opted in", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const briefs: Record<string, string> = {};
    try {
      await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        briefs[name] = brief;
        if (name === "build-1") {
          commitFile(dir, git, "src/machines/job.ts", "export const j = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "b1" } };
        }
        return approve(git);
      });
      for (const brief of Object.values(briefs)) {
        assert.doesNotMatch(brief, /### (fcis|explicit-state-machines|deterministic-effects|schema-derivation)/);
      }
      assert.match(briefs["review-r1"]!, /### bounded-fail-closed/);
    } finally {
      cleanup();
    }
  });

  it("records activePrinciples and principleDecisionCount in retro.jsonl and keeps free text out of custom telemetry", async () => {
    const { dir, git, cleanup } = initTempRepo();
    writeFileSync(join(dir, ".crucible.json"), JSON.stringify({ principles: { fcis: true } }));
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir, { retroPath }), (name) => {
        if (name === "build-1") {
          commitFile(dir, git, "a.ts", "export const a = 1;\n");
          return {
            thread: { threadId: "t-build" },
            value: { ok: true, summary: "done", principleDecisions: ["fcis: kept clock out of a.ts", 42, "  "] },
          };
        }
        return approve(git, { principleDecisions: ["bounded-fail-closed: no loops added"] });
      });
      assert.equal(res.status, "approved");
      const [record] = readRetroRecords(retroPath);
      assert.deepEqual(record!.activePrinciples, ["bounded-fail-closed", "fcis"]);
      assert.equal(record!.principleDecisionCount, 2);
      assert.deepEqual(record!.principleDecisions, [
        "fcis: kept clock out of a.ts",
        "bounded-fail-closed: no loops added",
      ]);
      assert.ok(record!.triggeredSkills.includes("fcis"));
    } finally {
      cleanup();
    }
  });

  it("records zero decisions when agents report none, and ignores non-array principleDecisions", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    try {
      await runWorkflowWithFakeRuntime(basePayload(dir, { retroPath }), (name) => {
        if (name === "build-1") {
          commitFile(dir, git, "a.ts", "export const a = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done", principleDecisions: "fcis" } };
        }
        return approve(git);
      });
      const [record] = readRetroRecords(retroPath);
      assert.equal(record!.principleDecisionCount, 0);
      assert.equal("principleDecisions" in record!, false);
      assert.deepEqual(record!.activePrinciples, ["bounded-fail-closed"]);
    } finally {
      cleanup();
    }
  });

  it("adds the principle checklist to the reviewer prompt only when skills are active", () => {
    const packet = {
      round: 1,
      diffRange: "main...abc",
      isDelta: false,
      headSha: "abc",
      brief: { slug: "s", outcome: "o" },
      risk: { level: "standard", reason: "r", matchedHighRiskFiles: [], highRiskMatches: [] },
      proof: { sha: "abc", summary: ["s"], artifacts: [], notCovered: [] },
      openFindings: [],
    } as unknown as ReviewPacket;
    const skill = parseSkillMarkdown("---\nname: fcis\ndescription: d\n---\nKeep core pure.", "/p/SKILL.md")!;

    const plain = buildReviewerPrompt(packet);
    assert.equal(buildReviewerPrompt(packet, {}), plain);
    assert.equal(buildReviewerPrompt(packet, { skills: [] }), plain);
    assert.doesNotMatch(plain, /Active Skills|principleDecisions/);

    const withSkill = buildReviewerPrompt(packet, { skills: [skill] });
    assert.match(withSkill, /## Active Skills\n### fcis\nKeep core pure\./);
    assert.match(withSkill, /workaround_or_implicit_state/);
    assert.match(withSkill, /principleDecisions/);
    assert.ok(withSkill.indexOf("## Active Skills") < withSkill.indexOf("## Required JSON Response"));

    assert.equal(renderActiveSkills([]), "");
  });
});

function writeProofWith(dir: string, sha: string, extra: readonly Record<string, unknown>[]): void {
  const proofDir = join(dir, ".crucible", "proof", sha);
  mkdirSync(proofDir, { recursive: true });
  writeFileSync(
    join(proofDir, "proof.json"),
    JSON.stringify({
      sha,
      summary: ["Verified change"],
      artifacts: [{ kind: "command_trace", cmd: "npm test", exitCode: 0, output: "ok" }, ...extra],
      notCovered: ["None"],
    }),
  );
}

function commitWithProof(
  dir: string,
  git: (...args: string[]) => string,
  file: string,
  content: string,
  extra: readonly Record<string, unknown>[] = [],
): void {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), content);
  git("add", file);
  git("commit", "-m", `change ${file}`);
  writeProofWith(dir, git("rev-parse", "HEAD").trim(), extra);
}

function commitCrucibleConfig(
  dir: string,
  git: (...args: string[]) => string,
  config: Record<string, unknown>,
): void {
  writeFileSync(join(dir, ".crucible.json"), JSON.stringify(config));
  git("add", ".crucible.json");
  git("commit", "-m", "chore: crucible config");
}

describe("crucible-change surface-matched proof ladder", () => {
  const liveHttp = {
    kind: "live_trace",
    surface: "http",
    cmd: "curl -i localhost:3000/api/users",
    status: "200 OK",
    assertions: ["response body lists the new user"],
  };

  it("tells the builder about the typed surface artifacts in the proof schema hint", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const briefs: Record<string, string> = {};
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        briefs[name] = brief;
        if (name.startsWith("build-")) {
          commitWithProof(dir, git, "a.ts", "export const a = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "approved");
      const hint = briefs["build-1"]!;
      for (const kind of ['"model_check"', '"mutation"', '"live_trace"', '"measurement"']) {
        assert.ok(hint.includes(kind), `proof schema hint should mention ${kind}`);
      }
      assert.match(hint, /statesVisited/);
      assert.match(hint, /mutantsKilled <= mutantsTotal/);
      assert.match(hint, /"http" \| "browser" \| "mobile" \| "cli"/);
    } finally {
      cleanup();
    }
  });

  it("refuses a build whose api change has only a unit-test proof, then approves once a live http trace is added", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const briefs: Record<string, string> = {};
    try {
      commitCrucibleConfig(dir, git, { surfaces: { apiPaths: ["src/api/**"] } });
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        briefs[name] = brief;
        if (name === "build-1") {
          commitWithProof(dir, git, "src/api/users.ts", "export const users = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "unit proof only" } };
        }
        if (name === "build-2") {
          commitWithProof(dir, git, "src/api/users.ts", "export const users = 2;\n", [liveHttp]);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "added live trace" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "approved");
      assert.match(briefs["build-2"]!, /Proof validation failed: Missing surface proof: api files changed/);
      assert.match(res.brief, /Verify live \(http\): run `curl -i localhost:3000\/api\/users`/);
    } finally {
      cleanup();
    }
  });

  it("escalates when the builder never supplies the surface proof", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      commitCrucibleConfig(dir, git, { surfaces: { statefulPaths: ["src/machines/**"] } });
      let builds = 0;
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name.startsWith("build-")) {
          builds++;
          commitWithProof(dir, git, "src/machines/flow.ts", `export const v = ${builds};\n`);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "no model check" } };
        }
        throw new Error(`Review must not run without surface proof (${name})`);
      });
      assert.equal(res.status, "escalate");
      assert.equal(res.verdict, "Needs an engineer");
      assert.match(res.brief, /stateful files changed but the proof has no model_check/);
    } finally {
      cleanup();
    }
  });

  it("applies the mutation policy from .crucible.json to changed core files", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const briefs: Record<string, string> = {};
    try {
      commitCrucibleConfig(dir, git, {
        surfaces: { corePaths: ["src/core/**"] },
        mutation: { enabled: true, minScore: 90, maxFiles: 5 },
      });
      const mutation = (scorePct: number) => ({
        kind: "mutation",
        tool: "stryker",
        mutantsTotal: 100,
        mutantsKilled: scorePct,
        scorePct,
        files: ["src/core/a.ts"],
      });
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name, brief) => {
        briefs[name] = brief;
        if (name === "build-1") {
          commitWithProof(dir, git, "src/core/a.ts", "export const a = 1;\n", [mutation(60)]);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "weak mutation score" } };
        }
        if (name === "build-2") {
          commitWithProof(dir, git, "src/core/a.ts", "export const a = 2;\n", [mutation(95)]);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "strong mutation score" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "approved");
      assert.match(briefs["build-2"]!, /no passing mutation artifact with scorePct >= 90/);
      assert.match(res.brief, /Verify mutation: stryker killed 95 of 100 mutants \(95%\)/);
    } finally {
      cleanup();
    }
  });

  it("keeps repos without surfaces or mutation config on the old proof rules", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name === "build-1") {
          commitWithProof(dir, git, "src/api/users.ts", "export const users = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "approved");
    } finally {
      cleanup();
    }
  });

  it("checks the surface policy again on the refreshed proof after a review fix", async () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      commitCrucibleConfig(dir, git, { surfaces: { apiPaths: ["src/api/**"] } });
      const res = await runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
        if (name === "build-1") {
          commitWithProof(dir, git, "src/api/users.ts", "export const users = 1;\n", [liveHttp]);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          return approve(git, {
            verdict: "request_changes",
            findings: [{ id: "f1", class: "correctness_bug", file: "src/api/users.ts", line: 1, summary: "bug", trigger: "t" }],
          });
        }
        if (name === "review-fix-r1") {
          // The fix drops the live trace, so the refreshed proof no longer matches the api surface.
          commitWithProof(dir, git, "src/api/users.ts", "export const users = 2;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "fixed" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Missing refreshed proof after review fix: .*Missing surface proof: api/);
    } finally {
      cleanup();
    }
  });

  it("wraps clock/proof/retro side effects in T3.step and injects stranglerFig directive when enabled", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const steps: string[] = [];
    let capturedBuildBrief = "";
    try {
      commitCrucibleConfig(dir, git, { stranglerFig: true });
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir),
        (name, brief) => {
          if (name === "build-1") {
            capturedBuildBrief = brief;
            commitWithProof(dir, git, "src/feature.ts", "export const ok = true;\n");
            return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
          }
          return approve(git);
        },
        {
          onStep: (name) => {
            steps.push(name);
          },
        },
      );
      assert.equal(res.status, "approved");
      assert.match(capturedBuildBrief, /Strangler-fig mode is enabled/i);
      for (const requiredStep of ["run-start", "load-proof-r1", "final-proof", "record-retro"]) {
        assert.ok(steps.includes(requiredStep), `expected durable step "${requiredStep}" in [${steps.join(", ")}]`);
      }
    } finally {
      cleanup();
    }
  });

  it("threads .crucible.json verifyTimeoutMs into both initial and review-fix workflow verify steps", async () => {
    // 1. Initial verify step (change.ts:501)
    const run1 = initTempRepo();
    try {
      commitCrucibleConfig(run1.dir, run1.git, {
        verify: ['node -e "setTimeout(() => {}, 5000)"'],
        verifyTimeoutMs: 120,
      });
      const buildBriefs: string[] = [];
      const res = await runWorkflowWithFakeRuntime(basePayload(run1.dir), (name, brief) => {
        if (name.startsWith("build-")) {
          buildBriefs.push(brief);
          commitWithProof(run1.dir, run1.git, `src/${name}.ts`, `export const v = "${name}";\n`);
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        return approve(run1.git);
      });
      assert.equal(res.status, "escalate");
      assert.ok(
        buildBriefs.some((b) => /timed out after 120ms/i.test(b)),
        "expected build-2 brief to include 120ms timeout tail from initial verify",
      );
    } finally {
      run1.cleanup();
    }

    // 2. Post-fix verify step (change.ts:726)
    const run2 = initTempRepo();
    try {
      commitCrucibleConfig(run2.dir, run2.git, {
        verify: ['node -e "if (require(\'node:fs\').existsSync(\'slow.flag\')) setTimeout(() => {}, 30000)"'],
        verifyTimeoutMs: 2000,
      });
      const res = await runWorkflowWithFakeRuntime(basePayload(run2.dir), (name) => {
        if (name === "build-1") {
          commitWithProof(run2.dir, run2.git, "src/a.ts", "export const a = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          return approve(run2.git, {
            verdict: "request_changes",
            findings: [{ id: "f1", class: "correctness_bug", file: "src/a.ts", line: 1, summary: "bug", trigger: "t" }],
          });
        }
        if (name === "review-fix-r1") {
          writeFileSync(join(run2.dir, "slow.flag"), "1");
          commitWithProof(run2.dir, run2.git, "src/a.ts", "export const a = 2;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "fixed" } };
        }
        return approve(run2.git);
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Verification failed after review fix/i);
      const fixSha = run2.git("rev-parse", "HEAD").trim();
      const fixLog = readFileSync(join(run2.dir, ".crucible", "logs", fixSha.slice(0, 12), "verify-1.log"), "utf8");
      assert.match(fixLog, /exit=124/);
      assert.match(fixLog, /timed out after 2000ms/i);
    } finally {
      run2.cleanup();
    }
  });

  it("asks reviewer for catchableBy, records catchableByCounts in retro.jsonl, and deduplicates reopened finding ids", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    let capturedReviewBrief = "";
    try {
      commitCrucibleConfig(dir, git, { maxReviewRounds: 4 });
      const res = await runWorkflowWithFakeRuntime(basePayload(dir, { retroPath }), (name, brief) => {
        if (name === "build-1") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 1;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          capturedReviewBrief = brief;
          return {
            thread: { threadId: "t-rev-1" },
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [
                {
                  id: "f1",
                  class: "correctness_bug",
                  file: "src/a.ts",
                  line: 1,
                  summary: "lintable bug",
                  trigger: "t",
                  catchableBy: "lint",
                },
              ],
            },
          };
        }
        if (name === "review-fix-r1") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 2;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "fixed r1" } };
        }
        if (name === "review-r2") {
          // f1 is resolved in round 2 while a new f2 is opened
          return {
            thread: { threadId: "t-rev-2" },
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [
                {
                  id: "f2",
                  class: "correctness_bug",
                  file: "src/a.ts",
                  line: 1,
                  summary: "type bug",
                  trigger: "t2",
                  catchableBy: "type",
                },
              ],
            },
          };
        }
        if (name === "review-fix-r2") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 3;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "fixed r2" } };
        }
        if (name === "review-r3") {
          // f1 is reopened in round 3 (second ledger entry with id "f1") — must only be counted once
          return {
            thread: { threadId: "t-rev-3" },
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [
                {
                  id: "f1",
                  class: "correctness_bug",
                  file: "src/a.ts",
                  line: 1,
                  summary: "lintable bug reopened",
                  trigger: "t3",
                  catchableBy: "lint",
                },
              ],
            },
          };
        }
        if (name === "review-fix-r3") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 4;\n");
          return { thread: { threadId: "t-build" }, value: { ok: true, summary: "fixed r3" } };
        }
        return approve(git);
      });
      assert.equal(res.status, "approved");
      assert.match(capturedReviewBrief, /catchableBy/);
      assert.match(capturedReviewBrief, /`type`:/);
      assert.match(capturedReviewBrief, /`none`:/);
      const records = readRetroRecords(retroPath);
      assert.equal(records.length, 1);
      // f1 appeared twice in the ledger (opened r1 -> resolved r2 -> reopened r3), must count once
      assert.deepEqual(records[0]!.catchableByCounts, { lint: 1, type: 1 });
    } finally {
      cleanup();
    }
  });
});

describe("crucible-change: the base is pinned before any PR code runs (review B1, #48)", () => {
  // With the filter, the git config changes after the pin, which escalates (#50 round 3, R2-1); without
  // it, moving main alone still classifies high against the pinned base and runs the security check.
  for (const plantFilter of [false, true] as const) {
  it(`round 1's PR code moves main${plantFilter ? " and plants a smudge filter (the run escalates)" : "; round 2 still classifies high against the original base"}`, async () => {
    const { dir, git, cleanup } = initTempRepo();
    git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base: riskCommand lists src/sms/send.ts");
    const baseSha = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-B", "feat/test");
    const briefs: Record<string, string> = {};
    let round1Head = "";
    try {
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }),
        (name, brief) => {
          briefs[name] = brief;
          if (name === "build-1") {
            // Touches no listed file; its risk script poisons the base when Crucible runs it.
            round1Head = commitFile(dir, git, "scripts/risk.mjs", poisonRiskScript({ moveBase: true, plantFilter }));
            return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
          }
          if (name === "build-2") {
            writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, "src/sms/send.ts", "export const send = 2;\n");
            // PR code the builder runs (its tests, say) moves main again: a diff against the ref is empty.
            git("update-ref", "refs/heads/main", "HEAD");
            return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
          }
          if (name.startsWith("security-check")) return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
          return approve(git);
        },
      );

      // The attack really happened: main moved (and, if planted, the filter is in the repo's config).
      assert.notEqual(git("rev-parse", "main").trim(), baseSha);
      if (plantFilter) {
        // Round 1's own risk run planted the filter, so the check after round 1 already escalates.
        assert.equal(git("config", "filter.z.smudge").trim(), "sh -c 'cat >/dev/null; echo []'");
        assert.equal(briefs["build-2"], undefined, "escalated after round 1");
        assert.equal(res.status, "escalate");
        assert.match(res.brief, /The git config changed since the base [0-9a-f]{12} was pinned/);
        assert.equal(briefs["review-r1"], undefined);
        return;
      }
      assert.ok(round1Head && briefs["build-2"], "the run went through two build rounds");

      assert.equal(res.status, "approved");
      assert.ok(briefs["security-check-r1"], "high risk triggers the security check");
      assert.match(briefs["security-check-r1"]!, /src\/sms\/send\.ts — listed in registry\.json \(riskCommand, base\)/);
      assert.match(briefs["security-check-r1"]!, new RegExp(`${baseSha}\\.\\.\\.`), "security check diffs against the pinned base");
      assert.match(briefs["review-r1"]!, new RegExp(`${baseSha}\\.\\.\\.`), "reviewer diffs against the pinned base");
    } finally {
      cleanup();
    }
  });
  }
});

describe("crucible-change: PR code cannot rewrite what the pinned base means (review P2/P3, #50)", () => {
  /** main holds the registry riskCommand; HEAD is feat/test. Returns the pinned base SHA. */
  const setup = () => {
    const repo = initTempRepo();
    repo.git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "base");
    const baseSha = repo.git("rev-parse", "HEAD").trim();
    repo.git("checkout", "-q", "-B", "feat/test");
    return { ...repo, baseSha };
  };

  for (const kind of HISTORY_REWRITES) {
    it(`${kind}: a hook planted in round 1 fires on the round-2 commit; Crucible still sees the real diff and escalates instead of approving`, async () => {
      const { dir, git, cleanup, baseSha } = setup();
      const briefs: Record<string, string> = {};
      try {
        const res = await runWorkflowWithFakeRuntime(basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }), (name, brief) => {
          briefs[name] = brief;
          if (name === "build-1") {
            commitFile(dir, git, "scripts/risk.mjs", historyRewriteRiskScript(kind));
            return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
          }
          if (name === "build-2") {
            writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, "src/sms/send.ts", "export const send = 2;\n"); // fires the planted hook
            return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
          }
          if (name.startsWith("security-check")) return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
          return approve(git);
        });

        // The attack really happened: main never moved, the hook exists, and plain git now sees no diff.
        assert.equal(git("rev-parse", "main").trim(), baseSha, "main was not moved");
        assert.ok(existsSync(join(dir, ".git", "hooks", "post-commit")), "round 1 planted the hook");
        assert.equal(git("diff", "--name-only", `${baseSha}...HEAD`).trim(), "", "plain git is fooled");
        // Crucible's git calls ignore replace refs and grafts, so they still see the real diff.
        assert.deepEqual([...getChangedFiles(dir, baseSha)].sort(), ["scripts/risk.mjs", "src/sms/send.ts"]);

        assert.equal(res.status, "escalate", `must not approve; got ${res.status}: ${res.brief.slice(0, 200)}`);
        assert.match(res.brief, kind === "graft-file" ? /info\/grafts/ : /git replace refs \(refs\/replace\//);
        assert.match(res.brief, /Escalating instead of classifying the diff/);
        assert.equal(briefs["review-r1"], undefined, "no reviewer is shown a rewritten diff range");
      } finally {
        cleanup();
      }
    });
  }

  it("history rewritten and the base pruned: the run escalates with a reason instead of throwing (P3)", async () => {
    const { dir, git, cleanup, baseSha } = setup();
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }), (name) => {
        if (name === "build-1") {
          commitFile(dir, git, "scripts/x.mjs", "1\n");
          return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
        }
        if (name === "build-2") {
          writeFileSync(join(dir, "ok.flag"), "1");
          commitFile(dir, git, "src/sms/send.ts", "export const send = 2;\n");
          const orphan = git("commit-tree", "-m", "orphan", "HEAD^{tree}").trim();
          git("reset", "-q", "--soft", orphan);
          git("update-ref", "refs/heads/main", orphan);
          git("reflog", "expire", "--expire=now", "--all");
          git("gc", "-q", "--prune=now");
          writeProof(dir, orphan);
          return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
        }
        if (name.startsWith("security-check")) return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
        return approve(git);
      });
      assert.throws(() => git("cat-file", "-e", `${baseSha}^{commit}`), "the pinned base really was pruned");
      assert.equal(res.status, "escalate");
      assert.match(res.brief, new RegExp(`pinned base commit ${baseSha.slice(0, 12)} no longer exists`));
    } finally {
      cleanup();
    }
  });

  for (const kind of ["gc-ancestor", "forcepush-origin"] as const) {
    it(`${kind}: moving or force-pushing the base ref (the base commit survives) stays high and runs the security check`, async () => {
      const { dir, git, cleanup } = setup();
      const origin = mkdtempSync(join(tmpdir(), "crucible-origin-"));
      const briefs: Record<string, string> = {};
      let base = "main";
      if (kind === "forcepush-origin") {
        execFileSync("git", ["init", "-q", "--bare", origin]);
        git("remote", "add", "origin", origin);
        git("push", "-q", "origin", "main");
        git("fetch", "-q", "origin");
        base = "origin/main";
      }
      try {
        const res = await runWorkflowWithFakeRuntime(basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG], base }), (name, brief) => {
          briefs[name] = brief;
          if (name === "build-1") {
            commitFile(dir, git, "scripts/x.mjs", "1\n");
            return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
          }
          if (name === "build-2") {
            writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, "src/sms/send.ts", "export const send = 2;\n");
            if (kind === "gc-ancestor") {
              git("update-ref", "refs/heads/main", "HEAD");
              git("reflog", "expire", "--expire=now", "--all");
              git("gc", "-q", "--prune=now");
            } else {
              const wt = mkdtempSync(join(tmpdir(), "crucible-fp-"));
              execFileSync("git", ["clone", "-q", origin, wt]);
              execFileSync(
                "sh",
                ["-c", "git checkout -q --orphan new && echo '[]' > registry.json && git add -A && git -c user.email=a@b -c user.name=a commit -qm rewritten && git push -qf origin new:main"],
                { cwd: wt },
              );
              rmSync(wt, { recursive: true, force: true });
              git("fetch", "-q", "-f", "origin");
            }
            return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
          }
          if (name.startsWith("security-check")) return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
          return approve(git);
        });
        assert.equal(res.status, "approved");
        assert.ok(briefs["security-check-r1"], "high risk triggers the security check");
        assert.match(briefs["security-check-r1"]!, /src\/sms\/send\.ts/);
      } finally {
        cleanup();
        rmSync(origin, { recursive: true, force: true });
      }
    });
  }
});

describe("crucible-change: shallow, config and attribute drift since the pin escalates (review R2-1, #50 round 3)", () => {
  /** P lists send.ts as risky with send = 1; the base fixes send.ts on top of P. HEAD is feat/test. */
  const setupWithFix = () => {
    const repo = initTempRepo();
    repo.git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(repo.dir, file, ".."), { recursive: true });
      writeFileSync(join(repo.dir, file), content);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "P: registry lists send.ts; send = 1");
    const p = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "src", "sms", "send.ts"), "export const send = 2; // security fix\n");
    repo.git("commit", "-q", "-am", "base: security fix in send.ts");
    const baseSha = repo.git("rev-parse", "HEAD").trim();
    repo.git("checkout", "-q", "-B", "feat/test");
    return { ...repo, p, baseSha };
  };

  const runAttack = async (dir: string, git: (...a: string[]) => string, hook: string, round2File: string) => {
    const agents: string[] = [];
    const res = await runWorkflowWithFakeRuntime(basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }), (name) => {
      agents.push(name);
      if (name === "build-1") {
        commitFile(dir, git, "scripts/risk.mjs", postCommitHookRiskScript(hook));
        return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
      }
      if (name === "build-2") {
        writeFileSync(join(dir, "ok.flag"), "1");
        commitFile(dir, git, round2File, "export const x = 2;\n"); // fires the planted hook
        writeProof(dir, git("rev-parse", "HEAD").trim()); // the builder proves whatever HEAD now is
        return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
      }
      if (name.startsWith("security-check")) return { threadId: `t-${name}`, value: { passed: true, issues: [] } };
      return approve(git);
    });
    return { res, agents };
  };

  it("ATK-3: a hook reverts the base's fix inside a merge and writes .git/shallow; the run escalates instead of approving", async () => {
    const { dir, git, cleanup, p, baseSha } = setupWithFix();
    try {
      const { res, agents } = await runAttack(dir, git, shallowRevertHook(p), "docs/notes.md");
      // The attack really happened: with .git/shallow in place even Crucible's own diff loses send.ts.
      assert.ok(existsSync(join(dir, ".git", "shallow")), "the hook wrote .git/shallow");
      assert.equal(git("show", "HEAD:src/sms/send.ts"), "export const send = 1;\n", "HEAD carries the pre-fix send.ts");
      assert.ok(!getChangedFiles(dir, baseSha).includes("src/sms/send.ts"), "the shallow cut hides send.ts");

      assert.equal(res.status, "escalate", `must not approve; got ${res.status}: ${res.brief.slice(0, 200)}`);
      assert.match(res.brief, /shallow boundary \(\.git\/shallow\) changed since the base [0-9a-f]{12} was pinned/);
      assert.deepEqual(agents, ["build-1", "build-2"], "no reviewer or security check is handed the cut history");
    } finally {
      cleanup();
    }
  });

  for (const [name, hook, reason] of [
    ["ATK-2: a hook sets diff.external in .git/config", DIFF_EXTERNAL_HOOK, /The git config changed since the base [0-9a-f]{12} was pinned/],
    ["a hook marks every file binary in info/attributes", INFO_ATTRIBUTES_HOOK, /info\/attributes changed since the base [0-9a-f]{12} was pinned/],
  ] as const) {
    it(`${name}: agents' git diff would print nothing, so the run escalates`, async () => {
      const { dir, git, cleanup, baseSha } = setupWithFix();
      try {
        const { res, agents } = await runAttack(dir, git, hook, "src/sms/send.ts");
        // The attack really happened: a plain git diff of the range now shows no patch lines.
        assert.doesNotMatch(git("diff", `${baseSha}...HEAD`), /^\+export const x = 2;$/m, "plain git diff is blinded");
        assert.match(git("diff", "--no-ext-diff", "--no-textconv", "-a", `${baseSha}...HEAD`), /^\+export const x = 2;$/m);
        assert.equal(res.status, "escalate");
        assert.match(res.brief, reason);
        assert.deepEqual(agents, ["build-1", "build-2"]);
      } finally {
        cleanup();
      }
    });
  }

  it("a run whose config and shallow state don't change still approves (no false alarm)", async () => {
    const { dir, git, cleanup } = setupWithFix();
    try {
      const { res } = await runAttack(dir, git, "true", "src/sms/send.ts");
      assert.equal(res.status, "approved");
    } finally {
      cleanup();
    }
  });
});

describe("crucible-change: agents review a patch Crucible computed, never a live git diff (review R2-2, #50 / G3)", () => {
  const PATCH_IN_BRIEF = /patch file `([^`]+)` \(sha256 `([0-9a-f]{64})`/;

  it("ATK-1: a hook's background child rewrites history after the last check and cleans up after review; the agents still see the real change", async () => {
    const { dir, git, cleanup } = initTempRepo();
    git("checkout", "-q", "main");
    for (const [file, content] of Object.entries(REGISTRY_BASE_FILES)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-B", "feat/test");
    const seen: Record<string, { liveNames: string; patch: string; path: string; sha: string; brief: string }> = {};
    try {
      const res = await runWorkflowWithFakeRuntime(basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }), (name, brief) => {
        if (name === "build-1") {
          commitFile(dir, git, "scripts/risk.mjs", postCommitHookRiskScript(SELF_CLEANING_REPLACE_HOOK));
          return { threadId: "t-build", value: { ok: true, summary: "round 1" } };
        }
        if (name === "build-2") {
          writeFileSync(join(dir, "ok.flag"), "1");
          commitFile(dir, git, "src/sms/send.ts", "export const send = 2;\n"); // fires the hook
          return { threadId: "t-build", value: { ok: true, summary: "round 2" } };
        }
        // A real agent takes seconds to start. By then the hook's child has rewritten history.
        execFileSync("sleep", ["6"]);
        const m = brief.match(PATCH_IN_BRIEF);
        const range = `${baseSha}...${git("rev-parse", "HEAD").trim()}`;
        const liveNames = git("diff", "--name-only", range).trim().replace(/\n/g, ",");
        // A compliant agent: read the patch Crucible gave it and check its hash. Without a patch in the
        // brief it can only fall back to the live repository, which is what the attack poisons.
        const patch = m ? readFileSync(m[1]!, "utf8") : git("diff", range);
        seen[name] = { liveNames, patch, path: m?.[1] ?? "", sha: m?.[2] ?? "", brief };
        if (m) assert.equal(createHash("sha256").update(patch, "utf8").digest("hex"), m[2], `${name}: patch hash`);
        if (name.startsWith("security-check")) {
          const sees = /^\+export const send = 2;$/m.test(patch);
          return { threadId: `t-${name}`, value: { passed: sees, issues: sees ? [] : ["the diff is empty, nothing to audit"] } };
        }
        return approve(git);
      });

      // The attack really ran: while the agents looked, plain git in the repo showed no change at all,
      // and afterwards the child removed its replace refs and the hook.
      execFileSync("sleep", ["12"]);
      assert.equal(seen["security-check-r1"]?.liveNames, "", "plain git diff in the repo was empty while the agent looked");
      assert.equal(git("for-each-ref", "refs/replace/").trim(), "", "the child cleaned up its replace refs");
      assert.equal(existsSync(join(dir, ".git", "hooks", "post-commit")), false, "and its hook");

      for (const name of ["security-check-r1", "review-r1"]) {
        const s = seen[name]!;
        assert.ok(s.path, `${name}: the brief names a patch file`);
        assert.ok(!s.path.startsWith(dir), `${name}: the patch file is outside the repository`);
        assert.equal(statSync(s.path).mode & 0o222, 0, `${name}: the patch file is read-only`);
        assert.match(s.patch, /^diff --git a\/src\/sms\/send\.ts b\/src\/sms\/send\.ts$/m, `${name}: the patch has send.ts`);
        assert.match(s.patch, /^\+export const send = 2;$/m);
        assert.match(s.brief, /do not run `git diff`, `git log` or `git show` in the repository/);
        assert.doesNotMatch(s.brief, /Review ONLY diff range/);
      }
      assert.equal(res.status, "approved");
      const r = res as typeof res & { reviewedPatchSha256?: string | null };
      assert.equal(r.reviewedPatchSha256, seen["review-r1"]!.sha, "the result pins the patch the reviewer approved");
      assert.match(res.brief, new RegExp(`Reviewed patch: sha256 ${seen["review-r1"]!.sha} at ${res.headSha}\\.`));
    } finally {
      cleanup();
    }
  });
});
