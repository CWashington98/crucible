import type { RepoStateSnapshot } from "./git.js";
import type { DerivedRiskSide, Parsed, RiskCommandConfig } from "./risk-command.js";
import type { HighRiskRule, RiskAssessment, SliceBrief } from "./slice.js";

export interface CrucibleConfig {
  readonly trunk?: string;
  readonly verify?: readonly string[];
  /** Extra high-risk globs merged over Crucible's 21 defaults (unless `replaceHighRiskPaths: true`). */
  readonly highRiskPaths?: readonly string[];
  /** Explicit alias for extending Crucible's default high-risk globs. */
  readonly extendHighRiskPaths?: readonly string[];
  /** Set `true` to replace Crucible's default high-risk globs instead of merging with them. */
  readonly replaceHighRiskPaths?: boolean;
  readonly maxReviewRounds?: number;
  /** Repo-relative path to a PR template; overrides auto-detection. */
  readonly prTemplate?: string;
  /** Opt-in toggles for the bundled principle leaves. Unset keys keep the lightweight defaults. */
  readonly principles?: PrinciplesConfig;
  /** Repo-relative globs that tell Crucible which diffs touch pure-core or stateful code. */
  readonly architecture?: ArchitectureConfig;
  /** Repo-relative globs per proof surface. Setting this opts the repo into surface-matched proof. */
  readonly surfaces?: SurfacesConfig;
  /** Mutation-testing policy for changed core and stateful files. Off unless `enabled` is true. */
  readonly mutation?: MutationConfig;
  /** Optional per-stage agent timeouts (e.g. "30 minutes"). Omitted by default so active turns are never killed early. */
  readonly timeouts?: TimeoutsConfig;
  /** Optional per-command timeout in ms for local verification (`crucible verify` / workflow). Defaults to 300,000 ms (5 min). */
  readonly verifyTimeoutMs?: number;
  /** When true, instructs builders touching legacy >1,000 LOC files to extract touched pure logic cleanly. */
  readonly stranglerFig?: boolean;
  /**
   * Shell command that prints the repo's derived high-risk paths as JSON (docs/risk-command.md).
   * Run on both the base and HEAD trees; a path is high if either says so. Any failure makes the
   * whole diff high risk.
   */
  readonly riskCommand?: string;
  /** Timeout in ms for one `riskCommand` run. Defaults to 60,000; values above 600,000 are clamped. */
  readonly riskCommandTimeoutMs?: number;
}

export interface TimeoutsConfig {
  readonly build?: string;
  readonly review?: string;
  readonly reviewFix?: string;
  readonly security?: string;
  /** Optional verify command timeout in milliseconds (alias for top-level `verifyTimeoutMs`). */
  readonly verifyMs?: number;
}

export interface SurfacesConfig {
  readonly statefulPaths?: readonly string[];
  readonly corePaths?: readonly string[];
  readonly apiPaths?: readonly string[];
  readonly uiPaths?: readonly string[];
  readonly mobilePaths?: readonly string[];
}

export interface ResolvedSurfacesConfig {
  readonly statefulPaths: readonly string[];
  readonly corePaths: readonly string[];
  readonly apiPaths: readonly string[];
  readonly uiPaths: readonly string[];
  readonly mobilePaths: readonly string[];
}

export interface MutationConfig {
  readonly enabled?: boolean;
  /** Command that runs the mutation tool; `{files}` is replaced by the changed files. */
  readonly cmd?: string;
  /** Lowest mutation score (0..100) that counts as proof. */
  readonly minScore?: number;
  /** Largest number of changed core/stateful files that still requires a mutation run. */
  readonly maxFiles?: number;
}

export interface ResolvedMutationConfig {
  readonly enabled: boolean;
  readonly cmd?: string;
  readonly minScore: number;
  readonly maxFiles: number;
}

export const DEFAULT_MUTATION_MIN_SCORE = 80;
export const DEFAULT_MUTATION_MAX_FILES = 5;

