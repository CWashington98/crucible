import { homedir } from "node:os";
import { join } from "node:path";
import { createGenericAdapter } from "../adapters/generic.js";
import { effortDirective, resolveEffort } from "../core/effort.js";
import {
  checkBaseLiveness,
  checkPinnedBase,
  detectTrunkBranch,
  getChangedFiles,
  getHeadSha,
  prepareReviewPatch,
  resolveWorkflowProject,
} from "../core/git.js";
import {
  createInitialState,
  escalationReasonOf,
  headShaOf,
  needsSecurityCheck,
  transition,
} from "../core/graph.js";
import { buildSurfacePolicy, loadAndValidateProof, renderHandoffBrief } from "../core/proof.js";
import { queryT3TokensReadOnly } from "../core/report.js";
import {
  normalizePrincipleDecisions,
  recordRetroWithConsent,
  type RetroRunRecord,
} from "../core/retro.js";
import {
  ALLOWED_FINDING_CLASSES,
  buildReviewPacket,
  CATCHABLE_BY_VALUES,
  reviewDiffRange,
  selectReviewer,
  validateReviewSubmission,
  type CatchableBy,
  type LedgerEntry,
  type ModelSpec,
  type ReviewPacket,
  type ReviewPatch,
  type ReviewSubmission,
} from "../core/review.js";
import {
  formatCompactCatalog,
  getBundledPrinciplesDir,
  loadSkillCatalogWithSources,
  PRINCIPLE_POLICY,
  selectPolicySkills,
  type PolicySkillSelection,
  type SkillEntry,
  type SkillSourceDir,
  type SkillTrigger,
} from "../core/skills.js";
import { classifyRiskByRules, formatHighRiskMatches, ratchetRisk, validateSliceBrief, type SliceBrief } from "../core/slice.js";
import { runLocalVerify } from "../core/verify.js";

/**
 * Ambient types for T3 Code's durable workflow runtime (Effect + Schema globals).
 * At runtime, T3 injects T3, Effect, and Schema when loading ~/.t3/workflows/*.js|ts.
 */
interface T3Effect<A> {
  [Symbol.iterator](): Generator<T3Effect<A>, A, unknown>;
}

interface T3SchemaApi {
  readonly String: unknown;
  readonly Number: unknown;
  readonly Boolean: unknown;
  readonly Unknown: unknown;
  Struct(fields: Record<string, unknown>): unknown;
  Array(item: unknown): unknown;
  optional(schema: unknown): unknown;
}

interface T3EffectApi {
  gen<A>(fn: () => Generator<T3Effect<unknown>, A, unknown>): T3Effect<A>;
  sync<A>(fn: () => A): T3Effect<A>;
  promise<A>(fn: () => Promise<A>): T3Effect<A>;
}

interface T3AgentSpecBase {
  readonly brief: string;
  readonly returns: unknown;
  readonly timeout?: string;
}

export interface T3NewThreadSpec extends T3AgentSpecBase {
  readonly thread?: never;
  readonly model?: { readonly instanceId: string; readonly model: string };
  readonly project?: string;
  readonly runtimeMode?: "full-access";
}

export interface T3ResumeThreadSpec extends T3AgentSpecBase {
  readonly thread: string;
  readonly model?: never;
  readonly project?: never;
  readonly runtimeMode?: never;
}

export type T3AgentSpec = T3NewThreadSpec | T3ResumeThreadSpec;

interface T3Runtime {
  workflow<P, R>(
    name: string,
    opts: { readonly version: number; readonly payload: unknown },
    body: (input: P) => T3Effect<R>,
  ): unknown;
  step<A>(name: string, opts: { readonly returns: unknown }, body: T3Effect<A>): T3Effect<A>;
  agent<A>(name: string, spec: T3AgentSpec): T3Effect<T3AgentResult<A>>;
}

/**
 * T3.agent() resolves to `{ outcome, value, thread: { threadId } }`. The legacy
 * top-level `threadId` is still tolerated so older runtimes and fakes keep working.
 */
interface T3AgentResult<A> {
  readonly outcome?: unknown;
  readonly value: A;
  readonly thread?: string | { readonly threadId?: string; readonly id?: string };
  readonly threadId?: string;
}

/**
 * Reads the thread an agent step ran in. T3 returns `thread: { threadId }`; `thread.id`,
 * a bare `thread` string and a top-level `threadId` are tolerated for older runtimes and fakes.
 */
