import { createGenericAdapter } from "../src/adapters/generic.js";
import { checkBaseLiveness, detectTrunkBranch, getChangedFiles, getHeadSha } from "../src/core/git.js";
import { createInitialState, transition } from "../src/core/graph.js";
import { loadAndValidateProof, renderHandoffBrief } from "../src/core/proof.js";
import {
  appendRetroRecord,
  type RetroRunRecord,
} from "../src/core/retro.js";
import {
  runReviewLoop,
  type ModelSpec,
  type ReviewSubmission,
} from "../src/core/review.js";
import {
  formatCompactCatalog,
  loadSkillCatalog,
  selectStepSkills,
} from "../src/core/skills.js";
import { validateSliceBrief, type SliceBrief } from "../src/core/slice.js";
import { runLocalVerify } from "../src/core/verify.js";

/**
 * Minimal ambient shape of T3 Code's durable workflow runtime.
 * At runtime, T3 injects the global `T3` object when loading `~/.t3/workflows/*.ts`.
 */
interface T3AgentSpec {
  readonly brief: string;
  readonly model: { readonly instanceId: string; readonly model: string };
  readonly project: string;
  readonly environment?: string;
  readonly thread?: string;
  readonly runtimeMode?: "full-access";
}

interface T3Runtime {
  workflow<P, R>(
    name: string,
    opts: { readonly version: number },
    body: (ctx: {
      readonly payload: P;
      step<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
      agent<T>(name: string, spec: T3AgentSpec): Promise<{ readonly threadId: string; readonly output: T }>;
    }) => Promise<R>,
  ): unknown;
}

declare const T3: T3Runtime;

export interface ChangeWorkflowPayload {
  readonly cwd: string;
  readonly project: string;
  readonly slice: SliceBrief;
  readonly builder?: ModelSpec;
  readonly escalationBuilder?: ModelSpec;
  readonly reviewers?: readonly ModelSpec[];
  readonly skillDirs?: readonly string[];
  readonly retroPath?: string;
  readonly environment?: string;
}

/**
 * First-class T3 durable workflow for a single vertical slice.
 * Runs the deterministic outer loop (graph.ts) and dispatches multi-model,
 * multi-machine agent steps via T3.agent.
 */
