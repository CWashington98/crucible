import { createGenericAdapter } from "../adapters/generic.js";
import { checkBaseLiveness, detectTrunkBranch, getChangedFiles, getHeadSha } from "../core/git.js";
import { createInitialState, transition } from "../core/graph.js";
import { loadAndValidateProof, renderHandoffBrief } from "../core/proof.js";
import { appendRetroRecord, type RetroRunRecord } from "../core/retro.js";
import {
  ALLOWED_FINDING_CLASSES,
  runReviewLoop,
  type ModelSpec,
  type ReviewPacket,
  type ReviewSubmission,
} from "../core/review.js";
import { formatCompactCatalog, loadSkillCatalog, selectStepSkills } from "../core/skills.js";
import { validateSliceBrief, type SliceBrief } from "../core/slice.js";
import { runLocalVerify } from "../core/verify.js";

/**
 * Minimal ambient shape of T3 Code's durable workflow runtime.
 * At runtime, T3 injects the global `T3` object when loading compiled workflows.
 */
interface T3AgentSpec {
  readonly brief: string;
  readonly model: { readonly instanceId: string; readonly model: string };
  readonly project: string;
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
  readonly builder: ModelSpec;
  readonly reviewers: readonly ModelSpec[];
  readonly escalationBuilder?: ModelSpec;
  readonly skillDirs?: readonly string[];
  readonly retroPath?: string;
  readonly environment?: string;
}

function modelKey(m: ModelSpec): string {
  return `${m.provider}/${m.model}`;
}

