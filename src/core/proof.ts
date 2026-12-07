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

export interface FileExistsOptions {
  /** Accept a 0-byte file (e.g. the log of a silent `tsc --noEmit`). Media files never set this. */
  readonly allowEmpty?: boolean;
}

export function validateProofBundle(
  raw: unknown,
  headSha: string,
  fileExists: (relOrAbsPath: string, opts?: FileExistsOptions) => boolean,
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

  const fileExists = (p: string, opts?: FileExistsOptions): boolean => {
    const candidate = existsSync(p) ? p : join(resolvedDir, p);
    if (!existsSync(candidate)) return false;
    return opts?.allowEmpty === true || statSync(candidate).size > 0;
  };

  return validateProofBundle(parsed, headSha, fileExists);
}

export interface ReviewRow {
  readonly reviewer: string;
  readonly verdict: string;
  readonly note?: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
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
    plainReasons.push("The proof that this change works is missing or incomplete.");
  }
  if (input.risk.level === "high") {
    reasons.push(`High-risk files changed: ${input.risk.reason}`);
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
            : [],
      )
    : [];
  const liveChecks = bundle
    ? bundle.artifacts.flatMap((a) =>
        a.kind === "media" ? [`- [${tick}] Verify live: ${oneLine(a.caption)} (\`${a.path}\`)`] : [],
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
    input.risk.level === "high" ? [`- High-risk files changed: ${oneLine(input.risk.reason)}`] : [];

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
