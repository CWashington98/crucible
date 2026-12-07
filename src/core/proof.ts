import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RiskAssessment } from "./slice.js";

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
    };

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
}

export type HandoffVerdict = "Ready to approve" | "Needs an engineer";

export interface HandoffBrief {
  readonly verdict: HandoffVerdict;
  readonly verdictReasons: readonly string[];
  readonly markdown: string;
}

export function validateProofBundle(
  raw: unknown,
  headSha: string,
  fileExists: (relOrAbsPath: string) => boolean,
): ProofValidationResult {
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Proof bundle must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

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
      if (art.kind === "command_trace") {
        if (typeof art.cmd !== "string" || !art.cmd.trim()) {
          errors.push(`Artifact #${i + 1} (command_trace) requires a non-empty cmd`);
        }
        if (art.exitCode !== 0) {
          errors.push(`Artifact #${i + 1} (command_trace) must have exitCode === 0`);
        }
        const hasOutput = typeof art.output === "string" && art.output.trim().length > 0;
        const hasLog = typeof art.logFile === "string" && fileExists(art.logFile);
        if (!hasOutput && !hasLog) {
          errors.push(
            `Artifact #${i + 1} (command_trace) requires non-empty output or an existing logFile`,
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
      } else {
        errors.push(
          `Artifact #${i + 1} has unsupported kind "${String(art.kind ?? "unknown")}" (expected one of: "command_trace", "red_green", "media")`,
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, errors: [], bundle: obj as unknown as ProofBundle };
}

export function loadAndValidateProof(cwd: string, headSha: string): ProofValidationResult {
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

  const fileExists = (p: string): boolean => {
    const candidate = existsSync(p) ? p : join(resolvedDir, p);
    if (!existsSync(candidate)) return false;
    return statSync(candidate).size > 0;
  };

  return validateProofBundle(parsed, headSha, fileExists);
}

export function renderHandoffBrief(input: {
  readonly headSha: string;
  readonly base: string;
  readonly risk: RiskAssessment;
  readonly verifyPassed: boolean;
  readonly hasVerifyCmds: boolean;
  readonly proof: ProofValidationResult;
}): HandoffBrief {
  const reasons: string[] = [];

  if (!input.verifyPassed) reasons.push("Local verification checks did not pass.");
  if (!input.hasVerifyCmds) {
    reasons.push("Repository has no automated verification commands (L0 bare repo).");
  }
  if (!input.proof.ok) {
    reasons.push(`Irrefutable proof check failed: ${input.proof.errors[0] ?? "missing proof"}`);
  }
  if (input.risk.level === "high") {
    reasons.push(`High-risk files changed: ${input.risk.reason}`);
  }

  const verdict: HandoffVerdict = reasons.length === 0 ? "Ready to approve" : "Needs an engineer";

  const summaryLines = input.proof.bundle
    ? input.proof.bundle.summary.map((s) => `- ${s}`).join("\n")
    : "- *(No plain-English summary provided yet)*";

  const artifactLines = input.proof.bundle
    ? input.proof.bundle.artifacts
        .map((a) => {
          if (a.kind === "command_trace") return `- Command passed (\`${a.cmd}\`)`;
          if (a.kind === "red_green") {
            return `- Red→Green verified (\`${a.testCmd}\`: failed on base, passed on HEAD)`;
          }
          return `- Visual proof: ${a.caption} (\`${a.path}\`)`;
        })
        .join("\n")
    : "- *(No verified proof artifacts)*";

  const notCoveredLines = input.proof.bundle
    ? input.proof.bundle.notCovered.map((s) => `- ${s}`).join("\n")
    : "- *(Missing required Not Covered disclosure)*";

  const reasonBlock =
    reasons.length > 0
      ? `\n### Why an engineer is needed\n${reasons.map((r) => `- ${r}`).join("\n")}\n`
      : "";

  const markdown = [
    `## Verdict: ${verdict}`,
    reasonBlock.trimEnd(),
    `### What changed`,
    summaryLines,
    ``,
    `### Proof you can check (\`${input.headSha.slice(0, 12)}\` against \`${input.base}\`)`,
    artifactLines,
    ``,
    `### What wasn't checked`,
    notCoveredLines,
  ]
    .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
    .join("\n");

  return { verdict, verdictReasons: reasons, markdown };
}
