# `riskCommand`: high-risk paths derived by the repo

**Outcome:** a repo can derive its high-risk paths from its own deterministic registries, through a command it owns, under a fail-closed contract.

Crucible decides how risky a diff is by matching the changed files against high-risk globs. High-risk diffs get a security pass and an engineer's review. Until now, those globs were Crucible's 21 defaults plus a hand-written list in `.crucible.json`. Hand-written folder lists don't scale: for smsMarketing, a folder list would have marked 72% of backend files as high risk. The owner called that "too opinionated" (Crishon, 2026-12-09: "Keep 22%, derive it later").

So Crucible defines only the contract. Each repo supplies the logic, usually a small script that reads the registries the repo already keeps (routes, jobs, webhooks, permissions) and lists the files that matter.

## Configuration

```json
{
  "riskCommand": "node scripts/crucible-risk.mjs",
  "riskCommandTimeoutMs": 60000
}
```

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `riskCommand` | non-empty string | not set | Run through the shell. If it is missing, nothing runs. If it is set to anything other than a non-empty string, `.crucible.json` is invalid: `detect` throws for the working tree, and a committed side fails closed. A typo never quietly switches derived risk off. |
| `riskCommandTimeoutMs` | number of ms | `60000` | Validated like `verifyTimeoutMs`: floored, and must be at least 1. Values above `600000` (10 min) are clamped. An invalid value falls back to the default with a warning. |

## Output contract (version 1)

The command prints exactly one JSON document on **stdout**:

```json
{
  "version": 1,
  "paths": [
    { "path": "src/sms/send.ts", "reason": "sends SMS (registry: channels)" },
    { "path": "src/webhooks/**", "reason": "inbound webhook handlers" }
  ]
}
```

- `version` must be the number `1`.
- `paths` is an array, and it may be empty. Each entry has exactly two keys:
  - `path`: a repo-relative file or glob, matched like the other high-risk globs (`*`, `**`, `?`, case-insensitive). It may not be absolute or contain a `..` segment.
  - `reason`: one line, up to 200 characters. Reports show it next to the file.
- Unknown keys at either level are errors. A new field needs a new `version`.
- **Stderr is ignored.** It is saved to the log, so the command can print progress there.
- Exit code `0` is required.

The output is parsed once, at the boundary (`parseRiskCommandOutput` in `src/core/risk-command.ts`). Everything after that works on typed `HighRiskRule`s.

**The command runs in a clean checkout.** Both sides run in a temporary detached worktree that has only committed files. There is no `node_modules`, and no untracked or ignored files. Use a script with no dependencies (`node scripts/crucible-risk.mjs`). `pnpm -s <script>` works for such a script. But if the package has dependencies and none are installed, pnpm may install them first and print that progress on stdout. That stdout is then not valid JSON, so the run fails closed. To keep it predictable, call `node` directly.

## Merge order

For each diff, the high-risk rules are:

1. Crucible's 21 defaults, unless `replaceHighRiskPaths: true`.
2. Static `highRiskPaths` and `extendHighRiskPaths` from `.crucible.json` (working tree).
3. The paths derived by `riskCommand` on the **base** tree.
4. The paths derived by `riskCommand` on the **HEAD** tree.

A file is high risk if any rule matches it. `replaceHighRiskPaths` works as before: it drops (1), and with an empty static list it is still a config error. It never drops (3) or (4).

Every match carries its reasons, for example:

```
src/sms/send.ts — listed in registry.json (riskCommand, base); listed in registry.json (riskCommand, HEAD)
infra/main.tf   — .crucible.json highRiskPaths "infra/**"
src/auth/a.ts   — Crucible default high-risk pattern "**/auth/**"
```

`RiskAssessment.highRiskMatches` holds `{ file, reasons }`. `matchedHighRiskFiles` stays as the plain file list for existing `--json` consumers. `crucible verify` prints the reasons, the handoff brief's Technical detail lists them, and the workflow's security-check brief includes them. Review packets carry the full `risk` object.

## Fail closed

If a configured side cannot produce a valid result, **every changed file is high risk**. The assessment's `reason` is one line naming the side and the cause, and it points to the log:

```
riskCommand failed on base: "node scripts/crucible-risk.mjs" on tree 3f2a9c1d0b7e exited with code 2 (log: .crucible/logs/risk/base-3f2a9c1d0b7e.log). Whole diff treated as high risk.
```

Crucible never falls back to the defaults on its own.

