/**
 * Outcome scoreboard: PRs merged, reverts landed and revert rate per ISO week on an integration
 * branch, read from its first-parent git history. Pure: the shell (src/adapters/scoreboard.ts)
 * runs git and gh and passes the text and the clock in.
 *
 * Counting rules (see the PR that added this file for the reasoning):
 * - A merged PR is a first-parent commit whose subject is "Merge pull request #N from ..." or ends
 *   with "(#N)" (squash style), counted once per PR number where it first landed. Any other
 *   first-parent commit is a non-PR commit (direct push, rebase merge, or a branch-sync merge).
 * - A revert is a first-parent commit whose title starts with `Revert "` (for a PR merge commit,
 *   the PR title on the body's first line, or a GitHub `revert-<N>-` branch), or whose body says
 *   `This reverts commit <sha>` for a commit that is on the integration branch and that no earlier
 *   first-parent commit already said it reverted. A body-only reference to a commit that never
 *   landed (a revert inside a squashed PR), or a repeat of an earlier commit's revert message (a
 *   later PR carrying the same squashed branch history), is listed as not counted.
 * - A revert of a revert (`Reapply "..."`, or `Revert "Revert "...`) is a re-land. It is counted
 *   apart and never in the revert rate.
 * - Every commit counts in the ISO week (UTC) of its committer date, the time it landed.
 */

const RECORD_SEP = "\x1e";
const FIELD_SEP = "\x1f";
/** `git log --format` that `parseGitLog` reads: one record per commit, NUL-free separators. */
export const SCOREBOARD_GIT_LOG_FORMAT = "%x1e%H%x1f%P%x1f%cI%x1f%B";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
export const DEFAULT_SCOREBOARD_WEEKS = 8;
export const MAX_SCOREBOARD_WEEKS = 520;

export interface LogCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  /** Committer date as git printed it (ISO 8601 with offset). */
  readonly committedAt: string;
  readonly subject: string;
  /** Everything after the subject line, trimmed. */
  readonly body: string;
}

export interface ScoreboardWeek {
  /** ISO week label, e.g. "2026-W50". */
  readonly week: string;
  /** Monday, UTC, YYYY-MM-DD. */
  readonly start: string;
  /** Sunday, UTC, YYYY-MM-DD. */
  readonly end: string;
}

export interface ScoreboardCounts {
  readonly merged: number;
  readonly reverts: number;
  /** reverts ÷ merged, rounded to 4 places; null when nothing merged. */
  readonly revertRate: number | null;
  readonly relands: number;
  readonly nonPrCommits: number;
  /** Present only when the gh cross-check ran. */
  readonly ghMerged?: number;
}

export type ScoreboardRow = ScoreboardWeek & ScoreboardCounts;

export interface RevertedTarget {
  /** The SHA as the revert message wrote it. */
  readonly sha: string;
  readonly onBase: boolean;
  readonly prNumber: number | null;
}

export interface ScoreboardRevert {
  readonly kind: "revert" | "reland";
  readonly sha: string;
  readonly committedAt: string;
  readonly week: string;
  readonly subject: string;
  /** The revert's own PR, when it landed through one. */
  readonly prNumber: number | null;
  /** The PR it undid, when determinable from the title or the reverted commit. */
  readonly revertedPr: number | null;
  readonly revertedCommits: readonly RevertedTarget[];
}

export interface RevertTargetInfo {
  /** Whether the commit is an ancestor of the integration branch tip. */
  readonly onBase: boolean;
  /**
   * The earliest first-parent commit on the branch whose message says "This reverts commit <sha>"
   * for this SHA, or null when none does.
   */
  readonly firstRevertedBy: string | null;
  /** Subject of the reverted commit, when the object exists locally. */
  readonly subject: string | null;
}

export interface GhMergedPr {
  readonly number: number;
  readonly mergedAt: string;
}

export interface GhCrossCheck {
  readonly prs: readonly GhMergedPr[];
  /** True when any query hit gh's result limit, so the gh counts are a floor. */
  readonly truncated: boolean;
}

export interface ScoreboardInput {
  readonly base: string;
  readonly baseSha: string;
  /** First-parent commits in `git log` order (newest first), as `parseGitLog` returns them. */
  readonly commits: readonly LogCommit[];
  /** Keyed by the SHA exactly as written in "This reverts commit <sha>". */
  readonly targets: ReadonlyMap<string, RevertTargetInfo>;
  readonly nowMs: number;
  readonly weeks: number;
  readonly gh?: GhCrossCheck;
}

