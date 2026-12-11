import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRetroRecords, type LoadedRetroRunRecord } from "../src/core/retro.js";
import {
  buildReviewerPrompt,
  createCrucibleChangeWorkflow,
  extractThreadId,
  threadRefOf,
  type T3ResumeThreadSpec,
  renderActiveSkills,
  resolveT3DbPath,
  type ChangeWorkflowPayload,
} from "../src/workflows/change.js";
import { parseSkillMarkdown } from "../src/core/skills.js";
import type { ReviewPacket } from "../src/core/review.js";

type FakeStepEffect =
  | { readonly kind: "sync"; readonly fn: () => unknown }
  | { readonly kind: "promise"; readonly fn: () => Promise<unknown> }
  | { readonly kind: "step"; readonly name: string; readonly inner: FakeStepEffect }
  | { readonly kind: "agent"; readonly name: string; readonly spec: FakeAgentSpec };

interface FakeAgentSpec {
  readonly brief: string;
  /** Whatever the workflow passed at runtime; the fake reads it the way T3 does (see t3ResumedThread). */
  readonly thread?: unknown;
  readonly project?: string;
  readonly timeout?: string;
}

interface FakeWorkflowMeta {
  readonly version: number;
  readonly payload: Record<string, unknown>;
}

/**
 * The thread T3 continues for an agent spec, read the way T3's workflowAgent `start()` reads it:
 * `spec.thread.threadId` (and `.environment`). Anything else, including a bare string, makes T3
 * start a new thread.
 */
