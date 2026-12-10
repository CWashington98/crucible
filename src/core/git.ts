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
 * `env` without any `GIT_*` variable. Git hooks and some setups export GIT_DIR, GIT_WORK_TREE,
 * GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY and others; any of them overrides the repository git would
 * find from `cwd`. With them removed, git (and anything a command runs) finds the repo from `cwd` alone.
 */
export function withoutGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
}

/**
 * `withoutGitEnv`, then no system and no global git config (`~/.gitconfig`, the XDG file). Neither
 * is part of what is being classified, and either can define a filter or `core.fsmonitor` program
 * that git would run. A caller's own `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1` (common in
 * CI) asks for the same thing, so dropping it with the other `GIT_*` variables no longer undoes it.
 * Replace refs and grafts are off too. `refs/replace/*` and `info/grafts` change what a SHA means
 * (a blob's bytes, a tree, a commit's parents) without moving any ref, and code that ran earlier can
 * write them. A replace ref on the base `.crucible.json` blob would otherwise turn the base side off.
 * `--no-replace-objects` alone leaves grafts on, hence both variables.
 */
export function isolatedGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...withoutGitEnv(env),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
  };
}

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      env,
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