export function buildReviewerPrompt(packet: ReviewPacket): string {
  return [
    `# Independent Review (Round ${packet.round})`,
    `Review ONLY diff range \`${packet.diffRange}\` (${packet.isDelta ? "delta since last review + open findings" : "full slice diff"}).`,
    `Expected reviewedSha: \`${packet.headSha}\``,
    `Outcome: ${packet.brief.outcome}`,
    `Risk: ${packet.risk.level} (${packet.risk.reason})`,
    `\n## Attached Proof Bundle (SHA ${packet.proof.sha})\n${JSON.stringify(packet.proof, null, 2)}`,
    packet.openFindings.length > 0
      ? `\n## Open Findings Ledger\n${JSON.stringify(packet.openFindings, null, 2)}`
      : "",
    `\n## Required JSON Response`,
    `Return JSON with keys: reviewedSha (must equal "${packet.headSha}"), verdict ("approve" | "request_changes"), falsificationChecks (at least 2 concrete checks), findings (each with id, class in [${ALLOWED_FINDING_CLASSES.join(", ")}], file, line, summary, trigger).`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * First-class T3 durable workflow for a single vertical slice.
 * Runs the deterministic outer loop (graph.ts) and dispatches multi-model
 * agent steps via T3.agent.
 */
export default typeof T3 !== "undefined"
  ? T3.workflow<ChangeWorkflowPayload, { readonly status: string; readonly verdict: string; readonly brief: string }>(
      "crucible-change",
      { version: 1 },
      async (ctx) => {
        const startMs = Date.now();
        const { payload } = ctx;

        if (payload.environment) {
          return {
            status: "escalate",
            verdict: "Needs an engineer",
            brief:
              "Remote environment dispatch is not yet supported because local git/verify runs on payload.cwd. Run crucible-change on the target host directly.",
          };
        }

        const validated = validateSliceBrief(payload.slice);
        if (!validated.ok) {
          throw new Error(`Invalid SliceBrief: ${validated.errors.join("; ")}`);
        }
        if (payload.reviewers.length === 0) {
          throw new Error("ChangeWorkflowPayload requires at least one configured reviewer model");
        }

        const builder = payload.builder;
        const escalationBuilder = payload.escalationBuilder ?? builder;
        const reviewers = payload.reviewers;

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
        const threadsByModel = new Map<string, string>();
        let activeBuilder: ModelSpec = builder;
        let verifyAttempts = 0;

        // Build → Verify → Proof bounded loop
        while (state.stage === "BUILD") {
          activeBuilder = state.verifyFailures >= 2 ? escalationBuilder : builder;
          const activeKey = modelKey(activeBuilder);
          const existingThread = threadsByModel.get(activeKey);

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
            model: { instanceId: activeBuilder.provider, model: activeBuilder.model },
            project: payload.project,
            ...(existingThread ? { thread: existingThread } : {}),
            runtimeMode: "full-access",
          });
          threadsByModel.set(activeKey, buildRes.threadId);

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
        let currentRisk = adapter.classifyRisk(changed, detected);
        let lastVerifyPassed = true;
        let fixRound = 0;

        const reviewOutcome = await runReviewLoop(
          {
            base,
            initialHeadSha: state.headSha,
            initialProof: initialProof.bundle!,
            brief: validated.brief,
            risk: currentRisk,
            builder: activeBuilder,
            availableReviewers: reviewers,
            maxRounds: detected.maxReviewRounds,
          },
          {
            async runSecurityCheck(packet) {
              const secRes = await ctx.agent<{ readonly passed: boolean; readonly issues: readonly string[] }>(
                `security-check-r${packet.round}`,
                {
                  brief: `Perform a focused security audit on high-risk diff ${packet.diffRange} (matched: ${packet.risk.matchedHighRiskFiles.join(", ")}). Return JSON { passed: boolean, issues: string[] }.`,
                  model: {
                    instanceId: packet.reviewerSelection.reviewer.provider,
                    model: packet.reviewerSelection.reviewer.model,
                  },
                  project: payload.project,
                  runtimeMode: "full-access",
                },
              );
              return secRes.output;
            },
            async runReviewer(packet) {
              const rev = await ctx.agent<ReviewSubmission>(`review-r${packet.round}`, {
                brief: buildReviewerPrompt(packet),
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
              fixRound++;
              const activeKey = modelKey(activeBuilder);
              const ownerThread = threadsByModel.get(activeKey);
              const fixRes = await ctx.agent(`review-fix-r${fixRound}`, {
                brief: `Fix blocking review findings and refresh .crucible/proof/<HEAD>/proof.json:\n${JSON.stringify(findings, null, 2)}`,
                model: { instanceId: activeBuilder.provider, model: activeBuilder.model },
                project: payload.project,
                ...(ownerThread ? { thread: ownerThread } : {}),
                runtimeMode: "full-access",
              });
              threadsByModel.set(activeKey, fixRes.threadId);

              const newHeadSha = getHeadSha(payload.cwd);
              verifyAttempts++;
              const verify = await ctx.step(`verify-fix-${verifyAttempts}`, () =>
                runLocalVerify(
                  payload.cwd,
                  newHeadSha,
                  adapter.resolveVerifyCmds(validated.brief, detected),
                ),
              );
              lastVerifyPassed = verify.passed;
              if (!verify.passed) {
                throw new Error(`Verification failed after review fix on ${newHeadSha}`);
              }

              const refreshed = loadAndValidateProof(payload.cwd, newHeadSha);
              if (!refreshed.ok || !refreshed.bundle) {
                throw new Error(`Missing refreshed proof after review fix: ${refreshed.errors.join("; ")}`);
              }

              // Keep explicit graph state and monotonic risk synchronized with fix commit.
              const fixRisk = adapter.classifyRisk(getChangedFiles(payload.cwd, base), detected);
              const riskRank = { low: 0, standard: 1, high: 2 } as const;
              if (riskRank[fixRisk.level] > riskRank[currentRisk.level]) {
                currentRisk = fixRisk;
              } else if (fixRisk.level === "high" && currentRisk.level === "high") {
                currentRisk = {
                  ...fixRisk,
                  matchedHighRiskFiles: [
                    ...new Set([...currentRisk.matchedHighRiskFiles, ...fixRisk.matchedHighRiskFiles]),
                  ],
                };
              }
              state = advance({ type: "REVIEW_FINDINGS", blockingCount: findings.length });
              state = advance({
                type: "BUILD_COMPLETED",
                headSha: newHeadSha,
                highRiskTouched: currentRisk.level === "high",
              });
              state = advance({ type: "VERIFY_PASSED" });
              state = advance({ type: "PROOF_PASSED", proofSha: refreshed.bundle.sha });

              return { newHeadSha, newProof: refreshed.bundle, newRisk: currentRisk };
            },
          },
        );

        const finalSha = getHeadSha(payload.cwd);
        let finalStatus = reviewOutcome.status;
        let finalEscalationReason =
          reviewOutcome.status === "escalate" ? reviewOutcome.reason : undefined;

        if (reviewOutcome.status === "approved") {
          if (finalSha !== reviewOutcome.record.headSha) {
            finalStatus = "escalate";
            finalEscalationReason = `HEAD moved after review approval (${reviewOutcome.record.headSha} -> ${finalSha})`;
          } else {
            state = advance({ type: "REVIEW_APPROVED", reviewedSha: reviewOutcome.record.headSha });
            state = advance({ type: "INTEGRATED" });
            state = advance({ type: "RETRO_RECORDED" });
          }
        }

        const finalProof = loadAndValidateProof(payload.cwd, finalSha);
        const brief = renderHandoffBrief({
          headSha: finalSha,
          base,
          risk: currentRisk,
          verifyPassed: lastVerifyPassed,
          hasVerifyCmds: adapter.resolveVerifyCmds(validated.brief, detected).length > 0,
          proof: finalProof,
        });

        if (payload.retroPath) {
          const retroRecord: RetroRunRecord = {
            runId: `${validated.brief.slug}-${Date.now()}`,
            timestamp: new Date().toISOString(),
            status: finalStatus,
            risk: currentRisk.level,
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
            ...(finalEscalationReason ? { escalationReason: finalEscalationReason } : {}),
          };
          appendRetroRecord(payload.retroPath, retroRecord);
        }

        return {
          status: finalStatus,
          verdict: finalStatus === "approved" ? brief.verdict : "Needs an engineer",
          brief: finalEscalationReason ? `${finalEscalationReason}\n\n${brief.markdown}` : brief.markdown,
        };
      },
    )
  : null;