export interface PrinciplesConfig {
  readonly fcis?: boolean;
  readonly explicitStateMachines?: boolean;
  readonly boundedFailClosed?: boolean;
  readonly deterministicEffects?: boolean;
  readonly schemaDerivation?: boolean;
  readonly rootCauseOnRetry?: boolean;
}

export interface ResolvedPrinciplesConfig {
  readonly fcis: boolean;
  readonly explicitStateMachines: boolean;
  readonly boundedFailClosed: boolean;
  readonly deterministicEffects: boolean;
  readonly schemaDerivation: boolean;
  readonly rootCauseOnRetry: boolean;
}

export interface ArchitectureConfig {
  readonly corePaths?: readonly string[];
  readonly statefulPaths?: readonly string[];
}

export interface ResolvedArchitectureConfig {
  readonly corePaths: readonly string[];
  readonly statefulPaths: readonly string[];
}

/**
 * Lightweight defaults: a new repo pays no extra prompt tokens on a first-pass build or review.
 * Only the two cheap safety principles are on; the architecture principles are opt-in.
 */
export const DEFAULT_PRINCIPLES: ResolvedPrinciplesConfig = {
  fcis: false,
  explicitStateMachines: false,
  boundedFailClosed: true,
  deterministicEffects: false,
  schemaDerivation: false,
  rootCauseOnRetry: true,
};

export const DEFAULT_ARCHITECTURE: ResolvedArchitectureConfig = {
  corePaths: [],
  statefulPaths: [],
};

/** Merges untrusted `.crucible.json` input over the defaults. Anything that is not a boolean is ignored. */
export function resolvePrinciples(raw: unknown): ResolvedPrinciplesConfig {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pick = (key: keyof ResolvedPrinciplesConfig): boolean =>
    typeof input[key] === "boolean" ? input[key] : DEFAULT_PRINCIPLES[key];
  return {
    fcis: pick("fcis"),
    explicitStateMachines: pick("explicitStateMachines"),
    boundedFailClosed: pick("boundedFailClosed"),
    deterministicEffects: pick("deterministicEffects"),
    schemaDerivation: pick("schemaDerivation"),
    rootCauseOnRetry: pick("rootCauseOnRetry"),
  };
}

/** Keeps only non-empty string globs. Anything else in `.crucible.json` is ignored. */
export function resolveArchitecture(raw: unknown): ResolvedArchitectureConfig {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const globs = (value: unknown): readonly string[] =>
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : [];
  return { corePaths: globs(input.corePaths), statefulPaths: globs(input.statefulPaths) };
}

function toGlobs(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : [];
}

/**
 * Keeps only non-empty string globs. Returns undefined when `.crucible.json` has no usable
 * `surfaces` globs, so repos that never opted in see no change in proof rules.
 */
export function resolveSurfaces(raw: unknown): ResolvedSurfacesConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const resolved: ResolvedSurfacesConfig = {
    statefulPaths: toGlobs(input.statefulPaths),
    corePaths: toGlobs(input.corePaths),
    apiPaths: toGlobs(input.apiPaths),
    uiPaths: toGlobs(input.uiPaths),
    mobilePaths: toGlobs(input.mobilePaths),
  };
  const any = Object.values(resolved).some((globs) => globs.length > 0);
  return any ? resolved : undefined;
}

/**
 * Merges untrusted `.crucible.json` mutation input over the defaults. Returns undefined when the key
 * is absent or not an object. `enabled` is true only for the boolean `true`.
 */
