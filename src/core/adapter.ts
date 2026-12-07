import type { RiskAssessment, SliceBrief } from "./slice.js";

export interface CrucibleConfig {
  readonly trunk?: string;
  readonly verify?: readonly string[];
  readonly highRiskPaths?: readonly string[];
  readonly maxReviewRounds?: number;
}

export interface DetectedRepo {
  readonly trunk: string;
  readonly stack: "node" | "python" | "rust" | "go" | "make" | "unknown";
  readonly verifyCmds: readonly string[];
  readonly highRiskPaths: readonly string[];
  readonly maxReviewRounds: number;
  readonly configSource: "crucible.json" | "auto-detected";
}

export interface RepoAdapter {
  readonly name: string;
  detect(cwd: string): DetectedRepo;
  classifyRisk(changedFiles: readonly string[], detected: DetectedRepo): RiskAssessment;
  resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo): readonly string[];
}
