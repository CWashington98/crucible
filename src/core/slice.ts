export type RiskLevel = "low" | "standard" | "high";

export interface SliceBrief {
  readonly slug: string;
  readonly outcome: string;
  readonly base?: string;
  readonly scopePaths?: readonly string[];
  readonly verifyCmds?: readonly string[];
  readonly skills?: readonly string[];
}

export interface RiskAssessment {
  readonly level: RiskLevel;
  readonly matchedHighRiskFiles: readonly string[];
  readonly reason: string;
}

export const DEFAULT_HIGH_RISK_PATTERNS: readonly string[] = [
  "**/auth/**",
  "**/*auth*",
  "**/billing/**",
  "**/payments/**",
  "**/migrations/**",
  "**/*.sql",
  "**/.env*",
  "**/secrets/**",
  "**/.github/workflows/**",
  // Crucible's own gate config: verify commands, risk paths and timeouts live here,
  // so a change to it can weaken every other check.
  "**/.crucible.json",
  "**/security/**",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "**/bun.lock",
  "**/Cargo.lock",
  "**/go.sum",
  "**/uv.lock",
  "**/poetry.lock",
  "**/Podfile.lock",
  "**/Gemfile.lock",
];

const DOC_OR_TEST_REGEX = /(^|\/)(__tests__|tests?|docs?)\/|\.(test|spec|md|txt)$/i;

export function validateSliceBrief(
  raw: unknown,
): { readonly ok: true; readonly brief: SliceBrief } | { readonly ok: false; readonly errors: readonly string[] } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["SliceBrief must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (typeof obj.slug !== "string" || !/^[a-z0-9][a-z0-9-_]{1,63}$/i.test(obj.slug)) {
    errors.push("slug must be 2-64 alphanumeric/dash/underscore characters");
  }
  if (typeof obj.outcome !== "string" || obj.outcome.trim().length < 5) {
    errors.push("outcome must be a plain-English description (at least 5 characters)");
  }
  if (obj.base !== undefined && (typeof obj.base !== "string" || !obj.base.trim())) {
    errors.push("base, when provided, must be a non-empty branch or ref name");
  }
  for (const field of ["scopePaths", "verifyCmds", "skills"] as const) {
    const val = obj[field];
    if (val !== undefined && (!Array.isArray(val) || !val.every((x) => typeof x === "string"))) {
      errors.push(`${field}, when provided, must be an array of strings`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const brief: SliceBrief = {
    slug: obj.slug as string,
    outcome: (obj.outcome as string).trim(),
    ...(obj.base !== undefined ? { base: (obj.base as string).trim() } : {}),
    ...(obj.scopePaths !== undefined ? { scopePaths: obj.scopePaths as string[] } : {}),
    ...(obj.verifyCmds !== undefined ? { verifyCmds: obj.verifyCmds as string[] } : {}),
    ...(obj.skills !== undefined ? { skills: obj.skills as string[] } : {}),
  };

  return { ok: true, brief };
}

/**
 * Simple glob matcher supporting *, **, and ? without external dependencies.
 */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const escaped = pattern
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      if (token === "*") return "[^/]*";
      return "[^/]";
    });
  return new RegExp(`^${escaped}$`, "i").test(normalized);
}

export function classifyRisk(
  changedFiles: readonly string[],
  highRiskPatterns: readonly string[] = DEFAULT_HIGH_RISK_PATTERNS,
): RiskAssessment {
  const matched = changedFiles.filter((file) =>
    highRiskPatterns.some((pattern) => matchGlob(file, pattern)),
  );

  if (matched.length > 0) {
    return {
      level: "high",
      matchedHighRiskFiles: matched,
      reason: `Touched ${matched.length} high-risk file(s): ${matched.slice(0, 3).join(", ")}`,
    };
  }

  if (changedFiles.length === 0) {
    return {
      level: "low",
      matchedHighRiskFiles: [],
      reason: "No files changed",
    };
  }

  if (changedFiles.every((file) => DOC_OR_TEST_REGEX.test(file))) {
    return {
      level: "low",
      matchedHighRiskFiles: [],
      reason: "Only test or documentation files changed",
    };
  }

  return {
    level: "standard",
    matchedHighRiskFiles: [],
    reason: `${changedFiles.length} standard application file(s) changed`,
  };
}

const RISK_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  standard: 1,
  high: 2,
};

/**
 * Monotonic risk ratchet: risk can stay the same or increase, never downgrade
 * across fix rounds. Merges matchedHighRiskFiles when both rounds are high.
 */
export function ratchetRisk(prev: RiskAssessment, next: RiskAssessment): RiskAssessment {
  if (RISK_RANK[next.level] > RISK_RANK[prev.level]) {
    return next;
  }
  if (prev.level === "high" && next.level === "high") {
    const merged = [...new Set([...prev.matchedHighRiskFiles, ...next.matchedHighRiskFiles])];
    return {
      level: "high",
      matchedHighRiskFiles: merged,
      reason: `Touched ${merged.length} high-risk file(s): ${merged.slice(0, 3).join(", ")}`,
    };
  }
  return prev;
}