function t3ResumedThread(spec: FakeAgentSpec): { readonly threadId: string; readonly environment?: string } | undefined {
  const thread = spec.thread as { readonly threadId?: unknown; readonly environment?: unknown } | null | undefined;
  if (typeof thread !== "object" || thread === null || typeof thread.threadId !== "string") return undefined;
  return typeof thread.environment === "string"
    ? { threadId: thread.threadId, environment: thread.environment }
    : { threadId: thread.threadId };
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
    /**
     * Mirror T3's durable engine (effect/workflow): every agent step suspends the run, and the
     * engine then runs the body again from the top. Steps and agents that already finished return
     * their journaled (JSON round-tripped) results; code outside a step runs again on every pass.
     */
    readonly replay?: boolean;
    readonly onBodyStart?: () => void;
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
    const journal = new Map<string, unknown>();
    body: while (true) {
      hooks?.onBodyStart?.();
      const gen = captured.body(payload)[Symbol.iterator]();
      let nextInput: unknown = undefined;
      while (true) {
        const step = gen.next(nextInput);
        if (step.done) {
          return step.value as { status: string; verdict: string; headSha: string | null; brief: string };
        }
        const eff = step.value;
        if ((eff.kind === "step" || eff.kind === "agent") && journal.has(eff.name)) {
          nextInput = journal.get(eff.name);
          continue;
        }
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
          const out = onAgent(eff.name, eff.spec.brief, eff.spec);
          // Like T3, a turn that continues a thread reports that thread; otherwise it ran in a new one.
          const resumed = t3ResumedThread(eff.spec);
          nextInput = resumed ? { value: out.value, thread: resumed } : out;
        } else {
          throw new Error(`Unexpected fake effect: ${JSON.stringify(eff)}`);
        }
        if (hooks?.replay && (eff.kind === "step" || eff.kind === "agent")) {
          journal.set(eff.name, nextInput === undefined ? undefined : JSON.parse(JSON.stringify(nextInput)));
          if (eff.kind === "agent") continue body;
        }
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

/** The measured token counts of a retro row; fails the test when the row says tokens are unknown. */
function measuredTokensOf(rec: LoadedRetroRunRecord | undefined): {
  readonly tokensInput: number;
  readonly tokensCached: number;
  readonly tokensOutput: number;
} {
  assert.ok(rec, "expected a retro row");
  if (rec.tokenSource !== "t3-sqlite") {
    assert.fail(`expected measured tokens, got tokenSource=${rec.tokenSource}`);
  }
  return rec;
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
        // The review fix continues the builder's thread, so its turn is recorded there.
        id: "pt-fix-1",
        threadId: "t-build",
        ordinal: 2,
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
      // Sum across t-build (build + fix turns), t-sec-r1, t-rev-r1, t-sec-r2, t-rev-r2 (excluding t-other-run & $.tokenUsage):
      const tokens = measuredTokensOf(records[0]);
      assert.equal(tokens.tokensInput, 1000 + 500 + 700 + 600 + 400 + 800);
      assert.equal(tokens.tokensCached, 400 + 200 + 300 + 250 + 150 + 350);
      assert.equal(tokens.tokensOutput, 150 + 80 + 120 + 90 + 60 + 100);
    } finally {
      cleanup();
    }
  });

  it("records tokenSource error with the reason, not 0 tokens, when t3DbPath is missing or unreadable", async () => {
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
      const [missing, corrupt] = records;
      assert.equal(missing!.tokenSource, "error");
      assert.match(missing!.tokenSource === "error" ? missing!.tokenError : "", /SQLite DB not found/);
      assert.equal(corrupt!.tokenSource, "error");
      assert.match(corrupt!.tokenSource === "error" ? corrupt!.tokenError : "", /Failed to query T3 SQLite DB/);
      for (const line of readFileSync(retroPath, "utf8").trim().split("\n")) {
        assert.doesNotMatch(line, /"tokens(Input|Cached|Output)"/, "an unmeasured run must not write token counts");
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
    const seenThreads: Record<string, unknown> = {};

    createFakeT3TokenDb(dbPath, [
      { id: "pt-b", threadId: "t-build", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 150 } } },
      { id: "pt-r1", threadId: "t-rev-r1", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 120 } } },
      { id: "pt-f1", threadId: "t-build", ordinal: 2, payload: { turnTokenUsage: { inputTokens: 600, cachedInputTokens: 250, outputTokens: 90 } } },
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
      assert.deepEqual(seenThreads["review-fix-r1"], { threadId: "t-build" });

      const records = readRetroRecords(retroPath);
      assert.equal(records.length, 1);
      const tokens = measuredTokensOf(records[0]);
      assert.equal(tokens.tokensInput, 1000 + 700 + 600 + 800);
      assert.equal(tokens.tokensCached, 400 + 300 + 250 + 350);
      assert.equal(tokens.tokensOutput, 150 + 120 + 90 + 100);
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
      const rec = measuredTokensOf(readRetroRecords(retroPath)[0]);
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
      assert.equal(measuredTokensOf(readRetroRecords(retroPath)[0]).tokensInput, 77);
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
    const threads: Record<string, unknown> = {};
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
      assert.deepEqual(threads["build-2"], { threadId: "t-build" });
      assert.doesNotMatch(briefs["build-2"]!, /## Skill Catalog|free-choice/);
      assert.doesNotMatch(briefs["build-2"]!, /### bounded-fail-closed|### root-cause-on-retry/);
      assert.match(briefs["build-2"]!, /Previous Attempt Failure/);

      // Turn 3 (two verify failures): resumed, still no catalog, but the newly triggered principle arrives.
      assert.deepEqual(threads["build-3"], { threadId: "t-build" });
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

describe("crucible-change retro row under T3's durable replay", () => {
  const AGENT_MINUTES = 5 * 60_000;

  /** Build -> request changes -> fix -> approve, each agent taking AGENT_MINUTES on a fake clock. */
  async function runFourAgentReplay(
    dir: string,
    git: (...args: string[]) => string,
    payload: ChangeWorkflowPayload,
    threadOf: (id: string) => { readonly thread?: { readonly threadId: string } },
    clock: { now: number },
  ): Promise<{ res: Awaited<ReturnType<typeof runWorkflowWithFakeRuntime>>; bodyRuns: number }> {
    let bodyRuns = 0;
    const res = await runWorkflowWithFakeRuntime(
      payload,
      (name) => {
        clock.now += AGENT_MINUTES;
        if (name === "build-1") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 1;\n");
          return { ...threadOf("t-build"), value: { ok: true, summary: "done" } };
        }
        if (name === "review-r1") {
          return {
            ...threadOf("t-rev-r1"),
            value: {
              reviewedSha: git("rev-parse", "HEAD").trim(),
              verdict: "request_changes",
              falsificationChecks: ["check 1", "check 2"],
              findings: [{ id: "f1", class: "correctness_bug", file: "src/a.ts", line: 1, summary: "fix", trigger: "t" }],
            },
          };
        }
        if (name === "review-fix-r1") {
          commitWithProof(dir, git, "src/a.ts", "export const a = 2;\n");
          return { ...threadOf("t-fix-r1"), value: { ok: true, summary: "fixed" } };
        }
        return { ...threadOf("t-rev-r2"), value: approve(git).value };
      },
      { replay: true, onBodyStart: () => bodyRuns++ },
    );
    return { res, bodyRuns };
  }

  it("records the run's real wall time although the engine re-runs the body after every agent step", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const clock = { now: Date.parse("2026-12-07T15:00:00.000Z") };
    const startedAt = clock.now;
    const now = mock.method(Date, "now", () => clock.now);
    try {
      const { res, bodyRuns } = await runFourAgentReplay(
        dir,
        git,
        basePayload(dir, { retroPath }),
        (id) => ({ thread: { threadId: id } }),
        clock,
      );
      assert.equal(res.status, "approved");
      assert.equal(bodyRuns, 5, "the fake engine must replay the body once per agent step, as T3 does");
      const [rec] = readRetroRecords(retroPath);
      assert.equal(rec!.durationMs, 4 * AGENT_MINUTES);
      assert.equal(rec!.timestamp, new Date(startedAt + 4 * AGENT_MINUTES).toISOString());
    } finally {
      now.mock.restore();
      cleanup();
    }
  });

  it("keeps every agent thread id across replays and records measured tokens with tokenSource t3-sqlite", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const dbPath = join(dir, "statev2.sqlite");
    createFakeT3TokenDb(
      dbPath,
      // The review fix continues t-build, so the run's four turns sit on three threads.
      ["t-build", "t-rev-r1", "t-build", "t-rev-r2", "t-other-run"].map((threadId, i) => ({
        id: `pt-${i}`,
        threadId,
        ordinal: i + 1,
        payload: { turnTokenUsage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 10 } },
      })),
    );
    try {
      await runFourAgentReplay(
        dir,
        git,
        basePayload(dir, { retroPath, t3DbPath: dbPath }),
        (id) => ({ thread: { threadId: id } }),
        { now: 0 },
      );
      const [rec] = readRetroRecords(retroPath);
      // Four threads of this run at 1000/600/10 each; t-other-run belongs to another run and is excluded.
      const tokens = measuredTokensOf(rec);
      assert.deepEqual(
        [tokens.tokensInput, tokens.tokensCached, tokens.tokensOutput],
        [4000, 2400, 40],
      );
    } finally {
      cleanup();
    }
  });

  it("records tokenSource none with the reason, and no token counts, when no agent reported a thread", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    try {
      await runFourAgentReplay(dir, git, basePayload(dir, { retroPath }), () => ({}), { now: 0 });
      const raw = JSON.parse(readFileSync(retroPath, "utf8").trim()) as Record<string, unknown>;
      assert.equal(raw.tokenSource, "none");
      assert.match(String(raw.tokenError), /No agent thread IDs were captured/);
      assert.equal("tokensInput" in raw || "tokensCached" in raw || "tokensOutput" in raw, false);
    } finally {
      cleanup();
    }
  });

  it("records tokenSource none when the run's threads have no token rows in the T3 DB", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const retroPath = join(dir, ".crucible", "retro.jsonl");
    const dbPath = join(dir, "statev2.sqlite");
    createFakeT3TokenDb(dbPath, [
      { id: "pt-x", threadId: "t-other-run", ordinal: 1, payload: { turnTokenUsage: { inputTokens: 9, outputTokens: 1 } } },
    ]);
    try {
      await runFourAgentReplay(
        dir,
        git,
        basePayload(dir, { retroPath, t3DbPath: dbPath }),
        (id) => ({ thread: { threadId: id } }),
        { now: 0 },
      );
      const [rec] = readRetroRecords(retroPath);
      assert.equal(rec!.tokenSource, "none");
      assert.match(rec!.tokenSource === "none" ? rec!.tokenError : "", /No token usage rows .* 3 agent thread/);
    } finally {
      cleanup();
    }
  });
});

