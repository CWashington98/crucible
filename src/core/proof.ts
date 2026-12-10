import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SurfacesConfig } from "./adapter.js";
import { formatHighRiskMatches, matchGlob, type RiskAssessment } from "./slice.js";
import { toPrintableLine } from "./untrusted.js";

export type ProofArtifact =
  | {
      readonly kind: "command_trace";
      readonly cmd: string;
      readonly exitCode: number;
      readonly output?: string;
      readonly logFile?: string;
    }
  | {
      readonly kind: "red_green";
      readonly testCmd: string;
      readonly baseExitCode: number;
      readonly headExitCode: number;
    }
  | {
      readonly kind: "media";
      readonly path: string;
      readonly caption: string;
    }
  | {
      readonly kind: "model_check";
      readonly tool: string;
      readonly statesVisited: number;
      readonly invariantsChecked: number;
      readonly passed: true;
    }
  | {
      readonly kind: "mutation";
      readonly tool: string;
      readonly mutantsTotal: number;
      readonly mutantsKilled: number;
      readonly scorePct: number;
      readonly files: readonly string[];
    }
  | {
      readonly kind: "live_trace";
      readonly surface: LiveTraceSurface;
      readonly cmd: string;
      readonly status: string;
      readonly assertions: readonly string[];
    }
  | {
      readonly kind: "measurement";
      readonly metric: string;
      readonly before: number;
      readonly after: number;
      readonly unit: string;
    };

export type LiveTraceSurface = "http" | "browser" | "mobile" | "cli";
const LIVE_TRACE_SURFACES: readonly LiveTraceSurface[] = ["http", "browser", "mobile", "cli"];

/** The kinds of change that each demand their own kind of proof. */
export type ProofSurface = "stateful" | "core" | "api" | "ui" | "mobile";

/**
 * Surface rules for one diff. Omit it (or leave every field unset) and validation behaves as before.
 * `touchedSurfaces` turns on the stateful/api/ui/mobile gates; `mutation.enabled` turns on the mutation gate.
 */
export interface SurfaceProofPolicy {
  readonly touchedSurfaces?: Iterable<ProofSurface>;
  readonly mutation?: {
    readonly enabled?: boolean;
    /** Defaults to 80 when unset. */
    readonly minScore?: number;
    /** Changed core/stateful file counts above this skip the mutation gate. Unset means no cap. */
    readonly maxFiles?: number;
  };
  /** Changed files in the core or stateful surfaces. When unset, a touched core/stateful surface counts as one file. */
  readonly mutationFiles?: readonly string[];
}

const SURFACE_GLOB_KEYS: readonly (readonly [ProofSurface, keyof SurfacesConfig])[] = [
  ["stateful", "statefulPaths"],
  ["core", "corePaths"],
  ["api", "apiPaths"],
  ["ui", "uiPaths"],
  ["mobile", "mobilePaths"],
];

function filesBySurface(
  changedFiles: readonly string[],
  surfaces: SurfacesConfig | undefined,
): ReadonlyMap<ProofSurface, readonly string[]> {
  const result = new Map<ProofSurface, readonly string[]>();
  if (!surfaces) return result;
  for (const [surface, key] of SURFACE_GLOB_KEYS) {
    const globs = surfaces[key] ?? [];
    if (globs.length === 0) continue;
    const matched = changedFiles.filter((file) => globs.some((glob) => matchGlob(file, glob)));
    if (matched.length > 0) result.set(surface, matched);
  }
  return result;
}

/** Which surfaces the changed files touch, by the repo's configured globs. Empty when nothing is configured. */
export function classifyTouchedSurfaces(
  changedFiles: readonly string[],
  surfaces: SurfacesConfig | undefined,
): Set<ProofSurface> {
  return new Set(filesBySurface(changedFiles, surfaces).keys());
}

/**
 * Builds the surface policy for a diff from the detected repo config. Returns undefined when the repo
 * configures neither `surfaces` nor `mutation`, so unconfigured repos keep the old proof rules.
 */
export function buildSurfacePolicy(
  changedFiles: readonly string[],
  config: {
    readonly surfaces?: SurfacesConfig | undefined;
    readonly mutation?: SurfaceProofPolicy["mutation"] | undefined;
  },
): SurfaceProofPolicy | undefined {
  if (!config.surfaces && !config.mutation) return undefined;
  const bySurface = filesBySurface(changedFiles, config.surfaces);
  const mutationFiles = [
    ...new Set([...(bySurface.get("core") ?? []), ...(bySurface.get("stateful") ?? [])]),
  ];
  return {
    touchedSurfaces: new Set(bySurface.keys()),
    ...(config.mutation ? { mutation: config.mutation } : {}),
    mutationFiles,
  };
}

