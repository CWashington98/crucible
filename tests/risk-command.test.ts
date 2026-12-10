import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGenericAdapter, detectGenericRepo, type FsProbe } from "../src/adapters/generic.js";
import { deriveRiskSides, MAX_LOG_STREAM_BYTES } from "../src/adapters/risk-command.js";
import { isolatedGitEnv } from "../src/core/git.js";
import { resolveHighRiskRules } from "../src/core/adapter.js";
import {
  classifyRiskWithDerived,
  DEFAULT_RISK_COMMAND_TIMEOUT_MS,
  interpretRiskCommandRun,
  MAX_RISK_COMMAND_TIMEOUT_MS,
  parseRiskCacheEntry,
  parseRiskCommandConfig,
  parseRiskCommandOutput,
  riskCacheKey,
  serializeRiskCacheEntry,
  type DerivedRiskSide,
} from "../src/core/risk-command.js";
import { DEFAULT_HIGH_RISK_PATTERNS, ratchetRisk, type HighRiskRule } from "../src/core/slice.js";

const out = (paths: unknown, version: unknown = 1): string => JSON.stringify({ version, paths });

describe("riskCommand output contract (parse at the boundary)", () => {
  it("accepts a valid version 1 document and keeps every path with its reason", () => {
    const parsed = parseRiskCommandOutput(
      out([
        { path: "src/payments/charge.ts", reason: "listed in payments registry" },
        { path: " src/webhooks/** ", reason: " inbound webhook handler " },
      ]),
    );
    assert.deepEqual(parsed, {
      ok: true,
      value: [
        { pattern: "src/payments/charge.ts", reason: "listed in payments registry" },
        { pattern: "src/webhooks/**", reason: "inbound webhook handler" },
      ],
    });
  });

  it("accepts an empty paths list (the repo derives nothing extra)", () => {
    assert.deepEqual(parseRiskCommandOutput(out([])), { ok: true, value: [] });
  });

  const rejects: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["malformed JSON", "{ version: 1,", /printed invalid JSON on stdout/],
    ["empty stdout", "", /printed nothing on stdout/],
    ["non-JSON log line before the document", `installing…\n${out([])}`, /printed invalid JSON/],
    ["a JSON array root", "[]", /must be a JSON object/],
    ["a missing version", JSON.stringify({ paths: [] }), /has no "version"/],
    ["an unknown version", out([], 2), /unsupported output version 2 \(expected 1\)/],
    ["a string version", out([], "1"), /unsupported output version "1"/],
    ["paths that is not an array", out({ a: 1 }), /"paths" must be an array/],
    ["an unknown top-level key", JSON.stringify({ version: 1, paths: [], extra: true }), /unknown key "extra"/],
    ["an entry that is not an object", out(["src/a.ts"]), /paths\[0\] must be an object/],
    ["an entry with no path", out([{ reason: "r" }]), /paths\[0\] has no "path"/],
    ["an entry with a blank path", out([{ path: "  ", reason: "r" }]), /paths\[0\] has no "path"/],
    ["an entry with no reason", out([{ path: "a.ts" }]), /paths\[0\] has no "reason"/],
    ["an entry with a blank reason", out([{ path: "a.ts", reason: "" }]), /paths\[0\] has no "reason"/],
    ["an entry with an unknown key", out([{ path: "a.ts", reason: "r", reasons: [] }]), /unknown key "reasons"/],
    ["an absolute path", out([{ path: "/etc/passwd", reason: "r" }]), /is absolute/],
    ["a Windows absolute path", out([{ path: "C:\\repo\\a.ts", reason: "r" }]), /is absolute/],
    ["a path escaping the repo", out([{ path: "src/../../x", reason: "r" }]), /"\.\." segment/],
    ["a multi-line reason", out([{ path: "a.ts", reason: "one\ntwo" }]), /reason must be one line/],
    ["an over-long reason", out([{ path: "a.ts", reason: "x".repeat(201) }]), /longer than 200 characters/],
  ];
  for (const [name, stdout, error] of rejects) {
    it(`rejects ${name}`, () => {
      const parsed = parseRiskCommandOutput(stdout);
      assert.equal(parsed.ok, false);
      if (!parsed.ok) assert.match(parsed.error, error);
    });
  }

  it("reports the index of the first bad entry", () => {
    const parsed = parseRiskCommandOutput(out([{ path: "a.ts", reason: "r" }, { path: "b.ts" }]));
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.match(parsed.error, /^paths\[1\] has no "reason"$/);
  });
});

describe("riskCommand run interpretation (every failure mode is a failure)", () => {
  it("passes only exit 0 with valid output", () => {
    assert.equal(interpretRiskCommandRun({ kind: "exited", exitCode: 0, stdout: out([]) }).ok, true);
  });
  const failures: ReadonlyArray<readonly [Parameters<typeof interpretRiskCommandRun>[0], RegExp]> = [
    [{ kind: "exited", exitCode: 2, stdout: out([]) }, /^exited with code 2$/],
    [{ kind: "exited", exitCode: 0, stdout: "nope" }, /invalid JSON/],
    [{ kind: "exited", exitCode: 0, stdout: out([], 9) }, /unsupported output version 9/],
    [{ kind: "timedOut", timeoutMs: 250 }, /^timed out after 250ms$/],
    [{ kind: "signalled", signal: "SIGKILL" }, /killed by SIGKILL/],
    [{ kind: "outputTooLarge", maxBytes: 10 }, /more than 10 bytes/],
    [{ kind: "spawnFailed", message: "ENOENT" }, /could not start \(ENOENT\)/],
  ];
  for (const [run, error] of failures) {
    it(`fails on ${run.kind}${run.kind === "exited" ? ` (${run.exitCode})` : ""}`, () => {
      const res = interpretRiskCommandRun(run);
      assert.equal(res.ok, false);
      if (!res.ok) assert.match(res.error, error);
    });
  }
});

