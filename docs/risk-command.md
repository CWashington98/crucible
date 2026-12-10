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

**The command runs in a clean checkout.** Both sides run in a throwaway repository under the OS temp dir that has only committed files, with HEAD detached at that side's commit (see below). There is no `node_modules`, and no untracked or ignored files. Use a script with no dependencies (`node scripts/crucible-risk.mjs`). `pnpm -s <script>` works for such a script. But if the package has dependencies and none are installed, pnpm may install them first and print that progress on stdout. That stdout is then not valid JSON, so the run fails closed. To keep it predictable, call `node` directly.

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
| The base ref or a tree cannot be resolved, the temporary directory cannot be created, or the checkout fails | `could not resolve …` / `could not create a temporary directory (…)` / `could not check out …` |

Writing a log or a cache entry can also fail. Neither changes the classification.

## Base ∪ HEAD (why both trees run)

A PR can edit the registries the command reads, or the command itself, and so declassify its own files. To stop that, Crucible runs the command on **both** trees and takes the union:

- **base** is the tip of the ref the diff is taken against (`--base`, or the brief's `base`, resolved with `<base>^{commit}`). Crucible uses the tip, not the merge-base, because the tip holds the newest policy that was reviewed and merged.
- **HEAD** is the committed `HEAD`.
- **Each side uses the `riskCommand` from its own committed `.crucible.json`.** A PR that changes the command string, or deletes it, changes only the HEAD side. The base side still runs the base's command on the base's registries.
- **The command runs in a throwaway repository, not a worktree of yours.** Crucible runs `git init --template=` in a new directory under the OS temp dir, borrows your repo's object store read-only (`objects/info/alternates`), then runs `read-tree <sha>`, `checkout-index --all`, and detaches HEAD at `<sha>`. The directory is deleted in a `finally`. Your repository is only read: no worktree is registered in it, so a killed run leaves nothing behind there.
- **Nothing from git config runs during the checkout or the command.** A linked worktree would read your repo's `.git/config`. That config can define a smudge or clean filter or `core.fsmonitor`, or `include` a file the PR commits (`include.path=../.gitconfig` is a common way to share config). Before this, a committed `.gitconfig` could define a filter that emptied the base registry on checkout. The throwaway repo has only the config `git init` writes. System and global config are off (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`). So are replace refs and grafts (`GIT_NO_REPLACE_OBJECTS=1`, `GIT_GRAFT_FILE=/dev/null`) on every git call of the risk run: `refs/replace/*` and `info/grafts` in your repository change what a SHA means without moving a ref, and a replace ref on the base `.crucible.json` blob would otherwise switch the base side off. Its `info/attributes` is `* -text -eol -filter -ident -working-tree-encoding`, so every file is written as the committed bytes, whatever the tree's own `.gitattributes` says. `core.fsmonitor=false` and `core.hooksPath=/dev/null` are forced on every git call, and passed to the command through `GIT_CONFIG_COUNT`.
- **The caller's `GIT_*` environment variables are removed** for every git call of the risk run and for the command itself, and then `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null` are set. Hooks and some setups export `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and others. Inherited, they would point the checkout and the command's own git calls at the caller's checkout instead of the side's tree. A caller that already sets `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1` (common in CI) gets the same isolation back, rather than losing it to the scrub.
- **What the command sees differs from a worktree in two ways.** It sees no branches or tags, only the detached HEAD and its history. And it sees raw committed bytes: Git LFS files are pointer files, and `eol` (including `text eol=crlf`), `ident` (`$Id$` stays unexpanded) and `working-tree-encoding` conversions are not applied, even when the side's own `.gitattributes` asks for them.
- If both sides have the same tree and the same command, the command runs once.

**What it costs.** For a repo that opts in, a cache miss costs one checkout plus one command run per side. A typical verify round on a feature branch costs one: the base tree is usually cached already, and only the new HEAD tree runs. A repo that doesn't opt in on either side pays six short git reads per classification (`rev-parse` and `ls-tree`, no checkout) and never spawns a command. Those reads are needed: without them, a PR could remove `riskCommand` from HEAD and turn derivation off. An empty diff runs nothing.

**What it does not cover.**

- **A new risky file that no registry lists is caught only by the static lists.** Derived risk is a list of paths the repo already knows about. A PR that adds `src/payments/refund.ts` and doesn't add it to a registry gets no derived rule for it, on either side, so only the defaults, `highRiskPaths` and `extendHighRiskPaths` can make it high. Keep a folder glob (`src/payments/**`) in the static lists for areas where new files appear.
- A registry or command that is **new on HEAD** only works through the HEAD run. HEAD can widen it, but nothing in base can check it. A PR that adds `riskCommand` for the first time is protected only by whatever static rules exist.
- The HEAD script is code from the PR, and it runs on the machine that runs Crucible. That is the same trust Crucible already gives `verify` commands. Crucible does not sandbox it.
- **Partial clones.** In a blobless or treeless clone, a blob that hasn't been fetched yet can't be written by `checkout-index` in the throwaway repo, which has no remote. That side fails closed (whole diff high). Fetch the base first (for example, `git fetch` with no filter, or a full checkout of the base once) if this happens.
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

Each run writes `.crucible/logs/risk/<side>-<tree12>.log` in the working directory. The log holds the command, the commit and tree, the result and duration, and stdout and stderr. Each stream is cut at 256 KiB (`MAX_LOG_STREAM_BYTES`), on a character boundary, so the log never holds more than the cap or a half character. Its header gives the number of bytes Crucible **captured** and says it was truncated, and a closing line gives how many captured bytes were not logged. Captured bytes are counted after decoding as UTF-8, so a byte that isn't UTF-8 counts as the 3 bytes of U+FFFD, and past the 20 MB limit only the captured part is counted, not everything the command printed. The cut applies only to the log; classification reads all of stdout, up to the 20 MB limit. Cache hits write no log.

## Code map

| Piece | File | Kind |
| --- | --- | --- |
| Contract types, output and config parsing, run interpretation, cache key and entry, base ∪ HEAD merge, fail-closed classification | `src/core/risk-command.ts` | pure |
| `HighRiskRule`, `HighRiskMatch`, `classifyRiskByRules`, reasons in `ratchetRisk` | `src/core/slice.ts` | pure |
| `resolveHighRiskRules` (defaults + static lists, with reasons), `RiskContext` | `src/core/adapter.ts` | pure |
| Read each side's config, isolated checkout, spawn, log, cache | `src/adapters/risk-command.ts` | I/O |
| `classifyRisk(changedFiles, detected, { cwd, base })` | `src/adapters/generic.ts` | wiring |
