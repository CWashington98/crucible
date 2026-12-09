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

/** Stages that still accept work. RETRO and ESCALATE_HUMAN are absorbing. */
export const ACTIVE_STAGES = [
  "INTAKE",
  "PREFLIGHT",
  "BUILD",
  "VERIFY",
  "PROOF",
  "REVIEW",
  "INTEGRATE",
] as const satisfies readonly Stage[];

export type TerminalStage = "RETRO" | "ESCALATE_HUMAN";

export function isTerminalStage(stage: Stage): stage is TerminalStage {
  return stage === "RETRO" || stage === "ESCALATE_HUMAN";
}

declare const shaBrand: unique symbol;
/** A non-empty commit SHA. Only `parseSha` (and `transition`, at the event boundary) mints one. */
export type Sha = string & { readonly [shaBrand]: true };

export function parseSha(raw: string): Sha | null {
  return raw.trim() === "" ? null : (raw as Sha);
}

export type StageEffect =
  | { readonly type: "RESUME_BUILDER" }
  | { readonly type: "INJECT_ROOT_CAUSE_SKILLS" }
  | { readonly type: "RUN_SECURITY_CHECK" }
  | { readonly type: "NOTIFY_HUMAN"; readonly reason: string };

/** Counters and caps shared by every phase. */
interface Budget {
  readonly verifyFailures: number;
  readonly maxVerifyFailures: number;
  readonly reviewRounds: number;
  readonly maxReviewRounds: number;
}

/**
 * Security evidence once a run is approved: a high-risk run carries a security
 * check on the exact SHA that was approved, a low-risk run may carry none.
 */
type ApprovedSecurity =
  | { readonly highRiskTouched: false; readonly securityCheckedSha: Sha | null }
  | { readonly highRiskTouched: true; readonly securityCheckedSha: Sha };

/** Before the first build no diff exists, so nothing can have touched a high-risk path. */
export type IntakeState = Budget & {
  readonly stage: "INTAKE";
  readonly highRiskTouched: false;
};
export type PreflightState = Budget & {
  readonly stage: "PREFLIGHT";
  readonly highRiskTouched: false;
};
/** Past PREFLIGHT the base is live by construction, so there is no `baseLive` flag. */
export type BuildState = Budget & {
  readonly stage: "BUILD";
  readonly highRiskTouched: boolean;
};
export type VerifyState = Budget & {
  readonly stage: "VERIFY";
  readonly headSha: Sha;
  readonly highRiskTouched: boolean;
};
/** Entering PROOF means verify passed on `headSha`. */
export type ProofState = Budget & {
  readonly stage: "PROOF";
  readonly headSha: Sha;
  readonly highRiskTouched: boolean;
};
/** Entering REVIEW means verify and proof both passed on `headSha`. */
export type ReviewState = Budget & {
  readonly stage: "REVIEW";
  readonly headSha: Sha;
  readonly highRiskTouched: boolean;
  readonly securityCheckedSha: Sha | null;
};
/** Entering INTEGRATE means review approved `headSha` (and security checked it when high-risk). */
export type IntegrateState = Budget & {
  readonly stage: "INTEGRATE";
  readonly headSha: Sha;
} & ApprovedSecurity;
export type RetroState = Budget & {
  readonly stage: "RETRO";
  readonly headSha: Sha;
} & ApprovedSecurity;
export type EscalatedState = Budget & {
  readonly stage: "ESCALATE_HUMAN";
  readonly headSha: Sha | null;
  readonly highRiskTouched: boolean;
  readonly escalationReason: string;
};

export type RunState =
  | IntakeState
  | PreflightState
  | BuildState
  | VerifyState
  | ProofState
  | ReviewState
  | IntegrateState
  | RetroState
  | EscalatedState;

