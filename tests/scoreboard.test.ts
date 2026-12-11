import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { collectScoreboard } from "../src/adapters/scoreboard.js";
import { parseArgs } from "../src/cli.js";
import {
  branchNameForGh,
  buildScoreboard,
  ghMergedSearchRanges,
  isoWeekLabel,
  isoWeekStartMs,
  parseGitLog,
  parseWeeksFlag,
  prNumberFromSubject,
  renderScoreboardTable,
  revertTargetsToResolve,
  type LogCommit,
  type RevertTargetInfo,
} from "../src/core/scoreboard.js";

// Thursday 2026-12-10 12:00 UTC is in ISO week 2026-W50 (Mon 2026-12-07 .. Sun 2026-12-13).
const NOW = Date.parse("2026-12-10T12:00:00Z");

let shaCounter = 0;
function sha(): string {
  shaCounter++;
  return shaCounter.toString(16).padStart(40, "a");
}

/** One record exactly as `git log --format=%x1e%H%x1f%P%x1f%cI%x1f%B` prints it. */
function record(c: { sha: string; parents?: string; date: string; message: string }): string {
  return `\x1e${c.sha}\x1f${c.parents ?? "p1"}\x1f${c.date}\x1f${c.message}\n`;
}

type TargetFixture = Omit<RevertTargetInfo, "firstRevertedBy"> & { readonly firstRevertedBy?: string | null };

function board(commits: readonly LogCommit[], targets: Record<string, TargetFixture> = {}, weeks = 2) {
  return buildScoreboard({
    base: "origin/main",
    baseSha: "f".repeat(40),
    commits,
    targets: new Map(Object.entries(targets).map(([k, v]) => [k, { firstRevertedBy: null, ...v }])),
    nowMs: NOW,
    weeks,
  });
}

describe("scoreboard parsing", () => {
  it("reads subject, body, parents and date from git's record format, including multi-line bodies", () => {
    const a = sha();
    const b = sha();
    const raw =
      record({ sha: a, parents: "p1 p2", date: "2026-12-09T10:00:00-05:00", message: "Merge pull request #12 from org/feat-x\n\nfeat: add x\n" }) +
      record({ sha: b, date: "2026-12-08T10:00:00+00:00", message: "fix: y (#13)\n\nline one\n\nline two\n" });
    const commits = parseGitLog(raw);
    assert.equal(commits.length, 2);
    assert.deepEqual(commits[0], {
      sha: a,
      parents: ["p1", "p2"],
      committedAt: "2026-12-09T10:00:00-05:00",
      subject: "Merge pull request #12 from org/feat-x",
      body: "feat: add x",
    });
    assert.equal(commits[1]?.body, "line one\n\nline two");
  });

  it("refuses a malformed record instead of silently dropping it", () => {
    assert.throws(() => parseGitLog("\x1enot-a-sha\x1fp\x1f2026-12-08T00:00:00Z\x1fmsg"), /Malformed git log record/);
    assert.throws(() => parseGitLog(record({ sha: sha(), date: "yesterday", message: "x" })), /unreadable committer date/);
  });

  it("finds the PR number in squash and merge-commit subjects only", () => {
    assert.equal(prNumberFromSubject("feat: x (#42)"), 42);
    assert.equal(prNumberFromSubject("fix: refs (#2530) (#3004)"), 3004);
    assert.equal(prNumberFromSubject("Merge pull request #7 from org/branch"), 7);
    assert.equal(prNumberFromSubject("feat: mentions (#42) in the middle"), null);
    assert.equal(prNumberFromSubject("Merge branch 'main' into dev"), null);
    assert.equal(prNumberFromSubject('Revert "feat: x (#42)"'), null);
  });

  it("validates --weeks", () => {
    assert.equal(parseWeeksFlag(undefined), 8);
    assert.equal(parseWeeksFlag("12"), 12);
    assert.throws(() => parseWeeksFlag("0"), /between 1 and/);
    assert.throws(() => parseWeeksFlag("2.5"), /whole number/);
    assert.throws(() => parseWeeksFlag("-3"), /whole number/);
  });

  it("parses scoreboard flags in the CLI", () => {
    const args = parseArgs(["scoreboard", "--cwd", "/r", "--base", "origin/dev", "--weeks", "4", "--gh", "--json"]);
    assert.equal(args.command, "scoreboard");
    assert.equal(args.base, "origin/dev");
    assert.equal(args.weeks, "4");
    assert.equal(args.gh, true);
    assert.equal(args.json, true);
  });
});

