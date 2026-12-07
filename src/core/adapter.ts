import type { RiskAssessment, SliceBrief } from "./slice.js";

export interface CrucibleConfig {
  readonly trunk?: string;
  readonly verify?: readonly string[];
  readonly highRiskPaths?: readonly string[];
  readonly maxReviewRounds?: number;
  /** Repo-relative path to a PR template; overrides auto-detection. */
  readonly prTemplate?: string;
}

export interface DetectedRepo {
  readonly trunk: string;
  readonly stack: "node" | "python" | "rust" | "go" | "swift" | "make" | "unknown";
  readonly verifyCmds: readonly string[];
  readonly highRiskPaths: readonly string[];
  readonly maxReviewRounds: number;
  /** Repo-relative path to the PR template, when configured or detected. */
  readonly prTemplate?: string;
  readonly configSource: "crucible.json" | "auto-detected";
}

export interface RepoAdapter {
  readonly name: string;
  detect(cwd: string): DetectedRepo;
  classifyRisk(changedFiles: readonly string[], detected: DetectedRepo): RiskAssessment;
  resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo): readonly string[];
}
