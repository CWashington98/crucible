import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { RiskContext } from "../core/adapter.js";
import { runGit, withoutGitEnv } from "../core/git.js";
import {
  interpretRiskCommandRun,
  parseRiskCacheEntry,
  parseRiskCommandConfig,
  riskCacheKey,
  serializeRiskCacheEntry,
  type DerivedRiskSide,
  type Parsed,
  type RiskCommandConfig,
  type RiskCommandRun,
  type RiskSide,
} from "../core/risk-command.js";
import type { HighRiskRule } from "../core/slice.js";

/**
 * The I/O edge of the `riskCommand` contract (docs/risk-command.md): reads each side's committed
 * `.crucible.json`, checks the tree out into a temporary worktree, runs the command, logs it and
 * caches successes. Every decision about what the results mean lives in src/core/risk-command.ts.
 */

const MAX_STDOUT_BYTES = 20 * 1024 * 1024;
/** Checking out a large tree can take a while; this bounds `git worktree add`, not the command. */
const CHECKOUT_TIMEOUT_MS = 300_000;

/**
 * Every git call of the risk run goes through here. The caller's `GIT_*` variables are dropped
 * (see `withoutGitEnv`): a hook that exports GIT_DIR would otherwise make the checkout, and the
 * command inside it, read the caller's tree instead of the side being classified.
 */
function git(cwd: string, args: readonly string[], timeoutMs?: number): ReturnType<typeof runGit> {
  return runGit(cwd, args, timeoutMs, withoutGitEnv(process.env));
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

interface RepoPaths {
  readonly cwd: string;
  /** `cwd` relative to the repo root ("" at the root), so the command runs in the same place. */
  readonly prefix: string;
  /** Shared by every worktree of the repo and never part of a commit, so a PR cannot plant entries. */
  readonly cacheDir: string;
  readonly logDir: string;
}

function resolveRepoPaths(cwd: string): Parsed<RepoPaths> {
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]);
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!prefix.ok || !common.ok || !common.stdout) {
    return { ok: false, error: `could not locate the git repository (${prefix.stderr || common.stderr})` };
  }
  return {
    ok: true,
    value: {
      cwd,
      prefix: prefix.stdout,
      cacheDir: join(resolve(cwd, common.stdout), "crucible", "risk-cache"),
      logDir: join(cwd, ".crucible", "logs", "risk"),
    },
  };
}

/** The side's `riskCommand`, read from the `.crucible.json` committed on that side. */
function readSideConfig(paths: RepoPaths, sha: string): Parsed<RiskCommandConfig | undefined> {
  const listed = git(paths.cwd, ["ls-tree", "--name-only", sha, "--", ".crucible.json"]);
  if (!listed.ok) return { ok: false, error: `could not read .crucible.json at ${shortSha(sha)} (${listed.stderr})` };
  if (!listed.stdout) return { ok: true, value: undefined };
  const blob = git(paths.cwd, ["cat-file", "blob", `${sha}:./.crucible.json`]);
  if (!blob.ok) return { ok: false, error: `could not read .crucible.json at ${shortSha(sha)} (${blob.stderr})` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(blob.stdout);
  } catch {
    return { ok: false, error: `.crucible.json at ${shortSha(sha)} is not valid JSON` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `.crucible.json at ${shortSha(sha)} is not a JSON object` };
  }
  const config = parseRiskCommandConfig(parsed as Readonly<Record<string, unknown>>, (m) => console.warn(m));
  return config.ok ? config : { ok: false, error: `.crucible.json at ${shortSha(sha)}: ${config.error}` };
}

function readCache(paths: RepoPaths, key: string, treeHash: string, command: string): readonly HighRiskRule[] | undefined {
  try {
    return parseRiskCacheEntry(readFileSync(join(paths.cacheDir, `${key}.json`), "utf8"), treeHash, command);
  } catch {
    return undefined;
  }
}

/** Best effort: a cache that cannot be written only costs a re-run next time. */
function writeCache(paths: RepoPaths, key: string, treeHash: string, command: string, rules: readonly HighRiskRule[]): void {
  try {
    mkdirSync(paths.cacheDir, { recursive: true });
    const tmp = join(paths.cacheDir, `${key}.json.${process.pid}.tmp`);
    writeFileSync(tmp, serializeRiskCacheEntry(treeHash, command, rules), "utf8");
    renameSync(tmp, join(paths.cacheDir, `${key}.json`));
  } catch {
    // Ignored on purpose; see above.
  }
}

