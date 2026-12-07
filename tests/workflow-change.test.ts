import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRetroRecords } from "../src/core/retro.js";
import { createCrucibleChangeWorkflow, type ChangeWorkflowPayload } from "../src/workflows/change.js";

type FakeStepEffect =
  | { readonly kind: "sync"; readonly fn: () => unknown }
  | { readonly kind: "promise"; readonly fn: () => Promise<unknown> }
  | { readonly kind: "step"; readonly name: string; readonly inner: FakeStepEffect }
  | { readonly kind: "agent"; readonly name: string; readonly spec: { readonly brief: string; readonly thread?: string } };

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
    spec: { readonly brief: string; readonly thread?: string },
  ) => {
    readonly threadId?: string;
    readonly thread?: { readonly threadId: string };
    readonly value: unknown;
  },
  hooks?: {
    readonly onRegistered?: (meta: FakeWorkflowMeta) => void;
    readonly onStep?: (name: string, innerKind: FakeStepEffect["kind"]) => void;
  },
): Promise<{ readonly status: string; readonly verdict: string; readonly headSha: string | null; readonly brief: string }> {
  let capturedBody: ((p: ChangeWorkflowPayload) => { [Symbol.iterator](): Generator<FakeStepEffect, unknown, unknown> }) | null = null;
  let capturedMeta: FakeWorkflowMeta | null = null;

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
    workflow: (_name: string, opts: FakeWorkflowMeta, body: typeof capturedBody) => {
      capturedMeta = opts;
      capturedBody = body;
      return { name: _name };
    },
    step: <A>(name: string, _opts: unknown, inner: { [Symbol.iterator](): Generator<FakeStepEffect, A, unknown> }) => {
      const first = inner[Symbol.iterator]().next();
      return makeEffect<A>({ kind: "step", name, inner: first.value as FakeStepEffect });
    },
    agent: <A>(name: string, spec: { readonly brief: string; readonly thread?: string }) => makeEffect<A>({ kind: "agent", name, spec }),
  };

  try {
    createCrucibleChangeWorkflow();
    assert.ok(capturedBody, "workflow body must be registered");
    if (capturedMeta && hooks?.onRegistered) {
      hooks.onRegistered(capturedMeta);
    }
    const gen = capturedBody(payload)[Symbol.iterator]();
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
    let registeredMeta: FakeWorkflowMeta | null = null;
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
            registeredMeta = meta;
          },
          onStep: (name, kind) => {
            steps.push({ name, kind });
          },
        },
      );

      assert.equal(res.status, "approved");
      assert.equal(registeredMeta?.version, 4);
      assert.ok(registeredMeta && "t3DbPath" in registeredMeta.payload);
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