export interface ProofBundle {
  readonly sha: string;
  readonly summary: readonly string[];
  readonly artifacts: readonly ProofArtifact[];
  readonly notCovered: readonly string[];
}

export interface ProofValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly bundle?: ProofBundle;
  /** The subset of `errors` caused by missing surface-matched proof. Absent when there were none. */
  readonly missingSurfaceProof?: readonly string[];
}

export type HandoffVerdict = "Ready to approve" | "Needs an engineer";

export interface HandoffBrief {
  readonly verdict: HandoffVerdict;
  readonly verdictReasons: readonly string[];
  readonly markdown: string;
}

export interface FileExistsOptions {
  /** Accept a 0-byte file (e.g. the log of a silent `tsc --noEmit`). Media files never set this. */
  readonly allowEmpty?: boolean;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Strict checks for the surface artifact kinds. Returns the problems, empty when the artifact is valid. */
function validateSurfaceArtifact(art: Record<string, unknown>, label: string): readonly string[] {
  const errors: string[] = [];
  if (art.kind === "model_check") {
    if (!isNonEmptyString(art.tool)) errors.push(`${label} (model_check) requires a non-empty tool`);
    if (!isNonNegativeInt(art.statesVisited)) {
      errors.push(`${label} (model_check) statesVisited must be a finite non-negative integer`);
    }
    if (!isNonNegativeInt(art.invariantsChecked)) {
      errors.push(`${label} (model_check) invariantsChecked must be a finite non-negative integer`);
    }
    if (art.passed !== true) errors.push(`${label} (model_check) must have passed === true`);
  } else if (art.kind === "mutation") {
    if (!isNonEmptyString(art.tool)) errors.push(`${label} (mutation) requires a non-empty tool`);
    const totalOk = isNonNegativeInt(art.mutantsTotal);
    const killedOk = isNonNegativeInt(art.mutantsKilled);
    if (!totalOk) errors.push(`${label} (mutation) mutantsTotal must be a finite non-negative integer`);
    if (!killedOk) errors.push(`${label} (mutation) mutantsKilled must be a finite non-negative integer`);
    if (totalOk && killedOk && (art.mutantsKilled as number) > (art.mutantsTotal as number)) {
      errors.push(`${label} (mutation) mutantsKilled cannot exceed mutantsTotal`);
    }
    const scoreOk =
      typeof art.scorePct === "number" && Number.isFinite(art.scorePct) && art.scorePct >= 0 && art.scorePct <= 100;
    if (!scoreOk) {
      errors.push(`${label} (mutation) scorePct must be a finite number from 0 to 100`);
    } else if (totalOk && killedOk && (art.mutantsTotal as number) > 0) {
      const expected = ((art.mutantsKilled as number) / (art.mutantsTotal as number)) * 100;
      if (Math.abs((art.scorePct as number) - expected) > 1) {
        errors.push(
          `${label} (mutation) scorePct ${String(art.scorePct)} does not match mutantsKilled/mutantsTotal (${expected.toFixed(1)}%)`,
        );
      }
    }
    if (!Array.isArray(art.files) || art.files.length === 0 || !art.files.every(isNonEmptyString)) {
      errors.push(`${label} (mutation) requires a non-empty files array of file paths`);
    }
  } else if (art.kind === "live_trace") {
    if (!LIVE_TRACE_SURFACES.includes(art.surface as LiveTraceSurface)) {
      errors.push(`${label} (live_trace) surface must be one of: ${LIVE_TRACE_SURFACES.map((x) => `"${x}"`).join(", ")}`);
    }
    if (!isNonEmptyString(art.cmd)) errors.push(`${label} (live_trace) requires a non-empty cmd`);
    if (!isNonEmptyString(art.status)) errors.push(`${label} (live_trace) requires a non-empty status`);
    if (!Array.isArray(art.assertions) || art.assertions.length === 0 || !art.assertions.every(isNonEmptyString)) {
      errors.push(`${label} (live_trace) requires at least one non-empty assertion`);
    }
  } else if (art.kind === "measurement") {
    if (!isNonEmptyString(art.metric)) errors.push(`${label} (measurement) requires a non-empty metric`);
    if (!isNonEmptyString(art.unit)) errors.push(`${label} (measurement) requires a non-empty unit`);
    for (const field of ["before", "after"] as const) {
      const v = art[field];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        errors.push(`${label} (measurement) ${field} must be a finite number`);
      }
    }
  }
  return errors;
}