describe("ISO weeks", () => {
  it("labels weeks per ISO 8601, including year boundaries", () => {
    assert.equal(isoWeekLabel(isoWeekStartMs(NOW)), "2026-W50");
    // 2027-01-01 is a Friday: it belongs to 2026-W53.
    assert.equal(isoWeekLabel(isoWeekStartMs(Date.parse("2027-01-01T00:00:00Z"))), "2026-W53");
    // 2024-12-30 (Monday) starts 2025-W01.
    assert.equal(isoWeekLabel(isoWeekStartMs(Date.parse("2024-12-31T12:00:00Z"))), "2025-W01");
    assert.equal(new Date(isoWeekStartMs(Date.parse("2026-12-13T23:59:59Z"))).toISOString(), "2026-12-07T00:00:00.000Z");
  });

  it("counts a commit in the UTC week it landed, using its offset", () => {
    // Sunday 21:00 -05:00 is Monday 02:00 UTC: week W50, not W49.
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-06T21:00:00-05:00", message: "feat: late sunday (#1)" }) +
        record({ sha: sha(), date: "2026-12-06T23:00:00+00:00", message: "feat: sunday (#2)" }),
    );
    const sb = board(commits);
    assert.deepEqual(
      sb.rows.map((r) => [r.week, r.start, r.end, r.merged]),
      [
        ["2026-W49", "2026-11-30", "2026-12-06", 1],
        ["2026-W50", "2026-12-07", "2026-12-13", 1],
      ],
    );
  });

  it("counts a PR number once, where it first landed; repeats are non-PR commits", () => {
    // git log order: newest first.
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: "docs: follow-up for the issue (#7)" }) +
        record({ sha: sha(), date: "2026-12-03T00:00:00Z", message: "fix: first landing (#7)" }),
    );
    const sb = board(commits);
    assert.deepEqual(sb.rows.map((r) => [r.merged, r.nonPrCommits]), [
      [1, 0],
      [0, 1],
    ]);
  });

  it("drops commits outside the window and fills empty weeks with zeros and a null rate", () => {
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-11-01T00:00:00Z", message: "feat: too old (#1)" }) +
        record({ sha: sha(), date: "2026-12-20T00:00:00Z", message: "feat: future clock skew (#2)" }) +
        record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: "feat: in (#3)" }),
    );
    const sb = board(commits, {}, 3);
    assert.deepEqual(sb.rows.map((r) => r.merged), [0, 0, 1]);
    assert.equal(sb.rows[0]?.revertRate, null);
    assert.equal(sb.total.merged, 1);
    assert.deepEqual(sb.window, { weeks: 3, start: "2026-11-23", end: "2026-12-13", timezone: "UTC" });
  });
});

