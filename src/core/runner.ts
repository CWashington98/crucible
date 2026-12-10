import { createGenericAdapter } from "../adapters/generic.js";
import { checkBaseLiveness, checkPinnedBase, detectTrunkBranch, getChangedFiles, getHeadSha } from "./git.js";
import { createInitialState, escalationReasonOf, headShaOf, transition, type StageEffect } from "./graph.js";
import { buildSurfacePolicy, loadAndValidateProof, renderHandoffBrief, type HandoffBrief } from "./proof.js";
import { recordRetroWithConsent, type RetroRunRecord } from "./retro.js";
import { classifyRiskByRules, ratchetRisk, validateSliceBrief, type SliceBrief } from "./slice.js";
import { runLocalVerify } from "./verify.js";

export interface CliBuildContext {
  readonly prompt: string;
  readonly attempt: number;
  readonly lastFailure?: string;
  readonly injectRootCauseSkills: boolean;
}

export interface CliBuilderDriver {
  runBuild(ctx: CliBuildContext): Promise<void>;
}

export interface StandaloneRunOptions {
  readonly cwd: string;
  readonly slice: SliceBrief;
  readonly retroPath?: string;
  readonly configPath?: string;
}

export interface StandaloneRunResult {
  readonly status: "ready-for-review" | "escalate";
  readonly headSha: string | null;
  readonly verifyAttempts: number;
  readonly securityCheckRequired: boolean;
  readonly handoff?: HandoffBrief;
  readonly reason?: string;
}

/**
 * Thin non-T3 execution shell over Crucible's pure FC/IS core.
 * Lets any enterprise or local laptop drive build -> verify -> proof using
 * an approved CLI builder without requiring T3 Code.
 */