const SURFACE_ARTIFACT_KINDS: ReadonlySet<unknown> = new Set(["model_check", "mutation", "live_trace", "measurement"]);

/** Checks the valid artifacts against the surfaces the diff touched. Returns one error per missing proof. */
function checkSurfaceProof(
  artifacts: readonly ProofArtifact[],
  policy: SurfaceProofPolicy,
): readonly string[] {
  const touched = new Set(policy.touchedSurfaces ?? []);
  const errors: string[] = [];
  const hasLive = (...surfaces: LiveTraceSurface[]): boolean =>
    artifacts.some((a) => a.kind === "live_trace" && surfaces.includes(a.surface));

  for (const surface of ["ui", "mobile"] as const) {
    if (touched.has(surface) && !artifacts.some((a) => a.kind === "media") && !hasLive("browser", "mobile")) {
      errors.push(
        `Missing surface proof: ${surface} files changed but the proof has no media screenshot/recording and no live_trace (browser or mobile)`,
      );
    }
  }
  if (touched.has("stateful") && !artifacts.some((a) => a.kind === "model_check")) {
    errors.push("Missing surface proof: stateful files changed but the proof has no model_check artifact");
  }
  if (touched.has("api") && !hasLive("http")) {
    errors.push("Missing surface proof: api files changed but the proof has no live_trace (http) artifact");
  }

  const mutation = policy.mutation;
  if (mutation?.enabled === true) {
    const targetCount =
      policy.mutationFiles?.length ?? (touched.has("core") || touched.has("stateful") ? 1 : 0);
    const withinCap = mutation.maxFiles === undefined || targetCount <= mutation.maxFiles;
    if (targetCount >= 1 && withinCap) {
      const minScore = mutation.minScore ?? 80;
      const passing = artifacts.some(
        (a) => a.kind === "mutation" && a.mutantsTotal > 0 && a.scorePct >= minScore,
      );
      if (!passing) {
        errors.push(
          `Missing surface proof: ${targetCount} core/stateful file(s) changed but the proof has no passing mutation artifact with scorePct >= ${minScore}`,
        );
      }
    }
  }
  return errors;
}

