import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { PinnedBase, RiskContext } from "../core/adapter.js";
import { runGit, snapshotRepoState } from "../core/git.js";
import {
  interpretRiskCommandRun,
  parseRiskCommandConfig,
  type DerivedRiskSide,
  type Parsed,
  type RiskCommandConfig,
  type RiskCommandRun,
  type RiskSide,
} from "../core/risk-command.js";
import type { HighRiskRule } from "../core/slice.js";

/**
 * The I/O edge of the `riskCommand` contract (docs/risk-command.md): reads each side's committed
 * `.crucible.json`, checks the tree out into a temporary worktree, runs the command and logs it.
 * Every decision about what the results mean lives in src/core/risk-command.ts.
 *
 * Nothing is written to disk between calls. The HEAD command is the PR's own code, and it can write
 * anywhere Crucible could keep a result (the git directory included). The base side is derived once
 * per run, before any PR code runs, and held in memory (`pinRiskBase`); the HEAD side runs fresh on
 * every classification (docs/risk-command.md, "No cache" and "The base is pinned").
 */

const MAX_STDOUT_BYTES = 20 * 1024 * 1024;
/** Checking out a large tree can take a while; this bounds `git worktree add`, not the command. */
const CHECKOUT_TIMEOUT_MS = 300_000;

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

interface RepoPaths {
  readonly cwd: string;
  /** `cwd` relative to the repo root ("" at the root), so the command runs in the same place. */
  readonly prefix: string;
  readonly logDir: string;
}

function resolveRepoPaths(cwd: string): Parsed<RepoPaths> {
  const prefix = runGit(cwd, ["rev-parse", "--show-prefix"]);
  if (!prefix.ok) return { ok: false, error: `could not locate the git repository (${prefix.stderr})` };
  return {
    ok: true,
    value: {
      cwd,
      prefix: prefix.stdout,
      logDir: join(cwd, ".crucible", "logs", "risk"),
    },
  };
}

/** The side's `riskCommand`, read from the `.crucible.json` committed on that side. */
function readSideConfig(paths: RepoPaths, sha: string): Parsed<RiskCommandConfig | undefined> {
  const listed = runGit(paths.cwd, ["ls-tree", "--name-only", sha, "--", ".crucible.json"]);
  if (!listed.ok) return { ok: false, error: `could not read .crucible.json at ${shortSha(sha)} (${listed.stderr})` };
  if (!listed.stdout) return { ok: true, value: undefined };
  const blob = runGit(paths.cwd, ["cat-file", "blob", `${sha}:./.crucible.json`]);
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
  const dir = mkdtempSync(join(tmpdir(), "crucible-risk-"));
  const logPath = join(paths.logDir, `${side}-${shortSha(treeHash)}.log`);
  const logRef = relative(paths.cwd, logPath);
  try {
    // A hooks path that does not exist keeps the repo's post-checkout hooks from running.
    const add = runGit(
      paths.cwd,
      ["-c", `core.hooksPath=${join(dir, ".crucible-no-hooks")}`, "worktree", "add", "--detach", "--quiet", dir, sha],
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
    const removed = runGit(paths.cwd, ["worktree", "remove", "--force", dir], CHECKOUT_TIMEOUT_MS);
    rmSync(dir, { recursive: true, force: true });
    if (!removed.ok) runGit(paths.cwd, ["worktree", "prune"]);
  }
}

/**
 * Derives one side from the commit `sha`. The side reads `riskCommand` from its own committed
 * `.crucible.json`, so a PR cannot switch the base side off or swap its command. A side without
 * `riskCommand` is `notConfigured` and nothing runs; anything else that goes wrong is `failed`, which
 * the core turns into "whole diff is high risk". When `reuse` is an `ok` result for the same tree and
 * command, it is returned for this side instead of running the command a second time.
 */
function deriveSide(paths: RepoPaths, side: RiskSide, sha: string, reuse?: DerivedRiskSide): DerivedRiskSide {
  const config = readSideConfig(paths, sha);
  if (!config.ok) return { status: "failed", side, reason: config.error };
  if (config.value === undefined) return { status: "notConfigured", side };
  const { command } = config.value;

  const tree = runGit(paths.cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
  if (!tree.ok || !tree.stdout) return { status: "failed", side, reason: `could not resolve the tree of ${shortSha(sha)}` };
  const treeHash = tree.stdout;
  if (reuse?.status === "ok" && reuse.treeHash === treeHash && reuse.command === command) return { ...reuse, side };

  const result = runInWorktree(paths, side, sha, treeHash, config.value);
  return result.ok
    ? { status: "ok", side, command, treeHash, rules: result.value }
    : { status: "failed", side, reason: `"${command}" on tree ${shortSha(treeHash)} ${result.error}` };
}

/**
 * Fixes the base of a run: resolves `ref` to a commit and derives the base side from that commit,
 * once. Call it before any PR code runs. Code the PR runs later can move `ref` or write git config
 * that changes how the base tree checks out; a pinned base never looks at either again.
 * Fails only when `ref` doesn't resolve. A base side that can't be derived is a `failed` side,
 * which makes every diff of the run high risk.
 */
export function pinRiskBase(cwd: string, ref: string): Parsed<PinnedBase> {
  const commit = runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!commit.ok || !commit.stdout) return { ok: false, error: `could not resolve "${ref}" to a commit` };
  const sha = commit.stdout;
  const repo = resolveRepoPaths(cwd);
  const risk: DerivedRiskSide = repo.ok
    ? deriveSide(repo.value, "base", sha)
    : { status: "failed", side: "base", reason: repo.error };
  // Taken after the base command (base code, already reviewed) and before any PR code runs.
  const repoState = snapshotRepoState(cwd);
  if (!repoState.ok) return { ok: false, error: `could not snapshot the repository state (${repoState.error})` };
  return { ok: true, value: { ref, sha, risk, repoState: repoState.value } };
}

/**
 * The base side (pinned, never re-derived) and the HEAD side, derived now. If HEAD has the same tree
 * and command as the pinned base, the command does not run again.
 */
export function deriveRiskSides(context: RiskContext): readonly DerivedRiskSide[] {
  const { base } = context;
  const repo = resolveRepoPaths(context.cwd);
  if (!repo.ok) return [base.risk, { status: "failed", side: "head", reason: repo.error }];
  const head = runGit(context.cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok || !head.stdout) return [base.risk, { status: "failed", side: "head", reason: `could not resolve "HEAD" to a commit` }];
  return [base.risk, deriveSide(repo.value, "head", head.stdout, base.risk)];
}
