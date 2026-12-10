import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { RiskContext } from "../core/adapter.js";
import { isolatedGitEnv, runGit } from "../core/git.js";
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
 * `.crucible.json`, checks the tree out into a throwaway repository, runs the command, logs it and
 * caches successes. Every decision about what the results mean lives in src/core/risk-command.ts.
 */

const MAX_STDOUT_BYTES = 20 * 1024 * 1024;
/**
 * How much of each stream (stdout, stderr) a run log keeps. The log is for a person debugging the
 * command; the classification reads the full stdout, up to `MAX_STDOUT_BYTES`, before this cut.
 */
export const MAX_LOG_STREAM_BYTES = 256 * 1024;
/** Checking out a large tree can take a while; this bounds `git checkout-index`, not the command. */
const CHECKOUT_TIMEOUT_MS = 300_000;

/**
 * Every git call of the risk run goes through here, with `isolatedGitEnv`: the caller's `GIT_*`
 * variables are dropped (a hook that exports GIT_DIR would otherwise point the checkout at the
 * caller's tree), and system and global config are off. `core.fsmonitor` and hooks are forced off
 * too, whatever config is left (the repo's own, for the reads made in the caller's repo).
 */
function git(cwd: string, args: readonly string[], timeoutMs?: number): ReturnType<typeof runGit> {
  return runGit(cwd, [...NO_PROGRAMS_CONFIG, ...args], timeoutMs, isolatedGitEnv(process.env));
}

const NO_PROGRAMS_CONFIG: readonly string[] = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

/**
 * The risk command's environment: `isolatedGitEnv`, plus the same `core.fsmonitor` and hooks
 * override for any git call the command makes, passed the way git reads `-c` from the environment.
 */
function commandEnv(): NodeJS.ProcessEnv {
  return {
    ...isolatedGitEnv(process.env),
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
  };
}

/**
 * Highest-precedence attributes in the throwaway repository: no filter driver, no end-of-line or
 * encoding conversion, no `$Id$` expansion. Checked-out files are the committed bytes, whatever the
 * tree's own `.gitattributes` asks for.
 */
const NO_CONVERSION_ATTRIBUTES = "* -text -eol -filter -ident -working-tree-encoding\n";

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

interface RepoPaths {
  readonly cwd: string;
  /** `cwd` relative to the repo root ("" at the root), so the command runs in the same place. */
  readonly prefix: string;
  /** Shared by every worktree of the repo and never part of a commit, so a PR cannot plant entries. */
  readonly cacheDir: string;
  /** The repo's object store, borrowed read-only (as an alternate) by each throwaway checkout. */
  readonly objectsDir: string;
  readonly logDir: string;
}

function resolveRepoPaths(cwd: string): Parsed<RepoPaths> {
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]);
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  const objects = git(cwd, ["rev-parse", "--git-path", "objects"]);
  if (!prefix.ok || !common.ok || !common.stdout || !objects.ok || !objects.stdout) {
    return { ok: false, error: `could not locate the git repository (${prefix.stderr || common.stderr || objects.stderr})` };
  }
  return {
    ok: true,
    value: {
      cwd,
      prefix: prefix.stdout,
      cacheDir: join(resolve(cwd, common.stdout), "crucible", "risk-cache"),
      objectsDir: resolve(cwd, objects.stdout),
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
 * A captured stream cut to at most `MAX_LOG_STREAM_BYTES` for the run log, saying how much was cut.
 * Counts are UTF-8 bytes of what Crucible captured (after decoding, so a byte that isn't UTF-8 counts
 * as the 3 bytes of U+FFFD). The cut never splits a character: it steps back over continuation bytes
 * to the start of the character the cap falls inside, so the log holds no U+FFFD of its own making
 * and never more than the cap.
 */
function streamForLog(name: string, output: string | Buffer | null | undefined): string {
  const text = typeof output === "string" ? output : "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= MAX_LOG_STREAM_BYTES) return `--- ${name} (${buf.length} bytes captured) ---\n${text}`;
  let cut = MAX_LOG_STREAM_BYTES;
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return [
    `--- ${name} (${buf.length} bytes captured, truncated: the log keeps the first ${cut}) ---`,
    buf.subarray(0, cut).toString("utf8"),
    `--- ${name} truncated: ${buf.length - cut} more bytes not logged ---`,
  ].join("\n");
}

/**
 * Writes the committed tree of `sha` into the empty directory `dir`, as a throwaway repository of its
 * own: `git init`, the caller's object store as an alternate, `read-tree`, `checkout-index`, and HEAD
 * detached at `sha`. Nothing from the caller's repository config runs: not a smudge filter, not
 * `core.fsmonitor`, not a hook, not an `include` of a committed file. That config belongs to a repo
 * PR code may have written to, and the throwaway repo never reads it. Its own config is what
 * `git init` writes, system and global config are off (`isolatedGitEnv`), and
 * `NO_CONVERSION_ATTRIBUTES` makes every file the committed bytes. The caller's repository is only
 * read: no worktree is registered in it, so nothing is left behind there if Crucible is killed.
 */
function checkOutTree(paths: RepoPaths, dir: string, sha: string): Parsed<undefined> {
  const fail = (step: string, stderr: string): Parsed<undefined> => ({
    ok: false,
    error: `could not check out ${shortSha(sha)} (${step}: ${stderr})`,
  });
  // `--template=` copies no template, so the new repo has no hooks folder to begin with.
  const init = git(dir, ["init", "--quiet", "--template=", "."]);
  if (!init.ok) return fail("init", init.stderr);
  try {
    mkdirSync(join(dir, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "objects", "info", "alternates"), `${paths.objectsDir}\n`);
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "attributes"), NO_CONVERSION_ATTRIBUTES);
  } catch (err) {
    return fail("setup", (err as Error).message);
  }
  const read = git(dir, ["read-tree", sha], CHECKOUT_TIMEOUT_MS);
  if (!read.ok) return fail("read-tree", read.stderr);
  const files = git(dir, ["checkout-index", "--all"], CHECKOUT_TIMEOUT_MS);
  if (!files.ok) return fail("checkout-index", files.stderr);
  // Detached at `sha`, so a command that runs `git log` or `git ls-files` sees this commit.
  const head = git(dir, ["update-ref", "--no-deref", "HEAD", sha]);
  if (!head.ok) return fail("update-ref", head.stderr);
  return { ok: true, value: undefined };
}

/**
 * Runs `config.command` in a throwaway checkout of `sha` (`checkOutTree`) and deletes it afterwards.
 * The checkout has only committed files: no node_modules, no untracked or ignored files.
 */
function runInCheckout(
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
    const checkout = checkOutTree(paths, dir, sha);
    if (!checkout.ok) return checkout;

    const start = Date.now();
    const proc = spawnSync(config.command, {
      cwd: join(dir, paths.prefix),
      shell: true,
      encoding: "utf8",
      maxBuffer: MAX_STDOUT_BYTES,
      timeout: config.timeoutMs,
      env: commandEnv(),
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
          streamForLog("stdout", proc.stdout),
          streamForLog("stderr", proc.stderr),
        ].join("\n"),
        "utf8",
      );
    } catch {
      // A log that cannot be written does not change the classification.
    }
    return result.ok ? result : { ok: false, error: `${result.error} (log: ${logRef})` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
        const result = runInCheckout(paths, side, sha, treeHash, config.value);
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
