import { execFileSync } from "node:child_process";

export interface BaseLivenessResult {
  readonly ok: boolean;
  readonly base: string;
  readonly reason: string;
}

function runGit(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string } {
  try {
    const stdout = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

export function findGitRoot(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok && res.stdout ? res.stdout : null;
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
  if (!res.ok || !res.stdout) return [];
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
