import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { detectGenericRepo, type FsProbe } from "../src/adapters/generic.js";
import { parseArgs } from "../src/cli.js";
import { MAX_VERIFY_TIMEOUT_MS } from "../src/core/adapter.js";
import { getChangedFiles } from "../src/core/git.js";
import { runStandaloneSlice } from "../src/core/runner.js";
import { runLocalVerify } from "../src/core/verify.js";
import type { T3AgentSpec } from "../src/workflows/change.js";

function fakeFs(files: Record<string, string>): FsProbe {
  return {
    exists: (p) => Object.prototype.hasOwnProperty.call(files, p),
    readText: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p]! : null),
  };
}

describe("PR 1 fail-closed boundaries & type guards", () => {
  it("enforces T3NewThreadSpec | T3ResumeThreadSpec at compile time", () => {
    const validNew: T3AgentSpec = {
      brief: "build",
      returns: {},
      model: { instanceId: "claudeHub", model: "claude-sonnet-5-5" },
      project: "/repo",
      runtimeMode: "full-access",
    };
    const validResume: T3AgentSpec = {
      brief: "fix",
      returns: {},
      thread: "t-123",
    };
    // @ts-expect-error — resumed threads must never pass project/model/runtimeMode
    const invalidResume: T3AgentSpec = {
      brief: "fix",
      returns: {},
      thread: "t-123",
      project: "/repo",
    };
    assert.ok(validNew.brief && validResume.thread && invalidResume.brief);
  });

  it("throws on syntax-invalid or non-object .crucible.json", () => {
    assert.throws(
      () => detectGenericRepo(fakeFs({ ".crucible.json": "{ not valid json" })),
      /Invalid \.crucible\.json/,
    );
    assert.throws(
      () => detectGenericRepo(fakeFs({ ".crucible.json": "[]" })),
      /root value must be a JSON object/,
    );
    assert.throws(
      () => detectGenericRepo(fakeFs({ ".crucible.json": "null" })),
      /root value must be a JSON object/,
    );
  });

  it("throws from getChangedFiles when git diff fails instead of returning []", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-git-fail-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(join(dir, "a.txt"), "hi\n");
      execFileSync("git", ["add", "a.txt"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

      assert.deepEqual(getChangedFiles(dir, "HEAD"), []);
      assert.throws(
        () => getChangedFiles(dir, "nonexistent-base-ref-xyz"),
        /Failed to compute changed files/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed with exitCode 124 when a verify command exceeds timeoutMs", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-verify-timeout-"));
    try {
      const res = runLocalVerify(dir, "abcdef123456", ['node -e "setTimeout(() => {}, 5000)"'], {
        timeoutMs: 150,
      });
      assert.equal(res.passed, false);
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0]!.exitCode, 124);
      assert.match(res.results[0]!.failureTail, /timed out after 150ms/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills the whole process group on verify timeout so background children cannot outlive it", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-verify-pgkill-"));
    try {
      // The shell starts a background child (which records its pid and would
      // write survived.txt after 1s), then blocks in the foreground past the timeout.
      const cmd = "sh -c 'echo $$ > child.pid; sleep 1; echo survived > survived.txt' & sleep 30";
      const res = runLocalVerify(dir, "abcdef123456", [cmd], { timeoutMs: 500 });
      assert.equal(res.results[0]!.exitCode, 124);

      const childPid = Number(readFileSync(join(dir, "child.pid"), "utf8").trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0, "background child recorded its pid");
      assert.throws(
        () => process.kill(childPid, 0),
        (err: NodeJS.ErrnoException) => err.code === "ESRCH",
        "background child must already be dead when runLocalVerify returns",
      );

      // Belt and braces: had the child survived, it would write this marker after 1s.
      execFileSync("sleep", ["1.5"]);
      assert.equal(existsSync(join(dir, "survived.txt")), false, "background child wrote its marker, so it outlived the timeout");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads verifyTimeoutMs and timeouts.verifyMs from .crucible.json, clamps upper bound, and rejects < 1ms or bad types", () => {
    const top = detectGenericRepo(fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: 600_000 }) }));
    assert.equal(top.verifyTimeoutMs, 600_000);

    const nested = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ timeouts: { verifyMs: 450_000 } }) }),
    );
    assert.equal(nested.verifyTimeoutMs, 450_000);
    assert.equal(nested.timeouts?.verifyMs, 450_000);

    const clamped = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: MAX_VERIFY_TIMEOUT_MS + 99_999 }) }),
    );
    assert.equal(clamped.verifyTimeoutMs, MAX_VERIFY_TIMEOUT_MS);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => warnings.push(a.map(String).join(" "));
    try {
      const subOne = detectGenericRepo(
        fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: 0.5 }) }),
      );
      assert.equal(subOne.verifyTimeoutMs, undefined);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /verifyTimeoutMs=0\.5/);

      warnings.length = 0;
      const badType = detectGenericRepo(
        fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: "600000" }) }),
      );
      assert.equal(badType.verifyTimeoutMs, undefined);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /verifyTimeoutMs="600000"/);

      warnings.length = 0;
      const badNested = detectGenericRepo(
        fakeFs({ ".crucible.json": JSON.stringify({ timeouts: { verifyMs: "bad" } }) }),
      );
      assert.equal(badNested.verifyTimeoutMs, undefined);
      assert.equal(warnings.length, 1, "invalid timeouts.verifyMs should warn once, not twice");
      assert.match(warnings[0]!, /timeouts\.verifyMs="bad"/);
    } finally {
      console.warn = origWarn;
    }
  });

  it("threads .crucible.json verifyTimeoutMs through CLI verify and runStandaloneSlice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-timeout-wire-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(
        join(dir, ".crucible.json"),
        JSON.stringify({
          verify: ['node -e "setTimeout(() => {}, 5000)"'],
          verifyTimeoutMs: 120,
        }),
      );
      execFileSync("git", ["add", ".crucible.json"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

      // 1. CLI `crucible verify` call site
      let cliStdout = "";
      let cliCode = 0;
      try {
        cliStdout = execFileSync(
          process.execPath,
          ["--import", "tsx", join(process.cwd(), "src", "cli.ts"), "verify", "--cwd", dir, "--base", "main", "--json"],
          { encoding: "utf8", timeout: 10_000 },
        );
      } catch (err) {
        const e = err as { status?: number; stdout?: string };
        cliCode = e.status ?? 1;
        cliStdout = e.stdout ?? "";
      }
      assert.equal(cliCode, 1);
      const parsed = JSON.parse(cliStdout) as { verify: { results: Array<{ exitCode: number; failureTail: string }> } };
      assert.equal(parsed.verify.results[0]!.exitCode, 124);
      assert.match(parsed.verify.results[0]!.failureTail, /timed out after 120ms/i);

      // 2. runner.ts `runStandaloneSlice` call site
      const runnerFailures: string[] = [];
      const runnerRes = await runStandaloneSlice(
        {
          cwd: dir,
          slice: { slug: "timeout-test", outcome: "verify timeout reaches runner", base: "main" },
          retroPath: join(dir, ".crucible", "retro.jsonl"),
        },
        {
          async runBuild(ctx) {
            if (ctx.lastFailure) runnerFailures.push(ctx.lastFailure);
          },
        },
      );
      assert.equal(runnerRes.status, "escalate");
      assert.ok(
        runnerFailures.some((f) => /timed out after 120ms/i.test(f)),
        `expected runner to receive 120ms timeout failure, got: ${JSON.stringify(runnerFailures)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed in CLI parseArgs on unknown flags and missing flag values", () => {
    assert.deepEqual(parseArgs(["doctor", "--json", "--cwd", "/tmp"]).json, true);
    assert.throws(() => parseArgs(["doctor", "--unknown-flag"]), /Unknown CLI argument/);
    assert.throws(() => parseArgs(["verify", "--base"]), /requires a value/);
    assert.throws(() => parseArgs(["verify", "--base", "--json"]), /requires a value/);
  });
});
