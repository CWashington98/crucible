import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ReviewPatch } from "./review.js";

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

/**
 * Flags for every `git diff` Crucible runs. Repo config (`diff.external`) and `info/attributes`
 * (`diff=<driver>` with a `textconv`) can hand a diff to a program PR code chose, which then decides
 * what the diff says, or prints nothing. A `--name-only` diff never runs either, so this matters for
 * patch text; it is set on every diff anyway so the hardening lives in one place.
 */
export const HARDENED_DIFF_ARGS: readonly string[] = ["--no-ext-diff", "--no-textconv"];

/**
 * What git reads, besides the objects, that can change what the pinned base SHA means or what a
 * `git diff` prints, captured when the base is pinned (before any PR code runs):
 * - `shallow`: the shallow boundary file. A commit listed there is treated as having no parents, so
 *   PR code can cut the base off HEAD's history and make `merge-base` land somewhere older. No
 *   option turns this off safely (a really shallow clone needs the file), so it can only be compared.
 * - `config`: every config entry git reads (`git config --list --show-origin`, includes followed),
 *   which covers `diff.external`, diff drivers, filters and `core.attributesFile`.
 * - `infoAttributes`: `info/attributes`, which can attach a textconv or external diff driver.
 * Each is a sha256, or null when the file doesn't exist.
 */
export interface RepoStateSnapshot {
  readonly shallow: string | null;
  readonly config: string;
  readonly infoAttributes: string | null;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hashFileOrNull(path: string): string | null {
  return existsSync(path) ? sha256(readFileSync(path)) : null;
}

export function snapshotRepoState(
  cwd: string,
): { readonly ok: true; readonly value: RepoStateSnapshot } | { readonly ok: false; readonly error: string } {
  const common = runGit(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common.ok || !common.stdout) return { ok: false, error: `could not locate the git directory (${common.stderr})` };
  const config = runGit(cwd, ["config", "--list", "--show-origin", "-z"]);
  if (!config.ok) return { ok: false, error: `could not read the git config (${config.stderr})` };
  const gitDir = resolve(cwd, common.stdout);
  return {
    ok: true,
    value: {
      // Not `rev-parse --git-path shallow`: that honours GIT_SHALLOW_FILE from the environment.
      shallow: hashFileOrNull(resolve(gitDir, "shallow")),
      config: sha256(config.stdout),
      infoAttributes: hashFileOrNull(resolve(gitDir, "info", "attributes")),
    },
  };
}

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  /** `raw` keeps stdout byte-exact (a patch); `maxBuffer` raises Node's 1 MiB default. */
  opts: { readonly raw?: boolean; readonly maxBuffer?: number } = {},
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    const out = execFileSync("git", [...args], {
      cwd,
      env: { ...process.env, ...HISTORY_OVERRIDES_OFF_ENV },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    });
    return { ok: true, stdout: opts.raw ? out : out.trim(), stderr: "" };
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
 * round of PR code, because that code can rewrite history and config in the user's repository:
 * - the pinned commit is gone (history rewritten, then `reflog expire` and `gc --prune`), so the diff
 *   can't be computed at all;
 * - `refs/replace/*` or `info/grafts` exist. Crucible's own git calls ignore them
 *   (`HISTORY_OVERRIDES_OFF_ENV`), but a reviewer agent running plain `git diff` in the same repository
 *   would see the rewritten history, so the run goes to a person instead;
 * - the shallow boundary, the git config or `info/attributes` differs from the snapshot taken when the
 *   base was pinned (`snapshotRepoState`). A new `.git/shallow` entry changes Crucible's own diff; a
 *   new `diff.external` or textconv changes what an agent's `git diff` prints.
 */
export function checkPinnedBase(
  cwd: string,
  pinned: { readonly sha: string; readonly repoState: RepoStateSnapshot },
): string | undefined {
  const { sha } = pinned;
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
  const now = snapshotRepoState(cwd);
  if (!now.ok) return `Could not re-read the repository state to check the pinned base ${short} (${now.error})`;
  const was = pinned.repoState;
  if (now.value.shallow !== was.shallow) {
    return `The repository's shallow boundary (.git/shallow) changed since the base ${short} was pinned, which can cut the base off HEAD's history and hide changes from the diff`;
  }
  if (now.value.config !== was.config) {
    return `The git config changed since the base ${short} was pinned; a diff program, textconv or filter set there can change what a reviewer's git diff shows`;
  }
  if (now.value.infoAttributes !== was.infoAttributes) {
    return `info/attributes changed since the base ${short} was pinned; a diff driver or textconv set there can change what a reviewer's git diff shows`;
  }
  return undefined;
}

/** A review patch bigger than this is not handed to agents; the run escalates instead. */
export const MAX_REVIEW_PATCH_BYTES = 64 * 1024 * 1024;

/**
 * The patch agents review, computed by Crucible itself (the "immutable review packet"). Agents used
 * to get only a range and run `git diff` themselves, in a repository that code from the change has
 * run in. A hook's background child could rewrite history after Crucible's last check and undo it
 * after review, leaving the agents an empty diff and nothing on disk. Here the patch comes from the
 * same hardened git calls as Crucible's own diff (`HISTORY_OVERRIDES_OFF_ENV`, `HARDENED_DIFF_ARGS`),
 * is written read-only to a new directory outside the repository, and is identified by its sha256,
 * which the brief and the review record carry.
 */
export function prepareReviewPatch(
  cwd: string,
  range: string,
): { readonly ok: true; readonly value: ReviewPatch } | { readonly ok: false; readonly error: string } {
  // core.quotePath=false: a non-ASCII name appears in the patch as written (`a/src/envío.ts`),
  // not as an octal-escaped quoted string the agent has to decode.
  const diff = runGit(
    cwd,
    ["-c", "core.quotePath=false", "diff", ...HARDENED_DIFF_ARGS, "--no-color", "--full-index", "--binary", range],
    120_000,
    { raw: true, maxBuffer: MAX_REVIEW_PATCH_BYTES },
  );
  if (!diff.ok) return { ok: false, error: `could not compute the patch for ${range} (${diff.stderr})` };
  // -z: names are NUL-separated and never quoted, so any file name (non-ASCII, spaces, newlines) is exact.
  const files = runGit(cwd, ["diff", ...HARDENED_DIFF_ARGS, "--name-only", "-z", range], DEFAULT_GIT_TIMEOUT_MS, {
    raw: true,
    maxBuffer: MAX_REVIEW_PATCH_BYTES,
  });
  if (!files.ok) return { ok: false, error: `could not list the files of ${range} (${files.stderr})` };
  const text = diff.stdout;
  const sha256Hex = createHash("sha256").update(text, "utf8").digest("hex");
  try {
    const dir = mkdtempSync(join(tmpdir(), "crucible-review-"));
    const path = join(dir, `${sha256Hex.slice(0, 16)}.patch`);
    writeFileSync(path, text, "utf8");
    chmodSync(path, 0o444);
    return {
      ok: true,
      value: {
        range,
        path,
        sha256: sha256Hex,
        bytes: Buffer.byteLength(text, "utf8"),
        files: files.stdout.split("\0").filter(Boolean),
      },
    };
  } catch (err) {
    return { ok: false, error: `could not write the review patch (${(err as Error).message})` };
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
  const res = runGit(cwd, ["diff", ...HARDENED_DIFF_ARGS, "--name-only", `${base}...HEAD`]);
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