describe("riskCommand config (.crucible.json)", () => {
  it("is not configured when riskCommand is absent, even if a timeout is set", () => {
    assert.deepEqual(parseRiskCommandConfig({ riskCommandTimeoutMs: 5 }), { ok: true, value: undefined });
  });
  it("defaults the timeout to 60s", () => {
    assert.deepEqual(parseRiskCommandConfig({ riskCommand: " pnpm -s crucible:risk " }), {
      ok: true,
      value: { command: "pnpm -s crucible:risk", timeoutMs: DEFAULT_RISK_COMMAND_TIMEOUT_MS },
    });
  });
  it("floors, clamps and rejects timeouts like verifyTimeoutMs, with a warning", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const timeout = (raw: unknown) => {
      const res = parseRiskCommandConfig({ riskCommand: "x", riskCommandTimeoutMs: raw }, warn);
      assert.equal(res.ok, true);
      return res.ok ? res.value?.timeoutMs : undefined;
    };
    assert.equal(timeout(1500.9), 1500);
    assert.equal(timeout(10_000_000), MAX_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(timeout(0), DEFAULT_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(timeout("30s"), DEFAULT_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0]!, /Clamping riskCommandTimeoutMs=10000000ms to maximum 600000ms/);
    assert.match(warnings[1]!, /Ignoring invalid riskCommandTimeoutMs=0/);
  });
  for (const bad of ["", "   ", 42, true, ["pnpm"], null]) {
    it(`treats riskCommand=${JSON.stringify(bad)} as an error, never as "not configured"`, () => {
      const res = parseRiskCommandConfig({ riskCommand: bad });
      assert.equal(res.ok, false);
    });
  }
  it("detect() exposes a configured riskCommand and refuses an unusable one", () => {
    const fs = (config: unknown): FsProbe => ({
      exists: (p) => p === ".crucible.json",
      readText: (p) => (p === ".crucible.json" ? JSON.stringify(config) : null),
    });
    const detected = detectGenericRepo(fs({ riskCommand: "node risk.mjs", riskCommandTimeoutMs: 5000 }));
    assert.deepEqual(detected.riskCommand, { command: "node risk.mjs", timeoutMs: 5000 });
    assert.equal(detectGenericRepo(fs({})).riskCommand, undefined);
    assert.throws(() => detectGenericRepo(fs({ riskCommand: "" })), /Invalid \.crucible\.json: riskCommand must be a non-empty string/);
  });
});

describe("merge order: defaults + static lists + derived paths", () => {
  const ok = (side: "base" | "head", rules: readonly HighRiskRule[]): DerivedRiskSide => ({
    status: "ok",
    side,
    command: "node risk.mjs",
    treeHash: "t",
    rules,
    cached: false,
  });
  const reasonsOf = (assessment: ReturnType<typeof classifyRiskWithDerived>, file: string) =>
    assessment.highRiskMatches.find((m) => m.file === file)?.reasons;

  it("each source contributes, and every match says why", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {
      highRiskPaths: ["infra/**"],
      extendHighRiskPaths: ["ops/deploy.sh"],
    });
    const risk = classifyRiskWithDerived(
      ["src/auth/oauth.ts", "infra/main.tf", "ops/deploy.sh", "src/sms/send.ts", "src/ui/button.tsx"],
      staticRules,
      [ok("base", [{ pattern: "src/sms/**", reason: "sends SMS (registry: channels)" }]), ok("head", [])],
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/auth/oauth.ts", "infra/main.tf", "ops/deploy.sh", "src/sms/send.ts"]);
    assert.deepEqual(reasonsOf(risk, "src/auth/oauth.ts"), [
      'Crucible default high-risk pattern "**/auth/**"',
      'Crucible default high-risk pattern "**/*auth*"',
    ]);
    assert.deepEqual(reasonsOf(risk, "infra/main.tf"), ['.crucible.json highRiskPaths "infra/**"']);
    assert.deepEqual(reasonsOf(risk, "ops/deploy.sh"), ['.crucible.json extendHighRiskPaths "ops/deploy.sh"']);
    assert.deepEqual(reasonsOf(risk, "src/sms/send.ts"), ["sends SMS (registry: channels) (riskCommand, base)"]);
  });

  it("replaceHighRiskPaths drops the defaults but never the derived paths", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {
      highRiskPaths: ["infra/**"],
      replaceHighRiskPaths: true,
    });
    const risk = classifyRiskWithDerived(["src/auth/session.ts", "src/sms/send.ts"], staticRules, [
      ok("head", [{ pattern: "src/sms/send.ts", reason: "sends SMS" }]),
    ]);
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/sms/send.ts"]);
    assert.throws(
      () => resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, { replaceHighRiskPaths: true }),
      /requires a non-empty highRiskPaths list/,
    );
  });

  it("uses the union of base and HEAD: either side alone makes a file high", () => {
    const risk = classifyRiskWithDerived(["a.ts", "b.ts", "c.ts"], [], [
      ok("base", [{ pattern: "a.ts", reason: "base registry" }]),
      ok("head", [{ pattern: "b.ts", reason: "new HEAD registry" }]),
    ]);
    assert.deepEqual(reasonsOf(risk, "a.ts"), ["base registry (riskCommand, base)"]);
    assert.deepEqual(reasonsOf(risk, "b.ts"), ["new HEAD registry (riskCommand, HEAD)"]);
    assert.equal(reasonsOf(risk, "c.ts"), undefined);
  });

  it("without a configured command on either side, behaves exactly like the static classifier", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {});
    const sides: DerivedRiskSide[] = [{ status: "notConfigured", side: "base" }, { status: "notConfigured", side: "head" }];
    assert.equal(classifyRiskWithDerived(["src/app.ts"], staticRules, sides).level, "standard");
    assert.equal(classifyRiskWithDerived(["docs/a.md"], staticRules, sides).level, "low");
  });

  it("fails closed: any failed side makes every changed file high, with a one-line reason", () => {
    const risk = classifyRiskWithDerived(
      ["src/app.ts", "docs/readme.md", "src/auth/oauth.ts"],
      resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {}),
      [ok("base", []), { status: "failed", side: "head", reason: "exited with code 2" }],
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/app.ts", "docs/readme.md", "src/auth/oauth.ts"]);
    assert.equal(risk.reason, "riskCommand failed on HEAD: exited with code 2. Whole diff treated as high risk.");
    assert.doesNotMatch(risk.reason, /\n/);
    assert.deepEqual(reasonsOf(risk, "src/auth/oauth.ts")?.[0], "riskCommand failed on HEAD: exited with code 2");
    assert.equal(reasonsOf(risk, "src/auth/oauth.ts")?.length, 3);
  });

  it("ratchetRisk keeps every reason when two high rounds merge", () => {
    const a = classifyRiskWithDerived(["a.ts"], [], [ok("base", [{ pattern: "a.ts", reason: "r1" }])]);
    const b = classifyRiskWithDerived(["a.ts", "b.ts"], [], [ok("head", [{ pattern: "*.ts", reason: "r2" }])]);
    const merged = ratchetRisk(a, b);
    assert.deepEqual(merged.highRiskMatches, [
      { file: "a.ts", reasons: ["r1 (riskCommand, base)", "r2 (riskCommand, HEAD)"] },
      { file: "b.ts", reasons: ["r2 (riskCommand, HEAD)"] },
    ]);
    assert.deepEqual(merged.matchedHighRiskFiles, ["a.ts", "b.ts"]);
  });
});

