import type { RiskAssessment, SliceBrief } from "./slice.js";

export interface CrucibleConfig {
  readonly trunk?: string;
  readonly verify?: readonly string[];
  readonly highRiskPaths?: readonly string[];
  readonly maxReviewRounds?: number;
  /** Repo-relative path to a PR template; overrides auto-detection. */
  readonly prTemplate?: string;
  /** Opt-in toggles for the bundled principle leaves. Unset keys keep the lightweight defaults. */
  readonly principles?: PrinciplesConfig;
  /** Repo-relative globs that tell Crucible which diffs touch pure-core or stateful code. */
  readonly architecture?: ArchitectureConfig;
}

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
  readonly configSource: "crucible.json" | "auto-detected";
}

export interface RepoAdapter {
  readonly name: string;
  detect(cwd: string): DetectedRepo;
  classifyRisk(changedFiles: readonly string[], detected: DetectedRepo): RiskAssessment;
  resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo): readonly string[];
}
