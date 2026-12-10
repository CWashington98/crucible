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
 * Set on every git call Crucible makes. `refs/replace/*` and `info/grafts` change what a commit SHA
 * means (its tree, its parents) without moving any ref. Code the PR runs (its riskCommand, its verify
 * commands, a hook either of them plants for the builder's next commit) can write both, so with them
 * on, `git diff <pinned base>...HEAD` could come out empty for a diff that edits high-risk files.
 * `--no-replace-objects` alone does not turn grafts off, hence both variables.
 */
export const HISTORY_OVERRIDES_OFF_ENV: Readonly<Record<string, string>> = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
};

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      env: { ...process.env, ...HISTORY_OVERRIDES_OFF_ENV },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    }).trim();
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { readonly stderr?: string | Buffer; readonly message?: string };
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr.trim()
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8").trim()
          : (e.message ?? "");
    return { ok: false, stdout: "", stderr };
  }
}

/**
 * Why the run's pinned base can no longer be trusted, or undefined when it can. Checked after each
 * round of PR code, because that code can rewrite history in the user's repository:
 * - the pinned commit is gone (history rewritten, then `reflog expire` and `gc --prune`), so the diff
 *   can't be computed at all;
 * - `refs/replace/*` or `info/grafts` exist. Crucible's own git calls ignore them
 *   (`HISTORY_OVERRIDES_OFF_ENV`), but a reviewer agent running plain `git diff` in the same repository
 *   would see the rewritten history, so the run goes to a person instead.
 */
export function checkPinnedBase(cwd: string, sha: string): string | undefined {
  const short = sha.slice(0, 12);
  const exists = runGit(cwd, ["cat-file", "-e", `${sha}^{commit}`]);
  if (!exists.ok) {
    return `The pinned base commit ${short} no longer exists in this repository (history was rewritten and pruned), so the diff can't be computed`;
  }
  const replace = runGit(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"]);
  if (!replace.ok) return `Could not list refs/replace/ to check the pinned base ${short} (${replace.stderr})`;
  if (replace.stdout) {
    return `The repository has git replace refs (${replace.stdout}), which change what the pinned base ${short} means to any git command that doesn't turn them off`;
  }
  const common = runGit(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common.ok || !common.stdout) return `Could not locate the git directory to check the pinned base ${short} (${common.stderr})`;
  // Not `rev-parse --git-path info/grafts`: that honours GIT_GRAFT_FILE, which runGit points at /dev/null.
  if (existsSync(resolve(cwd, common.stdout, "info", "grafts"))) {
    return `The repository has info/grafts, which changes the parents of commits around the pinned base ${short} for any git command that doesn't turn it off`;
  }
  return undefined;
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

export function getChangedFiles(cwd: string, base: string): readonly string[] {
  const res = runGit(cwd, ["diff", "--name-only", `${base}...HEAD`]);
  if (!res.ok) {
    throw new Error(
      `Failed to compute changed files for "${base}...HEAD" in ${cwd}${res.stderr ? `: ${res.stderr}` : ""}`,
    );
  }
  if (!res.stdout) return [];
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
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