export type RunEvent =
  | { readonly type: "SLICE_ACCEPTED" }
  | { readonly type: "PREFLIGHT_OK"; readonly baseLive: boolean }
  | { readonly type: "PREFLIGHT_FAILED"; readonly reason: string }
  | { readonly type: "BUILD_COMPLETED"; readonly headSha: string; readonly highRiskTouched: boolean }
  | { readonly type: "VERIFY_PASSED" }
  | { readonly type: "VERIFY_FAILED"; readonly reason: string }
  | { readonly type: "PROOF_PASSED"; readonly proofSha: string }
  | { readonly type: "PROOF_FAILED"; readonly reason: string }
  | { readonly type: "SECURITY_CHECK_PASSED"; readonly checkedSha: string }
  | { readonly type: "REVIEW_APPROVED"; readonly reviewedSha: string }
  | { readonly type: "REVIEW_FINDINGS"; readonly blockingCount: number }
  | { readonly type: "INTEGRATED" }
  | { readonly type: "RETRO_RECORDED" }
  | { readonly type: "CIRCUIT_BREAKER"; readonly reason: string };

type StateOf<S extends Stage> = Extract<RunState, { readonly stage: S }>;
type EventOf<E extends RunEvent["type"]> = Extract<RunEvent, { readonly type: E }>;

export interface TransitionEdge {
  readonly from: Stage;
  readonly to: Stage;
  readonly event: RunEvent["type"];
  /** Human-readable form of `when`, for docs and diagrams. */
  readonly guard?: string;
  /** Executable guard. Absent means the edge is unconditional. Same predicate `transition()` branches on. */
  readonly when?: (state: RunState, event: RunEvent) => boolean;
}

// ---------------------------------------------------------------------------
// Guards: one definition each, used by both transition() and TRANSITION_TABLE
// so the two cannot drift apart.
// ---------------------------------------------------------------------------

/** A verify/proof failure may loop back to BUILD only while the failure budget has room. */
const canRetryBuild = (s: Budget): boolean => s.verifyFailures < s.maxVerifyFailures;

/**
 * Review findings loop back to BUILD only if, after counting this round, the
 * run is still under the round cap. `reviewRounds` counts rounds already used.
 */
const hasReviewFixRound = (s: Budget): boolean => s.reviewRounds + 1 < s.maxReviewRounds;

const hasSha = (raw: string): boolean => parseSha(raw) !== null;

/** True when the run is high-risk and has no security check on its current HEAD. */
export function needsSecurityCheck(state: RunState): boolean {
  return state.stage === "REVIEW" && state.highRiskTouched && state.securityCheckedSha !== state.headSha;
}

export function headShaOf(state: RunState): Sha | null {
  return "headSha" in state ? state.headSha : null;
}

export function escalationReasonOf(state: RunState): string | null {
  return state.stage === "ESCALATE_HUMAN" ? state.escalationReason : null;
}

export function securityCheckedShaOf(state: RunState): Sha | null {
  return "securityCheckedSha" in state ? state.securityCheckedSha : null;
}

const securityOk = (s: ReviewState): boolean => !s.highRiskTouched || s.securityCheckedSha === s.headSha;

function edge<F extends Stage, E extends RunEvent["type"]>(
  from: F,
  event: E,
  to: Stage,
  guard?: { readonly label: string; readonly when: (s: StateOf<F>, e: EventOf<E>) => boolean },
): TransitionEdge {
  return {
    from,
    to,
    event,
    ...(guard
      ? {
          guard: guard.label,
          // Safe: the table only evaluates `when` after matching `from` and `event`.
          when: guard.when as (s: RunState, e: RunEvent) => boolean,
        }
      : {}),
  };
}

/**
 * Single source of truth for legal stage transitions, with executable guards.
 * Used for documentation, visualization, and formal model checks. Every
 * (stage, event) pair has either exactly one enabled edge or none; none means
 * `transition()` rejects the event.
 */