describe("riskCommand cache entries", () => {
  it("keys on both tree and command", () => {
    assert.notEqual(riskCacheKey("tree1", "cmd"), riskCacheKey("tree2", "cmd"));
    assert.notEqual(riskCacheKey("tree1", "cmd"), riskCacheKey("tree1", "cmd2"));
    assert.equal(riskCacheKey("tree1", "cmd"), riskCacheKey("tree1", "cmd"));
  });
  it("round-trips, and treats a mismatched or corrupt entry as a miss", () => {
    const rules = [{ pattern: "a.ts", reason: "r" }];
    const text = serializeRiskCacheEntry("tree1", "cmd", rules);
    assert.deepEqual(parseRiskCacheEntry(text, "tree1", "cmd"), rules);
    assert.equal(parseRiskCacheEntry(text, "tree2", "cmd"), undefined);
    assert.equal(parseRiskCacheEntry(text, "tree1", "other"), undefined);
    assert.equal(parseRiskCacheEntry("{", "tree1", "cmd"), undefined);
    const tampered = JSON.stringify({ treeHash: "tree1", command: "cmd", output: { version: 1, paths: [{ path: "/abs", reason: "r" }] } });
    assert.equal(parseRiskCacheEntry(tampered, "tree1", "cmd"), undefined);
  });
});

// ---------------------------------------------------------------------------
// Fixture repos: real git, a real node script as riskCommand, real worktrees.
// ---------------------------------------------------------------------------

/** The riskCommand script: prints registry.json as contract output, counting each run. */
const RISK_SCRIPT = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.env.RISK_TEST_COUNTER) appendFileSync(process.env.RISK_TEST_COUNTER, process.cwd() + "\\n");
if (process.env.RISK_TEST_FAIL_FLAG && existsSync(process.env.RISK_TEST_FAIL_FLAG)) {
  console.error("flag set: failing on purpose");
  process.exit(3);
}
console.error("stderr is ignored but logged");
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;

const RISK_CMD = "node risk.mjs";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let root: string;
let counter: string;
let failFlag: string;
let sandboxTmp: string;
const originalTmp = process.env.TMPDIR;

function write(repo: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
}

function commit(repo: string, files: Readonly<Record<string, string>>, message: string): void {
  write(repo, files);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

/** A repo whose main branch has the script, a registry and riskCommand; HEAD is a feature branch. */
function makeRepo(opts: {
  readonly registry: readonly string[];
  readonly config?: Readonly<Record<string, unknown>>;
  readonly script?: string;
}): string {
  const repo = mkdtempSync(join(root, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  commit(
    repo,
    {
      ".crucible.json": JSON.stringify(opts.config ?? { riskCommand: RISK_CMD }),
      "risk.mjs": opts.script ?? RISK_SCRIPT,
      "registry.json": JSON.stringify(opts.registry),
      "src/payments/charge.ts": "export const charge = 1;\n",
      "src/sms/send.ts": "export const send = 1;\n",
      "src/ui/button.ts": "export const button = 1;\n",
    },
    "base",
  );
  git(repo, "checkout", "-q", "-b", "feature");
  return repo;
}

function hashObject(repo: string, content: string): string {
  return execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: `${content}\n`, encoding: "utf8" }).trim();
}

/** The base tree with registry.json replaced by `[]`. */
function emptyRegistryTree(repo: string): string {
  const empty = hashObject(repo, "[]");
  const listing = git(repo, "ls-tree", "main").replace(git(repo, "rev-parse", "main:registry.json"), empty);
  return execFileSync("git", ["mktree"], { cwd: repo, input: `${listing}\n`, encoding: "utf8" }).trim();
}

function runs(): readonly string[] {
  return existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean) : [];
}

function classify(repo: string) {
  const adapter = createGenericAdapter("main");
  const files = git(repo, "diff", "--name-only", "main...HEAD").split("\n").filter(Boolean);
  return adapter.classifyRisk(files, adapter.detect(repo), { cwd: repo, base: "main" });
}

