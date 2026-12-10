import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { RiskContext } from "../core/adapter.js";
import { runGit } from "../core/git.js";
import { killProcessGroup, OWN_PROCESS_GROUP } from "../core/verify.js";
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
let fileSizeBlockBytes: number | undefined;

/**
 * `ulimit -f` for the command: one block above `MAX_STDOUT_BYTES`, so output over the limit always
 * shows up as over it. The block is the unit `/bin/sh` counts in, which differs by shell: 512 bytes in
 * POSIX shells (dash; bash in POSIX mode) and 1024 bytes under the bash 3.2 that macOS ships as
 * /bin/sh. Probed once per process: with a one-block limit the shell writes 1000 bytes, and the file
 * keeps 512 of them if the block is 512 bytes, all 1000 if it is 1024. If the probe can't run, 512 is
 * assumed; a 1024-byte shell then gets twice the bound, which is still a bound.
 */
function fileSizeLimitBlocks(): number {
  if (fileSizeBlockBytes === undefined) {
    let unit = 512;
    try {
      const dir = mkdtempSync(join(tmpdir(), "crucible-ulimit-"));
      try {
        const probe = join(dir, "probe");
        spawnSync("/bin/sh", ["-c", 'ulimit -f 1; trap "" XFSZ; printf %01000d 0 > "$1"', "sh", probe], {
          stdio: "ignore",
          timeout: 5_000,
        });
        unit = statSync(probe).size >= 1000 ? 1024 : 512;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      unit = 512;
    }
    fileSizeBlockBytes = unit;
  }
  return Math.floor(MAX_STDOUT_BYTES / fileSizeBlockBytes) + 1;
}
/** Checking out a large tree can take a while; this bounds `git worktree add`, not the command. */
const CHECKOUT_TIMEOUT_MS = 300_000;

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
  const prefix = runGit(cwd, ["rev-parse", "--show-prefix"]);
  const common = runGit(cwd, ["rev-parse", "--git-common-dir"]);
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

/** The first `MAX_STDOUT_BYTES` of a captured stream, and whether it was longer than that. */
function readCapturedStream(path: string): { readonly text: string; readonly tooLarge: boolean } {
  const size = statSync(path).size;
  const buf = Buffer.alloc(Math.min(size, MAX_STDOUT_BYTES));
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, 0);
  } finally {
    closeSync(fd);
  }
  return { text: buf.toString("utf8"), tooLarge: size > MAX_STDOUT_BYTES };
}

interface CommandOutcome {
  readonly proc: ReturnType<typeof spawnSync>;
  readonly stdout: string;
  readonly stderr: string;
  readonly tooLarge: boolean;
}

/**
 * Runs `command` through the shell so that nothing it starts outlives the run.
 * - On POSIX the shell leads its own process group, and whatever is left of that group is killed
 *   when the shell returns, on a timeout and on a normal exit alike. PR code on the HEAD side cannot
 *   leave a background child running after classification.
 * - stdout and stderr go to files, not pipes. A background child that kept a pipe open would make
 *   `spawnSync` wait for it past the timeout, so the timeout and the group kill would never happen.
 * - On POSIX the shell first sets `ulimit -f` just above `MAX_STDOUT_BYTES`, so a command that floods
 *   its output is stopped as it writes (SIGXFSZ, or EFBIG if it ignores the signal), not after
 *   filling the temp disk until the timeout. The limit covers every file the command and its children
 *   write, which a registry reader never needs. The size is then checked on the files.
 */
function runCommand(command: string, cwd: string, timeoutMs: number, outDir: string): CommandOutcome {
  const stdoutPath = join(outDir, "stdout");
  const stderrPath = join(outDir, "stderr");
  const stdoutFd = openSync(stdoutPath, "w");
  let proc: ReturnType<typeof spawnSync>;
  try {
    const stderrFd = openSync(stderrPath, "w");
    try {
      // `detached` makes the shell a process-group leader. spawnSync honours it at runtime, but
      // @types/node leaves it out of SpawnSyncOptions, so the options go through a non-literal
      // object (as in src/core/verify.ts).
      const script = OWN_PROCESS_GROUP ? `ulimit -f ${fileSizeLimitBlocks()} || exit 125\n${command}` : command;
      const spawnOptions = {
        cwd,
        shell: true,
        stdio: ["ignore", stdoutFd, stderrFd] as ["ignore", number, number],
        timeout: timeoutMs,
        // SIGKILL, so a shell that ignores SIGTERM cannot keep spawnSync waiting after the timeout.
        // The shell has nothing to clean up; the rest of the group gets SIGTERM first just below.
        killSignal: "SIGKILL" as const,
        detached: OWN_PROCESS_GROUP,
      };
      proc = spawnSync(script, spawnOptions);
    } finally {
      closeSync(stderrFd);
    }
  } finally {
    closeSync(stdoutFd);
  }
  if (OWN_PROCESS_GROUP && typeof proc.pid === "number" && proc.pid > 0) killProcessGroup(proc.pid);
  const stdout = readCapturedStream(stdoutPath);
  const stderr = readCapturedStream(stderrPath);
  return { proc, stdout: stdout.text, stderr: stderr.text, tooLarge: stdout.tooLarge || stderr.tooLarge };
}

function toRun(outcome: CommandOutcome, timeoutMs: number): RiskCommandRun {
  const { proc } = outcome;
  const code = (proc.error as NodeJS.ErrnoException | undefined)?.code;
  // Too much output is the more specific reason: a flood stopped by the file-size limit can still
  // end in a timeout if the command carries on after it.
  if (outcome.tooLarge) return { kind: "outputTooLarge", maxBytes: MAX_STDOUT_BYTES };
  if (code === "ETIMEDOUT") return { kind: "timedOut", timeoutMs };
  if (proc.error) return { kind: "spawnFailed", message: proc.error.message };
  if (proc.status === null) return { kind: "signalled", signal: proc.signal ?? "unknown signal" };
  return { kind: "exited", exitCode: proc.status, stdout: outcome.stdout };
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
  let outDir: string | undefined;
  try {
    // A hooks path that does not exist keeps the repo's post-checkout hooks from running.
    const add = runGit(
      paths.cwd,
      ["-c", `core.hooksPath=${join(dir, ".crucible-no-hooks")}`, "worktree", "add", "--detach", "--quiet", dir, sha],
      CHECKOUT_TIMEOUT_MS,
    );
    if (!add.ok) return { ok: false, error: `could not check out ${shortSha(sha)} (${add.stderr})` };

    const start = Date.now();
    outDir = mkdtempSync(join(tmpdir(), "crucible-risk-out-"));
    const outcome = runCommand(config.command, join(dir, paths.prefix), config.timeoutMs, outDir);
    const run = toRun(outcome, config.timeoutMs);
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
          outcome.stdout,
          "--- stderr ---",
          outcome.stderr,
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
    if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
    if (!removed.ok) runGit(paths.cwd, ["worktree", "prune"]);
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
    const commit = runGit(paths.cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (!commit.ok || !commit.stdout) return { status: "failed", side, reason: `could not resolve "${ref}" to a commit` };
    const sha = commit.stdout;
    const config = readSideConfig(paths, sha);
    if (!config.ok) return { status: "failed", side, reason: config.error };
    if (config.value === undefined) return { status: "notConfigured", side };
    const { command } = config.value;

    const tree = runGit(paths.cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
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