describe("crucible-change resumes the builder's T3 thread", () => {
  it("does not compile a bare thread id string as a resume spec, because T3 would start a new thread", () => {
    // @ts-expect-error T3 reads spec.thread.threadId; a string would silently start a new thread.
    const wrong: T3ResumeThreadSpec = { brief: "fix", returns: null, thread: "t-build" };
    const right: T3ResumeThreadSpec = { brief: "fix", returns: null, thread: { threadId: "t-build" } };
    assert.equal(t3ResumedThread(wrong), undefined);
    assert.deepEqual(t3ResumedThread(right), { threadId: "t-build" });
  });

  it("keeps the environment of the thread it resumes", () => {
    assert.deepEqual(threadRefOf({ thread: { threadId: "t-1", environment: "env-a" } }), {
      threadId: "t-1",
      environment: "env-a",
    });
    assert.deepEqual(threadRefOf({ thread: { threadId: "t-1", environment: " " } }), { threadId: "t-1" });
    assert.deepEqual(threadRefOf({ thread: "t-2" }), { threadId: "t-2" });
    assert.equal(threadRefOf({ thread: {} }), undefined);
  });

  it("runs the verify retry and both review fixes in the builder's own thread, across durable replays", async () => {
    const { dir, git, cleanup } = initTempRepo();
    const specs: Record<string, FakeAgentSpec> = {};
    const ranIn: Record<string, string> = {};
    let fixes = 0;
    try {
      commitCrucibleConfig(dir, git, { maxReviewRounds: 3 });
      const res = await runWorkflowWithFakeRuntime(
        basePayload(dir, { verifyCmds: [FAIL_UNTIL_FLAG] }),
        (name, _brief, spec) => {
          specs[name] = spec;
          // A new thread per step unless T3 resumes one; the harness then reports the resumed thread.
          const fresh = { threadId: `t-${name}`, environment: "env-local" };
          ranIn[name] = t3ResumedThread(spec)?.threadId ?? fresh.threadId;
          if (name === "build-1") {
            commitFile(dir, git, "a.ts", "export const a = 1;\n");
            return { thread: fresh, value: { ok: true, summary: "first try fails verify" } };
          }
          if (name === "build-2") {
            writeFileSync(join(dir, "ok.flag"), "1");
            commitFile(dir, git, "a.ts", "export const a = 2;\n");
            return { thread: fresh, value: { ok: true, summary: "verify passes" } };
          }
          if (name.startsWith("review-fix-")) {
            fixes++;
            commitFile(dir, git, "a.ts", `export const a = ${2 + fixes};\n`);
            return { thread: fresh, value: { ok: true, summary: `fix ${fixes}` } };
          }
          const head = git("rev-parse", "HEAD").trim();
          const verdict = name === "review-r3" ? "approve" : "request_changes";
          return {
            thread: fresh,
            value: {
              reviewedSha: head,
              verdict,
              falsificationChecks: ["check 1", "check 2"],
              findings:
                verdict === "approve"
                  ? []
                  : [{ id: `f-${name}`, class: "correctness_bug", file: "a.ts", line: 1, summary: "s", trigger: "t" }],
            },
          };
        },
        { replay: true },
      );
      assert.equal(res.status, "approved", res.brief);
      assert.deepEqual(Object.keys(ranIn), [
        "build-1",
        "build-2",
        "review-r1",
        "review-fix-r1",
        "review-r2",
        "review-fix-r2",
        "review-r3",
      ]);
      // The builder's first turn opens the thread; the retry and both fixes continue it, in its environment.
      assert.equal(specs["build-1"]!.thread, undefined);
      for (const resumed of ["build-2", "review-fix-r1", "review-fix-r2"]) {
        assert.deepEqual(specs[resumed]!.thread, { threadId: "t-build-1", environment: "env-local" }, resumed);
        assert.equal(ranIn[resumed], "t-build-1", `${resumed} must run in the builder's thread`);
      }
      // Reviewers stay on fresh threads so they never see the builder's reasoning.
      for (const review of ["review-r1", "review-r2", "review-r3"]) {
        assert.equal(specs[review]!.thread, undefined, review);
      }
    } finally {
      cleanup();
    }
  });
});