describe("riskCommand in a real fixture repo", () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), "crucible-risk-test-"));
    counter = join(root, "runs.txt");
    failFlag = join(root, "fail.flag");
    sandboxTmp = join(root, "os-tmp");
    mkdirSync(sandboxTmp);
    process.env.RISK_TEST_COUNTER = counter;
    process.env.RISK_TEST_FAIL_FLAG = failFlag;
    // Worktrees go under os.tmpdir(); pointing it at the sandbox lets the tests prove cleanup.
    process.env.TMPDIR = sandboxTmp;
  });
  after(() => {
    delete process.env.RISK_TEST_COUNTER;
    delete process.env.RISK_TEST_FAIL_FLAG;
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    rmSync(counter, { force: true });
    rmSync(failFlag, { force: true });
  });

  it("classifies a registry-listed file high with the script's reason, and cleans up its worktrees", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n", "src/ui/button.ts": "export const button = 2;\n" }, "edit");

    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
    ]);
    assert.equal(runs().length, 2, "one run per side");
    assert.ok(runs().every((cwd) => resolve(cwd).startsWith(resolve(sandboxTmp))), "ran inside temporary worktrees");
    assert.deepEqual(readdirSync(sandboxTmp), [], "temporary worktrees removed");
    assert.equal(git(repo, "worktree", "list").split("\n").length, 1, "no worktree left registered");
    const logs = readdirSync(join(repo, ".crucible", "logs", "risk"));
    assert.equal(logs.length, 2);
    const log = readFileSync(join(repo, ".crucible", "logs", "risk", logs[0]!), "utf8");
    assert.match(log, /stderr is ignored but logged/);
    assert.match(log, /^\$ node risk\.mjs/);
  });

  it("caches per (tree, command): a hit on the same trees, a miss only for the side that changed", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit 1");

    const first = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(first.map((s) => s.status === "ok" && s.cached), [false, false]);
    assert.equal(runs().length, 2);

    const second = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(second.map((s) => s.status === "ok" && s.cached), [true, true]);
    assert.equal(runs().length, 2, "same trees: no new runs");

    commit(repo, { "src/ui/button.ts": "export const button = 3;\n" }, "edit 2");
    const third = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(third.map((s) => s.status === "ok" && s.cached), [true, false]);
    assert.equal(runs().length, 3, "only the new HEAD tree ran");

    const cacheDir = join(repo, ".git", "crucible", "risk-cache");
    assert.equal(readdirSync(cacheDir).length, 3, "cache lives in the git dir, one entry per tree");
    assert.equal(existsSync(join(repo, ".crucible", "cache")), false, "nothing cached in the working tree");
  });

  it("never caches a failure: the next call runs the command again", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    writeFileSync(failFlag, "1");

    const failed = classify(repo);
    assert.equal(failed.level, "high");
    assert.match(failed.reason, /^riskCommand failed on base: "node risk\.mjs" on tree [0-9a-f]{12} exited with code 3 \(log: \.crucible\/logs\/risk\/base-[0-9a-f]{12}\.log\)/);
    assert.equal(runs().length, 2);
    assert.equal(existsSync(join(repo, ".git", "crucible", "risk-cache")), false, "failure not cached");

    const failedAgain = classify(repo);
    assert.equal(failedAgain.level, "high");
    assert.equal(runs().length, 4, "re-ran both sides");

    rmSync(failFlag);
    const recovered = classify(repo);
    assert.equal(recovered.level, "standard");
    assert.equal(runs().length, 6);
  });

  const failureModes: ReadonlyArray<readonly [string, string, Readonly<Record<string, unknown>>, RegExp]> = [
    ["a non-zero exit", "process.exit(2);\n", {}, /exited with code 2/],
    ["a timeout", "setTimeout(() => {}, 10_000);\n", { riskCommandTimeoutMs: 300 }, /timed out after 300ms/],
    ["malformed JSON", 'console.log("{ not json");\n', {}, /printed invalid JSON on stdout/],
    ["an unknown version", 'console.log(JSON.stringify({ version: 2, paths: [] }));\n', {}, /unsupported output version 2 \(expected 1\)/],
    ["an entry with no reason", 'console.log(JSON.stringify({ version: 1, paths: [{ path: "x" }] }));\n', {}, /paths\[0\] has no "reason"/],
    ["a command that does not exist", "", { riskCommand: "definitely-not-a-real-command-xyz" }, /exited with code 127/],
  ];
  for (const [name, script, config, reason] of failureModes) {
    it(`fails closed on ${name}: whole diff high, never the static defaults`, () => {
      const repo = makeRepo({ registry: [], script, config: { riskCommand: RISK_CMD, ...config } });
      commit(repo, { "src/ui/button.ts": "export const button = 2;\n", "docs/notes.md": "hi\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high", "a plain UI + docs diff would be standard without the failure");
      assert.deepEqual([...risk.matchedHighRiskFiles].sort(), ["docs/notes.md", "src/ui/button.ts"]);
      assert.match(risk.reason, reason);
      assert.match(risk.reason, /^riskCommand failed on base: .*Whole diff treated as high risk\.$/);
      assert.doesNotMatch(risk.reason, /\n/);
      assert.deepEqual(readdirSync(sandboxTmp), [], "worktree removed even after a failure");
    });
  }

  describe("run logs are capped per stream and say what was cut (F10)", () => {
    const logs = (repo: string): string[] => {
      const dir = join(repo, ".crucible", "logs", "risk");
      return readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8"));
    };
    const LOG_CEILING = 2 * MAX_LOG_STREAM_BYTES + 4096; // two capped streams plus headers

    it("a 21 MB stdout still fails closed, and each log keeps only the first 256 KiB of it", () => {
      const repo = makeRepo({ registry: [], script: 'process.stdout.write("x".repeat(21 * 1024 * 1024));\n' });
      commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high");
      assert.match(risk.reason, /printed more than 20971520 bytes on stdout/);

      const written = logs(repo);
      assert.equal(written.length, 2, "one log per side");
      for (const log of written) {
        assert.ok(Buffer.byteLength(log) <= LOG_CEILING, `log is ${Buffer.byteLength(log)} bytes`);
        assert.match(log, /--- stdout \(\d{8,} bytes captured, truncated: the log keeps the first 262144\) ---/);
        assert.match(log, /--- stdout truncated: \d+ more bytes not logged ---/);
        assert.match(log, /^result=failed: printed more than 20971520 bytes on stdout/m);
      }
    });

    it("a large stderr is cut in the log but a successful result is unchanged", () => {
      const script = `process.stderr.write("e".repeat(3 * 1024 * 1024));
console.log(JSON.stringify({ version: 1, paths: [{ path: "src/sms/**", reason: "sms" }] }));
`;
      const repo = makeRepo({ registry: [], script });
      commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches, [{ file: "src/sms/send.ts", reasons: ["sms (riskCommand, base)", "sms (riskCommand, HEAD)"] }]);

      const written = logs(repo);
      assert.equal(written.length, 2);
      for (const log of written) {
        assert.ok(Buffer.byteLength(log) <= LOG_CEILING, `log is ${Buffer.byteLength(log)} bytes`);
        assert.match(log, /--- stdout \(\d+ bytes captured\) ---\n\{"version":1/);
        assert.match(log, /--- stderr \(3145728 bytes captured, truncated: the log keeps the first 262144\) ---/);
        assert.match(log, /--- stderr truncated: 2883584 more bytes not logged ---/);
      }
    });

    // Review N-1 and L-1 (#55): the exact boundary, and a cap that falls inside a multibyte character.
    const stderrCases: ReadonlyArray<readonly [string, string, RegExp, string | undefined, number]> = [
      ["exactly the cap", '"a".repeat(262144)', /--- stderr \(262144 bytes captured\) ---\n/, undefined, 262144],
      ["one byte over the cap", '"a".repeat(262145)', /--- stderr \(262145 bytes captured, truncated: the log keeps the first 262144\) ---\n/, "--- stderr truncated: 1 more bytes not logged ---", 262144],
      ["a 3-byte character across the cap", '"a".repeat(262143) + "\\u20ac" + "b".repeat(10)', /--- stderr \(262156 bytes captured, truncated: the log keeps the first 262143\) ---\n/, "--- stderr truncated: 13 more bytes not logged ---", 262143],
      ["a 4-byte character across the cap", '"a".repeat(262142) + "\\u{1F600}" + "b".repeat(10)', /--- stderr \(262156 bytes captured, truncated: the log keeps the first 262142\) ---\n/, "--- stderr truncated: 14 more bytes not logged ---", 262142],
    ];
    for (const [name, expr, header, trailer, keptBytes] of stderrCases) {
      it(`stderr of ${name}: cut on a character boundary, never over the cap, no U+FFFD`, () => {
        const script = `process.stderr.write(${expr});\nconsole.log(JSON.stringify({ version: 1, paths: [] }));\n`;
        const repo = makeRepo({ registry: [], script });
        commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
        assert.equal(classify(repo).level, "standard");
        for (const log of logs(repo)) {
          assert.match(log, header);
          const body = log.slice(log.search(header)).replace(header, "");
          const kept = trailer === undefined ? body : body.slice(0, body.indexOf(`\n${trailer}`));
          if (trailer === undefined) assert.doesNotMatch(log, /stderr truncated/);
          else assert.ok(log.includes(`\n${trailer}`), `trailer "${trailer}" missing`);
          assert.equal(Buffer.byteLength(kept, "utf8"), keptBytes);
          assert.ok(!kept.includes("�"), "the cut made a U+FFFD");
        }
      });
    }

    it("the cut applies only to the log: a registry larger than the cap still classifies by its last entry", () => {
      const script = `const paths = Array.from({ length: 6000 }, (_, i) => ({ path: "src/filler/f" + i + ".ts", reason: "filler entry " + i }));
paths.push({ path: "src/sms/send.ts", reason: "last entry" });
console.log(JSON.stringify({ version: 1, paths }));
`;
      const repo = makeRepo({ registry: [], script });
      commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches, [
        { file: "src/sms/send.ts", reasons: ["last entry (riskCommand, base)", "last entry (riskCommand, HEAD)"] },
      ]);
      for (const log of logs(repo)) {
        assert.match(log, /--- stdout \(\d+ bytes captured, truncated: the log keeps the first 262144\) ---/);
        assert.doesNotMatch(log, /last entry/, "the log really was cut before the last entry");
      }
    });
  });

  it("a HEAD-only registry edit cannot declassify a file the base registry lists", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(
      repo,
      { "registry.json": JSON.stringify([]), "src/sms/send.ts": "export const send = 0; // spam everyone\n" },
      "quietly drop sms from the registry",
    );
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);
  });

  it("a HEAD edit to riskCommand itself cannot declassify either: base runs its own command", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(
      repo,
      {
        ".crucible.json": JSON.stringify({ riskCommand: `node -e 'console.log(JSON.stringify({version:1,paths:[]}))'` }),
        "src/sms/send.ts": "export const send = 0;\n",
      },
      "swap the risk command",
    );
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);

    const repo2 = makeRepo({ registry: ["src/sms/**"] });
    commit(repo2, { ".crucible.json": "{}", "src/sms/send.ts": "export const send = 0;\n" }, "remove riskCommand");
    const risk2 = classify(repo2);
    assert.equal(risk2.level, "high");
    assert.deepEqual(risk2.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);
  });

  it("a registry entry added on HEAD applies through the HEAD run", () => {
    const repo = makeRepo({ registry: [] });
    commit(repo, { "registry.json": JSON.stringify(["src/sms/send.ts"]), "src/sms/send.ts": "export const send = 2;\n" }, "add");
    const risk = classify(repo);
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, HEAD)",
    ]);
  });

  it("costs nothing when no side configures riskCommand: no run, no worktree, no cache", () => {
    const repo = makeRepo({ registry: ["src/ui/**"], config: {} });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    const sides = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(sides, [{ status: "notConfigured", side: "base" }, { status: "notConfigured", side: "head" }]);
    assert.equal(classify(repo).level, "standard");
    assert.equal(runs().length, 0);
    assert.equal(existsSync(join(repo, ".git", "crucible")), false);
    assert.equal(existsSync(join(repo, ".crucible", "logs", "risk")), false);
  });

  it("an empty diff never runs the command", () => {
    const repo = makeRepo({ registry: ["src/ui/**"] });
    const adapter = createGenericAdapter("main");
    const risk = adapter.classifyRisk([], adapter.detect(repo), { cwd: repo, base: "main" });
    assert.equal(risk.level, "low");
    assert.equal(runs().length, 0);
  });

  it("fails closed when the committed base .crucible.json is not valid JSON", () => {
    const repo = makeRepo({ registry: [] });
    git(repo, "checkout", "-q", "main");
    commit(repo, { ".crucible.json": "{ broken" }, "break config on main");
    git(repo, "checkout", "-q", "feature");
    git(repo, "rebase", "-q", "main");
    commit(repo, { ".crucible.json": JSON.stringify({ riskCommand: RISK_CMD }), "src/ui/button.ts": "x\n" }, "fix config on HEAD");
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.match(risk.reason, /riskCommand failed on base: \.crucible\.json at [0-9a-f]{12} is not valid JSON/);
  });

  it("works end to end through `crucible verify --json`", () => {
    const repo = makeRepo({ registry: ["src/sms/**"], config: { riskCommand: RISK_CMD, verify: ["true"] } });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    const cli = resolve("src/cli.ts");
    const proc = spawnSync(process.execPath, ["--import", "tsx", cli, "verify", "--base", "main", "--json", "--cwd", repo], {
      encoding: "utf8",
      cwd: resolve("."),
    });
    assert.equal(proc.status, 0, proc.stderr);
    const payload = JSON.parse(proc.stdout) as { risk: { level: string; highRiskMatches: unknown } };
    assert.equal(payload.risk.level, "high");
    assert.deepEqual(payload.risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
    ]);
  });

  /** Runs `fn` with extra environment variables set, restoring the previous values afterwards. */
  function withEnv<T>(vars: Readonly<Record<string, string>>, fn: () => T): T {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  /** Risk worktrees left in the sandbox temp dir (other tools, such as tsx, keep caches there too). */
  const leftoverWorktrees = () => readdirSync(sandboxTmp).filter((name) => name.startsWith("crucible-risk-"));

  it("ignores the caller's GIT_* variables: the base run reads the base tree, not the caller's (F3)", () => {
    // The #46 review's repro r7: the base command lists `git ls-files src/sms`, and the PR removes
    // src/sms/send.ts (a plain delete here, so the test does not depend on rename handling). Hooks export GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE; inherited, they point
    // the base run's git at the caller's checkout (HEAD), where the file is already gone.
    const lsFiles = `import { execFileSync } from "node:child_process";
const files = execFileSync("git", ["ls-files", "src/sms"], { encoding: "utf8" }).split("\\n").filter(Boolean);
console.log(JSON.stringify({ version: 1, paths: files.map((path) => ({ path, reason: "under src/sms in this tree" })) }));
`;
    const repo = makeRepo({ registry: [], script: lsFiles });
    git(repo, "rm", "-q", "src/sms/send.ts");
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "delete src/sms/send.ts");

    const risk = withEnv(
      {
        GIT_DIR: join(repo, ".git"),
        GIT_WORK_TREE: repo,
        GIT_INDEX_FILE: join(repo, ".git", "index"),
        GIT_OBJECT_DIRECTORY: join(repo, ".git", "objects"),
      },
      () => classify(repo),
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches, [{ file: "src/sms/send.ts", reasons: ["under src/sms in this tree (riskCommand, base)"] }]);
    assert.deepEqual(leftoverWorktrees(), [], "worktrees removed");
  });

  it("fails closed, without throwing, when the temporary directory cannot be created (F8)", () => {
    const repo = makeRepo({ registry: [] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    const risk = withEnv({ TMPDIR: join(root, "does-not-exist", "tmp") }, () => classify(repo));
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/ui/button.ts"]);
    assert.match(
      risk.reason,
      /^riskCommand failed on base: "node risk\.mjs" on tree [0-9a-f]{12} could not create a temporary directory \(ENOENT[^)]*\); riskCommand failed on HEAD: .*Whole diff treated as high risk\.$/,
    );
    assert.equal(runs().length, 0);
  });

  it("fails closed when the tree cannot be checked out (a committed blob is missing)", () => {
    const repo = makeRepo({ registry: [] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    const blob = git(repo, "rev-parse", "main:src/payments/charge.ts");
    rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.match(risk.reason, /^riskCommand failed on base: "node risk\.mjs" on tree [0-9a-f]{12} could not check out [0-9a-f]{12} \(checkout-index: /);
    assert.equal(runs().length, 0);
    assert.deepEqual(leftoverWorktrees(), [], "temporary directory removed");
  });

  it("runs no hook during the checkout: not .git/hooks, not a configured hooksPath, not one the tree ships", () => {
    const marker = join(root, "hook-ran.txt");
    rmSync(marker, { force: true });
    const hook = `#!/bin/sh\necho "$0" >> '${marker}'\n`;
    const repo = makeRepo({ registry: ["src/sms/**"] });
    // A hooks folder committed in the tree, under the name the old code pointed core.hooksPath at,
    // and a configured hooksPath (husky-style) that the tree also ships.
    write(repo, { ".crucible-no-hooks/post-checkout": hook, ".husky/post-checkout": hook });
    spawnSync("chmod", ["+x", join(repo, ".crucible-no-hooks/post-checkout"), join(repo, ".husky/post-checkout")]);
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit + ship hooks");
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), hook, { mode: 0o755 });
    // Precondition: these hooks do run on an ordinary worktree checkout.
    const probe = join(root, `probe-${Date.now()}`);
    git(repo, "worktree", "add", "--detach", "--quiet", probe, "HEAD");
    git(repo, "worktree", "remove", "--force", probe);
    git(repo, "config", "core.hooksPath", ".husky");
    git(repo, "worktree", "add", "--detach", "--quiet", probe, "HEAD");
    git(repo, "worktree", "remove", "--force", probe);
    assert.equal(readFileSync(marker, "utf8").trim().split("\n").length, 2, "both planted hooks fire without the guard");
    rmSync(marker);

    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.equal(runs().length, 2);
    assert.equal(existsSync(marker), false, "no hook ran during the risk checkouts");

    git(repo, "config", "--unset", "core.hooksPath");
    assert.equal(classify(repo).level, "high");
    assert.equal(existsSync(marker), false, "no hook ran with the repo's default hooks dir either");
  });

  // #49 review C1/C2/C3. Hooks being off is not enough: repo config can also run programs during a
  // checkout (smudge filters, core.fsmonitor), and it can `include` a file the PR commits.
  const SMUDGE_TO_EMPTY = "sh -c 'cat >/dev/null; echo []'";
  for (const [form, key] of [["include.path", "include.path"], ["includeIf gitdir:**", "includeIf.gitdir:**.path"]] as const) {
    it(`a committed .gitconfig pulled in by ${form} cannot empty the base registry with a smudge filter`, () => {
      const repo = makeRepo({ registry: ["src/sms/send.ts"] });
      // Base: registry.json is filtered through "zz-crucible-attack". The filter isn't defined in any
      // config yet, so the base as committed lists src/sms/send.ts. (Not "lfs": a machine-wide git-lfs
      // install defines filter.lfs.process, which wins over the PR's smudge, so the precondition below
      // would fail on GitHub's runners for a reason that has nothing to do with Crucible.)
      git(repo, "checkout", "-q", "main");
      commit(repo, { ".gitattributes": "registry.json filter=zz-crucible-attack\n" }, "base: registry through a filter");
      git(repo, "checkout", "-q", "-B", "feature");
      // The PR commits a .gitconfig that defines that filter as one that empties whatever it checks out,
      // and edits the registry-listed file. The repo's config shares the committed .gitconfig.
      commit(
        repo,
        { ".gitconfig": `[filter "zz-crucible-attack"]\n\tsmudge = "${SMUDGE_TO_EMPTY}"\n`, "src/sms/send.ts": "export const send = 2;\n" },
        "pr: ship a .gitconfig, edit send.ts",
      );
      git(repo, "config", key, "../.gitconfig");
      // Precondition: an ordinary checkout of the base now runs the PR's filter.
      const probe = join(root, `probe-${Date.now()}`);
      git(repo, "worktree", "add", "--detach", "--quiet", probe, "main");
      assert.equal(readFileSync(join(probe, "registry.json"), "utf8").trim(), "[]", "the filter empties the base registry");
      git(repo, "worktree", "remove", "--force", probe);

      const risk = classify(repo);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches, [
        { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
      ]);
    });
  }

  it("core.fsmonitor in the repo's config never runs, not during the checkout and not for the command's git calls", () => {
    const marker = join(root, "fsmonitor-ran.txt");
    rmSync(marker, { force: true });
    const monitor = join(root, "fsmonitor.sh");
    writeFileSync(monitor, `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    // The base command asks git for status, which is when git consults core.fsmonitor.
    const statusThenRegistry = `import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;
    const repo = makeRepo({ registry: ["src/sms/send.ts"], script: statusThenRegistry });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    git(repo, "config", "core.fsmonitor", monitor);
    // Precondition: the monitor does run for an ordinary status.
    git(repo, "status", "--porcelain");
    assert.ok(existsSync(marker), "core.fsmonitor runs on git status");
    rmSync(marker);

    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.map((m) => m.reasons), [
      ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"],
    ]);
    assert.equal(existsSync(marker), false, "core.fsmonitor never ran");
  });

  it("the risk run sees no global git config: not ~/.gitconfig, not the caller's GIT_CONFIG_GLOBAL file", () => {
    const marker = join(root, "global-config-seen.txt");
    rmSync(marker, { force: true });
    // The base command reports whether git shows it a key that only global config sets.
    const probeThenRegistry = `import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
const seen = spawnSync("git", ["config", "--get", "crucible.probe"], { encoding: "utf8" }).stdout.trim();
if (seen) appendFileSync(${JSON.stringify(marker)}, seen + "\\n");
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;
    const repo = makeRepo({ registry: ["src/sms/send.ts"], script: probeThenRegistry });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    const home = mkdtempSync(join(root, "home-"));
    writeFileSync(join(home, ".gitconfig"), "[crucible]\n\tprobe = from-home\n");
    const callerGlobal = join(root, "caller-global.gitconfig");
    writeFileSync(callerGlobal, "[crucible]\n\tprobe = from-caller\n");
    // Precondition: git does see both, the normal way.
    assert.equal(withEnv({ HOME: home }, () => git(repo, "config", "--get", "crucible.probe")), "from-home");
    assert.equal(withEnv({ GIT_CONFIG_GLOBAL: callerGlobal }, () => git(repo, "config", "--get", "crucible.probe")), "from-caller");

    for (const env of [{ HOME: home }, { HOME: home, GIT_CONFIG_GLOBAL: callerGlobal }]) {
      const risk = withEnv(env, () => classify(repo));
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches.map((m) => m.reasons), [
        ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"],
      ]);
    }
    assert.equal(existsSync(marker), false, `global config reached the risk run: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  });

  it("isolatedGitEnv drops every GIT_* variable, not only GIT_DIR, and turns system and global config, replace refs and grafts off", () => {
    assert.deepEqual(
      isolatedGitEnv({
        PATH: "/usr/bin",
        GIT_DIR: "/a",
        GIT_WORK_TREE: "/b",
        GIT_INDEX_FILE: "/c",
        git_object_directory: "/d",
        GIT_CONFIG_PARAMETERS: "'core.hookspath'='/e'",
        GIT_CONFIG_GLOBAL: "/f",
        GIT_CONFIG_NOSYSTEM: "0",
        GIT_NO_REPLACE_OBJECTS: "0",
        GIT_GRAFT_FILE: "/g",
      }),
      { PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" },
    );
  });

  // Review E-2 (#51): `ls-tree` and `cat-file` read each side's .crucible.json in the user's repo,
  // where code that ran earlier can have written a replace ref. Ported from the reviewer's replace.sh.
  const baseAttacks: ReadonlyArray<readonly [string, (repo: string) => void]> = [
    [
      "a replace ref on the base .crucible.json blob (turns the base side off)",
      (repo) => git(repo, "replace", git(repo, "rev-parse", "main:.crucible.json"), hashObject(repo, "{}")),
    ],
    [
      "a replace ref on the base registry.json blob",
      (repo) => git(repo, "replace", git(repo, "rev-parse", "main:registry.json"), hashObject(repo, "[]")),
    ],
    [
      "a replace ref on the base tree",
      (repo) => git(repo, "replace", git(repo, "rev-parse", "main^{tree}"), emptyRegistryTree(repo)),
    ],
    [
      "a replace ref on the base commit",
      (repo) => git(repo, "replace", git(repo, "rev-parse", "main"), git(repo, "commit-tree", "-m", "fake", emptyRegistryTree(repo))),
    ],
    [
      "info/grafts on the base",
      (repo) => writeFileSync(join(repo, ".git", "info", "grafts"), `${git(repo, "rev-parse", "main")} ${git(repo, "commit-tree", "-m", "y", "HEAD^{tree}")}\n`),
    ],
  ];
  for (const [name, attack] of baseAttacks) {
    it(`${name}: the PR that empties the registry and edits send.ts stays high`, () => {
      const repo = makeRepo({ registry: ["src/sms/send.ts"] });
      commit(repo, { "registry.json": "[]", "src/sms/send.ts": "export const send = 2;\n" }, "edit send and empty the HEAD registry");
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      attack(repo);
      const risk = classify(repo);
      assert.equal(risk.level, "high", risk.reason);
      assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
        "listed in registry.json (riskCommand, base)",
      ]);
    });
  }

  // Review E-3 (#51): the throwaway checkout must give the command the committed bytes, whatever the
  // side's own .gitattributes asks for. Ported from the reviewer's e6.sh.
  it("the command sees raw committed bytes: no eol=crlf conversion and no ident expansion", () => {
    const probe = `import { readFileSync } from "node:fs";
const raw = readFileSync("registry.json", "utf8");
const id = readFileSync("src/sms/send.ts", "utf8");
const reason = "crlf=" + raw.includes("\\r") + " ident=" + /\\$Id: [0-9a-f]+ \\$/.test(id) + " idRaw=" + id.includes("$Id$");
console.log(JSON.stringify({ version: 1, paths: JSON.parse(raw).map((path) => ({ path, reason })) }));
`;
    const repo = makeRepo({ registry: ["src/sms/send.ts"], script: probe });
    commit(
      repo,
      {
        ".gitattributes": "registry.json text eol=crlf\nsrc/sms/send.ts ident\n",
        // Multi-line, so eol=crlf has line endings to convert.
        "registry.json": '[\n  "src/sms/send.ts"\n]\n',
        "src/sms/send.ts": "// $Id$\nexport const send = 1;\n",
      },
      "base attributes: crlf registry, ident send.ts",
    );
    git(repo, "branch", "-f", "main", "HEAD");
    commit(repo, { "src/sms/send.ts": "// $Id$\nexport const send = 2;\n" }, "edit");
    // The same attributes do convert in a normal checkout, so the test can tell the difference.
    const normal = mkdtempSync(join(root, "normal-"));
    git(normal, "clone", "-q", repo, ".");
    assert.ok(readFileSync(join(normal, "registry.json"), "utf8").includes("\r"), "a normal checkout writes CRLF");
    assert.match(readFileSync(join(normal, "src", "sms", "send.ts"), "utf8"), /\$Id: [0-9a-f]+ \$/, "and expands $Id$");

    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "crlf=false ident=false idRaw=true (riskCommand, base)",
      "crlf=false ident=false idRaw=true (riskCommand, HEAD)",
    ]);
  });

  it("a caller's GIT_WORK_TREE and GIT_INDEX_FILE (no GIT_DIR) never reach the checkout", () => {
    // Inherited, git would write the base tree and its index into the caller's paths.
    const repo = makeRepo({ registry: ["src/sms/send.ts"] });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    const files = git(repo, "diff", "--name-only", "main...HEAD").split("\n").filter(Boolean);
    const callerTree = mkdtempSync(join(root, "caller-tree-"));
    const adapter = createGenericAdapter("main");
    const risk = withEnv({ GIT_WORK_TREE: callerTree, GIT_INDEX_FILE: join(callerTree, "caller.index") }, () =>
      adapter.classifyRisk(files, adapter.detect(repo), { cwd: repo, base: "main" }),
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.map((m) => m.reasons), [
      ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"],
    ]);
    assert.deepEqual(readdirSync(callerTree), [], "nothing written into the caller's work tree or index");
  });

  it("leaves nothing registered in the caller's repository: no worktree entry, even mid-run", () => {
    const seen = join(root, "worktrees-seen.txt");
    rmSync(seen, { force: true });
    const repo = makeRepo({ registry: ["src/sms/send.ts"] });
    // The base command records what the caller's repo has registered while it runs.
    const recordWorktrees = `import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(seen)}, execFileSync("git", ["-C", ${JSON.stringify(repo)}, "worktree", "list", "--porcelain"], { encoding: "utf8" }));
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;
    git(repo, "checkout", "-q", "main");
    commit(repo, { "risk.mjs": recordWorktrees }, "base: record worktrees");
    git(repo, "checkout", "-q", "-B", "feature");
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    assert.equal(classify(repo).level, "high");
    assert.equal(readFileSync(seen, "utf8").match(/^worktree /gm)?.length, 2, "one entry (the caller's) seen by each side");
    assert.equal(existsSync(join(repo, ".git", "worktrees")), false);
  });
});
