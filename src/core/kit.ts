import type { DoctorReport } from "./doctor.js";
import { createRatchetBaseline, extractDoctorRatchetMetrics, RATCHET_BASELINE_REL_PATH } from "./ratchet.js";

export type KitMode = "greenfield" | "brownfield";

export interface KitFilePlan {
  readonly relPath: string;
  readonly content: string;
  readonly purpose: string;
}

const ZERO_DEBT_METRICS: Readonly<Record<string, number>> = {
  directClockReads: 0,
  escapeHatches: 0,
  filesOver1000Loc: 0,
  highBlindSpots: 0,
  mediumBlindSpots: 0,
};

/**
 * Generates a plain, repo-owned, vendor-neutral drop-in kit for either a
 * greenfield (0-debt, strict from commit 1) or brownfield (freeze today's debt,
 * enable strangler-fig migration) repository.
 */
export function buildRepoKitPlan(
  report: DoctorReport,
  mode: KitMode,
  tripwireTemplate: string,
  nowIso: string,
): readonly KitFilePlan[] {
  const verify =
    report.detected.verifyCmds.length > 0
      ? [...report.detected.verifyCmds]
      : ["echo 'Configure verify commands in .crucible.json'"];

  const crucibleConfig =
    mode === "greenfield"
      ? {
          verify,
          stranglerFig: false,
          principles: {
            fcis: true,
            explicitStateMachines: true,
            boundedFailClosed: true,
            deterministicEffects: true,
            schemaDerivation: true,
            rootCauseOnRetry: true,
          },
        }
      : {
          verify,
          stranglerFig: true,
          principles: {
            boundedFailClosed: true,
            rootCauseOnRetry: true,
          },
        };

  const ratchetMetrics =
    mode === "greenfield" ? ZERO_DEBT_METRICS : extractDoctorRatchetMetrics(report);
  const ratchetBaseline = createRatchetBaseline(ratchetMetrics, nowIso);

  const trunk = report.detected.trunk || "main";
  const tripwireContent = tripwireTemplate.replace(
    /branches:\s*\[main\]/,
    `branches: [${trunk}]`,
  );

  return [
    {
      relPath: ".crucible.json",
      content: `${JSON.stringify(crucibleConfig, null, 2)}\n`,
      purpose:
        mode === "greenfield"
          ? "Strict day-1 Crucible policy (all 6 principles enabled)"
          : "Brownfield Crucible policy (starter principles + stranglerFig enabled)",
    },
    {
      relPath: RATCHET_BASELINE_REL_PATH,
      content: `${JSON.stringify(ratchetBaseline, null, 2)}\n`,
      purpose:
        mode === "greenfield"
          ? "Zero-debt shrink-only ratchet baseline"
          : "Frozen brownfield shrink-only ratchet baseline (blocks new debt from PR #1)",
    },
    {
      relPath: ".github/workflows/crucible-tripwire.yml",
      content: tripwireContent.endsWith("\n") ? tripwireContent : `${tripwireContent}\n`,
      purpose: `Free post-merge tripwire on push to ${trunk} (detects unverified UI merges)`,
    },
  ];
}
