import { execFileSync } from "node:child_process";
import { runGit } from "../core/git.js";
import {
  branchNameForGh,
  buildScoreboard,
  ghMergedSearchRanges,
  isoWeekStartMs,
  parseGitLog,
  revertTargetsToResolve,
  SCOREBOARD_GIT_LOG_FORMAT,
  type GhCrossCheck,
  type GhMergedPr,
  type RevertTargetInfo,
  type Scoreboard,
} from "../core/scoreboard.js";

/**
 * The I/O edge of `crucible scoreboard`. Read-only: it runs `git log`, `git rev-parse`,
 * `git merge-base --is-ancestor` and, with `gh: true`, `gh pr list`. It never fetches,
 * checks out or writes. Every counting decision lives in src/core/scoreboard.ts.
 */

const LOG_MAX_BUFFER = 512 * 1024 * 1024;
const LOG_TIMEOUT_MS = 120_000;
const GH_TIMEOUT_MS = 60_000;
const GH_LIMIT = 1000;
/** `git log --since` stops after a few out-of-order commits; read a margin and filter exactly in core. */
const SINCE_MARGIN_MS = 14 * 86_400_000;

export interface CollectScoreboardOptions {
  readonly cwd: string;
  readonly base?: string;
  readonly weeks: number;
  readonly nowMs: number;
  readonly gh: boolean;
}

/** origin's default branch ("origin/main"), else the first of origin/main, origin/dev, origin/master, main. */
export function resolveDefaultBase(cwd: string): string {
  const sym = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (sym.ok && sym.stdout) return sym.stdout;
  for (const candidate of ["origin/main", "origin/dev", "origin/master", "main", "master"]) {
    if (runGit(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]).ok) return candidate;
  }
  throw new Error(`Could not find origin's default branch in ${cwd}; pass --base <branch>`);
}

function resolveTargets(cwd: string, baseSha: string, shas: readonly string[]): Map<string, RevertTargetInfo> {
  const out = new Map<string, RevertTargetInfo>();
  for (const sha of shas) {
    const full = runGit(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if (!full.ok || !full.stdout) {
      out.set(sha, { onBase: false, subject: null, firstRevertedBy: null });
      continue;
    }
    const onBase = runGit(cwd, ["merge-base", "--is-ancestor", full.stdout, baseSha]).ok;
    const subject = runGit(cwd, ["log", "-1", "--format=%s", full.stdout]);
    // Oldest first-parent commit that names this SHA in its revert line, over the whole branch.
    const mentions = runGit(
      cwd,
      ["log", "--first-parent", "--format=%H", "-F", `--grep=This reverts commit ${sha}`, baseSha],
      LOG_TIMEOUT_MS,
    );
    const firstRevertedBy = mentions.ok ? (mentions.stdout.split("\n").filter(Boolean).pop() ?? null) : null;
    out.set(sha, { onBase, subject: subject.ok ? subject.stdout : null, firstRevertedBy });
  }
  return out;
}

function fetchGhMerged(cwd: string, branch: string, nowMs: number, weeks: number): GhCrossCheck {
  const prs: GhMergedPr[] = [];
  let truncated = false;
  for (const range of ghMergedSearchRanges(nowMs, weeks)) {
    const raw = execFileSync(
      "gh",
      ["pr", "list", "--state", "merged", "--base", branch, "--search", range, "--limit", String(GH_LIMIT), "--json", "number,mergedAt"],
      { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("gh pr list returned non-array JSON");
    if (parsed.length >= GH_LIMIT) truncated = true;
    for (const item of parsed) {
      const rec = item as { readonly number?: unknown; readonly mergedAt?: unknown };
      if (typeof rec.number !== "number" || typeof rec.mergedAt !== "string") {
        throw new Error(`gh pr list returned an entry without number/mergedAt: ${JSON.stringify(item)}`);
      }
      prs.push({ number: rec.number, mergedAt: rec.mergedAt });
    }
  }
  return { prs, truncated };
}

export function collectScoreboard(opts: CollectScoreboardOptions): Scoreboard {
  const base = opts.base ?? resolveDefaultBase(opts.cwd);
  const baseRes = runGit(opts.cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!baseRes.ok || !baseRes.stdout) {
    throw new Error(`Base "${base}" is not a commit in ${opts.cwd}${baseRes.stderr ? `: ${baseRes.stderr}` : ""}`);
  }
  const baseSha = baseRes.stdout;

  const sinceMs = isoWeekStartMs(opts.nowMs) - (opts.weeks - 1) * 7 * 86_400_000 - SINCE_MARGIN_MS;
  const raw = execFileSync(
    "git",
    ["log", "--first-parent", `--since=${new Date(sinceMs).toISOString()}`, `--format=${SCOREBOARD_GIT_LOG_FORMAT}`, baseSha],
    { cwd: opts.cwd, encoding: "utf8", maxBuffer: LOG_MAX_BUFFER, timeout: LOG_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] },
  );
  const commits = parseGitLog(raw);
  const targets = resolveTargets(opts.cwd, baseSha, revertTargetsToResolve(commits));

  let gh: GhCrossCheck | undefined;
  if (opts.gh) {
    const remotes = runGit(opts.cwd, ["remote"]).stdout.split("\n").filter(Boolean);
    gh = fetchGhMerged(opts.cwd, branchNameForGh(base, remotes), opts.nowMs, opts.weeks);
  }

  return buildScoreboard({
    base,
    baseSha,
    commits,
    targets,
    nowMs: opts.nowMs,
    weeks: opts.weeks,
    ...(gh ? { gh } : {}),
  });
}
