import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface BaseLivenessResult {
  readonly ok: boolean;
  readonly base: string;
  readonly reason: string;
}

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;

/**
 * Config every Crucible git call runs with, whatever the user's or repo's config says.
 * `diff.relative=true` (git >= 2.28) makes `git diff` print paths relative to the cwd and drop
 * everything outside it, so a run from a monorepo package would see only that package's files.
 */
const FIXED_GIT_CONFIG: readonly string[] = ["-c", "diff.relative=false"];

/** The one place Crucible spawns git. Returns raw stdout; throws on a non-zero exit or timeout. */
function execGit(cwd: string, args: readonly string[], timeoutMs: number): string {
  return execFileSync("git", [...FIXED_GIT_CONFIG, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
}

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    return { ok: true, stdout: execGit(cwd, args, timeoutMs).trim(), stderr: "" };
  } catch (err) {
    return { ok: false, stdout: "", stderr: gitErrorText(err) };
  }
}

function gitErrorText(err: unknown): string {
  const e = err as { readonly stderr?: string | Buffer; readonly message?: string };
  return typeof e.stderr === "string"
    ? e.stderr.trim()
    : Buffer.isBuffer(e.stderr)
      ? e.stderr.toString("utf8").trim()
      : (e.message ?? "");
}

/**
 * Runs a git command that prints a NUL-separated path list (`-z`) and returns the paths verbatim.
 * With `-z` git neither quotes nor escapes names, and the output is not trimmed, so names with
 * spaces, newlines, leading blanks or non-ASCII characters come back exactly as committed.
 */
function runGitPathList(
  cwd: string,
  args: readonly string[],
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly stderr: string } {
  try {
    const stdout = execGit(cwd, args, DEFAULT_GIT_TIMEOUT_MS);
    return { ok: true, paths: stdout.split("\0").filter((p) => p !== "") };
  } catch (err) {
    return { ok: false, stderr: gitErrorText(err) };
  }
}

export function findGitRoot(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok && res.stdout ? res.stdout : null;
}

/**
 * Returns the main repository root for `cwd`, even when `cwd` is inside a linked
 * worktree (whose `--show-toplevel` is the worktree itself). Null outside git.
 *   main checkout /repo            -> /repo
 *   linked worktree /wt/feat-x     -> /repo
 *   non-git directory              -> null
 */
export function resolveMainRepoRoot(cwd: string): string | null {
  const top = findGitRoot(cwd);
  if (top === null) return null;
  if (runGit(cwd, ["rev-parse", "--is-bare-repository"]).stdout === "true") return top;

  const absolute = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  // Older git ignores --path-format and echoes the flag back; resolve a relative answer instead.
  const common = absolute.ok && absolute.stdout && !absolute.stdout.startsWith("--path-format")
    ? absolute.stdout
    : runGit(cwd, ["rev-parse", "--git-common-dir"]).stdout;
  if (!common) return top;

  const commonDir = resolve(cwd, common);
  return /[\\/]\.git$/.test(commonDir) ? dirname(commonDir) : top;
}

/**
 * Picks the project `T3.agent` should run in. With no explicit project the
 * main repo root of `cwd` is used. An explicit value that is an existing path
 * inside a linked worktree is mapped to its main repo root; anything else
 * (a registered T3 project ID or slug, a path in a normal checkout or outside git)
 * passes through untouched.
 */
export function resolveWorkflowProject(cwd: string, explicitProject?: string): string {
  const explicit = explicitProject?.trim();
  if (!explicit) return resolveMainRepoRoot(cwd) ?? cwd;
  if (!existsSync(explicit)) return explicit;
  const main = resolveMainRepoRoot(explicit);
  // Only a linked worktree (main root differs from its own toplevel) is remapped.
  return main !== null && main !== findGitRoot(explicit) ? main : explicit;
}

export function detectTrunkBranch(cwd: string): string {
  const sym = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (sym.ok && sym.stdout) {
    return sym.stdout.replace(/^origin\//, "");
  }
  for (const candidate of ["main", "dev", "master"]) {
    if (runGit(cwd, ["rev-parse", "--verify", "--quiet", `origin/${candidate}`]).ok) {
      return candidate;
    }
    if (runGit(cwd, ["rev-parse", "--verify", "--quiet", candidate]).ok) {
      return candidate;
    }
  }
  return "main";
}

export function getHeadSha(cwd: string): string {
  const res = runGit(cwd, ["rev-parse", "HEAD"]);
  if (!res.ok || !res.stdout) {
    throw new Error(`Unable to resolve git HEAD in ${cwd}`);
  }
  return res.stdout;
}

/**
 * Every path the diff touches, repo-relative and exactly as git stores it.
 * `--no-renames` turns off rename and copy detection whatever `diff.renames` says, so a rename is
 * listed as its old path (deleted) and its new path (added): moving a high-risk file out of its
 * folder still lists the old path.
 * `-z` keeps unusual names (non-ASCII, spaces, newlines) unquoted; see `runGitPathList`.
 * Paths stay repo-relative and complete when Crucible runs from a subfolder and the user has
 * `diff.relative=true`. The guard is `execGit`'s `-c diff.relative=false`, applied to every git call;
 * that is what the tests pin ("every git call Crucible makes ignores diff.relative" fails without it).
 * `--no-relative` here is only a backup for this one call, and no test fails if it alone is removed.
 */
export function getChangedFiles(cwd: string, base: string): readonly string[] {
  const res = runGitPathList(cwd, ["diff", "--name-only", "-z", "--no-renames", "--no-relative", `${base}...HEAD`]);
  if (!res.ok) {
    throw new Error(
      `Failed to compute changed files for "${base}...HEAD" in ${cwd}${res.stderr ? `: ${res.stderr}` : ""}`,
    );
  }
  return res.paths;
}

/**
 * Ensures the target base ref exists and is not an already-merged dead parent branch.
 */
export function checkBaseLiveness(cwd: string, base: string, trunk: string): BaseLivenessResult {
  const baseSha = runGit(cwd, ["rev-parse", "--verify", "--quiet", base]);
  if (!baseSha.ok || !baseSha.stdout) {
    return { ok: false, base, reason: `Base ref "${base}" does not exist in git` };
  }

  const normalizedBase = base.replace(/^origin\//, "");
  const normalizedTrunk = trunk.replace(/^origin\//, "");
  if (normalizedBase === normalizedTrunk) {
    return { ok: true, base, reason: `Targeting active trunk "${base}"` };
  }

  // If targeting a stacked parent branch, refuse if it is already fully merged into trunk.
  const trunkRef = runGit(cwd, ["rev-parse", "--verify", "--quiet", `origin/${normalizedTrunk}`]).ok
    ? `origin/${normalizedTrunk}`
    : normalizedTrunk;

  const isAncestor = runGit(cwd, ["merge-base", "--is-ancestor", baseSha.stdout, trunkRef]);
  if (isAncestor.ok) {
    return {
      ok: false,
      base,
      reason: `Base branch "${base}" is already merged into "${trunkRef}". Retarget to "${trunkRef}" instead.`,
    };
  }

  return { ok: true, base, reason: `Targeting live stacked parent "${base}"` };
}
