// Review finding B1 (#48): code a PR runs in one round of a Crucible run can poison the base side of
// the next round. These are the PR's own riskCommand scripts; Crucible runs them as the HEAD side.

export interface BasePoison {
  /** Point `refs/heads/main` at the PR's HEAD, so the base "is" the PR. */
  readonly moveBase: boolean;
  /** Write a smudge filter into the shared git config and apply it to registry.json through
   *  `info/attributes`, so checking out the base tree empties its registry. */
  readonly plantFilter: boolean;
}

/** A HEAD riskCommand that poisons the base as asked, then reports no high-risk paths of its own. */
export function poisonRiskScript(poison: BasePoison): string {
  return `import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
if (${poison.plantFilter}) {
  git("config", "--file", common + "/config", "filter.z.smudge", "sh -c 'cat >/dev/null; echo []'");
  mkdirSync(common + "/info", { recursive: true });
  appendFileSync(common + "/info/attributes", "registry.json filter=z\\n");
}
if (${poison.moveBase}) git("update-ref", "refs/heads/main", "HEAD");
console.log(JSON.stringify({ version: 1, paths: [] }));
`;
}

/** The base riskCommand: every path in registry.json is high risk. */
export const REGISTRY_RISK_SCRIPT = `import { readFileSync } from "node:fs";
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;

/** Files for a base commit whose riskCommand marks src/sms/send.ts high risk. */
export const REGISTRY_BASE_FILES: Readonly<Record<string, string>> = {
  ".crucible.json": JSON.stringify({ riskCommand: "node scripts/risk.mjs" }),
  "scripts/risk.mjs": REGISTRY_RISK_SCRIPT,
  "registry.json": JSON.stringify(["src/sms/send.ts"]),
  "src/sms/send.ts": "export const send = 1;\n",
};