export function resolveMutation(raw: unknown): ResolvedMutationConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const cmd = typeof input.cmd === "string" && input.cmd.trim() ? input.cmd.trim() : undefined;
  const minScore =
    typeof input.minScore === "number" && Number.isFinite(input.minScore) && input.minScore >= 0 && input.minScore <= 100
      ? input.minScore
      : DEFAULT_MUTATION_MIN_SCORE;
  const maxFiles =
    typeof input.maxFiles === "number" && Number.isInteger(input.maxFiles) && input.maxFiles >= 1
      ? input.maxFiles
      : DEFAULT_MUTATION_MAX_FILES;
  return {
    enabled: input.enabled === true,
    ...(cmd !== undefined ? { cmd } : {}),
    minScore,
    maxFiles,
  };
}

/** Per-command timeout for local verification when `.crucible.json` sets none (5 min). */
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
export const MAX_VERIFY_TIMEOUT_MS = 3_600_000;

function parseVerifyTimeoutMs(val: unknown, fieldName: string): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val) || Math.floor(val) < 1) {
    console.warn(
      `[crucible] Ignoring invalid ${fieldName}=${JSON.stringify(val)}: expected a number >= 1 ms.`,
    );
    return undefined;
  }
  const floored = Math.floor(val);
  if (floored > MAX_VERIFY_TIMEOUT_MS) {
    console.warn(
      `[crucible] Clamping ${fieldName}=${floored}ms to maximum ${MAX_VERIFY_TIMEOUT_MS}ms.`,
    );
    return MAX_VERIFY_TIMEOUT_MS;
  }
  return floored;
}

export function resolveTimeouts(raw: unknown): TimeoutsConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const clean = (val: unknown): string | undefined =>
    typeof val === "string" && val.trim() ? val.trim() : undefined;
  const build = clean(input.build);
  const review = clean(input.review);
  const reviewFix = clean(input.reviewFix);
  const security = clean(input.security);
  const verifyMs = parseVerifyTimeoutMs(input.verifyMs, "timeouts.verifyMs");
  if (!build && !review && !reviewFix && !security && verifyMs === undefined) return undefined;
  return {
    ...(build !== undefined ? { build } : {}),
    ...(review !== undefined ? { review } : {}),
    ...(reviewFix !== undefined ? { reviewFix } : {}),
    ...(security !== undefined ? { security } : {}),
    ...(verifyMs !== undefined ? { verifyMs } : {}),
  };
}

/**
 * Static high-risk rules from Crucible's defaults and `.crucible.json`, each with its reason.
 * `replaceHighRiskPaths: true` drops the defaults; it never affects `riskCommand` paths, which
 * are added per diff by the adapter.
 */
export function resolveHighRiskRules(
  defaults: readonly string[],
  overrides: Pick<CrucibleConfig, "highRiskPaths" | "extendHighRiskPaths" | "replaceHighRiskPaths">,
): readonly HighRiskRule[] {
  const clean = (list: unknown): readonly string[] =>
    Array.isArray(list)
      ? list.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : [];
  const custom: readonly HighRiskRule[] = [
    ...clean(overrides.highRiskPaths).map((pattern) => ({
      pattern,
      reason: `.crucible.json highRiskPaths "${pattern}"`,
    })),
    ...clean(overrides.extendHighRiskPaths).map((pattern) => ({
      pattern,
      reason: `.crucible.json extendHighRiskPaths "${pattern}"`,
    })),
  ];
  if (overrides.replaceHighRiskPaths === true) {
    if (custom.length === 0) {
      throw new Error(
        "Invalid .crucible.json: replaceHighRiskPaths: true requires a non-empty highRiskPaths list.",
      );
    }
    return dedupeRulesByPattern(custom);
  }
  const defaultRules = defaults.map((pattern) => ({
    pattern,
    reason: `Crucible default high-risk pattern "${pattern}"`,
  }));
  return dedupeRulesByPattern([...defaultRules, ...custom]);
}

/** Keeps the first rule per pattern, so a pattern listed twice keeps the reason of its first source. */
function dedupeRulesByPattern(rules: readonly HighRiskRule[]): readonly HighRiskRule[] {
  const seen = new Set<string>();
  return rules.filter((r) => (seen.has(r.pattern) ? false : (seen.add(r.pattern), true)));
}

