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
  const skip = new Set([
    "node_modules",
    ".git",
    "dist",
    ".next",
    ".turbo",
    "coverage",
    ".crucible",
    // Build output and dependency caches from other ecosystems.
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".build",
    "DerivedData",
    "Pods",
    "vendor",
  ]);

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

const SCANNABLE_EXTENSIONS =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|swift|toml|yaml|yml|cfg|ini|tla)$/i;

function fileContent(cwd: string, rel: string): string | null {
  if (!SCANNABLE_EXTENSIONS.test(rel)) return null;
  try {
    return readFileSync(join(cwd, rel), "utf8");
  } catch {
    return null;
  }
}

function anyFileMatches(cwd: string, files: readonly string[], pattern: RegExp): boolean {
  return files.some((rel) => {
    const content = fileContent(cwd, rel);
    return content !== null && pattern.test(content);
  });
}

/** One ecosystem's way of proving a check: a path filter plus a content pattern (or just a path match). */
interface EcosystemProbe {
  readonly label: string;
  readonly paths: RegExp;
  /** Absent means a matching path alone is enough. */
  readonly content?: RegExp;
  /** Minimum number of content matches (default 1). */
  readonly minMatches?: number;
}

/** Returns the labels of every ecosystem whose probe matches somewhere in the repo. */
function matchEcosystems(cwd: string, files: readonly string[], probes: readonly EcosystemProbe[]): string[] {
  return probes
    .filter((probe) =>
      files
        .filter((f) => probe.paths.test(f))
        .some((rel) => {
          if (!probe.content) return true;
          const text = fileContent(cwd, rel);
          if (text === null) return false;
          const flags = probe.content.flags.includes("g") ? probe.content.flags : `${probe.content.flags}g`;
          return (text.match(new RegExp(probe.content.source, flags))?.length ?? 0) >= (probe.minMatches ?? 1);
        }),
    )
    .map((probe) => probe.label);
}

const FORMAL_PROBES: readonly EcosystemProbe[] = [
  {
    label: "modelCheck / checkInvariants / machineTable",
    paths: /test|spec|graph|machine|formal/i,
    content: /modelCheck|transitionRows|machineTable|checkInvariants/,
  },
  { label: "Hypothesis RuleBasedStateMachine", paths: /\.py$/, content: /RuleBasedStateMachine/ },
  { label: "stateright model", paths: /\.rs$|(^|\/)Cargo\.toml$/, content: /stateright/ },
  { label: "TLA+ spec", paths: /\.tla$/ },
];

const PROPERTY_PROBES: readonly EcosystemProbe[] = [
  {
    label: "fast-check (JS/TS)",
    paths: /test|spec|package\.json/i,
    content: /fast-check|fc\.property|fc\.assert|fc\.commands/,
  },
  {
    label: "Hypothesis (Python)",
    paths: /\.py$|(^|\/)pyproject\.toml$/,
    content: /hypothesis|@given|RuleBasedStateMachine/,
  },
  { label: "proptest/quickcheck (Rust)", paths: /\.rs$|(^|\/)Cargo\.toml$/, content: /proptest|quickcheck/ },
  { label: "Go native fuzzing", paths: /_test\.go$/, content: /f\.Fuzz|testing\.F/ },
  { label: "SwiftCheck (Swift)", paths: /\.swift$/, content: /SwiftCheck/ },
];

const BOUNDARY_PROBES: readonly EcosystemProbe[] = [
  {
    label: "ESLint/oxlint restricted imports (JS/TS)",
    paths: /eslint|oxlint/i,
    content: /no-restricted-imports|no-restricted-paths|boundaries/,
  },
  { label: "tach (Python)", paths: /(^|\/)tach\.toml$/ },
  { label: "import-linter (Python)", paths: /(^|\/)\.importlinter$/ },
  {
    label: "import-linter (Python)",
    paths: /(^|\/)(pyproject\.toml|setup\.cfg|tox\.ini)$/,
    content: /import-linter|\[tool\.importlinter\]|\[importlinter\]/,
  },
  { label: "internal/ packages (Go)", paths: /(^|\/)internal\/.+\.go$/ },
  { label: "depguard (Go)", paths: /(^|\/)\.golangci\.ya?ml$/, content: /depguard/ },
  { label: "cargo-deny (Rust)", paths: /(^|\/)deny\.toml$/ },
  { label: "Cargo [workspace] (Rust)", paths: /(^|\/)Cargo\.toml$/, content: /\[workspace\][\s\S]*members/ },
  {
    label: "multi-target Package.swift (Swift)",
    paths: /(^|\/)Package\.swift$/,
    content: /\.(target|executableTarget)\(/,
    minMatches: 2,
  },
];

const APP_SANDBOX_PROOF = /app-sandbox\/SKILL\.md|playwright\.config|e2e|UITests|XCUITest|cypress\.config/i;

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.(test|spec)\.(ts|tsx|js|jsx|py|rs|go)$/i,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go)$/,
  /Tests\.swift$/,
  /(^|\/)tests\/[^/]+\.rs$/,
];

function describeFound(labels: readonly string[], none: string): string {
  return labels.length > 0 ? `Found ${[...new Set(labels)].join(", ")}` : none;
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
    detected.verifyCmds.some((c) => /test|pytest|cargo|go test|swift test/i.test(c)) ||
    files.some((f) => TEST_FILE_PATTERNS.some((p) => p.test(f)));

  const formalFound = matchEcosystems(repoRoot, files, FORMAL_PROBES);
  const propertyFound = matchEcosystems(repoRoot, files, PROPERTY_PROBES);
  const boundaryFound = matchEcosystems(repoRoot, files, BOUNDARY_PROBES);
  const hasFormalCheck = formalFound.length > 0;
  const hasPropertyFuzz = propertyFound.length > 0;
  const hasBoundaryLints = boundaryFound.length > 0;
  const hasAppSandbox = files.some((f) => APP_SANDBOX_PROOF.test(f));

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
      detail: describeFound(formalFound, "No formal state-machine checks found yet"),
    },
    {
      id: "property-fuzzing",
      level: "L2",
      label: "Property-based / stateful fuzzing",
      passed: hasPropertyFuzz,
      detail: describeFound(
        propertyFound,
        "No property-based tests found (fast-check, Hypothesis, proptest, Go fuzzing, SwiftCheck)",
      ),
    },
    {
      id: "fcis-boundary-lints",
      level: "L2",
      label: "Enforced FC/IS import boundaries",
      passed: hasBoundaryLints,
      detail: describeFound(
        boundaryFound,
        "No import-boundary enforcement found (ESLint, import-linter, internal/, Cargo workspace, multi-target Package.swift)",
      ),
    },
    {
      id: "live-proof-harness",
      level: "L2",
      label: "Live app-drive / E2E proof harness",
      passed: hasAppSandbox,
      detail: hasAppSandbox ? "Found E2E / app-sandbox proof setup" : "No Playwright/Cypress/XCUITest/E2E or app-sandbox skill found",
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
