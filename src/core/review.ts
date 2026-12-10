import type { ProofBundle } from "./proof.js";
import { ratchetRisk, type RiskAssessment, type SliceBrief } from "./slice.js";

export type FindingClass =
  | "correctness_bug"
  | "caller_or_contract_break"
  | "workaround_or_implicit_state"
  | "proof_gap";

export const ALLOWED_FINDING_CLASSES: readonly FindingClass[] = [
  "correctness_bug",
  "caller_or_contract_break",
  "workaround_or_implicit_state",
  "proof_gap",
];

export const CATCHABLE_BY_VALUES = [
  "type",
  "lint",
  "test",
  "runtime",
  "structure",
  "none",
] as const;

export type CatchableBy = (typeof CATCHABLE_BY_VALUES)[number];

export interface ReviewFinding {
  readonly id: string;
  readonly class: FindingClass;
  readonly file: string;
  readonly line: number;
  readonly summary: string;
  readonly trigger: string;
  /** Lowest deterministic layer that could have caught this finding before review (optional). */
  readonly catchableBy?: CatchableBy;
}

export interface ReviewSubmission {
  readonly reviewedSha: string;
  readonly verdict: "approve" | "request_changes";
  readonly falsificationChecks: readonly string[];
  readonly findings: readonly ReviewFinding[];
  /** Non-blocking observations. Never gate approval; `findings` stays empty when approving. */
  readonly nits?: readonly string[];
}

export interface LedgerEntry {
  readonly round: number;
  readonly finding: ReviewFinding;
  readonly status: "open" | "resolved";
}

export interface ModelSpec {
  readonly provider: string;
  readonly model: string;
}

export interface ReviewerSelection {
  readonly reviewer: ModelSpec;
  readonly crossModel: boolean;
  readonly mode: "cross-model" | "single-provider-adversarial";
}

/**
 * A patch Crucible computed for the agents (src/core/git.ts `prepareReviewPatch`), so they never run
 * `git diff` in a repository that code from the change has run in.
 */
export interface ReviewPatch {
  /** The range it was computed from; always the packet's `diffRange`. */
  readonly range: string;
  /** A read-only file in a new directory outside the repository. */
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly files: readonly string[];
}

export interface ReviewPacket {
  readonly round: number;
  readonly base: string;
  readonly headSha: string;
  readonly diffRange: string;
  /** The computed patch agents review, or null when the caller has no repository (library use). */
  readonly patch: ReviewPatch | null;
  readonly isDelta: boolean;
  readonly brief: SliceBrief;
  readonly risk: RiskAssessment;
  readonly proof: ProofBundle;
  readonly openFindings: readonly LedgerEntry[];
  readonly runSecurityCheck: boolean;
  readonly reviewerSelection: ReviewerSelection;
}

export interface ReviewRecord {
  readonly headSha: string;
  readonly base: string;
  readonly reviewer: ModelSpec;
  readonly crossModel: boolean;
  readonly roundsUsed: number;
  readonly securityCheckRan: boolean;
  readonly verdict: "approve";
  /** sha256 of the patch the approving reviewer was given, or null if it was given none. */
  readonly patchSha256: string | null;
  readonly marker: string;
}

export type ReviewLoopOutcome =
  | { readonly status: "approved"; readonly record: ReviewRecord; readonly ledger: readonly LedgerEntry[] }
  | { readonly status: "escalate"; readonly reason: string; readonly roundsUsed: number; readonly ledger: readonly LedgerEntry[] };

export interface ReviewDriver {
  runReviewer(packet: ReviewPacket): Promise<ReviewSubmission>;
  runSecurityCheck?(packet: ReviewPacket): Promise<{ readonly passed: boolean; readonly issues: readonly string[] }>;
  applyFixes(
    findings: readonly ReviewFinding[],
  ): Promise<{ readonly newHeadSha: string; readonly newProof: ProofBundle; readonly newRisk?: RiskAssessment }>;
}