export default typeof T3 !== "undefined"
  ? T3.workflow<ChangeWorkflowPayload, { readonly status: string; readonly verdict: string; readonly brief: string }>(
      "crucible-change",
      { version: 1 },
      async (ctx) => {
        const startMs = Date.now();
        const { payload } = ctx;
        const validated = validateSliceBrief(payload.slice);
        if (!validated.ok) {
          throw new Error(`Invalid SliceBrief: ${validated.errors.join("; ")}`);
        }

        const builder = payload.builder ?? { provider: "antigravity", model: "gemini-4-neon" };
        const escalationBuilder = payload.escalationBuilder ?? {
          provider: "claudeHub",
          model: "claude-opus-5-5",
        };
        const reviewers = payload.reviewers ?? [
          { provider: "codexHub", model: "gpt-6.2-sol" },
          { provider: "claudeHub", model: "claude-opus-5-5" },
        ];

        const trunk = detectTrunkBranch(payload.cwd);
        const adapter = createGenericAdapter(trunk);
        const detected = adapter.detect(payload.cwd);
        const base = validated.brief.base ?? detected.trunk;

        let state = createInitialState({ maxReviewRounds: detected.maxReviewRounds });
        const advance = (ev: Parameters<typeof transition>[1]) => {
          const res = transition(state, ev);
          if (!res.ok) throw new Error(res.reason);
          return res.next;
        };

        state = advance({ type: "SLICE_ACCEPTED" });

        const liveness = await ctx.step("preflight", () =>
          checkBaseLiveness(payload.cwd, base, detected.trunk),
        );
        state = advance(
          liveness.ok
            ? { type: "PREFLIGHT_OK", baseLive: true }
            : { type: "PREFLIGHT_FAILED", reason: liveness.reason },
        );
        if (state.stage === "ESCALATE_HUMAN") {
          return { status: "escalate", verdict: "Needs an engineer", brief: liveness.reason };
        }

        const catalog = loadSkillCatalog(payload.skillDirs ?? []);
        const triggeredSkills = new Set<string>();
        let builderThreadId: string | undefined;
        let verifyAttempts = 0;

        // Build → Verify → Proof bounded loop
        while (state.stage === "BUILD") {
          const activeModel = state.verifyFailures >= 2 ? escalationBuilder : builder;
          const stepSkills = selectStepSkills(
            state.verifyFailures >= 2 ? "fixRetry2" : "build",
            validated.brief.skills ?? [],
            catalog,
          );
          for (const s of stepSkills) triggeredSkills.add(s.name);

          const buildBrief = [
            `Implement slice "${validated.brief.slug}": ${validated.brief.outcome}`,
            `Target base: ${base}. Write a SHA-pinned proof bundle at .crucible/proof/<HEAD>/proof.json.`,
            stepSkills.length > 0
              ? `\n## Active Skills\n${stepSkills.map((s) => `### ${s.name}\n${s.body}`).join("\n\n")}`
              : "",
            catalog.length > 0 ? `\n## Skill Catalog (pull on demand)\n${formatCompactCatalog(catalog)}` : "",
          ]
            .filter(Boolean)
            .join("\n");

          const buildRes = await ctx.agent(`build-${verifyAttempts + 1}`, {
            brief: buildBrief,
            model: { instanceId: activeModel.provider, model: activeModel.model },
            project: payload.project,
            ...(payload.environment ? { environment: payload.environment } : {}),
            ...(builderThreadId && state.verifyFailures < 2 ? { thread: builderThreadId } : {}),
            runtimeMode: "full-access",
          });
          builderThreadId = buildRes.threadId;

          const headSha = getHeadSha(payload.cwd);
          const changed = getChangedFiles(payload.cwd, base);
          const risk = adapter.classifyRisk(changed, detected);
          state = advance({ type: "BUILD_COMPLETED", headSha, highRiskTouched: risk.level === "high" });

          verifyAttempts++;
          const verify = await ctx.step(`verify-${verifyAttempts}`, () =>
            runLocalVerify(payload.cwd, headSha, adapter.resolveVerifyCmds(validated.brief, detected)),
          );
          if (!verify.passed) {
            const firstFail = verify.results.find((r) => !r.passed);
            state = advance({ type: "VERIFY_FAILED", reason: firstFail?.cmd ?? "verify failed" });
            continue;
          }
          state = advance({ type: "VERIFY_PASSED" });

          const proof = await ctx.step(`proof-${verifyAttempts}`, () =>
            loadAndValidateProof(payload.cwd, headSha),
          );
          if (!proof.ok || !proof.bundle) {
            state = advance({ type: "PROOF_FAILED", reason: proof.errors.join("; ") });
            continue;
          }
          state = advance({ type: "PROOF_PASSED", proofSha: proof.bundle.sha });
        }

        if (state.stage !== "REVIEW" || !state.headSha) {
          return {
            status: "escalate",
            verdict: "Needs an engineer",
            brief: state.escalationReason ?? "Escalated before review",
          };
        }

        const initialProof = loadAndValidateProof(payload.cwd, state.headSha);
        const changed = getChangedFiles(payload.cwd, base);
        const risk = adapter.classifyRisk(changed, detected);

        const reviewOutcome = await runReviewLoop(
          {
            base,
            initialHeadSha: state.headSha,
            initialProof: initialProof.bundle!,
            brief: validated.brief,
            risk,
            builder,
            availableReviewers: reviewers,
            maxRounds: detected.maxReviewRounds,
          },
          {
            async runReviewer(packet) {
              const rev = await ctx.agent<ReviewSubmission>(`review-r${packet.round}`, {
                brief: `Review ${packet.diffRange} (${packet.isDelta ? "delta" : "full"}) for ${packet.brief.outcome}. Return strict 4-class JSON.`,
                model: {
                  instanceId: packet.reviewerSelection.reviewer.provider,
                  model: packet.reviewerSelection.reviewer.model,
                },
                project: payload.project,
                runtimeMode: "full-access",
              });
              return rev.output;
            },
            async applyFixes(findings) {
              await ctx.agent("review-fix", {
                brief: `Fix blocking review findings and refresh .crucible/proof/<HEAD>/proof.json:\n${JSON.stringify(findings, null, 2)}`,
                model: { instanceId: builder.provider, model: builder.model },
                project: payload.project,
                ...(builderThreadId ? { thread: builderThreadId } : {}),
                runtimeMode: "full-access",
              });
              const newHeadSha = getHeadSha(payload.cwd);
              const refreshed = loadAndValidateProof(payload.cwd, newHeadSha);
              if (!refreshed.ok || !refreshed.bundle) {
                throw new Error(`Missing refreshed proof after review fix: ${refreshed.errors.join("; ")}`);
              }
              return { newHeadSha, newProof: refreshed.bundle };
            },
          },
        );

        const finalSha = getHeadSha(payload.cwd);
        const finalProof = loadAndValidateProof(payload.cwd, finalSha);
        const brief = renderHandoffBrief({
          headSha: finalSha,
          base,
          risk,
          verifyPassed: true,
          hasVerifyCmds: adapter.resolveVerifyCmds(validated.brief, detected).length > 0,
          proof: finalProof,
        });

        if (payload.retroPath) {
          const retroRecord: RetroRunRecord = {
            runId: `${validated.brief.slug}-${Date.now()}`,
            timestamp: new Date().toISOString(),
            status: reviewOutcome.status,
            risk: risk.level,
            verifyAttempts,
            reviewRounds:
              reviewOutcome.status === "approved"
                ? reviewOutcome.record.roundsUsed
                : reviewOutcome.roundsUsed,
            crossModel: reviewOutcome.status === "approved" ? reviewOutcome.record.crossModel : false,
            securityCheckRan:
              reviewOutcome.status === "approved" ? reviewOutcome.record.securityCheckRan : false,
            triggeredSkills: [...triggeredSkills],
            tokensInput: 0,
            tokensCached: 0,
            tokensOutput: 0,
            durationMs: Date.now() - startMs,
            ...(reviewOutcome.status === "escalate" ? { escalationReason: reviewOutcome.reason } : {}),
          };
          appendRetroRecord(payload.retroPath, retroRecord);
        }

        return {
          status: reviewOutcome.status,
          verdict: reviewOutcome.status === "approved" ? brief.verdict : "Needs an engineer",
          brief: brief.markdown,
        };
      },
    )
  : null;