export interface NotCountedRevertMention {
  readonly sha: string;
  readonly committedAt: string;
  readonly subject: string;
  /** not-on-base: the reverted commit never landed; already-reverted: an earlier commit reverted it. */
  readonly reason: "not-on-base" | "already-reverted";
}

export interface Scoreboard {
  readonly schemaVersion: 1;
  readonly base: string;
  readonly baseSha: string;
  readonly generatedAt: string;
  readonly window: { readonly weeks: number; readonly start: string; readonly end: string; readonly timezone: "UTC" };
  readonly rows: readonly ScoreboardRow[];
  readonly total: ScoreboardCounts;
  readonly reverts: readonly ScoreboardRevert[];
  /** Commits that say "This reverts commit" but are not counted as reverts, with the reason. */
  readonly notCountedRevertMentions: readonly NotCountedRevertMention[];
  /**
   * The branch's first-parent history ends at a root commit inside the window (a new or rewritten
   * branch). Weeks before it have no git history, so their zeros mean "unknown", not "nothing".
   */
  readonly historyRoot: { readonly sha: string; readonly committedAt: string; readonly week: string } | null;
  readonly gh: { readonly checked: false } | { readonly checked: true; readonly truncated: boolean };
}

export function parseWeeksFlag(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SCOREBOARD_WEEKS;
  if (!/^\d+$/.test(raw)) throw new Error(`--weeks must be a whole number, got "${raw}"`);
  const n = Number(raw);
  if (n < 1 || n > MAX_SCOREBOARD_WEEKS) {
    throw new Error(`--weeks must be between 1 and ${MAX_SCOREBOARD_WEEKS}, got ${n}`);
  }
  return n;
}

/** Parses `git log --format=SCOREBOARD_GIT_LOG_FORMAT` output. Throws on a malformed record. */
export function parseGitLog(raw: string): readonly LogCommit[] {
  const commits: LogCommit[] = [];
  for (const record of raw.split(RECORD_SEP)) {
    if (record.trim() === "") continue;
    const fields = record.split(FIELD_SEP);
    const [sha, parents, committedAt, message] = fields;
    if (fields.length !== 4 || !sha || !/^[0-9a-f]{40,64}$/.test(sha) || !committedAt || message === undefined) {
      throw new Error(`Malformed git log record: ${JSON.stringify(record.slice(0, 120))}`);
    }
    if (Number.isNaN(Date.parse(committedAt))) {
      throw new Error(`Commit ${sha} has an unreadable committer date "${committedAt}"`);
    }
    const text = message.replace(/^\n+/, "");
    const nl = text.indexOf("\n");
    commits.push({
      sha,
      parents: parents ? parents.trim().split(/\s+/).filter(Boolean) : [],
      committedAt,
      subject: (nl === -1 ? text : text.slice(0, nl)).trim(),
      body: nl === -1 ? "" : text.slice(nl + 1).trim(),
    });
  }
  return commits;
}