/**
 * Prefers a different model family than the builder; gracefully falls back to
 * fresh-thread adversarial same-provider review on single-provider setups
 * or whenever builder/reviewer provider identity is unknown.
 */
export function selectReviewer(
  builder: ModelSpec,
  availableReviewers: readonly ModelSpec[],
): ReviewerSelection {
  if (builder.provider && builder.provider !== "unknown") {
    const cross = availableReviewers.find(
      (m) => m.provider && m.provider !== "unknown" && m.provider !== builder.provider,
    );
    if (cross) {
      return { reviewer: cross, crossModel: true, mode: "cross-model" };
    }
  }
  const fallback = availableReviewers[0] ?? builder;
  return { reviewer: fallback, crossModel: false, mode: "single-provider-adversarial" };
}

export function validateReviewSubmission(
  raw: unknown,
  expectedHeadSha: string,
): { readonly ok: true; readonly submission: ReviewSubmission } | { readonly ok: false; readonly errors: readonly string[] } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Review submission must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (typeof obj.reviewedSha !== "string" || obj.reviewedSha !== expectedHeadSha) {
    errors.push(
      `Stale review SHA (${String(obj.reviewedSha ?? "missing")}) does not match HEAD (${expectedHeadSha})`,
    );
  }
  if (obj.verdict !== "approve" && obj.verdict !== "request_changes") {
    errors.push('verdict must be "approve" or "request_changes"');
  }
  if (
    !Array.isArray(obj.falsificationChecks) ||
    obj.falsificationChecks.length < 2 ||
    !obj.falsificationChecks.every((s) => typeof s === "string" && s.trim().length > 0)
  ) {
    errors.push("falsificationChecks must list at least two concrete checks tried");
  }
  let strippedInvalidCatchableBy = false;
  const normalizedFindings: Record<string, unknown>[] = [];
  if (!Array.isArray(obj.findings)) {
    errors.push("findings must be an array");
  } else {
    for (let i = 0; i < obj.findings.length; i++) {
      const f = obj.findings[i] as Record<string, unknown> | null;
      if (!f || typeof f !== "object") {
        errors.push(`Finding #${i + 1} must be an object`);
        continue;
      }
      if (typeof f.id !== "string" || !f.id.trim()) {
        errors.push(`Finding #${i + 1} requires a non-empty id`);
      }
      if (!ALLOWED_FINDING_CLASSES.includes(f.class as FindingClass)) {
        errors.push(`Finding #${i + 1} has disallowed class "${String(f.class)}" (style nits rejected)`);
      }
      if (typeof f.file !== "string" || !f.file.trim()) {
        errors.push(`Finding #${i + 1} requires a file path`);
      }
      if (typeof f.line !== "number" || !Number.isInteger(f.line) || f.line < 1) {
        errors.push(`Finding #${i + 1} requires a positive integer line number`);
      }
      if (typeof f.trigger !== "string" || !f.trigger.trim()) {
        errors.push(`Finding #${i + 1} requires a concrete trigger/counterexample`);
      }
      if (typeof f.summary !== "string" || !f.summary.trim()) {
        errors.push(`Finding #${i + 1} requires a summary`);
      }
      if (
        f.catchableBy !== undefined &&
        !CATCHABLE_BY_VALUES.includes(f.catchableBy as CatchableBy)
      ) {
        const rawTag = String(f.catchableBy);
        const shownTag = rawTag.length > 40 ? `${rawTag.slice(0, 40)}…` : rawTag;
        console.warn(
          `[crucible] Ignoring unknown catchableBy ${JSON.stringify(shownTag)} on finding #${i + 1} (expected: ${CATCHABLE_BY_VALUES.join(", ")}).`,
        );
        strippedInvalidCatchableBy = true;
        const { catchableBy: _dropped, ...rest } = f;
        normalizedFindings.push(rest);
      } else {
        normalizedFindings.push(f);
      }
    }
  }

  if (
    obj.nits !== undefined &&
    (!Array.isArray(obj.nits) || !obj.nits.every((n) => typeof n === "string" && n.trim().length > 0))
  ) {
    errors.push("nits must be an array of non-empty strings when provided");
  }

  if (obj.verdict === "approve" && Array.isArray(obj.findings) && obj.findings.length > 0) {
    errors.push("Cannot approve while blocking findings remain open");
  }
  if (obj.verdict === "request_changes" && Array.isArray(obj.findings) && obj.findings.length === 0) {
    errors.push("request_changes requires at least one blocking finding");
  }

  if (errors.length > 0) return { ok: false, errors };
  const resultObj = strippedInvalidCatchableBy ? { ...obj, findings: normalizedFindings } : obj;
  return { ok: true, submission: resultObj as unknown as ReviewSubmission };
}

