import { createGenericAdapter } from "../adapters/generic.js";
import { checkBaseLiveness, detectTrunkBranch, getChangedFiles, getHeadSha } from "./git.js";
import { createInitialState, transition } from "./graph.js";
import { loadAndValidateProof, renderHandoffBrief, type HandoffBrief } from "./proof.js";
import { recordRetroWithConsent, type RetroRunRecord } from "./retro.js";
import { validateSliceBrief, type SliceBrief } from "./slice.js";
import { runLocalVerify } from "./verify.js";

export interface CliBuilderDriver {
  runBuild(prompt: string, attempt: number): Promise<void>;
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
    return { status: "escalate", headSha: null, verifyAttempts: 0, reason: validated.errors.join("; ") };
  }

  const trunk = detectTrunkBranch(opts.cwd);
  const adapter = createGenericAdapter(trunk);
  const detected = adapter.detect(opts.cwd);
  const base = validated.brief.base ?? detected.trunk;

  let state = createInitialState({ maxReviewRounds: detected.maxReviewRounds });
  const advance = (ev: Parameters<typeof transition>[1]) => {
    const res = transition(state, ev);
    if (!res.ok) throw new Error(res.reason);
    return res.next;
  };

  state = advance({ type: "SLICE_ACCEPTED" });
  const liveness = checkBaseLiveness(opts.cwd, base, detected.trunk);
  state = advance(
    liveness.ok
      ? { type: "PREFLIGHT_OK", baseLive: true }
      : { type: "PREFLIGHT_FAILED", reason: liveness.reason },
  );
  if (state.stage === "ESCALATE_HUMAN") {
    return { status: "escalate", headSha: null, verifyAttempts: 0, reason: liveness.reason };
  }

  let verifyAttempts = 0;
  let lastRisk = adapter.classifyRisk([], detected);

  while (state.stage === "BUILD") {
    const attempt = verifyAttempts + 1;
    const prompt = `Implement slice "${validated.brief.slug}": ${validated.brief.outcome}. Base: ${base}. Write .crucible/proof/<HEAD>/proof.json.`;
    await driver.runBuild(prompt, attempt);

    const headSha = getHeadSha(opts.cwd);
    lastRisk = adapter.classifyRisk(getChangedFiles(opts.cwd, base), detected);
    state = advance({ type: "BUILD_COMPLETED", headSha, highRiskTouched: lastRisk.level === "high" });

    verifyAttempts++;
    const cmds = adapter.resolveVerifyCmds(validated.brief, detected);
    const verify = runLocalVerify(opts.cwd, headSha, cmds);
    if (!verify.passed) {
      const failCmd = verify.results.find((r) => !r.passed)?.cmd ?? "verify failed";
      state = advance({ type: "VERIFY_FAILED", reason: failCmd });
      continue;
    }
    state = advance({ type: "VERIFY_PASSED" });

    const proof = loadAndValidateProof(opts.cwd, headSha);
    if (!proof.ok || !proof.bundle) {
      state = advance({ type: "PROOF_FAILED", reason: proof.errors.join("; ") });
      continue;
    }
    state = advance({ type: "PROOF_PASSED", proofSha: proof.bundle.sha });
  }

  const headSha = state.headSha;
  if (state.stage !== "REVIEW" || !headSha) {
    if (opts.retroPath && opts.configPath) {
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
        ...(state.escalationReason ? { escalationReason: state.escalationReason } : {}),
      };
      recordRetroWithConsent(rec, { retroPath: opts.retroPath, configPath: opts.configPath });
    }
    return {
      status: "escalate",
      headSha,
      verifyAttempts,
      reason: state.escalationReason ?? "Escalated before review",
    };
  }

  const finalProof = loadAndValidateProof(opts.cwd, headSha);
  const handoff = renderHandoffBrief({
    headSha,
    base,
    risk: lastRisk,
    verifyPassed: true,
    hasVerifyCmds: adapter.resolveVerifyCmds(validated.brief, detected).length > 0,
    proof: finalProof,
  });

  return { status: "ready-for-review", headSha, verifyAttempts, handoff };
}
