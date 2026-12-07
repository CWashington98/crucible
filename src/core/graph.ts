export type Stage =
  | "INTAKE"
  | "PREFLIGHT"
  | "BUILD"
  | "VERIFY"
  | "PROOF"
  | "REVIEW"
  | "INTEGRATE"
  | "RETRO"
  | "ESCALATE_HUMAN";

export type StageEffect =
  | { readonly type: "RESUME_BUILDER" }
  | { readonly type: "INJECT_ROOT_CAUSE_SKILLS" }
  | { readonly type: "RUN_SECURITY_CHECK" }
  | { readonly type: "NOTIFY_HUMAN"; readonly reason: string };

export interface RunState {
  readonly stage: Stage;
  readonly headSha: string | null;
  readonly baseLive: boolean;
  readonly verifyPassed: boolean;
  readonly verifyFailures: number;
  readonly maxVerifyFailures: number;
  readonly proofPassed: boolean;
  readonly proofSha: string | null;
  readonly reviewPassed: boolean;
  readonly reviewRounds: number;
  readonly maxReviewRounds: number;
  readonly highRiskTouched: boolean;
  readonly escalationReason: string | null;
}

export type RunEvent =
  | { readonly type: "SLICE_ACCEPTED" }
  | { readonly type: "PREFLIGHT_OK"; readonly baseLive: boolean }
  | { readonly type: "PREFLIGHT_FAILED"; readonly reason: string }
  | { readonly type: "BUILD_COMPLETED"; readonly headSha: string; readonly highRiskTouched: boolean }
  | { readonly type: "VERIFY_PASSED" }
  | { readonly type: "VERIFY_FAILED"; readonly reason: string }
  | { readonly type: "PROOF_PASSED"; readonly proofSha: string }
  | { readonly type: "PROOF_FAILED"; readonly reason: string }
  | { readonly type: "REVIEW_APPROVED"; readonly reviewedSha: string }
  | { readonly type: "REVIEW_FINDINGS"; readonly blockingCount: number }
  | { readonly type: "INTEGRATED" }
  | { readonly type: "RETRO_RECORDED" }
  | { readonly type: "CIRCUIT_BREAKER"; readonly reason: string };

export interface TransitionEdge {
  readonly from: Stage;
  readonly to: Stage;
  readonly event: RunEvent["type"];
  readonly guard?: string;
}

/**
 * Single source of truth for legal stage transitions.
 * Used for documentation, visualization, and formal model checks.
 */
export const TRANSITION_TABLE: readonly TransitionEdge[] = [
  { from: "INTAKE", to: "PREFLIGHT", event: "SLICE_ACCEPTED" },
  { from: "PREFLIGHT", to: "BUILD", event: "PREFLIGHT_OK", guard: "baseLive" },
  { from: "PREFLIGHT", to: "ESCALATE_HUMAN", event: "PREFLIGHT_FAILED" },
  { from: "BUILD", to: "VERIFY", event: "BUILD_COMPLETED" },
  { from: "VERIFY", to: "PROOF", event: "VERIFY_PASSED" },
  { from: "VERIFY", to: "BUILD", event: "VERIFY_FAILED", guard: "verifyFailures < maxVerifyFailures" },
  { from: "VERIFY", to: "ESCALATE_HUMAN", event: "VERIFY_FAILED", guard: "verifyFailures >= maxVerifyFailures" },
  { from: "PROOF", to: "REVIEW", event: "PROOF_PASSED", guard: "proofSha === headSha" },
  { from: "PROOF", to: "BUILD", event: "PROOF_FAILED", guard: "verifyFailures < maxVerifyFailures" },
  { from: "PROOF", to: "ESCALATE_HUMAN", event: "PROOF_FAILED", guard: "verifyFailures >= maxVerifyFailures" },
  { from: "REVIEW", to: "INTEGRATE", event: "REVIEW_APPROVED", guard: "reviewedSha === headSha && proofSha === headSha" },
  { from: "REVIEW", to: "BUILD", event: "REVIEW_FINDINGS", guard: "reviewRounds < maxReviewRounds" },
  { from: "REVIEW", to: "ESCALATE_HUMAN", event: "REVIEW_FINDINGS", guard: "reviewRounds >= maxReviewRounds" },
  { from: "INTEGRATE", to: "RETRO", event: "INTEGRATED" },
  { from: "RETRO", to: "RETRO", event: "RETRO_RECORDED" },
];