export function validateProofBundle(
  raw: unknown,
  headSha: string,
  fileExists: (relOrAbsPath: string, opts?: FileExistsOptions) => boolean,
  policy?: SurfaceProofPolicy,
): ProofValidationResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Proof bundle must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const validArtifacts: ProofArtifact[] = [];

  if (typeof obj.sha !== "string" || obj.sha !== headSha) {
    errors.push(
      `Proof SHA (${String(obj.sha ?? "missing")}) does not match current HEAD (${headSha})`,
    );
  }

  if (
    !Array.isArray(obj.summary) ||
    obj.summary.length === 0 ||
    !obj.summary.every((s) => typeof s === "string" && s.trim().length > 0)
  ) {
    errors.push("Proof summary must contain at least one plain-English bullet");
  }

  if (
    !Array.isArray(obj.notCovered) ||
    obj.notCovered.length === 0 ||
    !obj.notCovered.every((s) => typeof s === "string" && s.trim().length > 0)
  ) {
    errors.push(
      'Proof must explicitly list "notCovered" items (or ["None — full scope verified"])',
    );
  }

  if (!Array.isArray(obj.artifacts) || obj.artifacts.length === 0) {
    errors.push("Proof must contain at least one verifiable artifact (prose alone is rejected)");
  } else {
    for (let i = 0; i < obj.artifacts.length; i++) {
      const art = obj.artifacts[i] as Record<string, unknown> | null;
      if (!art || typeof art !== "object") {
        errors.push(`Artifact #${i + 1} must be an object`);
        continue;
      }
      const errorsBefore = errors.length;
      if (art.kind === "command_trace") {
        if (typeof art.cmd !== "string" || !art.cmd.trim()) {
          errors.push(`Artifact #${i + 1} (command_trace) requires a non-empty cmd`);
        }
        if (art.exitCode !== 0) {
          errors.push(`Artifact #${i + 1} (command_trace) must have exitCode === 0`);
        }
        // exitCode 0 with no stdout (tsc --noEmit, go vet) is a valid trace: "" and a 0-byte log are accepted.
        const hasOutput = typeof art.output === "string";
        const hasLog = typeof art.logFile === "string" && fileExists(art.logFile, { allowEmpty: true });
        if (!hasOutput && !hasLog) {
          errors.push(
            `Artifact #${i + 1} (command_trace) requires an output string (may be empty for silent commands) or an existing logFile`,
          );
        }
      } else if (art.kind === "red_green") {
        if (typeof art.testCmd !== "string" || !art.testCmd.trim()) {
          errors.push(`Artifact #${i + 1} (red_green) requires a non-empty testCmd`);
        }
        if (typeof art.baseExitCode !== "number" || art.baseExitCode === 0) {
          errors.push(`Artifact #${i + 1} (red_green) must fail on base (baseExitCode !== 0)`);
        }
        if (art.headExitCode !== 0) {
          errors.push(`Artifact #${i + 1} (red_green) must pass on HEAD (headExitCode === 0)`);
        }
      } else if (art.kind === "media") {
        if (typeof art.path !== "string" || !fileExists(art.path)) {
          errors.push(`Artifact #${i + 1} (media) file does not exist: ${String(art.path ?? "")}`);
        }
        if (typeof art.caption !== "string" || !art.caption.trim()) {
          errors.push(`Artifact #${i + 1} (media) requires a plain-English caption`);
        }
      } else if (SURFACE_ARTIFACT_KINDS.has(art.kind)) {
        errors.push(...validateSurfaceArtifact(art, `Artifact #${i + 1}`));
      } else {
        errors.push(
          `Artifact #${i + 1} has unsupported kind "${String(art.kind ?? "unknown")}" (expected one of: "command_trace", "red_green", "media", "model_check", "mutation", "live_trace", "measurement")`,
        );
      }
      if (errors.length === errorsBefore) validArtifacts.push(art as unknown as ProofArtifact);
    }
  }

  // Surface gates only run when the caller supplies a policy, so existing callers are unaffected.
  let missingSurfaceProof: readonly string[] = [];
  if (policy) {
    missingSurfaceProof = checkSurfaceProof(validArtifacts, policy);
    errors.push(...missingSurfaceProof);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      ...(missingSurfaceProof.length > 0 ? { missingSurfaceProof } : {}),
    };
  }

  return { ok: true, errors: [], bundle: obj as unknown as ProofBundle };
}