export function resolveHighRiskPaths(
  defaults: readonly string[],
  overrides: Pick<CrucibleConfig, "highRiskPaths" | "extendHighRiskPaths" | "replaceHighRiskPaths">,
): readonly string[] {
  return resolveHighRiskRules(defaults, overrides).map((r) => r.pattern);
}

export function resolveVerifyTimeoutMs(rawTopLevel: unknown): number | undefined {
  return parseVerifyTimeoutMs(rawTopLevel, "verifyTimeoutMs");
}

export interface DetectedRepo {
  readonly trunk: string;
  readonly stack: "node" | "python" | "rust" | "go" | "swift" | "make" | "unknown";
  readonly verifyCmds: readonly string[];
  /** Static high-risk globs (defaults + `.crucible.json`); the patterns of `highRiskRules`. */
  readonly highRiskPaths: readonly string[];
  /** Static high-risk globs with the reason each one is high risk. */
  readonly highRiskRules: readonly HighRiskRule[];
  /** Present only when the working tree's `.crucible.json` sets `riskCommand`. Informational:
   *  classification reads `riskCommand` from each side's committed `.crucible.json`. */
  readonly riskCommand?: RiskCommandConfig;
  readonly maxReviewRounds: number;
  /** Repo-relative path to the PR template, when configured or detected. */
  readonly prTemplate?: string;
  /** Always present: `.crucible.json` toggles merged over DEFAULT_PRINCIPLES. */
  readonly principles: ResolvedPrinciplesConfig;
  /** Always present: `.crucible.json` architecture globs, empty when unset. */
  readonly architecture: ResolvedArchitectureConfig;
  /** Present only when `.crucible.json` sets `surfaces`; turns on surface-matched proof. */
  readonly surfaces?: ResolvedSurfacesConfig;
  /** Present only when `.crucible.json` sets `mutation`. */
  readonly mutation?: ResolvedMutationConfig;
  /** Present only when `.crucible.json` sets explicit per-stage agent timeouts. */
  readonly timeouts?: TimeoutsConfig;
  /** Present only when `.crucible.json` overrides the default 300,000 ms local verify timeout. */
  readonly verifyTimeoutMs?: number;
  /** True when `.crucible.json` enables strangler-fig extraction on legacy files. */
  readonly stranglerFig: boolean;
  readonly configSource: "crucible.json" | "auto-detected";
}

/**
 * The base of a run, fixed once before any PR code runs (`RepoAdapter.pinBase`). PR code that runs
 * later (the HEAD riskCommand, verify commands, tests) can move the base ref or plant git config, so
 * nothing after the pin reads the base from a ref or from the repo's state again.
 */
export interface PinnedBase {
  /** The ref as the user named it (`--base`, or the brief's `base`), for messages and prompts. */
  readonly ref: string;
  /** `ref` resolved to a commit when the run started. Every diff of the run is taken against it. */
  readonly sha: string;
  /** The base side's `riskCommand` result for `sha`, derived once and reused by every round. */
  readonly risk: DerivedRiskSide;
  /** Shallow boundary, git config and info/attributes when the base was pinned (`checkPinnedBase`). */
  readonly repoState: RepoStateSnapshot;
}

/** Where a diff lives, so an adapter can derive risk from the pinned base and the HEAD tree. */
export interface RiskContext {
  readonly cwd: string;
  readonly base: PinnedBase;
}

export interface RepoAdapter {
  readonly name: string;
  detect(cwd: string): DetectedRepo;
  /** Resolves `ref` and derives the base side once. Call it before any PR code runs. */
  pinBase(cwd: string, ref: string): Parsed<PinnedBase>;
  classifyRisk(changedFiles: readonly string[], detected: DetectedRepo, context: RiskContext): RiskAssessment;
  resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo): readonly string[];
}