export type TransitionResult =
  | { readonly ok: true; readonly next: RunState; readonly effects: readonly StageEffect[] }
  | { readonly ok: false; readonly reason: string };

export function createInitialState(opts?: {
  readonly maxVerifyFailures?: number;
  readonly maxReviewRounds?: number;
}): RunState {
  return {
    stage: "INTAKE",
    headSha: null,
    baseLive: false,
    verifyPassed: false,
    verifyFailures: 0,
    maxVerifyFailures: opts?.maxVerifyFailures ?? 2,
    proofPassed: false,
    proofSha: null,
    reviewPassed: false,
    reviewRounds: 0,
    maxReviewRounds: opts?.maxReviewRounds ?? 2,
    highRiskTouched: false,
    escalationReason: null,
  };
}

function escalate(state: RunState, reason: string): TransitionResult {
  return {
    ok: true,
    next: { ...state, stage: "ESCALATE_HUMAN", escalationReason: reason },
    effects: [{ type: "NOTIFY_HUMAN", reason }],
  };
}

export function transition(state: RunState, event: RunEvent): TransitionResult {
  if (event.type === "CIRCUIT_BREAKER") {
    return escalate(state, event.reason);
  }

  if (state.stage === "ESCALATE_HUMAN") {
    return { ok: false, reason: "Run is in terminal ESCALATE_HUMAN state" };
  }

  switch (state.stage) {
    case "INTAKE": {
      if (event.type !== "SLICE_ACCEPTED") {
        return { ok: false, reason: `Illegal event ${event.type} in stage INTAKE` };
      }
      return { ok: true, next: { ...state, stage: "PREFLIGHT" }, effects: [] };
    }

    case "PREFLIGHT": {
      if (event.type === "PREFLIGHT_FAILED") {
        return escalate(state, event.reason);
      }
      if (event.type !== "PREFLIGHT_OK") {
        return { ok: false, reason: `Illegal event ${event.type} in stage PREFLIGHT` };
      }
      if (!event.baseLive) {
        return escalate(state, "Target base branch is not live (merged or missing)");
      }
      return {
        ok: true,
        next: { ...state, stage: "BUILD", baseLive: true },
        effects: [],
      };
    }

    case "BUILD": {
      if (event.type !== "BUILD_COMPLETED") {
        return { ok: false, reason: `Illegal event ${event.type} in stage BUILD` };
      }
      if (!event.headSha.trim()) {
        return { ok: false, reason: "BUILD_COMPLETED requires a non-empty headSha" };
      }
      // Any new commit invalidates prior verify, proof, and review evidence.
      return {
        ok: true,
        next: {
          ...state,
          stage: "VERIFY",
          headSha: event.headSha,
          highRiskTouched: event.highRiskTouched,
          verifyPassed: false,
          proofPassed: false,
          proofSha: null,
          reviewPassed: false,
        },
        effects: [],
      };
    }

    case "VERIFY": {
      if (event.type === "VERIFY_PASSED") {
        return {
          ok: true,
          next: { ...state, stage: "PROOF", verifyPassed: true },
          effects: [],
        };
      }
      if (event.type === "VERIFY_FAILED") {
        const failures = state.verifyFailures + 1;
        if (failures > state.maxVerifyFailures) {
          return escalate(state, `Verification failed ${failures} times: ${event.reason}`);
        }
        const effects: StageEffect[] =
          failures >= 2
            ? [{ type: "RESUME_BUILDER" }, { type: "INJECT_ROOT_CAUSE_SKILLS" }]
            : [{ type: "RESUME_BUILDER" }];
        return {
          ok: true,
          next: { ...state, stage: "BUILD", verifyPassed: false, verifyFailures: failures },
          effects,
        };
      }
      return { ok: false, reason: `Illegal event ${event.type} in stage VERIFY` };
    }

    case "PROOF": {
      if (event.type === "PROOF_PASSED") {
        if (!state.headSha || event.proofSha !== state.headSha) {
          return escalate(
            state,
            `Stale proof SHA (${event.proofSha}) does not match HEAD (${state.headSha ?? "none"})`,
          );
        }
        const effects: StageEffect[] = state.highRiskTouched
          ? [{ type: "RUN_SECURITY_CHECK" }]
          : [];
        return {
          ok: true,
          next: { ...state, stage: "REVIEW", proofPassed: true, proofSha: event.proofSha },
          effects,
        };
      }
      if (event.type === "PROOF_FAILED") {
        const failures = state.verifyFailures + 1;
        if (failures > state.maxVerifyFailures) {
          return escalate(state, `Proof failed after ${failures} attempts: ${event.reason}`);
        }
        const effects: StageEffect[] =
          failures >= 2
            ? [{ type: "RESUME_BUILDER" }, { type: "INJECT_ROOT_CAUSE_SKILLS" }]
            : [{ type: "RESUME_BUILDER" }];
        return {
          ok: true,
          next: { ...state, stage: "BUILD", proofPassed: false, proofSha: null, verifyFailures: failures },
          effects,
        };
      }
      return { ok: false, reason: `Illegal event ${event.type} in stage PROOF` };
    }

    case "REVIEW": {
      if (event.type === "REVIEW_APPROVED") {
        if (!state.verifyPassed || !state.proofPassed || !state.headSha) {
          return { ok: false, reason: "Cannot approve review without verify and proof on HEAD" };
        }
        if (event.reviewedSha !== state.headSha || state.proofSha !== state.headSha) {
          return escalate(
            state,
            `Stale review or proof SHA (reviewed=${event.reviewedSha}, proof=${state.proofSha ?? "none"}, head=${state.headSha})`,
          );
        }
        return {
          ok: true,
          next: {
            ...state,
            stage: "INTEGRATE",
            reviewPassed: true,
            reviewRounds: state.reviewRounds + 1,
          },
          effects: [],
        };
      }
      if (event.type === "REVIEW_FINDINGS") {
        const rounds = state.reviewRounds + 1;
        if (rounds >= state.maxReviewRounds) {
          return escalate(
            state,
            `Review round cap (${state.maxReviewRounds}) reached with ${event.blockingCount} blocking findings`,
          );
        }
        return {
          ok: true,
          next: {
            ...state,
            stage: "BUILD",
            reviewRounds: rounds,
            verifyPassed: false,
            proofPassed: false,
            proofSha: null,
            reviewPassed: false,
          },
          effects: [{ type: "RESUME_BUILDER" }],
        };
      }
      return { ok: false, reason: `Illegal event ${event.type} in stage REVIEW` };
    }

    case "INTEGRATE": {
      if (event.type !== "INTEGRATED") {
        return { ok: false, reason: `Illegal event ${event.type} in stage INTEGRATE` };
      }
      return { ok: true, next: { ...state, stage: "RETRO" }, effects: [] };
    }

    case "RETRO": {
      if (event.type !== "RETRO_RECORDED") {
        return { ok: false, reason: `Illegal event ${event.type} in stage RETRO` };
      }
      return { ok: true, next: state, effects: [] };
    }
  }
}

/**
 * Safety invariants checked over every reachable state.
 */
export function checkInvariants(state: RunState): string[] {
  const violations: string[] = [];
  if (state.stage === "INTEGRATE" || state.stage === "RETRO") {
    if (!state.baseLive) violations.push("Reached INTEGRATE/RETRO without live base");
    if (!state.verifyPassed) violations.push("Reached INTEGRATE/RETRO without passing verify");
    if (!state.proofPassed) violations.push("Reached INTEGRATE/RETRO without passing proof");
    if (!state.headSha || state.proofSha !== state.headSha) {
      violations.push("Reached INTEGRATE/RETRO with proof SHA != HEAD");
    }
    if (!state.reviewPassed) violations.push("Reached INTEGRATE/RETRO without passing review");
  }
  if (state.reviewRounds > state.maxReviewRounds) {
    violations.push(`Exceeded maxReviewRounds (${state.reviewRounds} > ${state.maxReviewRounds})`);
  }
  if (state.verifyFailures > state.maxVerifyFailures && state.stage !== "ESCALATE_HUMAN") {
    violations.push("Exceeded maxVerifyFailures without escalating to human");
  }
  return violations;
}
