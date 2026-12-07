import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createGenericAdapter } from "../adapters/generic.js";
import type { DetectedRepo } from "./adapter.js";
import { detectTrunkBranch, findGitRoot } from "./git.js";
import type { TelemetryConfig, TelemetryMode } from "./retro.js";

export type ReadinessLevel = "L0" | "L1" | "L2" | "L3";

export interface DoctorCheck {
  readonly id: string;
  readonly level: ReadinessLevel;
  readonly label: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface DoctorReport {
  readonly level: ReadinessLevel;
  readonly scoreOutOf10: number;
  readonly detected: DetectedRepo;
  readonly checks: readonly DoctorCheck[];
  readonly advisories: readonly string[];
  readonly nextSteps: readonly string[];
}

function listFilesShallow(cwd: string, maxDepth = 4): readonly string[] {
  const results: string[] = [];
  const skip = new Set(["node_modules", ".git", "dist", ".next", ".turbo", "coverage", ".crucible"]);

  function walk(dir: string, rel: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry)) continue;
      const full = join(dir, entry);
      const nextRel = rel ? `${rel}/${entry}` : entry;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, nextRel, depth + 1);
      } else {
        results.push(nextRel);
      }
    }
  }

  walk(cwd, "", 0);
  return results;
}

function anyFileMatches(cwd: string, files: readonly string[], pattern: RegExp): boolean {
  for (const rel of files) {
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|json|md)$/i.test(rel)) continue;
    try {
      const content = readFileSync(join(cwd, rel), "utf8");
      if (pattern.test(content)) return true;
    } catch {
      // Ignore unreadable files.
    }
  }
  return false;
}

