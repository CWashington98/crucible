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
| More than 20 MB on stdout or stderr (stopped by `ulimit -f` as it writes; reported even if a timeout follows) | `printed more than N bytes on stdout` |
| Shell could not start | `could not start (…)` |
| Empty stdout or invalid JSON | `printed nothing on stdout` / `printed invalid JSON on stdout (…)` |
| Missing or unknown `version` | `output has no "version"` / `unsupported output version X (expected 1)` |
| `paths` missing or not an array, unknown key | `output "paths" must be an array` / `output has unknown key "k"` |
| Entry with no `path` or `reason`, a bad path, or a bad reason | `paths[i] has no "reason"` (etc.) |
| That side's committed `.crucible.json` is invalid JSON or has a bad `riskCommand` | `.crucible.json at <sha> is not valid JSON` (etc.) |
| The base ref or a tree cannot be resolved, or the checkout fails | `could not resolve …` / `could not check out …` |

Writing a log or a cache entry can also fail. Neither changes the classification.

## Base ∪ HEAD (why both trees run)

A PR can edit the registries the command reads, or the command itself, and so declassify its own files. To stop that, Crucible runs the command on **both** trees and takes the union:

- **base** is the tip of the ref the diff is taken against (`--base`, or the brief's `base`, resolved with `<base>^{commit}`). Crucible uses the tip, not the merge-base, because the tip holds the newest policy that was reviewed and merged.
- **HEAD** is the committed `HEAD`.
- **Each side uses the `riskCommand` from its own committed `.crucible.json`.** A PR that changes the command string, or deletes it, changes only the HEAD side. The base side still runs the base's command on the base's registries.
- **The command runs in a temporary detached worktree** (`git worktree add --detach` under the OS temp dir). Repository hooks are switched off for the checkout (`core.hooksPath` points to a missing directory). The worktree is removed in a `finally` (`git worktree remove --force`, then `rm -rf`, then `git worktree prune` if the remove failed).
- **Nothing the command starts outlives the run** (POSIX). The shell leads its own process group, and when it returns, on a timeout or a normal exit, whatever is left of the group gets SIGTERM, then SIGKILL after 2 s (the helper `verify` uses). On a timeout the shell itself gets SIGKILL, so trapping SIGTERM cannot stall the run. stdout and stderr go to temporary files, not pipes, so a background child that keeps stdout open cannot hold the run past its timeout. The shell first sets `ulimit -f` just above 20 MB, so a command that floods its output (`yes`) is stopped as it writes and reported as too much output, not as a timeout. The limit applies to every file the command and its children write. A command it stops in another file fails with `exited with code 153 (SIGXFSZ: …)` or `was killed by SIGXFSZ: …`, naming the size limit. The block size `ulimit -f` counts in is probed once per process: 512 bytes under dash, 1024 under the bash 3.2 that macOS ships as `/bin/sh`. A process that leaves the group on purpose (`setsid`, a double fork into a new session) is not caught; that needs a sandbox, which Crucible does not provide. On Windows only the shell is killed.
- If both sides have the same tree and the same command, the command runs once.

**What it costs.** For a repo that opts in, a cache miss costs one worktree checkout plus one command run per side. A typical verify round on a feature branch costs one: the base tree is usually cached already, and only the new HEAD tree runs. A repo that doesn't opt in on either side pays six short git reads per classification (`rev-parse` and `ls-tree`, no checkout) and never spawns a command. Those reads are needed: without them, a PR could remove `riskCommand` from HEAD and turn derivation off. An empty diff runs nothing.

**What it does not cover.**

- A registry or command that is **new on HEAD** only works through the HEAD run. HEAD can widen it, but nothing in base can check it. A PR that adds `riskCommand` for the first time is protected only by whatever static rules exist.
- The HEAD script is code from the PR, and it runs on the machine that runs Crucible. That is the same trust Crucible already gives `verify` commands. Crucible does not sandbox it.
- The static `highRiskPaths` lists still come from the working tree's `.crucible.json`, so a PR can shrink them. This is unchanged by this feature. Open PR #44 makes `.crucible.json` itself high risk by default, which covers it.
- Uncommitted changes are not seen. Classification, like the diff, covers committed trees only.
- A command that is not deterministic (it reads the network, the clock or ignored files) breaks the cache's assumption. The contract requires output that depends only on the tree.
- `.crucible.json` is read from the directory Crucible runs in (normally the repo root). Output paths are relative to the repo root, the same as `git diff --name-only`.

## Cache

- **Key:** `sha256("crucible-risk-v1\0" + treeHash + "\0" + command)`. The tree hash (`git rev-parse <commit>^{tree}`) pins every committed byte the command can read. The command string pins what runs. The timeout is not part of the key, because a successful result does not depend on it.
- **Location:** `<git-common-dir>/crucible/risk-cache/<key>.json`, which is shared by all worktrees of the repo. It is deliberately **not** under `.crucible/` in the working tree. A PR could commit a file there with a forged "empty" result for the base tree's key. Nothing in a commit can write into the git directory.
- **Only successes are cached.** A failure is never written, so the next classification runs the command again.
- **Reads go through the same parser as live output.** A cache entry that is corrupt, or that names a different tree or command, is a miss and the command runs again. It is never trusted, and never treated as a failure.

## Logs

Each run writes `.crucible/logs/risk/<side>-<tree12>.log` in the working directory. The log holds the command, the commit and tree, the result and duration, and the full stdout and stderr. Cache hits write no log.

## Code map

| Piece | File | Kind |
| --- | --- | --- |
| Contract types, output and config parsing, run interpretation, cache key and entry, base ∪ HEAD merge, fail-closed classification | `src/core/risk-command.ts` | pure |
| `HighRiskRule`, `HighRiskMatch`, `classifyRiskByRules`, reasons in `ratchetRisk` | `src/core/slice.ts` | pure |
| `resolveHighRiskRules` (defaults + static lists, with reasons), `RiskContext` | `src/core/adapter.ts` | pure |
| Read each side's config, worktree checkout, spawn, log, cache | `src/adapters/risk-command.ts` | I/O |
| `classifyRisk(changedFiles, detected, { cwd, base })` | `src/adapters/generic.ts` | wiring |