describe("scoreboard counting", () => {
  it("counts squash merges, merge commits, non-PR commits, reverts and re-lands", () => {
    const squashed = sha();
    const merged = sha();
    const revertOfSquash = sha();
    const revertOfMerge = sha();
    const reland = sha();
    const raw = [
      record({ sha: squashed, date: "2026-11-30T10:00:00Z", message: "feat: a (#1)" }),
      record({ sha: merged, parents: "p1 p2", date: "2026-11-30T11:00:00Z", message: "Merge pull request #2 from org/feat-b\n\nfeat: b\n" }),
      record({ sha: sha(), date: "2026-11-30T12:00:00Z", message: "chore: direct push" }),
      record({ sha: sha(), parents: "p1 p2", date: "2026-11-30T13:00:00Z", message: "Merge branch 'main' into dev" }),
      record({ sha: revertOfSquash, date: "2026-12-07T09:00:00Z", message: `Revert "feat: a (#1)" (#3)\n\nThis reverts commit ${squashed}.\n` }),
      record({
        sha: revertOfMerge,
        date: "2026-12-08T09:00:00Z",
        message: `Revert "Merge pull request #2 from org/feat-b"\n\nThis reverts commit ${merged}, reversing\nchanges made to p1.\n`,
      }),
      record({
        sha: reland,
        date: "2026-12-09T09:00:00Z",
        message: `Revert "Revert "feat: a (#1)"" (#4)\n\nThis reverts commit ${revertOfSquash}.\n`,
      }),
    ].join("");
    const commits = parseGitLog(raw);
    assert.deepEqual(revertTargetsToResolve(commits), [squashed, merged, revertOfSquash]);

    const sb = board(commits, {
      [squashed]: { onBase: true, subject: "feat: a (#1)" },
      [merged]: { onBase: true, subject: "Merge pull request #2 from org/feat-b" },
      [revertOfSquash]: { onBase: true, subject: 'Revert "feat: a (#1)" (#3)' },
    });

    const [w49, w50] = sb.rows;
    assert.deepEqual(
      { merged: w49?.merged, reverts: w49?.reverts, nonPr: w49?.nonPrCommits },
      { merged: 2, reverts: 0, nonPr: 2 },
    );
    // W50: #3 (a revert PR) and #4 (a re-land PR) merged; the merge revert was a direct push.
    assert.deepEqual(
      { merged: w50?.merged, reverts: w50?.reverts, relands: w50?.relands, nonPr: w50?.nonPrCommits, rate: w50?.revertRate },
      { merged: 2, reverts: 2, relands: 1, nonPr: 1, rate: 1 },
    );
    assert.deepEqual(
      { merged: sb.total.merged, reverts: sb.total.reverts, relands: sb.total.relands, rate: sb.total.revertRate },
      { merged: 4, reverts: 2, relands: 1, rate: 0.5 },
    );
    assert.deepEqual(
      sb.reverts.map((r) => [r.kind, r.prNumber, r.revertedPr, r.week]),
      [
        ["revert", 3, 1, "2026-W50"],
        ["revert", null, 2, "2026-W50"],
        ["reland", 4, 3, "2026-W50"],
      ],
    );
    assert.equal(sb.reverts[2]?.revertedCommits[0]?.sha, revertOfSquash);
  });

  it("treats git's `Reapply \"` title as a re-land even when the reverted revert is unknown", () => {
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: 'Reapply "feat: x (#9)"\n\nThis reverts commit abcdef1.\n' }),
    );
    const sb = board(commits, { abcdef1: { onBase: false, subject: null } });
    assert.equal(sb.total.reverts, 0);
    assert.equal(sb.total.relands, 1);
    assert.equal(sb.reverts[0]?.kind, "reland");
  });

  it("counts a direct-push revert with no PR anywhere, and names the reverted commit", () => {
    const target = "1234567890abcdef1234567890abcdef12345678";
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: `revert(dashboard): undo the theme change\n\nThis reverts commit ${target}.\n` }),
    );
    const sb = board(commits, { [target]: { onBase: true, subject: "fix(theme): direct commit" } });
    assert.equal(sb.total.reverts, 1);
    assert.equal(sb.total.merged, 0);
    assert.equal(sb.total.revertRate, null);
    assert.deepEqual(sb.reverts[0]?.revertedCommits, [{ sha: target, onBase: true, prNumber: null }]);
    assert.equal(sb.reverts[0]?.revertedPr, null);
    assert.match(renderScoreboardTable(sb), /undid 1234567890/);
  });

  it("ignores a squashed PR whose body reverts a commit that never landed", () => {
    const branchOnly = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
    const squash = sha();
    const commits = parseGitLog(
      record({
        sha: squash,
        date: "2026-12-08T00:00:00Z",
        message: `feat(ui): map (#2737)\n\n* Revert "fix: outline"\n\nThis reverts commit ${branchOnly}.\n`,
      }),
    );
    const sb = board(commits, { [branchOnly]: { onBase: false, subject: null } });
    assert.equal(sb.total.reverts, 0);
    assert.equal(sb.total.merged, 1);
    assert.deepEqual(sb.notCountedRevertMentions, [
      { sha: squash, committedAt: "2026-12-08T00:00:00Z", subject: "feat(ui): map (#2737)", reason: "not-on-base" },
    ]);
    assert.match(renderScoreboardTable(sb), /reverted commit never landed · feat\(ui\): map/);
  });

  it("counts a landed commit's revert once when a later PR repeats the same squashed revert line", () => {
    const target = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    const first = sha();
    const repeat = sha();
    const body = `\n\n* Revert "fix: footer links (#189)"\n\nThis reverts commit ${target}.\n\n* refactor: option B\n`;
    const commits = parseGitLog(
      record({ sha: first, date: "2026-12-07T00:00:00Z", message: `refactor(forms): Option B (#190)${body}` }) +
        record({ sha: repeat, date: "2026-12-09T00:00:00Z", message: `refactor(forms): Option B (#224)${body}` }),
    );
    const sb = board(commits, { [target]: { onBase: true, subject: "fix: footer links (#189)", firstRevertedBy: first } });
    assert.equal(sb.total.reverts, 1);
    assert.deepEqual(sb.reverts.map((r) => [r.sha, r.revertedPr]), [[first, 189]]);
    assert.deepEqual(sb.notCountedRevertMentions.map((m) => [m.sha, m.reason]), [[repeat, "already-reverted"]]);
    assert.match(renderScoreboardTable(sb), /an earlier commit already reverted it/);
  });

  it("counts a `Revert \"` title even when the reverted SHA is unknown", () => {
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: 'Revert "feat: x (#9)"\n\nThis reverts commit abcdef1.\n' }),
    );
    const sb = board(commits, { abcdef1: { onBase: false, subject: null } });
    assert.equal(sb.total.reverts, 1);
    assert.equal(sb.reverts[0]?.revertedPr, 9);
  });

  it("treats a merge commit as a revert when its PR title or GitHub revert branch says so", () => {
    const commits = parseGitLog(
      record({
        sha: sha(),
        parents: "p1 p2",
        date: "2026-12-08T00:00:00Z",
        message: 'Merge pull request #50 from org/revert-41-feat-y\n\nRevert "feat: y"\n',
      }) +
        record({
          sha: sha(),
          parents: "p1 p2",
          date: "2026-12-09T00:00:00Z",
          message: 'Merge pull request #51 from org/undo-z\n\nRevert "feat: z (#40)"\n',
        }),
    );
    const sb = board(commits);
    assert.equal(sb.total.merged, 2);
    assert.equal(sb.total.reverts, 2);
    assert.deepEqual(
      sb.reverts.map((r) => [r.prNumber, r.revertedPr]),
      [
        [50, 41],
        [51, 40],
      ],
    );
  });

  it("buckets the gh cross-check by mergedAt and de-duplicates PRs across overlapping queries", () => {
    const commits = parseGitLog(record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: "feat: a (#1)" }));
    const sb = buildScoreboard({
      base: "origin/dev",
      baseSha: "f".repeat(40),
      commits,
      targets: new Map(),
      nowMs: NOW,
      weeks: 2,
      gh: {
        prs: [
          { number: 1, mergedAt: "2026-12-08T00:00:00Z" },
          { number: 1, mergedAt: "2026-12-08T00:00:00Z" },
          { number: 2, mergedAt: "2026-12-01T00:00:00Z" },
          { number: 3, mergedAt: "2026-10-01T00:00:00Z" },
        ],
        truncated: false,
      },
    });
    assert.deepEqual(sb.rows.map((r) => r.ghMerged), [1, 1]);
    assert.equal(sb.total.ghMerged, 2);
    assert.match(renderScoreboardTable(sb), /gh merged/);
    assert.deepEqual(ghMergedSearchRanges(NOW, 1), ["merged:2026-12-07T00:00:00Z..2026-12-13T23:59:59Z"]);
    assert.equal(branchNameForGh("origin/dev", ["origin"]), "dev");
    assert.equal(branchNameForGh("refs/remotes/upstream/release/1.2", ["origin", "upstream"]), "release/1.2");
    assert.equal(branchNameForGh("feature/x", ["origin"]), "feature/x");
  });

  it("keeps the JSON shape stable without gh", () => {
    const sb = board([]);
    assert.deepEqual(Object.keys(sb), [
      "schemaVersion", "base", "baseSha", "generatedAt", "window", "rows", "total", "reverts", "notCountedRevertMentions", "historyRoot", "gh",
    ]);
    assert.deepEqual(Object.keys(sb.total), ["merged", "reverts", "revertRate", "relands", "nonPrCommits"]);
    assert.deepEqual(sb.gh, { checked: false });
    assert.equal(sb.historyRoot, null);
  });

  it("flags a branch whose history starts inside the window, so early zeros read as unknown", () => {
    const root = sha();
    const commits = parseGitLog(
      record({ sha: sha(), date: "2026-12-08T00:00:00Z", message: "feat: b (#2)" }) +
        record({ sha: root, parents: "", date: "2026-12-07T01:00:00Z", message: "chore: rewritten root" }),
    );
    const sb = board(commits);
    assert.deepEqual(sb.historyRoot, { sha: root, committedAt: "2026-12-07T01:00:00Z", week: "2026-W50" });
    assert.match(renderScoreboardTable(sb), /history starts at root commit/);
  });
});

