import type { RiskAssessment, SliceBrief } from "./slice.js";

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
}

/**
 * Every top-level `.crucible.json` key. `satisfies` makes the compiler fail if
 * this drifts from CrucibleConfig in either direction.
 */
const CRUCIBLE_CONFIG_KEYS = {
  trunk: true,
  verify: true,
  highRiskPaths: true,
  extendHighRiskPaths: true,
  replaceHighRiskPaths: true,
  maxReviewRounds: true,
  prTemplate: true,
  principles: true,
  architecture: true,
  surfaces: true,
  mutation: true,
  timeouts: true,
  verifyTimeoutMs: true,
  stranglerFig: true,
} as const satisfies Record<keyof CrucibleConfig, true>;

const KNOWN_CONFIG_KEYS: readonly string[] = Object.keys(CRUCIBLE_CONFIG_KEYS);

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** The known key a typo was most likely meant to be, if any is close enough. */
function closestConfigKey(key: string): string | undefined {
  const lower = key.toLowerCase();
  let best: { readonly key: string; readonly distance: number } | undefined;
  for (const known of KNOWN_CONFIG_KEYS) {
    const distance = editDistance(lower, known.toLowerCase());
    if (!best || distance < best.distance) best = { key: known, distance };
  }
  const tolerance = Math.max(2, Math.floor(key.length / 4));
  return best && best.distance <= tolerance ? best.key : undefined;
}

/**
 * One warning per top-level `.crucible.json` key Crucible does not read, so a
 * typo like `verifyTimeout` is reported instead of silently falling back to defaults.
 */
export function unknownConfigKeyWarnings(config: object): readonly string[] {
  return Object.keys(config)
    .filter((key) => !Object.prototype.hasOwnProperty.call(CRUCIBLE_CONFIG_KEYS, key))
    .map((key) => {
      const suggestion = closestConfigKey(key);
      const hint = suggestion
        ? `did you mean "${suggestion}"?`
        : `Known keys: ${KNOWN_CONFIG_KEYS.join(", ")}.`;
      return `[crucible] Ignoring unknown .crucible.json key "${key}" — ${hint}`;
    });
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

export function resolveHighRiskPaths(
  defaults: readonly string[],
  overrides: Pick<CrucibleConfig, "highRiskPaths" | "extendHighRiskPaths" | "replaceHighRiskPaths">,
): readonly string[] {
  const clean = (list: unknown): readonly string[] =>
    Array.isArray(list)
      ? list.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : [];
  const custom = [...clean(overrides.highRiskPaths), ...clean(overrides.extendHighRiskPaths)];
  if (overrides.replaceHighRiskPaths === true) {
    if (custom.length === 0) {
      throw new Error(
        "Invalid .crucible.json: replaceHighRiskPaths: true requires a non-empty highRiskPaths list.",
      );
    }
    return [...new Set(custom)];
  }
  return [...new Set([...defaults, ...custom])];
}

export function resolveVerifyTimeoutMs(rawTopLevel: unknown): number | undefined {
  return parseVerifyTimeoutMs(rawTopLevel, "verifyTimeoutMs");
}

export interface DetectedRepo {
  readonly trunk: string;
  readonly stack: "node" | "python" | "rust" | "go" | "swift" | "make" | "unknown";
  readonly verifyCmds: readonly string[];
  readonly highRiskPaths: readonly string[];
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

export interface RepoAdapter {
  readonly name: string;
  detect(cwd: string): DetectedRepo;
  classifyRisk(changedFiles: readonly string[], detected: DetectedRepo): RiskAssessment;
  resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo): readonly string[];
}