export async function runStandaloneSlice(
  opts: StandaloneRunOptions,
  driver: CliBuilderDriver,
): Promise<StandaloneRunResult> {
  const startMs = Date.now();
  const validated = validateSliceBrief(opts.slice);
  if (!validated.ok) {
    return {
      status: "escalate",
      headSha: null,
      verifyAttempts: 0,
      securityCheckRequired: false,
      reason: validated.errors.join("; "),
    };
  }

  const trunk = detectTrunkBranch(opts.cwd);
  const adapter = createGenericAdapter(trunk);
  const detected = adapter.detect(opts.cwd);
  const base = validated.brief.base ?? detected.trunk;

  let state = createInitialState({ maxReviewRounds: detected.maxReviewRounds });
  const advance = (ev: Parameters<typeof transition>[1]): readonly StageEffect[] => {
    const res = transition(state, ev);
    if (!res.ok) throw new Error(res.reason);
    state = res.next;
    return res.effects;
  };

  let verifyAttempts = 0;
  // Nothing has changed yet ("No files changed", low).
  let lastRisk = classifyRiskByRules([], []);
  let securityCheckRequired = false;

  const recordEscalationRetro = (reason: string | null): void => {
    if (!opts.retroPath || !opts.configPath) return;
    const rec: RetroRunRecord = {
      runId: `${validated.brief.slug}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      status: "escalate",
      risk: lastRisk.level,
      verifyAttempts,
      reviewRounds: 0,
      crossModel: false,
      securityCheckRan: false,
      triggeredSkills: [],
      tokensInput: 0,
      tokensCached: 0,
      tokensOutput: 0,
      durationMs: Date.now() - startMs,
      ...(reason ? { escalationReason: reason } : {}),
    };
    recordRetroWithConsent(rec, { retroPath: opts.retroPath, configPath: opts.configPath });
  };

  advance({ type: "SLICE_ACCEPTED" });
  const liveness = checkBaseLiveness(opts.cwd, base, detected.trunk);
  // Pinned before the first build runs any PR code: every round diffs against this commit and
  // reuses its base-side risk, whatever that code later does to the base ref or the git config.
  const pinned = liveness.ok ? adapter.pinBase(opts.cwd, base) : { ok: false as const, error: liveness.reason };
  advance(pinned.ok ? { type: "PREFLIGHT_OK", baseLive: true } : { type: "PREFLIGHT_FAILED", reason: pinned.error });
  if (!pinned.ok) {
    recordEscalationRetro(pinned.error);
    return {
      status: "escalate",
      headSha: null,
      verifyAttempts: 0,
      securityCheckRequired: false,
      reason: pinned.error,
    };
  }
  const pinnedBase = pinned.value;

  let lastFailure: string | undefined;
  let injectRootCauseSkills = false;

  while (state.stage === "BUILD") {
    const attempt = verifyAttempts + 1;
    const promptParts = [
      `Implement slice "${validated.brief.slug}": ${validated.brief.outcome}. Base: ${base}. Write .crucible/proof/<HEAD>/proof.json.`,
    ];
    if (lastFailure) {
      promptParts.push(`Previous attempt failed:\n${lastFailure}`);
    }
    if (injectRootCauseSkills) {
      promptParts.push(
        "Root-cause debugging required: diagnose the underlying cause before editing; do not patch symptoms.",
      );
    }

    await driver.runBuild({
      prompt: promptParts.join("\n\n"),
      attempt,
      ...(lastFailure ? { lastFailure } : {}),
      injectRootCauseSkills,
    });

    // The build ran PR code: refuse a base it could have rewritten or pruned.
    const tampered = checkPinnedBase(opts.cwd, pinnedBase.sha);
    if (tampered !== undefined) {
      securityCheckRequired = true;
      advance({ type: "CIRCUIT_BREAKER", reason: `${tampered}. Escalating instead of classifying the diff.` });
      break;
    }
    const headSha = getHeadSha(opts.cwd);
    const changedFiles = getChangedFiles(opts.cwd, pinnedBase.sha);
    lastRisk = ratchetRisk(lastRisk, adapter.classifyRisk(changedFiles, detected, { cwd: opts.cwd, base: pinnedBase }));
    advance({ type: "BUILD_COMPLETED", headSha, highRiskTouched: lastRisk.level === "high" });

    verifyAttempts++;
    const cmds = adapter.resolveVerifyCmds(validated.brief, detected);
    const verify = runLocalVerify(
      opts.cwd,
      headSha,
      cmds,
      detected.verifyTimeoutMs !== undefined ? { timeoutMs: detected.verifyTimeoutMs } : undefined,
    );
    if (!verify.passed) {
      const failResult = verify.results.find((r) => !r.passed);
      const failDetail = failResult
        ? failResult.failureTail
          ? `${failResult.cmd}\n${failResult.failureTail}`
          : failResult.cmd
        : "verify failed";
      const effects = advance({ type: "VERIFY_FAILED", reason: failResult?.cmd ?? "verify failed" });
      lastFailure = failDetail;
      injectRootCauseSkills = effects.some((e) => e.type === "INJECT_ROOT_CAUSE_SKILLS");
      continue;
    }
    advance({ type: "VERIFY_PASSED" });

    const proof = loadAndValidateProof(opts.cwd, headSha, buildSurfacePolicy(changedFiles, detected));
    if (!proof.ok || !proof.bundle) {
      const reason = proof.errors.join("; ");
      const effects = advance({ type: "PROOF_FAILED", reason });
      lastFailure = `Proof validation failed: ${reason}`;
      injectRootCauseSkills = effects.some((e) => e.type === "INJECT_ROOT_CAUSE_SKILLS");
      continue;
    }
    // The verify commands are PR code too.
    const tamperedByVerify = checkPinnedBase(opts.cwd, pinnedBase.sha);
    if (tamperedByVerify !== undefined) {
      securityCheckRequired = true;
      advance({ type: "CIRCUIT_BREAKER", reason: `${tamperedByVerify}. Escalating instead of classifying the diff.` });
      break;
    }
    const proofEffects = advance({ type: "PROOF_PASSED", proofSha: proof.bundle.sha });
    if (proofEffects.some((e) => e.type === "RUN_SECURITY_CHECK")) {
      securityCheckRequired = true;
    }
  }

  if (state.stage !== "REVIEW") {
    recordEscalationRetro(escalationReasonOf(state));
    return {
      status: "escalate",
      headSha: headShaOf(state),
      verifyAttempts,
      securityCheckRequired: securityCheckRequired || lastRisk.level === "high",
      reason: escalationReasonOf(state) ?? "Escalated before review",
    };
  }

  const headSha = state.headSha;

  const finalProof = loadAndValidateProof(
    opts.cwd,
    headSha,
    buildSurfacePolicy(getChangedFiles(opts.cwd, pinnedBase.sha), detected),
  );
  const handoff = renderHandoffBrief({
    headSha,
    base,
    risk: lastRisk,
    verifyPassed: true,
    hasVerifyCmds: adapter.resolveVerifyCmds(validated.brief, detected).length > 0,
    proof: finalProof,
    prTemplatePath: detected.prTemplate,
  });

  return {
    status: "ready-for-review",
    headSha,
    verifyAttempts,
    securityCheckRequired: securityCheckRequired || lastRisk.level === "high",
    handoff,
  };
}