/** The range a round reviews: the delta since the last reviewed SHA, or the full slice from the base. */
export function reviewDiffRange(input: {
  readonly round: number;
  readonly base: string;
  readonly headSha: string;
  readonly lastReviewedSha: string | null;
}): { readonly diffRange: string; readonly isDelta: boolean } {
  const isDelta = input.round > 1 && input.lastReviewedSha !== null;
  return {
    isDelta,
    diffRange: isDelta ? `${input.lastReviewedSha}..${input.headSha}` : `${input.base}...${input.headSha}`,
  };
}

export function buildReviewPacket(input: {
  readonly round: number;
  readonly base: string;
  readonly headSha: string;
  readonly lastReviewedSha: string | null;
  readonly brief: SliceBrief;
  readonly risk: RiskAssessment;
  readonly proof: ProofBundle;
  readonly ledger: readonly LedgerEntry[];
  readonly reviewerSelection: ReviewerSelection;
  readonly patch?: ReviewPatch | null;
}): ReviewPacket {
  const { diffRange, isDelta } = reviewDiffRange(input);
  const patch = input.patch ?? null;
  if (patch !== null && patch.range !== diffRange) {
    throw new Error(`Review patch was computed for ${patch.range}, but round ${input.round} reviews ${diffRange}`);
  }

  return {
    round: input.round,
    base: input.base,
    headSha: input.headSha,
    diffRange,
    patch,
    isDelta,
    brief: input.brief,
    risk: input.risk,
    proof: input.proof,
    openFindings: input.ledger.filter((e) => e.status === "open"),
    runSecurityCheck: input.risk.level === "high",
    reviewerSelection: input.reviewerSelection,
  };
}

export function formatReviewMarker(record: Omit<ReviewRecord, "marker">): string {
  return [
    "crucible:review",
    `sha=${record.headSha}`,
    `reviewer=${record.reviewer.provider}/${record.reviewer.model}`,
    `crossModel=${record.crossModel}`,
    `rounds=${record.roundsUsed}`,
    `securityCheck=${record.securityCheckRan}`,
    `patch=${record.patchSha256 ?? "none"}`,
    `verdict=${record.verdict}`,
  ].join(" ");
}