function toRun(proc: ReturnType<typeof spawnSync>, timeoutMs: number): RiskCommandRun {
  const code = (proc.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return { kind: "timedOut", timeoutMs };
  if (code === "ENOBUFS") return { kind: "outputTooLarge", maxBytes: MAX_STDOUT_BYTES };
  if (proc.error) return { kind: "spawnFailed", message: proc.error.message };
  if (proc.status === null) return { kind: "signalled", signal: proc.signal ?? "unknown signal" };
  return { kind: "exited", exitCode: proc.status, stdout: typeof proc.stdout === "string" ? proc.stdout : "" };
}

/**
 * Runs `config.command` in a clean, detached worktree of `sha` and removes the worktree afterwards.
 * The worktree has only committed files: no node_modules, no untracked or ignored files.
 */
function runInWorktree(
  paths: RepoPaths,
  side: RiskSide,
  sha: string,
  treeHash: string,
  config: RiskCommandConfig,
): Parsed<readonly HighRiskRule[]> {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "crucible-risk-"));
  } catch (err) {
    return { ok: false, error: `could not create a temporary directory (${(err as Error).message})` };
  }
  const logPath = join(paths.logDir, `${side}-${shortSha(treeHash)}.log`);
  const logRef = relative(paths.cwd, logPath);
  try {
    // No hook may run during the checkout: not the repo's .git/hooks, not a configured hooksPath,
    // and not a hooks folder the checked-out tree itself contains. /dev/null can never hold one.
    const add = git(
      paths.cwd,
      ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", dir, sha],
      CHECKOUT_TIMEOUT_MS,
    );
    if (!add.ok) return { ok: false, error: `could not check out ${shortSha(sha)} (${add.stderr})` };

    const start = Date.now();
    const proc = spawnSync(config.command, {
      cwd: join(dir, paths.prefix),
      shell: true,
      encoding: "utf8",
      maxBuffer: MAX_STDOUT_BYTES,
      timeout: config.timeoutMs,
      env: withoutGitEnv(process.env),
    });
    const run = toRun(proc, config.timeoutMs);
    const result = interpretRiskCommandRun(run);
    try {
      mkdirSync(paths.logDir, { recursive: true });
      writeFileSync(
        logPath,
        [
          `$ ${config.command}`,
          `side=${side} commit=${sha} tree=${treeHash}`,
          `result=${result.ok ? "ok" : `failed: ${result.error}`} (${Date.now() - start}ms)`,
          "",
          "--- stdout ---",
          typeof proc.stdout === "string" ? proc.stdout : "",
          "--- stderr ---",
          typeof proc.stderr === "string" ? proc.stderr : "",
        ].join("\n"),
        "utf8",
      );
    } catch {
      // A log that cannot be written does not change the classification.
    }
    return result.ok ? result : { ok: false, error: `${result.error} (log: ${logRef})` };
  } finally {
    const removed = git(paths.cwd, ["worktree", "remove", "--force", dir], CHECKOUT_TIMEOUT_MS);
    rmSync(dir, { recursive: true, force: true });
    if (!removed.ok) git(paths.cwd, ["worktree", "prune"]);
  }
}

/**
 * Derives high-risk rules from the base and HEAD trees. Each side reads `riskCommand` from its own
 * committed `.crucible.json`, so a PR cannot switch the base side off or swap its command. A side
 * without `riskCommand` is `notConfigured` and nothing runs; anything else that goes wrong is
 * `failed`, which the core turns into "whole diff is high risk".
 */
export function deriveRiskSides(context: RiskContext): readonly DerivedRiskSide[] {
  const repo = resolveRepoPaths(context.cwd);
  if (!repo.ok) {
    return [
      { status: "failed", side: "base", reason: repo.error },
      { status: "failed", side: "head", reason: repo.error },
    ];
  }
  const paths = repo.value;
  // Identical (tree, command) pairs on both sides run once per call.
  const runs = new Map<string, { readonly result: Parsed<readonly HighRiskRule[]>; readonly cached: boolean }>();

  const deriveSide = (side: RiskSide, ref: string): DerivedRiskSide => {
    const commit = git(paths.cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (!commit.ok || !commit.stdout) return { status: "failed", side, reason: `could not resolve "${ref}" to a commit` };
    const sha = commit.stdout;
    const config = readSideConfig(paths, sha);
    if (!config.ok) return { status: "failed", side, reason: config.error };
    if (config.value === undefined) return { status: "notConfigured", side };
    const { command } = config.value;

    const tree = git(paths.cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
    if (!tree.ok || !tree.stdout) return { status: "failed", side, reason: `could not resolve the tree of ${shortSha(sha)}` };
    const treeHash = tree.stdout;
    const key = riskCacheKey(treeHash, command);

    let outcome = runs.get(key);
    if (outcome === undefined) {
      const hit = readCache(paths, key, treeHash, command);
      if (hit !== undefined) {
        outcome = { result: { ok: true, value: hit }, cached: true };
      } else {
        const result = runInWorktree(paths, side, sha, treeHash, config.value);
        if (result.ok) writeCache(paths, key, treeHash, command, result.value);
        outcome = { result, cached: false };
      }
      runs.set(key, outcome);
    }
    return outcome.result.ok
      ? { status: "ok", side, command, treeHash, rules: outcome.result.value, cached: outcome.cached }
      : { status: "failed", side, reason: `"${command}" on tree ${shortSha(treeHash)} ${outcome.result.error}` };
  };

  return [deriveSide("base", context.base), deriveSide("head", "HEAD")];
}