describe("scoreboard against a real git repository", () => {
  function git(cwd: string, args: readonly string[], date?: string): string {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      },
    }).trim();
  }

  function commitFile(cwd: string, name: string, text: string, message: string, date: string): string {
    writeFileSync(join(cwd, name), text);
    git(cwd, ["add", name]);
    git(cwd, ["commit", "-q", "-m", message], date);
    return git(cwd, ["rev-parse", "HEAD"]);
  }

  it("counts squash, merge-commit, direct, revert, revert-of-merge, re-land and in-branch reverts from real commits", () => {
    const repo = mkdtempSync(join(tmpdir(), "crucible-scoreboard-"));
    try {
      git(repo, ["init", "-q", "-b", "main"]);
      commitFile(repo, "seed.txt", "seed", "chore: seed", "2026-11-20T00:00:00Z");
      // W49 (2026-11-30 .. 12-06)
      const squash = commitFile(repo, "a.txt", "a", "feat: a (#1)", "2026-11-30T10:00:00Z");
      git(repo, ["checkout", "-q", "-b", "feat-b"]);
      commitFile(repo, "b.txt", "b", "feat: b work", "2026-11-30T10:30:00Z");
      git(repo, ["checkout", "-q", "main"]);
      git(repo, ["merge", "-q", "--no-ff", "feat-b", "-m", "Merge pull request #2 from org/feat-b", "-m", "feat: b"], "2026-11-30T11:00:00Z");
      const mergeSha = git(repo, ["rev-parse", "HEAD"]);
      commitFile(repo, "c.txt", "c", "chore: direct push", "2026-11-30T12:00:00Z");
      // A branch commit reverted inside the branch, then squashed: never on main.
      git(repo, ["checkout", "-q", "-b", "feat-d"]);
      const branchOnly = commitFile(repo, "d.txt", "d1", "fix: d outline", "2026-12-01T00:00:00Z");
      git(repo, ["checkout", "-q", "main"]);
      commitFile(repo, "d.txt", "d2", `feat: d (#5)\n\n* Revert "fix: d outline"\n\nThis reverts commit ${branchOnly}.`, "2026-12-01T01:00:00Z");
      // W50 (2026-12-07 .. 12-13)
      git(repo, ["revert", "--no-edit", squash], "2026-12-07T09:00:00Z");
      git(repo, ["commit", "-q", "--amend", "-m", `Revert "feat: a (#1)" (#3)\n\nThis reverts commit ${squash}.`], "2026-12-07T09:00:00Z");
      const revertSha = git(repo, ["rev-parse", "HEAD"]);
      // A later PR whose squashed body repeats the same revert line: already reverted, not counted again.
      commitFile(repo, "e.txt", "e", `feat: e (#6)\n\n* Revert "feat: a (#1)"\n\nThis reverts commit ${squash}.`, "2026-12-07T10:00:00Z");
      git(repo, ["revert", "--no-edit", "-m", "1", mergeSha], "2026-12-08T09:00:00Z");
      git(repo, ["revert", "--no-edit", revertSha], "2026-12-09T09:00:00Z");
      // Git >= 2.43 titles this `Reapply "feat: a (#1)" (#3)`; land it as PR #4 the way a squash merge would.
      const relandMessage = git(repo, ["log", "-1", "--format=%B"]);
      git(repo, ["commit", "-q", "--amend", "-m", relandMessage.replace(/^(.*)$/m, "$1 (#4)")], "2026-12-09T09:00:00Z");

      const sb = collectScoreboard({ cwd: repo, base: "main", weeks: 2, nowMs: NOW, gh: false });
      assert.equal(sb.baseSha, git(repo, ["rev-parse", "HEAD"]));
      assert.deepEqual(
        sb.rows.map((r) => [r.week, r.merged, r.reverts, r.revertRate, r.relands, r.nonPrCommits]),
        [
          ["2026-W49", 3, 0, 0, 0, 1],
          ["2026-W50", 3, 2, 0.6667, 1, 1],
        ],
      );
      assert.deepEqual(
        sb.reverts.map((r) => [r.kind, r.prNumber, r.revertedPr]),
        [
          ["revert", 3, 1],
          ["revert", null, 2],
          ["reland", 4, 3],
        ],
      );
      assert.equal(sb.reverts[1]?.revertedCommits[0]?.sha, mergeSha);
      assert.deepEqual(
        sb.notCountedRevertMentions.map((m) => [m.subject, m.reason]),
        [
          ["feat: d (#5)", "not-on-base"],
          ["feat: e (#6)", "already-reverted"],
        ],
      );
      // The seed commit (2026-11-20) is outside the 2-week window.
      assert.equal(sb.total.merged + sb.total.nonPrCommits, 8);
      assert.equal(sb.historyRoot, null);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs end to end through the CLI with --json and a missing base fails clearly", () => {
    const repo = mkdtempSync(join(tmpdir(), "crucible-scoreboard-cli-"));
    try {
      git(repo, ["init", "-q", "-b", "main"]);
      const recent = new Date(Date.now() - 3_600_000).toISOString();
      commitFile(repo, "a.txt", "a", "feat: a (#1)", recent);
      const a = git(repo, ["rev-parse", "HEAD"]);
      git(repo, ["revert", "--no-edit", a], recent);
      const cli = resolve("src/cli.ts");
      const out = execFileSync(process.execPath, ["--import", "tsx", cli, "scoreboard", "--cwd", repo, "--base", "main", "--weeks", "3", "--json"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out) as { schemaVersion: number; rows: unknown[]; total: { merged: number; reverts: number; revertRate: number } };
      assert.equal(parsed.schemaVersion, 1);
      assert.equal(parsed.rows.length, 3);
      assert.deepEqual([parsed.total.merged, parsed.total.reverts, parsed.total.revertRate], [1, 1, 1]);

      const text = execFileSync(process.execPath, ["--import", "tsx", cli, "scoreboard", "--cwd", repo, "--base", "main"], { encoding: "utf8" });
      assert.match(text, /Total\s+1\s+1\s+100\.0%/);

      assert.throws(
        () =>
          execFileSync(process.execPath, ["--import", "tsx", cli, "scoreboard", "--cwd", repo, "--base", "origin/nope"], {
            encoding: "utf8",
            stdio: "pipe",
          }),
        /Base "origin\/nope" is not a commit/,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
