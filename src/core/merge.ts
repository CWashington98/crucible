export interface CheckRunSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface MergeGateInput {
  readonly prNumber: number;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly headSha: string;
  readonly checks: readonly CheckRunSummary[];
  readonly hasApprovedReview: boolean;
  readonly hasShaReviewMarker: boolean;
  readonly allowNoChecks?: boolean;
}

export interface MergeGateVerdict {
  readonly ok: boolean;
  readonly prNumber: number;
  readonly headSha: string;
  readonly totalChecks: number;
  readonly passedChecks: number;
  readonly reviewEvidence: "github-approval" | "sha-marker" | "none";
  readonly reasons: readonly string[];
}

const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * Checks whether PR body or comments include a review/verification marker tied
 * to the exact head SHA (at least the 12-character prefix).
 */
export function hasShaMarkerInTexts(headSha: string, texts: readonly string[]): boolean {
  const shortSha = headSha.trim().slice(0, 12).toLowerCase();
  if (shortSha.length < 7) return false;
  const markerRe = /\b(verified|crucible|qa-stamp|reviewedsha|for commit)\b/i;
  return texts.some((t) => t.toLowerCase().includes(shortSha) && markerRe.test(t));
}

/**
 * Deterministic, exact-HEAD-SHA merge gate for GitHub Free & private repos
 * where native branch protection is unavailable. Fails closed on every gap.
 */
export function evaluateMergeGate(input: MergeGateInput): MergeGateVerdict {
  const reasons: string[] = [];
  const headSha = input.headSha.trim();

  if (!headSha) {
    reasons.push("PR head SHA is empty.");
  }
  if (input.state.toUpperCase() !== "OPEN") {
    reasons.push(`PR #${input.prNumber} is not OPEN (state=${input.state}).`);
  }
  if (input.isDraft) {
    reasons.push(`PR #${input.prNumber} is still a DRAFT. Mark it ready for review first.`);
  }
  if (input.mergeable.toUpperCase() === "CONFLICTING") {
    reasons.push(`PR #${input.prNumber} has merge conflicts.`);
  }

  let passedChecks = 0;
  const pendingChecks: string[] = [];
  const failingChecks: string[] = [];

  for (const check of input.checks) {
    const status = check.status.toUpperCase();
    const conclusion = (check.conclusion ?? "").toUpperCase();
    if (status && status !== "COMPLETED") {
      pendingChecks.push(check.name);
    } else if (PASSING_CONCLUSIONS.has(conclusion)) {
      passedChecks++;
    } else {
      failingChecks.push(`${check.name} (${conclusion || status || "UNKNOWN"})`);
    }
  }

  if (input.checks.length === 0 && !input.allowNoChecks) {
    reasons.push("No completed CI checks found on exact head SHA (pass --allow-no-checks to override).");
  }
  if (pendingChecks.length > 0) {
    reasons.push(`CI checks still running on head SHA: ${pendingChecks.join(", ")}.`);
  }
  if (failingChecks.length > 0) {
    reasons.push(`CI checks failed on head SHA: ${failingChecks.join(", ")}.`);
  }

  const reviewEvidence: MergeGateVerdict["reviewEvidence"] = input.hasApprovedReview
    ? "github-approval"
    : input.hasShaReviewMarker
      ? "sha-marker"
      : "none";

  if (reviewEvidence === "none") {
    reasons.push(
      `No review or SHA-pinned proof marker found for head ${headSha.slice(0, 12) || "<missing>"}.`,
    );
  }

  return {
    ok: reasons.length === 0,
    prNumber: input.prNumber,
    headSha,
    totalChecks: input.checks.length,
    passedChecks,
    reviewEvidence,
    reasons,
  };
}