export const TRANSITION_TABLE: readonly TransitionEdge[] = [
  edge("INTAKE", "SLICE_ACCEPTED", "PREFLIGHT"),
  edge("PREFLIGHT", "PREFLIGHT_OK", "BUILD", { label: "baseLive", when: (_s, e) => e.baseLive }),
  edge("PREFLIGHT", "PREFLIGHT_OK", "ESCALATE_HUMAN", { label: "!baseLive", when: (_s, e) => !e.baseLive }),
  edge("PREFLIGHT", "PREFLIGHT_FAILED", "ESCALATE_HUMAN"),
  edge("BUILD", "BUILD_COMPLETED", "VERIFY", { label: "headSha is non-empty", when: (_s, e) => hasSha(e.headSha) }),
  edge("VERIFY", "VERIFY_PASSED", "PROOF"),
  edge("VERIFY", "VERIFY_FAILED", "BUILD", { label: "verifyFailures < maxVerifyFailures", when: (s) => canRetryBuild(s) }),
  edge("VERIFY", "VERIFY_FAILED", "ESCALATE_HUMAN", { label: "verifyFailures >= maxVerifyFailures", when: (s) => !canRetryBuild(s) }),
  edge("PROOF", "PROOF_PASSED", "REVIEW", { label: "proofSha === headSha", when: (s, e) => e.proofSha === s.headSha }),
  edge("PROOF", "PROOF_PASSED", "ESCALATE_HUMAN", { label: "proofSha !== headSha", when: (s, e) => e.proofSha !== s.headSha }),
  edge("PROOF", "PROOF_FAILED", "BUILD", { label: "verifyFailures < maxVerifyFailures", when: (s) => canRetryBuild(s) }),
  edge("PROOF", "PROOF_FAILED", "ESCALATE_HUMAN", { label: "verifyFailures >= maxVerifyFailures", when: (s) => !canRetryBuild(s) }),
  edge("REVIEW", "SECURITY_CHECK_PASSED", "REVIEW", { label: "checkedSha === headSha", when: (s, e) => e.checkedSha === s.headSha }),
  edge("REVIEW", "SECURITY_CHECK_PASSED", "ESCALATE_HUMAN", { label: "checkedSha !== headSha", when: (s, e) => e.checkedSha !== s.headSha }),
  edge("REVIEW", "REVIEW_APPROVED", "INTEGRATE", {
    label: "reviewedSha === headSha && (!highRiskTouched || securityCheckedSha === headSha)",
    when: (s, e) => e.reviewedSha === s.headSha && securityOk(s),
  }),
  edge("REVIEW", "REVIEW_APPROVED", "ESCALATE_HUMAN", { label: "reviewedSha !== headSha", when: (s, e) => e.reviewedSha !== s.headSha }),
  edge("REVIEW", "REVIEW_FINDINGS", "BUILD", { label: "reviewRounds + 1 < maxReviewRounds", when: (s) => hasReviewFixRound(s) }),
  edge("REVIEW", "REVIEW_FINDINGS", "ESCALATE_HUMAN", { label: "reviewRounds + 1 >= maxReviewRounds", when: (s) => !hasReviewFixRound(s) }),
  edge("INTEGRATE", "INTEGRATED", "RETRO"),
  edge("RETRO", "RETRO_RECORDED", "RETRO"),
  ...ACTIVE_STAGES.map((from) => edge(from, "CIRCUIT_BREAKER", "ESCALATE_HUMAN")),
];

/** Edges enabled for `state` on `event`. `transition()` accepts the event iff this is non-empty. */
export function enabledEdges(state: RunState, event: RunEvent): readonly TransitionEdge[] {
  return TRANSITION_TABLE.filter(
    (e) => e.from === state.stage && e.event === event.type && (e.when?.(state, event) ?? true),
  );
}

export type TransitionResult =
  | { readonly ok: true; readonly next: RunState; readonly effects: readonly StageEffect[] }
  | { readonly ok: false; readonly reason: string };

export function createInitialState(opts?: {
  readonly maxVerifyFailures?: number;
  readonly maxReviewRounds?: number;
}): RunState {
  return {
    stage: "INTAKE",
    highRiskTouched: false,
    verifyFailures: 0,
    maxVerifyFailures: opts?.maxVerifyFailures ?? 2,
    reviewRounds: 0,
    maxReviewRounds: opts?.maxReviewRounds ?? 2,
  };
}