export function extractThreadId(res: {
  readonly thread?: string | { readonly threadId?: string; readonly id?: string } | undefined;
  readonly threadId?: string | undefined;
}): string | undefined {
  const thread = res.thread;
  const candidates = [
    typeof thread === "object" && thread !== null ? thread.threadId : undefined,
    typeof thread === "object" && thread !== null ? thread.id : undefined,
    typeof thread === "string" ? thread : undefined,
    res.threadId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

declare const T3: T3Runtime;
declare const Effect: T3EffectApi;
declare const Schema: T3SchemaApi;

export interface ChangeWorkflowPayload {
  readonly cwd: string;
  /** T3 project ID, or a path. Defaults to the main repo root of `cwd`; linked-worktree paths are mapped to it. */
  readonly project?: string;
  readonly slug: string;
  readonly outcome: string;
  readonly base?: string;
  readonly verifyCmds?: readonly string[];
  readonly scopePaths?: readonly string[];
  readonly skills?: readonly string[];
  readonly builderProvider: string;
  readonly builderModel: string;
  readonly escalationBuilderProvider?: string;
  readonly escalationBuilderModel?: string;
  readonly reviewerProvider: string;
  readonly reviewerModel: string;
  readonly skillDirs?: readonly string[];
  readonly retroPath?: string;
  readonly t3DbPath?: string;
  readonly environment?: string;
}

const PRINCIPLE_SKILL_NAMES: ReadonlySet<string> = new Set(PRINCIPLE_POLICY.map((p) => p.skill));

const PROOF_SCHEMA_HINT =
  'Proof JSON schema: { "sha": "<full 40-char HEAD SHA>", "summary": ["plain-English bullet"], "artifacts": [{ "kind": "command_trace", "cmd": "...", "exitCode": 0, "output": "..." }], "notCovered": ["..."] }. Allowed artifact kinds: "command_trace" (exitCode MUST be 0; "output": "" is valid for silent commands like `tsc --noEmit` or `go vet`), "red_green" ({ "kind": "red_green", "testCmd": "...", "baseExitCode": 1, "headExitCode": 0 } — use this for RED->GREEN traces instead of exitCode: 1 command_trace), or "media" ({ "kind": "media", "path": "...", "caption": "..." }). Surface artifacts, required when the diff touches the matching surface in .crucible.json: "model_check" ({ "kind": "model_check", "tool": "...", "statesVisited": 120, "invariantsChecked": 4, "passed": true } — for stateful files), "mutation" ({ "kind": "mutation", "tool": "...", "mutantsTotal": 20, "mutantsKilled": 19, "scorePct": 95, "files": ["src/core/x.ts"] } — for changed core/stateful files when mutation testing is enabled; mutantsKilled <= mutantsTotal), "live_trace" ({ "kind": "live_trace", "surface": "http" | "browser" | "mobile" | "cli", "cmd": "...", "status": "200 OK", "assertions": ["what the real run showed"] } — a real server, browser or simulator run; http for api files, browser or mobile for ui/mobile files), and "measurement" ({ "kind": "measurement", "metric": "...", "before": 120, "after": 80, "unit": "ms" } — a real before/after number). ui and mobile files need a "media" screenshot/recording or a browser/mobile live_trace.';

/** Result of the `retro-tokens` step; `error` explains any zeros so they are never silent. */
interface TokenStepResult {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly source: string;
  readonly threadCount: number;
  readonly error?: string;
}

function modelKey(m: ModelSpec): string {
  return `${m.provider}/${m.model}`;
}

/** Payload path first, then the T3_STATE_DB environment override, then T3's default location. */
export function resolveT3DbPath(rawPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = rawPath?.trim() || env.T3_STATE_DB?.trim();
  if (!trimmed) {
    return join(homedir(), ".t3", "userdata", "statev2.sqlite");
  }
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

/** Principle leaves that apply to this diff, rendered for a prompt. Empty string when none, so prompts stay unchanged. */
export function renderActiveSkills(skills: readonly SkillEntry[]): string {
  if (skills.length === 0) return "";
  return `\n## Active Skills\n${skills.map((s) => `### ${s.name}\n${s.body}`).join("\n\n")}`;
}

const PRINCIPLE_DECISIONS_HINT =
  'Optionally add principleDecisions: an array of short strings (max 200 characters each), one per principle you applied or found broken.';

const CATCHABLE_BY_DESCRIPTIONS: Readonly<Record<CatchableBy, string>> = {
  type: "stricter TypeScript types, branded primitives, or discriminated unions",
  lint: "static lint rule, AST check, or repo guard script",
  test: "unit, property, or integration test",
  runtime: "boundary schema validation or runtime assertion",
  structure: "module/layer boundary or explicit state-machine invariant",
  none: "required judgment and could not be caught deterministically",
};

/**
 * How an agent reads a computed patch. Agents must not recompute the diff in the repository: code
 * from the change has run there and can make `git diff` show something else (a hook's background
 * child can rewrite history after Crucible's last check and undo it after review).
 */
export function describeReviewPatch(patch: ReviewPatch): string {
  return [
    `The change is in the patch file \`${patch.path}\` (sha256 \`${patch.sha256}\`, ${patch.bytes} bytes, ${patch.files.length} file(s): ${patch.files.slice(0, 20).join(", ")}${patch.files.length > 20 ? ", …" : ""}). Crucible computed it from \`${patch.range}\` with replace refs, grafts, external diff programs and textconv turned off.`,
    `Check the file's sha256 before you read it, and stop with a finding if it doesn't match. Judge the change only from this patch: do not run \`git diff\`, \`git log\` or \`git show\` in the repository to find the change, because code from this change has run there and can alter what git shows. You may read repository files for context.`,
  ].join(" ");
}

export function buildReviewerPrompt(
  packet: ReviewPacket,
  opts: { readonly skills?: readonly SkillEntry[] } = {},
): string {
  const skills = opts.skills ?? [];
  return [
    `# Independent Review (Round ${packet.round})`,
    packet.patch
      ? `Review ONLY the ${packet.isDelta ? "delta since the last review (plus the open findings)" : "full slice diff"} \`${packet.diffRange}\`. ${describeReviewPatch(packet.patch)}`
      : `Review ONLY diff range \`${packet.diffRange}\` (${packet.isDelta ? "delta since last review + open findings" : "full slice diff"}).`,
    `Expected reviewedSha: \`${packet.headSha}\``,
    `Outcome: ${packet.brief.outcome}`,
    `Risk: ${packet.risk.level} (${packet.risk.reason})`,
    `\n## Attached Proof Bundle (SHA ${packet.proof.sha})\n${JSON.stringify(packet.proof, null, 2)}`,
    packet.openFindings.length > 0
      ? `\n## Open Findings Ledger\n${JSON.stringify(packet.openFindings, null, 2)}`
      : "",
    skills.length > 0
      ? `${renderActiveSkills(skills)}\n\nJudge the diff against these principles. A clear violation is a blocking finding of class workaround_or_implicit_state, correctness_bug, or caller_or_contract_break, with a concrete trigger. ${PRINCIPLE_DECISIONS_HINT}`
      : "",
    `\n## Required JSON Response`,
    `Submit structured result with: reviewedSha (must equal "${packet.headSha}"), verdict ("approve" or "request_changes"), falsificationChecks (at least 2 concrete checks), findings (array of { id, class in [${ALLOWED_FINDING_CLASSES.join(", ")}], file, line, summary, trigger, catchableBy in [${CATCHABLE_BY_VALUES.join(", ")}] }), and optional nits (array of strings). On every blocking finding, tag \`catchableBy\` with the deterministic guard that could have caught it before review:`,
    ...CATCHABLE_BY_VALUES.map((k) => `- \`${k}\`: ${CATCHABLE_BY_DESCRIPTIONS[k]}`),
    `Put non-blocking observations in \`nits\`; leave \`findings: []\` when approving. Findings are blocking only. Do NOT edit tracked repo files.`,
  ]
    .filter(Boolean)
    .join("\n");
}

const STRANGLER_FIG_HINT =
  "Strangler-fig mode is enabled: if this slice touches a legacy file over 1,000 LOC or an untyped boundary, extract only the pure decision logic you need into a small tested core module first, then wire the legacy caller cleanly instead of growing the monolith.";

export function createCrucibleChangeWorkflow(): unknown {
  const PayloadSchema = Schema.Struct({
    cwd: Schema.String,
    project: Schema.optional(Schema.String),
    slug: Schema.String,
    outcome: Schema.String,
    base: Schema.optional(Schema.String),
    verifyCmds: Schema.optional(Schema.Array(Schema.String)),
    scopePaths: Schema.optional(Schema.Array(Schema.String)),
    skills: Schema.optional(Schema.Array(Schema.String)),
    builderProvider: Schema.String,
    builderModel: Schema.String,
    escalationBuilderProvider: Schema.optional(Schema.String),
    escalationBuilderModel: Schema.optional(Schema.String),
    reviewerProvider: Schema.String,
    reviewerModel: Schema.String,
    skillDirs: Schema.optional(Schema.Array(Schema.String)),
    retroPath: Schema.optional(Schema.String),
    t3DbPath: Schema.optional(Schema.String),
    environment: Schema.optional(Schema.String),
  });

  const BuildResultSchema = Schema.Struct({
    ok: Schema.Boolean,
    summary: Schema.String,
    principleDecisions: Schema.optional(Schema.Array(Schema.String)),
  });

  const SecurityResultSchema = Schema.Struct({
    passed: Schema.Boolean,
    issues: Schema.Array(Schema.String),
  });

  const FindingSchema = Schema.Struct({
    id: Schema.String,
    class: Schema.String,
    file: Schema.String,
    line: Schema.Number,
    summary: Schema.String,
    trigger: Schema.String,
    catchableBy: Schema.optional(Schema.String),
  });

  const ReviewResultSchema = Schema.Struct({
    reviewedSha: Schema.String,
    verdict: Schema.String,
    falsificationChecks: Schema.Array(Schema.String),
    findings: Schema.Array(FindingSchema),
    nits: Schema.optional(Schema.Array(Schema.String)),
    principleDecisions: Schema.optional(Schema.Array(Schema.String)),
  });

  const TokenTotalsSchema = Schema.Struct({
    input: Schema.Number,
    cached: Schema.Number,
    output: Schema.Number,
    source: Schema.String,
    threadCount: Schema.Number,
    error: Schema.optional(Schema.String),
  });

  return T3.workflow<
    ChangeWorkflowPayload,
    { readonly status: string; readonly verdict: string; readonly headSha: string | null; readonly brief: string }
  >(
    "crucible-change",
    { version: 5, payload: PayloadSchema },
    (payload) =>
      Effect.gen(function* () {
        const startMs = (yield* T3.step(
          "run-start",
          { returns: Schema.Number },
          Effect.sync(() => Date.now()),
        )) as number;

        if (payload.environment) {
          return {
            status: "escalate",
            verdict: "Needs an engineer",
            headSha: null,
            brief:
              "Remote environment dispatch is not yet supported because local git/verify runs on payload.cwd. Run crucible-change on the target host directly.",
          };
        }

        const sliceInput: SliceBrief = {
          slug: payload.slug,
          outcome: payload.outcome,
          ...(payload.base ? { base: payload.base } : {}),
          ...(payload.verifyCmds ? { verifyCmds: payload.verifyCmds } : {}),
          ...(payload.scopePaths ? { scopePaths: payload.scopePaths } : {}),
          ...(payload.skills ? { skills: payload.skills } : {}),
        };
        const validated = validateSliceBrief(sliceInput);
        if (!validated.ok) {
          throw new Error(`Invalid SliceBrief: ${validated.errors.join("; ")}`);
        }

        const builder: ModelSpec = { provider: payload.builderProvider, model: payload.builderModel };
        const escalationBuilder: ModelSpec =
          payload.escalationBuilderProvider && payload.escalationBuilderModel
            ? { provider: payload.escalationBuilderProvider, model: payload.escalationBuilderModel }
            : builder;
        const reviewerSpec: ModelSpec = { provider: payload.reviewerProvider, model: payload.reviewerModel };

        const trunk = detectTrunkBranch(payload.cwd);
        const adapter = createGenericAdapter(trunk);
        const detected = adapter.detect(payload.cwd);
        const base = validated.brief.base ?? detected.trunk;

        let state = createInitialState({ maxReviewRounds: detected.maxReviewRounds });
        const advance = (ev: Parameters<typeof transition>[1]) => {
          const res = transition(state, ev);
          if (!res.ok) throw new Error(res.reason);
          state = res.next;
          return res.effects;
        };

        advance({ type: "SLICE_ACCEPTED" });

        const preflight = (yield* T3.step(
          "preflight",
          { returns: Schema.Unknown },
          Effect.sync(() => {
            const liveness = checkBaseLiveness(payload.cwd, base, detected.trunk);
            return {
              // Pinned in this step, before the first build runs any PR code: every round diffs
              // against this commit and reuses its base-side risk, whatever that code later does to
              // the base ref or the git config. A resumed run replays the recorded pin.
              pinned: liveness.ok ? adapter.pinBase(payload.cwd, base) : { ok: false as const, error: liveness.reason },
              project: resolveWorkflowProject(payload.cwd, payload.project),
            };
          }),
        )) as {
          readonly pinned: ReturnType<typeof adapter.pinBase>;
          readonly project: string;
        };
        const pinned = preflight.pinned;
        const resolvedProject = preflight.project;

        advance(pinned.ok ? { type: "PREFLIGHT_OK", baseLive: true } : { type: "PREFLIGHT_FAILED", reason: pinned.error });
        if (!pinned.ok) {
          return {
            status: "escalate",
            verdict: "Needs an engineer",
            headSha: null,
            brief: pinned.error,
          };
        }
        const pinnedBase = pinned.value;

        // Precedence: repo skills, then global skills, then the principles bundled with Crucible.
        const skillSources: readonly SkillSourceDir[] = [
          ...(payload.skillDirs
            ? payload.skillDirs.map((dir) => ({ dir, source: "repo" as const }))
            : [
                { dir: join(payload.cwd, ".claude", "skills"), source: "repo" as const },
                { dir: join(homedir(), ".crucible", "skills"), source: "global" as const },
              ]),
          { dir: getBundledPrinciplesDir(), source: "bundled" as const },
        ];
        const catalog = loadSkillCatalogWithSources(skillSources);
        const triggeredSkills = new Set<string>();
        const activePrinciples = new Set<string>();
        const principleDecisions: string[] = [];
        const recordDecisions = (value: unknown): void => {
          const reported = (value as { readonly principleDecisions?: unknown } | null | undefined)
            ?.principleDecisions;
          principleDecisions.push(...normalizePrincipleDecisions(reported));
        };
        // Skills already sent to each T3 thread, so a resumed thread never gets the same text twice.
        const sentSkillsByThread = new Map<string, Set<string>>();
        const markSkillsSent = (threadId: string | undefined, skills: readonly SkillEntry[]): void => {
          if (!threadId) return;
          const sent = sentSkillsByThread.get(threadId) ?? new Set<string>();
          for (const s of skills) sent.add(s.name);
          sentSkillsByThread.set(threadId, sent);
        };
        let latestChangedFiles: readonly string[] = [];
        const selectSkillsFor = (triggers: readonly SkillTrigger[]): readonly SkillEntry[] => {
          const picked = new Map<string, SkillEntry>();
          for (const trigger of triggers) {
            const selection: PolicySkillSelection = selectPolicySkills({
              trigger,
              changedFiles: latestChangedFiles,
              sliceSkills: validated.brief.skills ?? [],
              principles: detected.principles,
              architecture: detected.architecture,
              catalog,
            });
            for (const skill of selection.skills) picked.set(skill.name, skill);
          }
          for (const skill of picked.values()) {
            triggeredSkills.add(skill.name);
            if (PRINCIPLE_SKILL_NAMES.has(skill.name)) activePrinciples.add(skill.name);
          }
          return [...picked.values()];
        };
        const threadsByModel = new Map<string, string>();
        const runThreadIds = new Set<string>();
        const collectThreadId = (threadId: string | undefined): void => {
          const trimmed = threadId?.trim();
          if (trimmed) runThreadIds.add(trimmed);
        };
        let activeBuilder: ModelSpec = builder;
        let verifyAttempts = 0;
        let lastFailure: string | undefined;
        // Nothing has changed yet ("No files changed", low).
        let currentRisk = classifyRiskByRules([], []);

        // Build → Verify → Proof bounded loop
        while (state.stage === "BUILD") {
          activeBuilder = state.verifyFailures >= 2 ? escalationBuilder : builder;
          const activeKey = modelKey(activeBuilder);
          const existingThread = threadsByModel.get(activeKey);
          const selectedSkills = selectSkillsFor([
            state.verifyFailures >= 2 ? "fixRetry2" : "build",
            "statefulDiff",
          ]);
          const alreadySent = existingThread ? sentSkillsByThread.get(existingThread) : undefined;
          const stepSkills = selectedSkills.filter((s) => !alreadySent?.has(s.name));
          const catalogText = existingThread === undefined ? formatCompactCatalog(catalog) : "";

          const buildBrief = [
            `Implement slice "${validated.brief.slug}": ${validated.brief.outcome}`,
            `Working directory: ${payload.cwd}. Target base: ${base}.`,
            `Commit your changes to the current branch and write a SHA-pinned proof bundle at .crucible/proof/<HEAD>/proof.json.`,
            effortDirective(resolveEffort("build", currentRisk.level)),
            detected.stranglerFig ? STRANGLER_FIG_HINT : "",
            PROOF_SCHEMA_HINT,
            lastFailure ? `\n## Previous Attempt Failure\n${lastFailure}` : "",
            renderActiveSkills(stepSkills),
            catalogText ? `\n## Skill Catalog\n${catalogText}` : "",
            stepSkills.some((s) => PRINCIPLE_SKILL_NAMES.has(s.name)) ? PRINCIPLE_DECISIONS_HINT : "",
            `Submit structured result { ok: true, summary: "..." } when done.`,
          ]
            .filter(Boolean)
            .join("\n");

          const buildTimeout = detected.timeouts?.build ? { timeout: detected.timeouts.build } : {};
          const buildRes = (yield* T3.agent(
            `build-${verifyAttempts + 1}`,
            existingThread
              ? {
                  brief: buildBrief,
                  returns: BuildResultSchema,
                  thread: existingThread,
                  ...buildTimeout,
                }
              : {
                  brief: buildBrief,
                  returns: BuildResultSchema,
                  model: { instanceId: activeBuilder.provider, model: activeBuilder.model },
                  project: resolvedProject,
                  runtimeMode: "full-access",
                  ...buildTimeout,
                },
          )) as T3AgentResult<{ readonly ok: boolean; readonly summary: string }>;
          const buildThreadId = extractThreadId(buildRes);
          if (buildThreadId) threadsByModel.set(activeKey, buildThreadId);
          collectThreadId(buildThreadId);
          markSkillsSent(buildThreadId ?? existingThread, stepSkills);
          recordDecisions(buildRes.value);

          const buildCheck = (yield* T3.step(
            `verify-and-proof-${verifyAttempts + 1}`,
            { returns: Schema.Unknown },
            Effect.sync(() => {
              // PR code ran since the last check: refuse a base it could have rewritten or pruned.
              const tampered = checkPinnedBase(payload.cwd, pinnedBase);
              if (tampered !== undefined) return { tampered };
              const sha = getHeadSha(payload.cwd);
              const changedFiles = getChangedFiles(payload.cwd, pinnedBase.sha);
              const risk = adapter.classifyRisk(changedFiles, detected, { cwd: payload.cwd, base: pinnedBase });
              const verify = runLocalVerify(
                payload.cwd,
                sha,
                adapter.resolveVerifyCmds(validated.brief, detected),
                detected.verifyTimeoutMs !== undefined ? { timeoutMs: detected.verifyTimeoutMs } : undefined,
              );
              const proof = verify.passed
                ? loadAndValidateProof(payload.cwd, sha, buildSurfacePolicy(changedFiles, detected))
                : null;
              // The verify commands are PR code too, and they ran after the first check.
              const tamperedByVerify = checkPinnedBase(payload.cwd, pinnedBase);
              if (tamperedByVerify !== undefined) return { tampered: tamperedByVerify };
              return { sha, changedFiles, risk, verify, proof };
            }),
          )) as
            | { readonly tampered: string }
            | {
            readonly tampered?: undefined;
            readonly sha: string;
            readonly changedFiles: readonly string[];
            readonly risk: ReturnType<typeof adapter.classifyRisk>;
            readonly verify: ReturnType<typeof runLocalVerify>;
            readonly proof: ReturnType<typeof loadAndValidateProof> | null;
          };

          if (buildCheck.tampered !== undefined) {
            advance({ type: "CIRCUIT_BREAKER", reason: `${buildCheck.tampered}. Escalating instead of classifying the diff.` });
            break;
          }
          latestChangedFiles = buildCheck.changedFiles;
          currentRisk = ratchetRisk(currentRisk, buildCheck.risk);
          advance({
            type: "BUILD_COMPLETED",
            headSha: buildCheck.sha,
            highRiskTouched: currentRisk.level === "high",
          });
          verifyAttempts++;

          if (!buildCheck.verify.passed) {
            const firstFail = buildCheck.verify.results.find((r) => !r.passed);
            lastFailure = firstFail
              ? `${firstFail.cmd}\n${firstFail.failureTail ?? ""}`.trim()
              : "verify failed";
            advance({ type: "VERIFY_FAILED", reason: firstFail?.cmd ?? "verify failed" });
            continue;
          }
          advance({ type: "VERIFY_PASSED" });

          if (!buildCheck.proof || !buildCheck.proof.ok || !buildCheck.proof.bundle) {
            const errs = buildCheck.proof?.errors.join("; ") ?? "missing proof";
            lastFailure = `Proof validation failed: ${errs}`;
            advance({ type: "PROOF_FAILED", reason: errs });
            continue;
          }
          advance({ type: "PROOF_PASSED", proofSha: buildCheck.proof.bundle.sha });
        }

        if (state.stage !== "REVIEW") {
          return {
            status: "escalate",
            verdict: "Needs an engineer",
            headSha: headShaOf(state),
            brief: escalationReasonOf(state) ?? "Escalated before review",
          };
        }

        // Cross-model delta review loop (directly yielding T3.agent / T3.step Effects)
        const reviewerSelection = selectReviewer(activeBuilder, [reviewerSpec]);
        let currentSha: string = state.headSha;
        let lastReviewedSha: string | null = null;
        let ledger: readonly LedgerEntry[] = [];
        let securityCheckRan = false;
        // sha256 of the last patch handed to the agents; the approval pins it next to the head SHA.
        let reviewedPatchSha256: string | null = null;
        let roundsUsed = 0;
        let finalStatus: "approved" | "escalate" = "escalate";
        let finalEscalationReason: string | undefined =
          detected.maxReviewRounds <= 0 ? "Configured maxReviewRounds must be at least 1" : undefined;
        let lastVerifyPassed = true;

        for (let round = 1; round <= detected.maxReviewRounds; round++) {
          roundsUsed = round;
          const currentProofRes = (yield* T3.step(
            `load-proof-r${round}`,
            { returns: Schema.Unknown },
            Effect.sync(() =>
              loadAndValidateProof(
                payload.cwd,
                currentSha,
                buildSurfacePolicy(latestChangedFiles, detected),
              ),
            ),
          )) as ReturnType<typeof loadAndValidateProof>;
          if (!currentProofRes.ok || !currentProofRes.bundle) {
            finalEscalationReason = `Proof invalid before review round ${round}: ${currentProofRes.errors.join("; ")}`;
            break;
          }

          // Crucible computes the patch the agents review, with its pinned, hardened git, instead of
          // handing them a range to `git diff` in a repository that code from the change has run in.
          const { diffRange: reviewRange } = reviewDiffRange({ round, base: pinnedBase.sha, headSha: currentSha, lastReviewedSha });
          const reviewPatch = (yield* T3.step(
            `review-patch-r${round}`,
            { returns: Schema.Unknown },
            Effect.sync(() => {
              const tampered = checkPinnedBase(payload.cwd, pinnedBase);
              if (tampered !== undefined) return { ok: false as const, error: `${tampered}. Escalating instead of classifying the diff.` };
              return prepareReviewPatch(payload.cwd, reviewRange);
            }),
          )) as ReturnType<typeof prepareReviewPatch>;
          if (!reviewPatch.ok) {
            finalEscalationReason = `Could not prepare the review patch for round ${round}: ${reviewPatch.error}`;
            break;
          }
          reviewedPatchSha256 = reviewPatch.value.sha256;

          const packet = buildReviewPacket({
            round,
            base: pinnedBase.sha,
            headSha: currentSha,
            lastReviewedSha,
            brief: validated.brief,
            risk: currentRisk,
            proof: currentProofRes.bundle,
            ledger,
            reviewerSelection,
            patch: reviewPatch.value,
          });

          if (packet.runSecurityCheck && needsSecurityCheck(state)) {
            const secTimeout = detected.timeouts?.security ? { timeout: detected.timeouts.security } : {};
            const sec = (yield* T3.agent(`security-check-r${round}`, {
              brief: `Perform a focused read-only security audit of the high-risk change ${packet.diffRange} in ${payload.cwd}. ${describeReviewPatch(reviewPatch.value)} (Why each file is high risk: ${formatHighRiskMatches(packet.risk.highRiskMatches).join(" | ")}.) ${effortDirective(resolveEffort("security-check", currentRisk.level))} Submit structured result { passed: boolean, issues: string[] }.`,
              returns: SecurityResultSchema,
              model: {
                instanceId: reviewerSelection.reviewer.provider,
                model: reviewerSelection.reviewer.model,
              },
              project: resolvedProject,
              runtimeMode: "full-access",
              ...secTimeout,
            })) as T3AgentResult<{ readonly passed: boolean; readonly issues: readonly string[] }>;
            collectThreadId(extractThreadId(sec));
            securityCheckRan = true;
            if (!sec.value.passed) {
              finalEscalationReason = `Security check failed: ${sec.value.issues.join("; ")}`;
              break;
            }
            advance({ type: "SECURITY_CHECK_PASSED", checkedSha: currentSha });
          }

          const reviewSkills = selectSkillsFor(["review", "statefulDiff"]);
          const reviewTimeout = detected.timeouts?.review ? { timeout: detected.timeouts.review } : {};
          const rev = (yield* T3.agent(`review-r${round}`, {
            brief: `${buildReviewerPrompt(packet, { skills: reviewSkills })}\n${effortDirective(resolveEffort("review", currentRisk.level))}`,
            returns: ReviewResultSchema,
            model: {
              instanceId: reviewerSelection.reviewer.provider,
              model: reviewerSelection.reviewer.model,
            },
            project: resolvedProject,
            runtimeMode: "full-access",
            ...reviewTimeout,
          })) as T3AgentResult<ReviewSubmission>;
          collectThreadId(extractThreadId(rev));
          recordDecisions(rev.value);

          const valid = validateReviewSubmission(rev.value, currentSha);
          if (!valid.ok) {
            finalEscalationReason = `Invalid reviewer submission on round ${round}: ${valid.errors.join("; ")}`;
            break;
          }

          lastReviewedSha = currentSha;
          // Track open findings consistently with src/core/review.ts
          const returnedIds = new Set(valid.submission.findings.map((f) => f.id));
          ledger = [
            ...ledger.map((e) =>
              e.status === "open" && !returnedIds.has(e.finding.id)
                ? { ...e, status: "resolved" as const }
                : e,
            ),
            ...valid.submission.findings
              .filter((f) => !ledger.some((e) => e.finding.id === f.id && e.status === "open"))
              .map((finding) => ({ round, finding, status: "open" as const })),
          ];

          if (valid.submission.verdict === "approve") {
            const headNow = (yield* T3.step(
              `head-check-r${round}`,
              { returns: Schema.String },
              Effect.sync(() => getHeadSha(payload.cwd)),
            )) as string;
            if (headNow !== currentSha) {
              finalEscalationReason = `HEAD moved after review approval (${currentSha} -> ${headNow})`;
              break;
            }
            advance({ type: "REVIEW_APPROVED", reviewedSha: currentSha });
            advance({ type: "INTEGRATED" });
            advance({ type: "RETRO_RECORDED" });
            finalStatus = "approved";
            break;
          }

          const openDistinctCount = new Set(
            ledger.filter((e) => e.status === "open").map((e) => e.finding.id),
          ).size;
          if (round >= detected.maxReviewRounds) {
            finalEscalationReason = `Review round cap (${detected.maxReviewRounds}) reached with ${openDistinctCount} open blocking finding(s)`;
            break;
          }

          const ownerThread = threadsByModel.get(modelKey(activeBuilder));
          const fixSkills = selectSkillsFor(["statefulDiff"]).filter(
            (s) => !(ownerThread && sentSkillsByThread.get(ownerThread)?.has(s.name)),
          );
          const fixBrief = [
            `Fix these blocking review findings in ${payload.cwd}, commit to the current branch, and refresh .crucible/proof/<HEAD>/proof.json:`,
            JSON.stringify(valid.submission.findings, null, 2),
            effortDirective(resolveEffort("review-fix", currentRisk.level)),
            PROOF_SCHEMA_HINT,
            renderActiveSkills(fixSkills),
            `Submit { ok: true, summary: "..." } when done.`,
          ].join("\n");
          const fixTimeout = detected.timeouts?.reviewFix ? { timeout: detected.timeouts.reviewFix } : {};
          const fixRes = (yield* T3.agent(
            `review-fix-r${round}`,
            ownerThread
              ? {
                  brief: fixBrief,
                  returns: BuildResultSchema,
                  thread: ownerThread,
                  ...fixTimeout,
                }
              : {
                  brief: fixBrief,
                  returns: BuildResultSchema,
                  model: { instanceId: activeBuilder.provider, model: activeBuilder.model },
                  project: resolvedProject,
                  runtimeMode: "full-access",
                  ...fixTimeout,
                },
          )) as T3AgentResult<unknown>;
          const fixThreadId = extractThreadId(fixRes);
          if (fixThreadId) threadsByModel.set(modelKey(activeBuilder), fixThreadId);
          collectThreadId(fixThreadId);
          markSkillsSent(fixThreadId ?? ownerThread, fixSkills);
          recordDecisions(fixRes.value);

          const fixCheck = (yield* T3.step(
            `verify-fix-r${round}`,
            { returns: Schema.Unknown },
            Effect.sync(() => {
              // PR code ran since the last check: refuse a base it could have rewritten or pruned.
              const tampered = checkPinnedBase(payload.cwd, pinnedBase);
              if (tampered !== undefined) return { tampered };
              const sha = getHeadSha(payload.cwd);
              const changedFiles = getChangedFiles(payload.cwd, pinnedBase.sha);
              const risk = adapter.classifyRisk(changedFiles, detected, { cwd: payload.cwd, base: pinnedBase });
              const verify = runLocalVerify(
                payload.cwd,
                sha,
                adapter.resolveVerifyCmds(validated.brief, detected),
                detected.verifyTimeoutMs !== undefined ? { timeoutMs: detected.verifyTimeoutMs } : undefined,
              );
              const proof = verify.passed
                ? loadAndValidateProof(payload.cwd, sha, buildSurfacePolicy(changedFiles, detected))
                : null;
              // The verify commands are PR code too, and they ran after the first check.
              const tamperedByVerify = checkPinnedBase(payload.cwd, pinnedBase);
              if (tamperedByVerify !== undefined) return { tampered: tamperedByVerify };
              return { sha, changedFiles, risk, verify, proof };
            }),
          )) as
            | { readonly tampered: string }
            | {
            readonly tampered?: undefined;
            readonly sha: string;
            readonly changedFiles: readonly string[];
            readonly risk: ReturnType<typeof adapter.classifyRisk>;
            readonly verify: ReturnType<typeof runLocalVerify>;
            readonly proof: ReturnType<typeof loadAndValidateProof> | null;
          };

          if (fixCheck.tampered !== undefined) {
            finalEscalationReason = `${fixCheck.tampered}. Escalating instead of classifying the diff.`;
            break;
          }
          // Always ratchet risk immediately so failed fix attempts never under-report risk.
          latestChangedFiles = fixCheck.changedFiles;
          currentRisk = ratchetRisk(currentRisk, fixCheck.risk);
          verifyAttempts++;
          lastVerifyPassed = fixCheck.verify.passed;

          if (fixCheck.sha === currentSha) {
            finalEscalationReason = `Fixer did not advance HEAD (${currentSha})`;
            break;
          }
          if (!fixCheck.verify.passed) {
            finalEscalationReason = `Verification failed after review fix on ${fixCheck.sha}`;
            break;
          }
          if (!fixCheck.proof || !fixCheck.proof.ok || !fixCheck.proof.bundle) {
            finalEscalationReason = `Missing refreshed proof after review fix: ${fixCheck.proof?.errors.join("; ") ?? "missing"}`;
            break;
          }

          advance({ type: "REVIEW_FINDINGS", blockingCount: openDistinctCount });
          advance({
            type: "BUILD_COMPLETED",
            headSha: fixCheck.sha,
            highRiskTouched: currentRisk.level === "high",
          });
          advance({ type: "VERIFY_PASSED" });
          advance({ type: "PROOF_PASSED", proofSha: fixCheck.proof.bundle.sha });
          currentSha = fixCheck.sha;
        }

        const finalSnapshot = (yield* T3.step(
          "final-proof",
          { returns: Schema.Unknown },
          Effect.sync(() => {
            const sha = getHeadSha(payload.cwd);
            const proof = loadAndValidateProof(
              payload.cwd,
              sha,
              buildSurfacePolicy(latestChangedFiles, detected),
            );
            return { sha, proof };
          }),
        )) as { readonly sha: string; readonly proof: ReturnType<typeof loadAndValidateProof> };
        const finalSha = finalSnapshot.sha;
        const finalProof = finalSnapshot.proof;
        const brief = renderHandoffBrief({
          headSha: finalSha,
          base,
          risk: currentRisk,
          verifyPassed: lastVerifyPassed,
          hasVerifyCmds: adapter.resolveVerifyCmds(validated.brief, detected).length > 0,
          proof: finalProof,
          prTemplatePath: detected.prTemplate,
        });

        const t3DbPath = resolveT3DbPath(payload.t3DbPath);
        const threadIds = [...runThreadIds];
        const tokenTotals = (yield* T3.step(
          "retro-tokens",
          { returns: TokenTotalsSchema },
          Effect.promise(async (): Promise<TokenStepResult> => {
            const zero = { input: 0, cached: 0, output: 0, threadCount: threadIds.length };
            if (threadIds.length === 0) {
              return {
                ...zero,
                source: "none",
                error: "No agent thread IDs were captured, so token usage could not be queried",
              };
            }
            try {
              const queried = await queryT3TokensReadOnly(t3DbPath, threadIds);
              if (queried.ok) {
                return {
                  input: queried.totals.input,
                  cached: queried.totals.cached,
                  output: queried.totals.output,
                  threadCount: threadIds.length,
                  source: queried.source,
                };
              }
              return { ...zero, source: "error", error: queried.error };
            } catch (err) {
              return { ...zero, source: "error", error: (err as Error).message };
            }
          }),
        )) as TokenStepResult;

        const retroPath = payload.retroPath ?? join(homedir(), ".crucible", "retro.jsonl");
        yield* T3.step(
          "record-retro",
          { returns: Schema.Unknown },
          Effect.sync(() => {
            const nowMs = Date.now();
            const catchableByCounts: Partial<Record<CatchableBy, number>> = {};
            const seenFindingIds = new Set<string>();
            let hasCatchable = false;
            for (const entry of ledger) {
              if (seenFindingIds.has(entry.finding.id)) continue;
              seenFindingIds.add(entry.finding.id);
              const tag = entry.finding.catchableBy;
              if (tag && CATCHABLE_BY_VALUES.includes(tag)) {
                catchableByCounts[tag] = (catchableByCounts[tag] ?? 0) + 1;
                hasCatchable = true;
              }
            }
            const retroRecord: RetroRunRecord = {
              runId: `${validated.brief.slug}-${nowMs}`,
              timestamp: new Date(nowMs).toISOString(),
              status: finalStatus,
              risk: currentRisk.level,
              verifyAttempts,
              reviewRounds: roundsUsed,
              crossModel: reviewerSelection.crossModel,
              securityCheckRan,
              triggeredSkills: [...triggeredSkills],
              activePrinciples: [...activePrinciples].sort(),
              principleDecisionCount: principleDecisions.length,
              ...(principleDecisions.length > 0 ? { principleDecisions } : {}),
              ...(hasCatchable ? { catchableByCounts } : {}),
              tokensInput: tokenTotals.input,
              tokensCached: tokenTotals.cached,
              tokensOutput: tokenTotals.output,
              durationMs: nowMs - startMs,
              ...(finalEscalationReason ? { escalationReason: finalEscalationReason } : {}),
            };
            return recordRetroWithConsent(retroRecord, {
              retroPath,
              configPath: join(homedir(), ".crucible", "config.json"),
            });
          }),
        );

        return {
          status: finalStatus,
          verdict: finalStatus === "approved" ? brief.verdict : "Needs an engineer",
          headSha: finalSha,
          // The approval is for this head SHA and this exact patch; both are pinned in the result.
          reviewedPatchSha256: finalStatus === "approved" ? reviewedPatchSha256 : null,
          brief: finalEscalationReason
            ? `${finalEscalationReason}\n\n${brief.markdown}`
            : finalStatus === "approved" && reviewedPatchSha256 !== null
              ? `${brief.markdown}\n\nReviewed patch: sha256 ${reviewedPatchSha256} at ${finalSha}.`
              : brief.markdown,
        };
      }),
  );
}

export default typeof T3 !== "undefined" && typeof Effect !== "undefined" && typeof Schema !== "undefined"
  ? createCrucibleChangeWorkflow()
  : null;
