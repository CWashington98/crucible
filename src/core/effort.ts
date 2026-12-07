import type { RiskLevel } from "./slice.js";

export type AgentStage = "build" | "security-check" | "review" | "review-fix";
export type Effort = "low" | "medium" | "high";

/**
 * Picks how hard an agent should think for a workflow stage at a given risk level.
 * Risky diffs and anything that judges someone else's work get the most effort;
 * routine builds on low-risk changes stay cheap.
 */
export function resolveEffort(stage: AgentStage, risk: RiskLevel): Effort {
  switch (stage) {
    case "security-check":
      return "high";
    case "review":
      return risk === "low" ? "medium" : "high";
    case "review-fix":
    case "build":
      return risk === "high" ? "high" : "medium";
  }
}

/** One-line instruction appended to agent briefs, since T3.agent has no effort setting of its own. */
export function effortDirective(effort: Effort): string {
  return `Reasoning effort: ${effort}.`;
}
