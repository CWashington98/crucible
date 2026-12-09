import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { detectGenericRepo, type FsProbe } from "../src/adapters/generic.js";
import { parseArgs } from "../src/cli.js";
import { getChangedFiles } from "../src/core/git.js";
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

  it("reads verifyTimeoutMs and timeouts.verifyMs from .crucible.json while ignoring malformed values", () => {
    const top = detectGenericRepo(fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: 600_000 }) }));
    assert.equal(top.verifyTimeoutMs, 600_000);

    const nested = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ timeouts: { verifyMs: 450_000 } }) }),
    );
    assert.equal(nested.verifyTimeoutMs, 450_000);

    const invalid = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ verifyTimeoutMs: -5, timeouts: { verifyMs: "fast" } }) }),
    );
    assert.equal(invalid.verifyTimeoutMs, undefined);
  });

  it("fails closed in CLI parseArgs on unknown flags and missing flag values", () => {
    assert.deepEqual(parseArgs(["doctor", "--json", "--cwd", "/tmp"]).json, true);
    assert.throws(() => parseArgs(["doctor", "--unknown-flag"]), /Unknown CLI argument/);
    assert.throws(() => parseArgs(["verify", "--base"]), /requires a value/);
    assert.throws(() => parseArgs(["verify", "--base", "--json"]), /requires a value/);
  });
});