export async function runReviewLoop(
  input: {
    readonly base: string;
    readonly initialHeadSha: string;
    readonly initialProof: ProofBundle;
    readonly brief: SliceBrief;
    readonly risk: RiskAssessment;
    readonly builder: ModelSpec;
    readonly availableReviewers: readonly ModelSpec[];
    readonly maxRounds?: number;
  },
  driver: ReviewDriver,
): Promise<ReviewLoopOutcome> {
  const maxRounds = input.maxRounds ?? (input.risk.level === "high" ? 3 : 2);
  const reviewerSelection = selectReviewer(input.builder, input.availableReviewers);

  let currentSha = input.initialHeadSha;
  let currentProof = input.initialProof;
  let currentRisk = input.risk;
  let lastReviewedSha: string | null = null;
  let securityCheckedSha: string | null = null;
  let ledger: LedgerEntry[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    if (currentProof.sha !== currentSha) {
      return {
        status: "escalate",
        reason: `Proof SHA (${currentProof.sha}) does not match HEAD (${currentSha}) before round ${round}`,
        roundsUsed: round - 1,
        ledger,
      };
    }

    const packet = buildReviewPacket({
      round,
      base: input.base,
      headSha: currentSha,
      lastReviewedSha,
      brief: input.brief,
      risk: currentRisk,
      proof: currentProof,
      ledger,
      reviewerSelection,
    });

    if (packet.runSecurityCheck) {
      if (!driver.runSecurityCheck) {
        return {
          status: "escalate",
          reason: "High-risk change requires a security check, but driver.runSecurityCheck is not configured",
          roundsUsed: round - 1,
          ledger,
        };
      }
      if (securityCheckedSha !== currentSha) {
        const sec = await driver.runSecurityCheck(packet);
        const passed = sec && typeof sec === "object" && sec.passed === true;
        const issues =
          sec && typeof sec === "object" && Array.isArray(sec.issues)
            ? sec.issues.map(String)
            : ["Malformed security-check response"];
        if (!passed) {
          return {
            status: "escalate",
            reason: `Security check flagged high-risk issues: ${issues.join("; ")}`,
            roundsUsed: round,
            ledger,
          };
        }
        securityCheckedSha = currentSha;
      }
    }

    const rawSubmission = await driver.runReviewer(packet);
    const validated = validateReviewSubmission(rawSubmission, currentSha);
    if (!validated.ok) {
      return {
        status: "escalate",
        reason: `Invalid reviewer submission on round ${round}: ${validated.errors.join("; ")}`,
        roundsUsed: round,
        ledger,
      };
    }

    const submission = validated.submission;
    if (submission.verdict === "approve") {
      ledger = ledger.map((e) => ({ ...e, status: "resolved" }));
      const baseRecord = {
        headSha: currentSha,
        base: input.base,
        reviewer: reviewerSelection.reviewer,
        crossModel: reviewerSelection.crossModel,
        roundsUsed: round,
        securityCheckRan: packet.runSecurityCheck && securityCheckedSha === currentSha,
        verdict: "approve" as const,
        patchSha256: packet.patch?.sha256 ?? null,
      };
      return {
        status: "approved",
        record: { ...baseRecord, marker: formatReviewMarker(baseRecord) },
        ledger,
      };
    }

    // Record findings and check cap before invoking fixer.
    const newEntries: LedgerEntry[] = submission.findings.map((finding) => ({
      round,
      finding,
      status: "open",
    }));
    ledger = [...ledger, ...newEntries];

    const distinctOpenIds = new Set(
      ledger.filter((e) => e.status === "open").map((e) => e.finding.id),
    );
    if (round >= maxRounds) {
      return {
        status: "escalate",
        reason: `Review round cap (${maxRounds}) reached with ${distinctOpenIds.size} open finding(s)`,
        roundsUsed: round,
        ledger,
      };
    }

    lastReviewedSha = currentSha;
    const fixed = await driver.applyFixes(submission.findings);
    if (!fixed.newHeadSha.trim() || fixed.newHeadSha === lastReviewedSha) {
      return {
        status: "escalate",
        reason: `Fixer produced no new commit (HEAD remained ${lastReviewedSha}) after round ${round} findings`,
        roundsUsed: round,
        ledger,
      };
    }
    currentSha = fixed.newHeadSha;
    currentProof = fixed.newProof;
    if (fixed.newRisk) {
      currentRisk = ratchetRisk(currentRisk, fixed.newRisk);
    }
  }

  return {
    status: "escalate",
    reason: `Review round cap (${maxRounds}) reached`,
    roundsUsed: maxRounds,
    ledger,
  };
}