const MERGE_PR_RE = /^Merge pull request #(\d+) from (\S+)/;
const SQUASH_PR_RE = /\(#(\d+)\)\s*$/;
const REVERT_TITLE_RE = /^Revert "/;
/** Git >= 2.43 titles a revert of a revert `Reapply "..."`; older git writes `Revert "Revert "..."`. */
const REVERT_OF_REVERT_TITLE_RE = /^(?:Revert "Revert "|Reapply ")/;
const REVERTS_COMMIT_RE = /This reverts commit ([0-9a-f]{7,64})/g;
const GITHUB_REVERT_BRANCH_RE = /(?:^|\/)revert-(\d+)-/;

/** The PR a first-parent subject says it landed, or null. */
export function prNumberFromSubject(subject: string): number | null {
  const m = MERGE_PR_RE.exec(subject) ?? SQUASH_PR_RE.exec(subject);
  return m?.[1] ? Number(m[1]) : null;
}

/** For a GitHub merge commit, the PR title is the body's first line; otherwise the subject. */
function titleOf(c: LogCommit): string {
  if (!MERGE_PR_RE.test(c.subject)) return c.subject;
  const first = c.body.split("\n").find((l) => l.trim() !== "");
  return first?.trim() ?? c.subject;
}

/** The PR named inside `Revert "... (#N)"`, i.e. the PR being reverted. */
function prQuotedInRevertTitle(title: string): number | null {
  const m = /^Revert "(.*)"/.exec(title);
  if (!m?.[1]) return null;
  return prNumberFromSubject(m[1]);
}

function revertedShas(c: LogCommit): readonly string[] {
  const out: string[] = [];
  for (const m of c.body.matchAll(REVERTS_COMMIT_RE)) {
    if (m[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** SHAs the shell must resolve (on-branch? subject?) before `buildScoreboard`. */
export function revertTargetsToResolve(commits: readonly LogCommit[]): readonly string[] {
  const out = new Set<string>();
  for (const c of commits) for (const s of revertedShas(c)) out.add(s);
  return [...out];
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Monday 00:00 UTC of the ISO week containing `ms`. */
export function isoWeekStartMs(ms: number): number {
  const d = new Date(ms);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return midnight - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

/** ISO 8601 week label ("2026-W01") of the week starting at `mondayMs`. */
export function isoWeekLabel(mondayMs: number): string {
  const year = new Date(mondayMs + 3 * DAY_MS).getUTCFullYear();
  const week1Monday = isoWeekStartMs(Date.UTC(year, 0, 4));
  const week = 1 + Math.round((mondayMs - week1Monday) / WEEK_MS);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** The last `weeks` ISO weeks ending with the week of `nowMs`, oldest first. */
export function scoreboardWeeks(nowMs: number, weeks: number): readonly (ScoreboardWeek & { readonly startMs: number })[] {
  const current = isoWeekStartMs(nowMs);
  const out: (ScoreboardWeek & { readonly startMs: number })[] = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const startMs = current - i * WEEK_MS;
    out.push({ week: isoWeekLabel(startMs), start: utcDate(startMs), end: utcDate(startMs + 6 * DAY_MS), startMs });
  }
  return out;
}

function rate(reverts: number, merged: number): number | null {
  return merged === 0 ? null : Math.round((reverts / merged) * 10_000) / 10_000;
}

interface MutableCounts {
  merged: number;
  reverts: number;
  relands: number;
  nonPrCommits: number;
  ghMerged: number;
}

function finishCounts(c: MutableCounts, withGh: boolean): ScoreboardCounts {
  return {
    merged: c.merged,
    reverts: c.reverts,
    revertRate: rate(c.reverts, c.merged),
    relands: c.relands,
    nonPrCommits: c.nonPrCommits,
    ...(withGh ? { ghMerged: c.ghMerged } : {}),
  };
}

type RevertVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "ignored"; readonly reason: NotCountedRevertMention["reason"] }
  | { readonly kind: "revert" | "reland"; readonly targets: readonly RevertedTarget[]; readonly revertedPr: number | null };

function classifyRevert(c: LogCommit, targets: ReadonlyMap<string, RevertTargetInfo>): RevertVerdict {
  const title = titleOf(c);
  const branch = MERGE_PR_RE.exec(c.subject)?.[2] ?? "";
  const branchRevertPr = GITHUB_REVERT_BRANCH_RE.exec(branch)?.[1];
  const titleSaysRevert =
    REVERT_TITLE_RE.test(title) || REVERT_OF_REVERT_TITLE_RE.test(title) || branchRevertPr !== undefined;
  const shas = revertedShas(c);
  if (!titleSaysRevert && shas.length === 0) return { kind: "none" };

  const resolved: RevertedTarget[] = shas.map((sha) => {
    const info = targets.get(sha);
    return {
      sha,
      onBase: info?.onBase ?? false,
      prNumber: info?.subject ? prNumberFromSubject(info.subject) : null,
    };
  });
  const landed = resolved.filter((t) => t.onBase);
  const fresh = landed.filter((t) => {
    const first = targets.get(t.sha)?.firstRevertedBy ?? null;
    return first === null || first === c.sha;
  });
  if (!titleSaysRevert && fresh.length === 0) {
    return { kind: "ignored", reason: landed.length === 0 ? "not-on-base" : "already-reverted" };
  }

  const revertsARevert =
    REVERT_OF_REVERT_TITLE_RE.test(title) ||
    shas.some((sha) => {
      const subj = targets.get(sha)?.subject;
      return subj !== null && subj !== undefined && REVERT_TITLE_RE.test(subj);
    });
  const revertedPr =
    prQuotedInRevertTitle(title) ??
    landed.find((t) => t.prNumber !== null)?.prNumber ??
    (branchRevertPr !== undefined ? Number(branchRevertPr) : null);
  return { kind: revertsARevert ? "reland" : "revert", targets: resolved, revertedPr };
}

export function buildScoreboard(input: ScoreboardInput): Scoreboard {
  const weeks = scoreboardWeeks(input.nowMs, input.weeks);
  const first = weeks[0];
  const last = weeks[weeks.length - 1];
  if (!first || !last) throw new Error("buildScoreboard needs at least one week");
  const windowStart = first.startMs;
  const windowEnd = last.startMs + WEEK_MS;
  const withGh = input.gh !== undefined;

  const counts = weeks.map<MutableCounts>(() => ({ merged: 0, reverts: 0, relands: 0, nonPrCommits: 0, ghMerged: 0 }));
  const indexOf = (ms: number): number =>
    ms < windowStart || ms >= windowEnd ? -1 : Math.floor((ms - windowStart) / WEEK_MS);

  const reverts: ScoreboardRevert[] = [];
  const ignored: NotCountedRevertMention[] = [];
  let historyRoot: Scoreboard["historyRoot"] = null;
  const seen = new Set<string>();
  const seenPrs = new Set<number>();
  // git log order is newest first; walk oldest first so a PR number counts where it first landed.
  for (const c of [...input.commits].reverse()) {
    if (seen.has(c.sha)) continue;
    seen.add(c.sha);
    const idx = indexOf(Date.parse(c.committedAt));
    const bucket = counts[idx];
    const week = weeks[idx];
    if (!bucket || !week) continue;
    if (c.parents.length === 0) historyRoot = { sha: c.sha, committedAt: c.committedAt, week: week.week };

    // A PR merges once. A later commit ending in the same "(#N)" (usually an issue reference on a
    // direct push) is a non-PR commit.
    const prNumber = prNumberFromSubject(c.subject);
    if (prNumber !== null && !seenPrs.has(prNumber)) {
      seenPrs.add(prNumber);
      bucket.merged++;
    } else bucket.nonPrCommits++;

    const verdict = classifyRevert(c, input.targets);
    if (verdict.kind === "ignored") ignored.push({ sha: c.sha, committedAt: c.committedAt, subject: c.subject, reason: verdict.reason });
    if (verdict.kind === "revert" || verdict.kind === "reland") {
      if (verdict.kind === "revert") bucket.reverts++;
      else bucket.relands++;
      reverts.push({
        kind: verdict.kind,
        sha: c.sha,
        committedAt: c.committedAt,
        week: week.week,
        subject: c.subject,
        prNumber,
        revertedPr: verdict.revertedPr,
        revertedCommits: verdict.targets,
      });
    }
  }

  if (input.gh) {
    const ghSeen = new Set<number>();
    for (const pr of input.gh.prs) {
      if (ghSeen.has(pr.number)) continue;
      ghSeen.add(pr.number);
      const bucket = counts[indexOf(Date.parse(pr.mergedAt))];
      if (bucket) bucket.ghMerged++;
    }
  }

  const total = counts.reduce<MutableCounts>(
    (acc, c) => ({
      merged: acc.merged + c.merged,
      reverts: acc.reverts + c.reverts,
      relands: acc.relands + c.relands,
      nonPrCommits: acc.nonPrCommits + c.nonPrCommits,
      ghMerged: acc.ghMerged + c.ghMerged,
    }),
    { merged: 0, reverts: 0, relands: 0, nonPrCommits: 0, ghMerged: 0 },
  );

  const chronological = (a: { readonly committedAt: string; readonly sha: string }, b: typeof a): number =>
    Date.parse(a.committedAt) - Date.parse(b.committedAt) || a.sha.localeCompare(b.sha);
  reverts.sort(chronological);
  ignored.sort(chronological);
  return {
    schemaVersion: 1,
    base: input.base,
    baseSha: input.baseSha,
    generatedAt: new Date(input.nowMs).toISOString(),
    window: { weeks: input.weeks, start: first.start, end: last.end, timezone: "UTC" },
    rows: weeks.map((w, i) => ({
      week: w.week,
      start: w.start,
      end: w.end,
      ...finishCounts(counts[i] ?? { merged: 0, reverts: 0, relands: 0, nonPrCommits: 0, ghMerged: 0 }, withGh),
    })),
    total: finishCounts(total, withGh),
    reverts,
    notCountedRevertMentions: ignored,
    historyRoot,
    gh: input.gh ? { checked: true, truncated: input.gh.truncated } : { checked: false },
  };
}

/** The ISO week windows the gh cross-check queries, as UTC datetimes GitHub search accepts. */
export function ghMergedSearchRanges(nowMs: number, weeks: number): readonly string[] {
  return scoreboardWeeks(nowMs, weeks).map(
    (w) => `merged:${w.start}T00:00:00Z..${w.end}T23:59:59Z`,
  );
}

/** "origin/dev" -> "dev" when "origin" is a remote; a local branch name passes through. */
export function branchNameForGh(base: string, remotes: readonly string[]): string {
  const ref = base.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "");
  const slash = ref.indexOf("/");
  if (slash > 0 && remotes.includes(ref.slice(0, slash))) return ref.slice(slash + 1);
  return ref;
}

function pct(r: number | null): string {
  return r === null ? "—" : `${(r * 100).toFixed(1)}%`;
}

export function renderScoreboardTable(sb: Scoreboard): string {
  const withGh = sb.gh.checked;
  const header = ["Week", "Start", "Merged PRs", "Reverts", "Revert rate", "Re-lands", "Non-PR commits"];
  if (withGh) header.push("gh merged");
  const line = (label: string, start: string, c: ScoreboardCounts): string[] => {
    const cells = [label, start, String(c.merged), String(c.reverts), pct(c.revertRate), String(c.relands), String(c.nonPrCommits)];
    if (withGh) cells.push(String(c.ghMerged ?? 0));
    return cells;
  };
  const body = [...sb.rows.map((r) => line(r.week, r.start, r)), line("Total", "", sb.total)];
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => (row[i] ?? "").length)));
  const fmt = (cells: readonly string[]): string =>
    cells.map((cell, i) => (i < 2 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0))).join("  ").trimEnd();

  const out = [
    `Scoreboard · ${sb.base} @ ${sb.baseSha.slice(0, 12)} · ${sb.window.weeks} ISO weeks (UTC) ${sb.window.start} → ${sb.window.end}`,
    "",
    fmt(header),
    fmt(widths.map((w) => "-".repeat(w))),
    ...body.slice(0, -1).map(fmt),
    fmt(widths.map((w) => "-".repeat(w))),
    fmt(body[body.length - 1] ?? []),
  ];
  if (sb.reverts.length > 0) {
    out.push("", "Reverts and re-lands:");
    for (const r of sb.reverts) {
      const undid =
        r.revertedPr !== null
          ? `PR #${r.revertedPr}`
          : r.revertedCommits.length > 0
            ? r.revertedCommits.map((t) => t.sha.slice(0, 10)).join(", ")
            : "unknown";
      out.push(`  ${r.kind === "reland" ? "↺ re-land" : "✖ revert "} ${r.week} ${r.sha.slice(0, 10)} undid ${undid} · ${r.subject}`);
    }
  }
  if (sb.notCountedRevertMentions.length > 0) {
    out.push("", `Not counted (the message says "This reverts commit", but nothing landed on ${sb.base} was newly reverted):`);
    for (const m of sb.notCountedRevertMentions) {
      const why = m.reason === "not-on-base" ? "reverted commit never landed" : "an earlier commit already reverted it";
      out.push(`  · ${m.sha.slice(0, 10)} ${why} · ${m.subject}`);
    }
  }
  if (sb.historyRoot) {
    out.push(
      "",
      `⚠ ${sb.base}'s first-parent history starts at root commit ${sb.historyRoot.sha.slice(0, 10)} (${sb.historyRoot.committedAt}, ${sb.historyRoot.week}). Git has nothing to count before it, so earlier weeks read 0 for lack of history, not lack of work.`,
    );
  }
  if (sb.gh.checked && sb.gh.truncated) {
    out.push("", "⚠ A gh query hit its 1000-result limit; gh merged counts are a floor.");
  }
  return out.join("\n");
}