| Failure | Reason text |
| --- | --- |
| Non-zero exit (including `127`, command not found) | `exited with code N` |
| Timeout | `timed out after Nms` |
| Killed by a signal | `was killed by SIGNAL` |
| More than 20 MB on stdout | `printed more than N bytes on stdout` |
| Shell could not start | `could not start (…)` |
| Empty stdout or invalid JSON | `printed nothing on stdout` / `printed invalid JSON on stdout (…)` |
| Missing or unknown `version` | `output has no "version"` / `unsupported output version X (expected 1)` |
| `paths` missing or not an array, unknown key | `output "paths" must be an array` / `output has unknown key "k"` |
| Entry with no `path` or `reason`, a bad path, or a bad reason | `paths[i] has no "reason"` (etc.) |
| That side's committed `.crucible.json` is invalid JSON or has a bad `riskCommand` | `.crucible.json at <sha> is not valid JSON` (etc.) |
| The base ref or a tree cannot be resolved, or the checkout fails | `could not resolve …` / `could not check out …` |

Writing a log can also fail. That does not change the classification.

## Base ∪ HEAD (why both trees run)

A PR can edit the registries the command reads, or the command itself, and so declassify its own files. To stop that, Crucible runs the command on **both** trees and takes the union:

- **base** is the tip of the ref the diff is taken against (`--base`, or the brief's `base`, resolved with `<base>^{commit}`). Crucible uses the tip, not the merge-base, because the tip holds the newest policy that was reviewed and merged. The base is resolved and derived **once per run**, before any PR code runs; see [The base is pinned](#the-base-is-pinned).
- **HEAD** is the committed `HEAD`.
- **Each side uses the `riskCommand` from its own committed `.crucible.json`.** A PR that changes the command string, or deletes it, changes only the HEAD side. The base side still runs the base's command on the base's registries.
- **The command runs in a temporary detached worktree** (`git worktree add --detach` under the OS temp dir). Repository hooks are switched off for the checkout (`core.hooksPath` points to a missing directory). The worktree is removed in a `finally` (`git worktree remove --force`, then `rm -rf`, then `git worktree prune` if the remove failed).
- If HEAD has the same tree and the same command as the pinned base, the command does not run again.

**What it costs.** For a repo that opts in, a run (`crucible verify`, the `change` workflow, the standalone runner) pays one base checkout and command run at the start, and then one HEAD checkout and command run per classification. Nothing is stored on disk; see [No cache](#no-cache). Measured on 2026-12-09 with a dependency-free command, before the base was pinned: about 0.1 s per classification on a small fixture repo, and about 3 s on a 14,000-file clone of smsMarketing, where the checkouts dominate. Pinning the base takes the base half of that out of every round after the first. A repo that doesn't opt in on either side pays a few short git reads (`rev-parse` and `ls-tree`, no checkout) and never spawns a command. Those reads are needed: without them, a PR could remove `riskCommand` from HEAD and turn derivation off. An empty diff runs no HEAD command.

**What it does not cover.**

- A registry or command that is **new on HEAD** only works through the HEAD run. HEAD can widen it, but nothing in base can check it. A PR that adds `riskCommand` for the first time is protected only by whatever static rules exist.
- The HEAD script is code from the PR, and it runs on the machine that runs Crucible. That is the same trust Crucible already gives `verify` commands. Crucible does not sandbox it. That code, and anything else the PR runs before classification (verify commands, tests), can write anywhere the user can, the git directory included: it can move a branch such as the base ref, write git config (a smudge or clean filter, `core.fsmonitor`, an `include`), or plant hooks. Within one Crucible run that can't reach the base side, because the base is pinned before the first build (see [The base is pinned](#the-base-is-pinned)), and Crucible keeps no result on disk that such code could forge (see [No cache](#no-cache)). But Crucible can't undo tampering with the repository itself, and a *later* run starts from whatever state the repository is in. **Classify an untrusted PR in a checkout where none of its code has run yet.**
- The static `highRiskPaths` lists still come from the working tree's `.crucible.json`, so a PR can shrink them. This is unchanged by this feature. Open PR #44 makes `.crucible.json` itself high risk by default, which covers it.
- Uncommitted changes are not seen. Classification, like the diff, covers committed trees only.
- A command that is not deterministic (it reads the network, the clock or ignored files) can classify the same tree differently from one run to the next. The contract requires output that depends only on the tree.
- `.crucible.json` is read from the directory Crucible runs in (normally the repo root). Output paths are relative to the repo root, the same as `git diff --name-only`.

## The base is pinned

PR code runs during a Crucible run: the builder's commits, the verify commands, tests, and the HEAD `riskCommand` itself. The #48 review (finding B1) showed that code from round 1 could change what round 2 saw as the base. It could move the local `main` ref to HEAD (round 2 then diffed against the PR itself: **low**, "No files changed"), or write a smudge filter into `.git/config` that emptied the base registry on checkout (**standard**).

So a run fixes its base once, at the start (`RepoAdapter.pinBase`), before any build:

1. The base ref is resolved to a commit SHA.
2. The base side's `riskCommand` result is derived from that commit.
3. Both are held in memory as a `PinnedBase`. Every round of the run takes its diff against that SHA (`<sha>...HEAD`) and reuses that base result. The review and security-check briefs name the same range, and the patch they hand over is computed from it. Nothing reads the base from a ref, or derives it from the repository, again.

A pin fixes a SHA, but `refs/replace/*` and `info/grafts` can change what that SHA *means* (its tree, its parents) without moving any ref. PR code can write both, for example through a `post-commit` hook it plants for the builder's next commit. So:

- Every git call Crucible makes runs with `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE=/dev/null` (`HISTORY_OVERRIDES_OFF_ENV` in `src/core/git.ts`), and every `git diff` it runs adds `--no-ext-diff --no-textconv` (`HARDENED_DIFF_ARGS`), so replace refs, grafts, an external diff program and textconv filters can't change Crucible's own diff. `.git/shallow` can't be turned off the same way (a really shallow clone needs it), so it is compared instead, see below.
- When the base is pinned, Crucible also records a hash of `.git/shallow` (or that it's absent), of the git config git reads (`git config --list --show-origin`, includes followed) and of `info/attributes` (`snapshotRepoState`). After each round of PR code (the build, then its verify commands), `checkPinnedBase` checks the repository. The run **escalates** to a person, with the reason, and doesn't classify if any of these is true:
  - the pinned commit no longer exists (history rewritten and pruned);
  - any `refs/replace/*` ref or `info/grafts` exists;
  - the shallow file, the git config or `info/attributes` differs from the pin.

  A new `.git/shallow` entry can cut the base off HEAD's history, so even Crucible's own diff would miss files. A new `diff.external` or attribute can blank what an agent's `git diff` prints. A builder that changes git config during a run (for example `git config user.email`) also escalates; that's the price of failing closed.
- Crucible doesn't make commits itself; the builder agent does. Crucible can't stop a hook from firing on the builder's commit. It makes sure what the hook writes can't change Crucible's diff, and that the run stops when it finds such writes. These checks run at fixed points, so they can't see a rewrite that PR code (a hook's background child, say) starts *after* the last check and undoes before anyone looks. So agents don't look at the repository's history at all. At review time Crucible computes the patch itself (`prepareReviewPatch`: the pinned range, the same hardened git as its own diff) and writes it read-only to a new directory outside the repository. The security-check and reviewer briefs give the path, its sha256 and the file list, and tell the agent to check the hash and **not** to run `git diff`, `git log` or `git show` in the repository. The approved result pins the head SHA and the patch's sha256 (`reviewedPatchSha256`).
  - What this still doesn't cover: an agent that ignores the instruction, and PR code that rewrites the patch file itself (same user, so it can). The sha256 in the brief lets the agent notice that.

In the `change` workflow, the pin happens inside the `preflight` step, so a resumed run replays the recorded pin instead of pinning again. If the base can't be resolved, the run escalates at preflight. If the base side can't be derived, it's a `failed` side, and every diff of the run is high risk.

## No cache

Results are never stored on disk. The HEAD side runs fresh on every classification. The base side is derived once per run and held in memory only (see [The base is pinned](#the-base-is-pinned)).

An earlier version cached successful results in `<git-common-dir>/crucible/risk-cache/`, keyed by (tree, command). Its docs claimed "nothing in a commit can write into the git directory". That is true of a commit's files, but Crucible *runs* PR code: the HEAD `riskCommand`, verify commands and tests. The #46 review showed that code can write a forged "empty" entry for the base tree, so that the next classification of the same PR, or of any later PR on the same base, reads the forgery and skips the base-side check. The key also left out the directory the command runs in, so two monorepo packages with the same command shared results.

Anything Crucible reads back from disk can be forged the same way, so there is no safe place for the cache to live. Signing entries with a secret kept outside the repo would only help if PR code could not read that secret, and it runs as the same user. The cost of running fresh is measured under "What it costs" above.

## Logs

Each run writes `.crucible/logs/risk/<side>-<tree12>.log` in the working directory. The log holds the command, the commit and tree, the result and duration, and the full stdout and stderr. Logs are for people; Crucible never reads them back.

## Code map

| Piece | File | Kind |
| --- | --- | --- |
| Contract types, output and config parsing, run interpretation, base ∪ HEAD merge, fail-closed classification | `src/core/risk-command.ts` | pure |
| `HighRiskRule`, `HighRiskMatch`, `classifyRiskByRules`, reasons in `ratchetRisk` | `src/core/slice.ts` | pure |
| `resolveHighRiskRules` (defaults + static lists, with reasons), `RiskContext`, `PinnedBase` | `src/core/adapter.ts` | pure |
| Pin the base (`pinRiskBase`), read each side's config, worktree checkout, spawn, log | `src/adapters/risk-command.ts` | I/O |
| `pinBase(cwd, ref)`, `classifyRisk(changedFiles, detected, { cwd, base: pinned })` | `src/adapters/generic.ts` | wiring |
