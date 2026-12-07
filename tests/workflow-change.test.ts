import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCrucibleChangeWorkflow, type ChangeWorkflowPayload } from "../src/workflows/change.js";

type FakeStepEffect =
  | { readonly kind: "sync"; readonly fn: () => unknown }
  | { readonly kind: "step"; readonly name: string; readonly inner: FakeStepEffect }
  | { readonly kind: "agent"; readonly name: string; readonly spec: { readonly brief: string } };

function makeEffect<A>(effect: FakeStepEffect): { [Symbol.iterator](): Generator<FakeStepEffect, A, unknown> } {
  return {
    *[Symbol.iterator]() {
      return (yield effect) as A;
    },
  };
}

function runWorkflowWithFakeRuntime(
  payload: ChangeWorkflowPayload,
  onAgent: (name: string, brief: string) => { readonly threadId: string; readonly value: unknown },
): { readonly status: string; readonly verdict: string; readonly headSha: string | null; readonly brief: string } {
  let capturedBody: ((p: ChangeWorkflowPayload) => { [Symbol.iterator](): Generator<FakeStepEffect, unknown, unknown> }) | null = null;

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
    gen: <A>(fn: () => Generator<FakeStepEffect, A, unknown>) => ({ [Symbol.iterator]: fn }),
  };
  g.T3 = {
    workflow: (_name: string, _opts: unknown, body: typeof capturedBody) => {
      capturedBody = body;
      return { name: _name };
    },
    step: <A>(name: string, _opts: unknown, inner: { [Symbol.iterator](): Generator<FakeStepEffect, A, unknown> }) => {
      const first = inner[Symbol.iterator]().next();
      return makeEffect<A>({ kind: "step", name, inner: first.value as FakeStepEffect });
    },
    agent: <A>(name: string, spec: { readonly brief: string }) => makeEffect<A>({ kind: "agent", name, spec }),
  };

  try {
    createCrucibleChangeWorkflow();
    assert.ok(capturedBody, "workflow body must be registered");
    const gen = capturedBody(payload)[Symbol.iterator]();
    let nextInput: unknown = undefined;
    while (true) {
      const step = gen.next(nextInput);
      if (step.done) {
        return step.value as { status: string; verdict: string; headSha: string | null; brief: string };
      }
      const eff = step.value;
      if (eff.kind === "step" && eff.inner.kind === "sync") {
        nextInput = eff.inner.fn();
      } else if (eff.kind === "sync") {
        nextInput = eff.fn();
      } else if (eff.kind === "agent") {
        nextInput = onAgent(eff.name, eff.spec.brief);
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
    ...overrides,
  };
}

describe("crucible-change T3 Effect workflow refusal & safety paths", () => {
  it("refuses remote environment dispatch", () => {
    const { dir, cleanup } = initTempRepo();
    try {
      const res = runWorkflowWithFakeRuntime(basePayload(dir, { environment: "forge" }), () => {
        throw new Error("Should not invoke any agent");
      });
      assert.equal(res.status, "escalate");
      assert.match(res.brief, /Remote environment dispatch is not yet supported/);
    } finally {
      cleanup();
    }
  });

  it("refuses stale reviewedSha from reviewer", () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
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

  it("refuses no-op fixer that does not advance HEAD", () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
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

  it("runs security check on high-risk round 1 and re-runs on fix HEAD in round 2", () => {
    const { dir, git, cleanup } = initTempRepo();
    const calls: string[] = [];
    try {
      const res = runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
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

  it("refuses approval if HEAD moves after reviewer approves", () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      const res = runWorkflowWithFakeRuntime(basePayload(dir), (name) => {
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

  it("enforces review round cap (distinct open findings) and honors custom verifyCmds", () => {
    const { dir, git, cleanup } = initTempRepo();
    try {
      // Make default package.json test script fail so test ONLY passes if verifyCmds override is honored.
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: 'node -e "process.exit(1)"' } }));
      git("add", "package.json");
      git("commit", "-m", "chore: failing default test");

      const res = runWorkflowWithFakeRuntime(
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
});