export function loadAndValidateProof(
  cwd: string,
  headSha: string,
  policy?: SurfaceProofPolicy,
): ProofValidationResult {
  const proofDir = join(cwd, ".crucible", "proof", headSha);
  const shortDir = join(cwd, ".crucible", "proof", headSha.slice(0, 12));
  const resolvedDir = existsSync(join(proofDir, "proof.json")) ? proofDir : shortDir;
  const proofFile = join(resolvedDir, "proof.json");

  if (!existsSync(proofFile)) {
    return {
      ok: false,
      errors: [`Missing proof bundle at .crucible/proof/${headSha.slice(0, 12)}/proof.json`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(proofFile, "utf8"));
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON in ${proofFile}: ${(err as Error).message}`],
    };
  }

  const fileExists = (p: string, opts?: FileExistsOptions): boolean => {
    const candidate = existsSync(p) ? p : join(resolvedDir, p);
    if (!existsSync(candidate)) return false;
    return opts?.allowEmpty === true || statSync(candidate).size > 0;
  };

  return validateProofBundle(parsed, headSha, fileExists, policy);
}

export interface ReviewRow {
  readonly reviewer: string;
  readonly verdict: string;
  readonly note?: string;
}

/** One printable line. Risk reasons and file names come from the repo, so escape sequences go too. */
function oneLine(text: string): string {
  return toPrintableLine(text.replace(/\s+/g, " "));
}

function escapeCell(text: string): string {
  return oneLine(text).replace(/\|/g, "\\|");
}

export interface HandoffExample {
  readonly scenario: string;
  readonly before: string;
  readonly after: string;
}

export interface HandoffInput {
  readonly headSha: string;
  readonly base: string;
  readonly risk: RiskAssessment;
  readonly verifyPassed: boolean;
  readonly hasVerifyCmds: boolean;
  readonly proof: ProofValidationResult;
  /** Review outcomes for the Reviews table; omitted means none recorded yet. */
  readonly reviews?: readonly ReviewRow[];
  /** Repo-relative path of the repository's PR template, when one was detected. */
  readonly prTemplatePath?: string | undefined;
  /** Real-world before/after scenarios for the Concrete examples table. */
  readonly examples?: readonly HandoffExample[] | undefined;
  /** Plain-English answer to "Who is affected"; defaults to "Not stated". */
  readonly affectedAudience?: string | undefined;
  /** Plain-English answer to "Live for users now?"; defaults to "Not stated". */
  readonly liveNow?: string | undefined;
}

const NOT_STATED = "Not stated";

function capitalize(text: string): string {
  return `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

export function renderHandoffBrief(input: HandoffInput): HandoffBrief {
  const reasons: string[] = [];
  // Same reasons without file paths, for the plain-English part above the divider.
  const plainReasons: string[] = [];

  if (!input.verifyPassed) {
    const reason = "Local verification checks did not pass.";
    reasons.push(reason);
    plainReasons.push(reason);
  }
  if (!input.hasVerifyCmds) {
    const reason = "Repository has no automated verification commands (L0 bare repo).";
    reasons.push(reason);
    plainReasons.push(reason);
  }
  if (!input.proof.ok) {
    reasons.push(`Irrefutable proof check failed: ${input.proof.errors[0] ?? "missing proof"}`);
    // The raw error holds file paths and schema jargon; it goes under Technical detail instead.
    plainReasons.push(
      input.proof.missingSurfaceProof && input.proof.missingSurfaceProof.length > 0
        ? "Missing surface proof: this change touches code that needs a specific kind of proof (live trace, model check, screenshot or mutation run), and it is not in the proof."
        : "The proof that this change works is missing or incomplete.",
    );
  }
  if (input.risk.level === "high") {
    reasons.push(`High-risk files changed: ${oneLine(input.risk.reason)}`);
    plainReasons.push("High-risk files changed.");
  }

  const verdict: HandoffVerdict = reasons.length === 0 ? "Ready to approve" : "Needs an engineer";
  const bundle = input.proof.bundle;
  const shortSha = input.headSha.slice(0, 12);
  const riskLabel = capitalize(input.risk.level);

  const action =
    verdict === "Ready to approve"
      ? "Read the proof below and approve the PR. Nothing else is needed."
      : `Hand this to an engineer before merging. ${oneLine(plainReasons[0] ?? "")}`;
  const does = bundle?.summary[0]
    ? oneLine(bundle.summary[0])
    : "No plain-English summary has been provided yet.";
  const mergeRisk =
    input.risk.level === "high"
      ? `${riskLabel}. Sensitive code was touched (${input.risk.matchedHighRiskFiles.length} high-risk file(s)); an engineer should review it before merging.`
      : `${riskLabel}. ${oneLine(input.risk.reason)}`;
  const undo =
    input.risk.level === "high"
      ? "Ask an engineer. Sensitive code may need more than a revert."
      : "Yes. Reverting the merge undoes it.";

  const executiveCard = [
    `| Who is affected | Live for users now? | Merge risk | Can we undo cleanly? |`,
    `| --- | --- | --- | --- |`,
    `| ${escapeCell(input.affectedAudience ?? NOT_STATED)} | ${escapeCell(input.liveNow ?? NOT_STATED)} | ${riskLabel} | ${escapeCell(undo)} |`,
  ];

  const examples = input.examples ?? [];
  const exampleRows =
    examples.length > 0
      ? examples.map(
          (e) => `| ${escapeCell(e.scenario)} | ${escapeCell(e.before)} | ${escapeCell(e.after)} |`,
        )
      : [`| *(No examples provided yet)* | — | — |`];

  const howItWorks = bundle
    ? bundle.summary.map((s) => `- ${oneLine(s)}`).join("\n")
    : "- *(No plain-English summary provided yet)*";

  const proofOk = input.proof.ok && bundle !== undefined && input.verifyPassed;
  const proofStatus = proofOk ? "Verified" : "Not verified";
  const tick = proofOk ? "x" : " ";

  const unitChecks = bundle
    ? bundle.artifacts.flatMap((a) =>
        a.kind === "command_trace"
          ? [`- [${tick}] Verify unit: run \`${a.cmd}\`; it should exit 0.`]
          : a.kind === "red_green"
            ? [`- [${tick}] Verify unit: run \`${a.testCmd}\`; it failed before this change and should exit 0 now.`]
            : a.kind === "model_check"
              ? [
                  `- [${tick}] Verify model check: ${a.tool} visited ${a.statesVisited} state(s) and checked ${a.invariantsChecked} invariant(s) with no violation.`,
                ]
              : a.kind === "mutation"
                ? [
                    `- [${tick}] Verify mutation: ${a.tool} killed ${a.mutantsKilled} of ${a.mutantsTotal} mutants (${a.scorePct}%) in ${a.files.map((f) => `\`${f}\``).join(", ")}.`,
                  ]
                : a.kind === "measurement"
                  ? [
                      `- [${tick}] Verify measurement: ${oneLine(a.metric)} went from ${a.before} to ${a.after} ${oneLine(a.unit)}.`,
                    ]
                  : [],
      )
    : [];
  const liveChecks = bundle
    ? bundle.artifacts.flatMap((a) =>
        a.kind === "media"
          ? [`- [${tick}] Verify live: ${oneLine(a.caption)} (\`${a.path}\`)`]
          : a.kind === "live_trace"
            ? [
                `- [${tick}] Verify live (${a.surface}): run \`${a.cmd}\`; status ${oneLine(a.status)}. It asserts: ${a.assertions.map(oneLine).join("; ")}.`,
              ]
            : [],
      )
    : [];
  const unitLines =
    unitChecks.length > 0
      ? unitChecks
      : bundle
        ? [`- [ ] Verify unit: no automated command was recorded in the proof for \`${shortSha}\`.`]
        : [`- [ ] Verify unit: nothing to run until a valid proof bundle exists for \`${shortSha}\`.`];
  const liveLines =
    liveChecks.length > 0
      ? liveChecks
      : [
          `- [ ] Verify live: try the examples above in the running app. Automated proof does not cover this.`,
        ];

  const excluded = bundle
    ? bundle.notCovered.map((s) => `- ${oneLine(s)}`).join("\n")
    : "- *(Missing required Not Covered disclosure)*";

  const reasonLines =
    plainReasons.length > 0
      ? ["", "Why an engineer is needed:", ...plainReasons.map((r) => `- ${oneLine(r)}`)]
      : [];

  const templateLines = input.prTemplatePath
    ? ["", `This repo has a PR template (\`${input.prTemplatePath}\`). Fill in its checklist when opening the PR.`]
    : [];

  const proofErrorDetail = input.proof.ok
    ? []
    : [`- Proof check failed: ${oneLine(input.proof.errors[0] ?? "missing proof")}`];
  const riskDetail =
    input.risk.level === "high"
      ? [
          `- High-risk files changed: ${oneLine(input.risk.reason)}`,
          ...formatHighRiskMatches(input.risk.highRiskMatches).map((line) => `  - ${oneLine(line)}`),
        ]
      : [];

  const reviews = input.reviews ?? [];
  const reviewRows =
    reviews.length > 0
      ? reviews.map(
          (r) => `| ${escapeCell(r.reviewer)} | ${escapeCell(r.verdict)} | ${escapeCell(r.note ?? "")} |`,
        )
      : ["| *(none yet)* | — | No reviews recorded for this head. |"];

  const markdown = [
    `**What you need to do:** ${action}`,
    ``,
    ...executiveCard,
    ``,
    `**What this change does:** ${does}`,
    ``,
    `**Concrete examples:**`,
    `| Real-world scenario | Before | After |`,
    `| --- | --- | --- |`,
    ...exampleRows,
    ``,
    `**Merge risk:** ${mergeRisk}`,
    ...reasonLines,
    ``,
    `---`,
    ``,
    `## How it works`,
    howItWorks,
    ``,
    `## Proof it works`,
    `Status: ${proofStatus} for commit \`${shortSha}\` (checked against \`${input.base}\`)`,
    ``,
    ...unitLines,
    ...liveLines,
    ``,
    `## Technical detail`,
    ``,
    `<details>`,
    `<summary>Click to expand</summary>`,
    ``,
    `**What changed**`,
    howItWorks,
    ``,
    `**Deliberately excluded / known limits**`,
    excluded,
    ...proofErrorDetail,
    ...riskDetail,
    ...templateLines,
    ``,
    `</details>`,
    ``,
    `## Reviews`,
    `| Reviewer | Verdict | Notes |`,
    `| --- | --- | --- |`,
    ...reviewRows,
  ].join("\n");

  return { verdict, verdictReasons: reasons, markdown };
}