function budgetOf(s: Budget): Budget {
  return {
    verifyFailures: s.verifyFailures,
    maxVerifyFailures: s.maxVerifyFailures,
    reviewRounds: s.reviewRounds,
    maxReviewRounds: s.maxReviewRounds,
  };
}

function escalate(
  state: Exclude<RunState, EscalatedState | RetroState>,
  reason: string,
): TransitionResult {
  return {
    ok: true,
    next: {
      ...budgetOf(state),
      stage: "ESCALATE_HUMAN",
      headSha: headShaOf(state),
      highRiskTouched: state.highRiskTouched,
      escalationReason: reason,
    },
    effects: [{ type: "NOTIFY_HUMAN", reason }],
  };
}

const illegal = (event: RunEvent, stage: Stage): TransitionResult => ({
  ok: false,
  reason: `Illegal event ${event.type} in stage ${stage}`,
});

function retryEffects(failures: number): readonly StageEffect[] {
  return failures >= 2
    ? [{ type: "RESUME_BUILDER" }, { type: "INJECT_ROOT_CAUSE_SKILLS" }]
    : [{ type: "RESUME_BUILDER" }];
}

export function transition(state: RunState, event: RunEvent): TransitionResult {
  switch (state.stage) {
    case "ESCALATE_HUMAN":
      return { ok: false, reason: "Run is in terminal ESCALATE_HUMAN state" };

    case "RETRO":
      // Terminal and absorbing: re-recording is an idempotent no-op; nothing else can move it.
      return event.type === "RETRO_RECORDED"
        ? { ok: true, next: state, effects: [] }
        : { ok: false, reason: `Run is complete (RETRO); ${event.type} is not accepted` };

    case "INTAKE": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type !== "SLICE_ACCEPTED") return illegal(event, state.stage);
      return { ok: true, next: { ...budgetOf(state), stage: "PREFLIGHT", highRiskTouched: false }, effects: [] };
    }

    case "PREFLIGHT": {
      if (event.type === "CIRCUIT_BREAKER" || event.type === "PREFLIGHT_FAILED") {
        return escalate(state, event.reason);
      }
      if (event.type !== "PREFLIGHT_OK") return illegal(event, state.stage);
      if (!event.baseLive) {
        return escalate(state, "Target base branch is not live (merged or missing)");
      }
      return { ok: true, next: { ...budgetOf(state), stage: "BUILD", highRiskTouched: false }, effects: [] };
    }

    case "BUILD": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type !== "BUILD_COMPLETED") return illegal(event, state.stage);
      const headSha = parseSha(event.headSha);
      if (!headSha) {
        return { ok: false, reason: "BUILD_COMPLETED requires a non-empty headSha" };
      }
      // Any new commit invalidates prior verify, proof, review and security evidence:
      // VERIFY carries none of it. Risk is monotonic, so a later low-risk fix round
      // can never clear it.
      return {
        ok: true,
        next: {
          ...budgetOf(state),
          stage: "VERIFY",
          headSha,
          highRiskTouched: state.highRiskTouched || event.highRiskTouched,
        },
        effects: [],
      };
    }

    case "VERIFY": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type === "VERIFY_PASSED") {
        return {
          ok: true,
          next: { ...budgetOf(state), stage: "PROOF", headSha: state.headSha, highRiskTouched: state.highRiskTouched },
          effects: [],
        };
      }
      if (event.type === "VERIFY_FAILED") {
        const failures = state.verifyFailures + 1;
        if (!canRetryBuild(state)) {
          return escalate(state, `Verification failed ${failures} times: ${event.reason}`);
        }
        return {
          ok: true,
          next: { ...budgetOf(state), stage: "BUILD", verifyFailures: failures, highRiskTouched: state.highRiskTouched },
          effects: retryEffects(failures),
        };
      }
      return illegal(event, state.stage);
    }

    case "PROOF": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type === "PROOF_PASSED") {
        if (event.proofSha !== state.headSha) {
          return escalate(state, `Stale proof SHA (${event.proofSha}) does not match HEAD (${state.headSha})`);
        }
        return {
          ok: true,
          next: {
            ...budgetOf(state),
            stage: "REVIEW",
            headSha: state.headSha,
            highRiskTouched: state.highRiskTouched,
            securityCheckedSha: null,
          },
          effects: state.highRiskTouched ? [{ type: "RUN_SECURITY_CHECK" }] : [],
        };
      }
      if (event.type === "PROOF_FAILED") {
        const failures = state.verifyFailures + 1;
        if (!canRetryBuild(state)) {
          return escalate(state, `Proof failed after ${failures} attempts: ${event.reason}`);
        }
        return {
          ok: true,
          next: { ...budgetOf(state), stage: "BUILD", verifyFailures: failures, highRiskTouched: state.highRiskTouched },
          effects: retryEffects(failures),
        };
      }
      return illegal(event, state.stage);
    }

    case "REVIEW": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type === "SECURITY_CHECK_PASSED") {
        if (event.checkedSha !== state.headSha) {
          return escalate(state, `Stale security check SHA (${event.checkedSha}) does not match HEAD (${state.headSha})`);
        }
        return { ok: true, next: { ...state, securityCheckedSha: state.headSha }, effects: [] };
      }
      if (event.type === "REVIEW_APPROVED") {
        if (event.reviewedSha !== state.headSha) {
          return escalate(state, `Stale review SHA (reviewed=${event.reviewedSha}, head=${state.headSha})`);
        }
        if (!securityOk(state)) {
          return {
            ok: false,
            reason: `High-risk change needs a security check on HEAD ${state.headSha} before approval (checked: ${state.securityCheckedSha ?? "none"})`,
          };
        }
        const base = { ...budgetOf(state), reviewRounds: state.reviewRounds + 1, headSha: state.headSha };
        const next: IntegrateState = state.highRiskTouched
          ? { ...base, stage: "INTEGRATE", highRiskTouched: true, securityCheckedSha: state.headSha }
          : { ...base, stage: "INTEGRATE", highRiskTouched: false, securityCheckedSha: state.securityCheckedSha };
        return { ok: true, next, effects: [] };
      }
      if (event.type === "REVIEW_FINDINGS") {
        const rounds = state.reviewRounds + 1;
        if (!hasReviewFixRound(state)) {
          return escalate(
            state,
            `Review round cap (${state.maxReviewRounds}) reached with ${event.blockingCount} blocking findings`,
          );
        }
        return {
          ok: true,
          next: { ...budgetOf(state), stage: "BUILD", reviewRounds: rounds, highRiskTouched: state.highRiskTouched },
          effects: [{ type: "RESUME_BUILDER" }],
        };
      }
      return illegal(event, state.stage);
    }

    case "INTEGRATE": {
      if (event.type === "CIRCUIT_BREAKER") return escalate(state, event.reason);
      if (event.type !== "INTEGRATED") return illegal(event, state.stage);
      return { ok: true, next: { ...state, stage: "RETRO" }, effects: [] };
    }
  }
}

/**
 * Safety invariants checked over every reachable state. The types already make
 * most illegal shapes unrepresentable; these checks cover what types cannot
 * express (SHA equality, counter bounds) and guard state that crossed a
 * serialization boundary.
 */
export function checkInvariants(state: RunState): string[] {
  const violations: string[] = [];
  if (state.stage === "INTEGRATE" || state.stage === "RETRO") {
    if (state.highRiskTouched && state.securityCheckedSha !== state.headSha) {
      violations.push("Approved high-risk run without security check on HEAD");
    }
    if (!state.headSha) violations.push("Approved run without a verified headSha");
  }
  if (state.stage === "REVIEW" && state.securityCheckedSha !== null && state.securityCheckedSha !== state.headSha) {
    violations.push("securityCheckedSha does not match HEAD in REVIEW");
  }
  if (state.reviewRounds > state.maxReviewRounds) {
    violations.push(`Exceeded maxReviewRounds (${state.reviewRounds} > ${state.maxReviewRounds})`);
  }
  if (state.verifyFailures > state.maxVerifyFailures && state.stage !== "ESCALATE_HUMAN") {
    violations.push("Exceeded maxVerifyFailures without escalating to human");
  }
  return violations;
}