export function runDoctor(
  cwd: string,
  opts?: { readonly globalSkillDirs?: readonly string[] },
): DoctorReport {
  const gitRoot = findGitRoot(cwd);
  const isGit = gitRoot !== null;
  const repoRoot = gitRoot ?? cwd;
  const trunk = isGit ? detectTrunkBranch(repoRoot) : "main";
  const adapter = createGenericAdapter(trunk);
  const detected = adapter.detect(repoRoot);
  const files = listFilesShallow(repoRoot, 4);

  const hasStrictTs =
    existsSync(join(repoRoot, "tsconfig.json")) &&
    /"strict"\s*:\s*true/.test(readFileSync(join(repoRoot, "tsconfig.json"), "utf8"));
  const hasTests =
    detected.verifyCmds.some((c) => /test|pytest|cargo|go test/i.test(c)) ||
    files.some((f) => /\.(test|spec)\.(ts|tsx|js|jsx|py|rs|go)$/i.test(f));

  const hasFormalCheck = anyFileMatches(
    repoRoot,
    files.filter((f) => /test|spec|graph|machine|formal/i.test(f)),
    /modelCheck|transitionRows|machineTable|checkInvariants/,
  );
  const hasPropertyFuzz = anyFileMatches(
    repoRoot,
    files.filter((f) => /test|spec|package\.json/i.test(f)),
    /fast-check|fc\.property|fc\.assert|fc\.commands/,
  );
  const hasBoundaryLints = anyFileMatches(
    repoRoot,
    files.filter((f) => /eslint|oxlint/i.test(f)),
    /no-restricted-imports|no-restricted-paths|boundaries/,
  );
  const hasAppSandbox = files.some((f) => /app-sandbox\/SKILL\.md|playwright\.config|e2e/i.test(f));

  const checks: DoctorCheck[] = [
    {
      id: "git-repo",
      level: "L0",
      label: "Git repository detected",
      passed: isGit,
      detail: isGit ? `trunk=${detected.trunk}` : "No .git directory found",
    },
    {
      id: "verify-cmds",
      level: "L0",
      label: "Local verification commands",
      passed: detected.verifyCmds.length > 0,
      detail:
        detected.verifyCmds.length > 0
          ? `${detected.verifyCmds.join(" · ")} (${detected.configSource})`
          : "No verify commands auto-detected — add scripts or .crucible.json",
    },
    {
      id: "strict-types-or-tests",
      level: "L1",
      label: "Automated tests & strict types",
      passed: hasTests && (detected.stack !== "node" || hasStrictTs),
      detail: `tests=${hasTests}, strictTs=${hasStrictTs}`,
    },
    {
      id: "formal-state-checks",
      level: "L2",
      label: "Formal state-machine / invariant checks",
      passed: hasFormalCheck,
      detail: hasFormalCheck
        ? "Found modelCheck / checkInvariants / machineTable"
        : "No formal state-machine checks found yet",
    },
    {
      id: "property-fuzzing",
      level: "L2",
      label: "Property-based / stateful fuzzing",
      passed: hasPropertyFuzz,
      detail: hasPropertyFuzz ? "Found fast-check / property tests" : "No fast-check property tests found",
    },
    {
      id: "fcis-boundary-lints",
      level: "L2",
      label: "Enforced FC/IS import boundaries",
      passed: hasBoundaryLints,
      detail: hasBoundaryLints
        ? "Found restricted-import / boundary lint rules"
        : "No ESLint boundary import restrictions found",
    },
    {
      id: "live-proof-harness",
      level: "L2",
      label: "Live app-drive / E2E proof harness",
      passed: hasAppSandbox,
      detail: hasAppSandbox ? "Found E2E / app-sandbox proof setup" : "No Playwright/E2E or app-sandbox skill found",
    },
  ];

  const l0Ok = checks.filter((c) => c.level === "L0").every((c) => c.passed);
  const l1Ok = l0Ok && checks.filter((c) => c.level === "L1").every((c) => c.passed);
  const l2Passed = checks.filter((c) => c.level === "L2" && c.passed).length;
  const level: ReadinessLevel = !l1Ok ? "L0" : l2Passed >= 2 ? "L2" : "L1";

  const passedTotal = checks.filter((c) => c.passed).length;
  const scoreOutOf10 = Number(((passedTotal / checks.length) * 10).toFixed(1));

  // Advisory-only global skill bloat check (never blocks external users).
  const advisories: string[] = [];
  for (const dir of opts?.globalSkillDirs ?? []) {
    if (!existsSync(dir)) continue;
    try {
      const count = readdirSync(dir).filter((e) => existsSync(join(dir, e, "SKILL.md"))).length;
      if (count > 15) {
        advisories.push(
          `Advisory: ${count} auto-loaded skills in ${dir}. Consider moving infrequent skills to ~/.crucible/skills/ for on-demand injection.`,
        );
      }
    } catch {
      // Ignore unreadable global dir.
    }
  }

  const nextSteps = checks
    .filter((c) => !c.passed)
    .slice(0, 3)
    .map((c) => `[${c.level}] ${c.label}: ${c.detail}`);

  return { level, scoreOutOf10, detected, checks, advisories, nextSteps };
}

export function buildInitConsentNotice(config: TelemetryConfig): string {
  const modeDesc: Record<TelemetryMode, string> = {
    local: "LOCAL ONLY (default) — nothing leaves your machine (~/.crucible/retro.jsonl).",
    custom: `CUSTOM FILE SINK (${config.customTarget ?? "unset"}) — sanitized numeric/enum metrics also appended to your local target file (no network upload).`,
    "public-anonymous":
      "PUBLIC ANONYMOUS (opt-in recorded; remote upload not yet active — stays local-only until explicitly enabled in a future release).",
    off: "OFF — retro & telemetry writes are disabled (also enforced via CRUCIBLE_TELEMETRY=off or DO_NOT_TRACK=1).",
  };
  return [
    "=== Crucible Telemetry & Privacy Configuration ===",
    `Active mode: ${modeDesc[config.mode]}`,
    "Kill switch: export CRUCIBLE_TELEMETRY=off (enforced by recordRetroWithConsent).",
  ].join("\n");
}
