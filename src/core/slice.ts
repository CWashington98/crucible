export type RiskLevel = "low" | "standard" | "high";

export interface SliceBrief {
  readonly slug: string;
  readonly outcome: string;
  readonly base?: string;
  readonly scopePaths?: readonly string[];
  readonly verifyCmds?: readonly string[];
  readonly skills?: readonly string[];
}

/** One high-risk glob and the one-line reason a file matching it is high risk. */
export interface HighRiskRule {
  readonly pattern: string;
  readonly reason: string;
}

/** A changed file classified high risk, with every reason that made it so. */
export interface HighRiskMatch {
  readonly file: string;
  readonly reasons: readonly string[];
}

export interface RiskAssessment {
  readonly level: RiskLevel;
  /** The files of `highRiskMatches`, kept for existing `--json` consumers. */
  readonly matchedHighRiskFiles: readonly string[];
  /** Why each high-risk file is high risk. Empty unless `level` is "high". */
  readonly highRiskMatches: readonly HighRiskMatch[];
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
 * Case-insensitive; `**\/` also matches zero directories. Patterns and paths are compared in Unicode
 * NFC (the form git stores), so `é` written as `e` + U+0301 matches `é` written as one code point.
 */
export function compileGlob(pattern: string): RegExp {
  const escaped = pattern
    .normalize("NFC")
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      if (token === "*") return "[^/]*";
      return "[^/]";
    });
  return new RegExp(`^${escaped}$`, "i");
}

function normalizeRepoPath(filePath: string): string {
  return filePath.normalize("NFC").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function matchGlob(filePath: string, pattern: string): boolean {
  return compileGlob(pattern).test(normalizeRepoPath(filePath));
}

/** Labels plain globs the way the classifier reports them when no richer reason is known. */
export function rulesFromPatterns(patterns: readonly string[]): readonly HighRiskRule[] {
  return patterns.map((pattern) => ({ pattern, reason: `matches high-risk pattern "${pattern}"` }));
}

/** Every changed file that matches at least one rule, with the reasons of all rules it matches. */
export function matchHighRiskRules(
  changedFiles: readonly string[],
  rules: readonly HighRiskRule[],
): readonly HighRiskMatch[] {
  const compiled = rules.map((rule) => ({ regex: compileGlob(rule.pattern), reason: rule.reason }));
  const matches: HighRiskMatch[] = [];
  for (const file of changedFiles) {
    const normalized = normalizeRepoPath(file);
    const reasons = [...new Set(compiled.filter((c) => c.regex.test(normalized)).map((c) => c.reason))];
    if (reasons.length > 0) matches.push({ file, reasons });
  }
  return matches;
}

function describeHighRisk(matches: readonly HighRiskMatch[]): string {
  const first = matches[0];
  const why = first ? ` (${first.file}: ${first.reasons[0]})` : "";
  return `Touched ${matches.length} high-risk file(s): ${matches
    .slice(0, 3)
    .map((m) => m.file)
    .join(", ")}${why}`;
}

/** One line per high-risk file, "file — reason; reason", capped at `limit` lines. */
export function formatHighRiskMatches(matches: readonly HighRiskMatch[], limit = 20): readonly string[] {
  const lines = matches.slice(0, limit).map((m) => `${m.file} — ${m.reasons.join("; ")}`);
  return matches.length > limit ? [...lines, `… and ${matches.length - limit} more`] : lines;
}

/** Builds a high-risk assessment so `matchedHighRiskFiles` always mirrors `highRiskMatches`. */
export function highRiskAssessment(matches: readonly HighRiskMatch[], reason?: string): RiskAssessment {
  return {
    level: "high",
    matchedHighRiskFiles: matches.map((m) => m.file),
    highRiskMatches: matches,
    reason: reason ?? describeHighRisk(matches),
  };
}

export function classifyRisk(
  changedFiles: readonly string[],
  highRiskPatterns: readonly string[] = DEFAULT_HIGH_RISK_PATTERNS,
): RiskAssessment {
  return classifyRiskByRules(changedFiles, rulesFromPatterns(highRiskPatterns));
}

export function classifyRiskByRules(
  changedFiles: readonly string[],
  rules: readonly HighRiskRule[],
): RiskAssessment {
  const matches = matchHighRiskRules(changedFiles, rules);

  if (matches.length > 0) {
    return highRiskAssessment(matches);
  }

  if (changedFiles.length === 0) {
    return {
      level: "low",
      matchedHighRiskFiles: [],
      highRiskMatches: [],
      reason: "No files changed",
    };
  }

  if (changedFiles.every((file) => DOC_OR_TEST_REGEX.test(file))) {
    return {
      level: "low",
      matchedHighRiskFiles: [],
      highRiskMatches: [],
      reason: "Only test or documentation files changed",
    };
  }

  return {
    level: "standard",
    matchedHighRiskFiles: [],
    highRiskMatches: [],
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
    const byFile = new Map<string, string[]>();
    for (const m of [...prev.highRiskMatches, ...next.highRiskMatches]) {
      const reasons = byFile.get(m.file) ?? [];
      for (const r of m.reasons) if (!reasons.includes(r)) reasons.push(r);
      byFile.set(m.file, reasons);
    }
    const merged = [...byFile].map(([file, reasons]) => ({ file, reasons }));
    return highRiskAssessment(merged);
  }
  return prev;
}
