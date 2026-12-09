import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createGenericAdapter } from "../adapters/generic.js";
import type { DetectedRepo } from "./adapter.js";
import { filesGlobsOf, scanConfigText, stripYamlComments } from "./config-text.js";
import { detectTrunkBranch, findGitRoot } from "./git.js";
import {
  extractDoctorRatchetMetrics,
  parseRatchetBaseline,
  RATCHET_BASELINE_REL_PATH,
  summarizeRatchetTrend,
  type RatchetTrend,
} from "./ratchet.js";
import type { TelemetryConfig, TelemetryMode } from "./retro.js";

export type ReadinessLevel = "L0" | "L1" | "L2" | "L3";

export interface DoctorCheck {
  readonly id: string;
  readonly level: ReadinessLevel;
  readonly label: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface BlindSpotFinding {
  readonly id: string;
  readonly severity: "high" | "medium";
  readonly file: string;
  readonly summary: string;
  readonly remediation: string;
}

export interface DoctorMetrics {
  readonly filesScanned: number;
  readonly escapeHatches: number;
  readonly escapeDensityPerFile: number;
  readonly filesOver1000Loc: readonly string[];
  readonly directClockReads: number;
  readonly clockDensityPerFile: number;
  readonly ignoredSourcePaths: number;
}

export interface DoctorGap {
  readonly metric: string;
  readonly current: string;
  readonly goal: string;
  readonly why: string;
  readonly how: string;
}

/**
 * How today's debt compares with the repo's shrink-only baseline (`.crucible/ratchets.json`).
 * Doctor only reports the trend; `crucible ratchet check` is the gate that fails on a regression.
 */
export type DoctorRatchetTrend =
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "invalid"; readonly path: string; readonly error: string }
  | ({ readonly kind: "compared"; readonly path: string } & RatchetTrend);

export interface DoctorReport {
  readonly level: ReadinessLevel;
  readonly scoreOutOf10: number;
  readonly detected: DetectedRepo;
  readonly checks: readonly DoctorCheck[];
  readonly blindSpots: readonly BlindSpotFinding[];
  readonly metrics: DoctorMetrics;
  readonly gaps: readonly DoctorGap[];
  readonly ratchetTrend: DoctorRatchetTrend;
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
      if (/^\.(claude|t3)\/worktrees(\/|$)/.test(nextRel)) continue;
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
  /\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|swift|toml|yaml|yml|cfg|ini|tla|eslintignore)$/i;
const SCANNABLE_BASENAMES = /(^|\/)\.(eslintignore|eslintrc)$/i;

function fileContent(cwd: string, rel: string): string | null {
  if (!SCANNABLE_EXTENSIONS.test(rel) && !SCANNABLE_BASENAMES.test(rel)) return null;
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
  {
    label: "Crucible guard script (JS/TS)",
    paths: /(^|\/)scripts\/check-guards\.mjs$/,
    content: /CORE_FORBIDDEN_IMPORT|forbidden import/i,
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

const MUTATION_PROBES: readonly EcosystemProbe[] = [
  { label: "Stryker (JS/TS)", paths: /stryker|package\.json/i, content: /stryker/i },
  { label: "mutmut (Python)", paths: /pyproject\.toml|setup\.cfg|Makefile/i, content: /mutmut/ },
  { label: "cargo-mutants (Rust)", paths: /Cargo\.toml|\.github\/workflows\//i, content: /cargo-mutants/ },
  { label: "gremlins (Go)", paths: /Makefile|\.github\/workflows\//i, content: /gremlins/ },
];

const RUNTIME_INVARIANT_PROBES: readonly EcosystemProbe[] = [
  {
    label: "invariant / assertNever (JS/TS)",
    paths: /\.(ts|tsx|js|jsx|mjs)$/,
    content: /\b(assertNever|assertInvariant|invariant)\s*\(/,
  },
  { label: "beartype / icontract (Python)", paths: /\.py$|pyproject\.toml$/, content: /beartype|icontract|@deal\./ },
  { label: "debug_assert! / turmoil (Rust)", paths: /\.rs$|Cargo\.toml$/, content: /debug_assert!|turmoil|madsim/ },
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

const SOURCE_CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|swift)$/i;
const TEST_OR_FIXTURE_PATH =
  /(^|\/)(__tests__|__mocks__|tests?|specs?|fixtures?|e2e|_generated)(\/|$)|\.(test|spec|generated|gen|d)\.[^/]+$|\.d\.ts$/i;
const ESCAPE_HATCH_RE = new RegExp(
  "(?::\\s*any\\b|\\bas\\s+any\\b|\\bas\\s+unknown\\s+as\\b|@ts-(?:ignore|expect-error)\\b|" +
    "eslint-" +
    "disable\\b)",
  "g",
);
const CLOCK_READ_RE = /\bDate\.now\s*\(|\bnew\s+Date\s*\(/g;

/** Generated or installed output; ignoring these in lint hides no hand-written source. */
const GENERATED_OR_INSTALLED_DIR = /(^|\/)(node_modules|_generated|dist|build|\.next|coverage)(\/|$)/;

/** `.eslintignore` entries that hide hand-written source under packages/, apps/ or src/. */
function ignoredSourceLines(eslintIgnore: string): readonly string[] {
  return eslintIgnore
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l && !l.startsWith("#") && /^(packages|apps|src)\//.test(l) && !GENERATED_OR_INSTALLED_DIR.test(l),
    );
}

function countIgnoredSourcePaths(repoRoot: string): number {
  const eslintIgnore = fileContent(repoRoot, ".eslintignore");
  return eslintIgnore ? ignoredSourceLines(eslintIgnore).length : 0;
}

const NO_EXPLICIT_ANY_OFF = /no-explicit-any["']?\s*:\s*["']?off["']?|no-explicit-any["']?\s*:\s*0\b/g;

/**
 * True when an ESLint config turns `no-explicit-any` off for anything beyond
 * test or generated files. An "off" inside a config block whose `files` globs
 * all target tests (e.g. `["**\/*.test.*"]`) is fine; one with no `files`, or
 * with any source glob, is not. Commented-out settings are ignored.
 */
function disablesExplicitAnyForSource(configText: string): boolean {
  const scan = scanConfigText(configText);
  for (const m of scan.code.matchAll(NO_EXPLICIT_ANY_OFF)) {
    const rulesObject = scan.container[m.index]!;
    const configBlock = rulesObject >= 0 ? scan.container[rulesObject]! : -1;
    const globs = configBlock >= 0 ? filesGlobsOf(scan, configBlock) : null;
    const testOnly = globs !== null && globs.length > 0 && globs.every((g) => TEST_OR_FIXTURE_PATH.test(g));
    if (!testOnly) return true;
  }
  return false;
}

function scanCodebaseMetrics(repoRoot: string, files: readonly string[]): DoctorMetrics {
  let filesScanned = 0;
  let escapeHatches = 0;
  let directClockReads = 0;
  const oversized: Array<{ readonly file: string; readonly lines: number }> = [];

  for (const rel of files) {
    if (!SOURCE_CODE_EXT.test(rel) || TEST_OR_FIXTURE_PATH.test(rel)) continue;
    const text = fileContent(repoRoot, rel);
    if (text === null) continue;
    filesScanned++;

    const lineCount = text.split("\n").length;
    if (lineCount > 1000) {
      oversized.push({ file: rel, lines: lineCount });
    }

    const escapes = text.match(ESCAPE_HATCH_RE);
    if (escapes) escapeHatches += escapes.length;

    const clocks = text.match(CLOCK_READ_RE);
    if (clocks) directClockReads += clocks.length;
  }

  oversized.sort((a, b) => b.lines - a.lines);
  const denom = Math.max(1, filesScanned);
  return {
    filesScanned,
    escapeHatches,
    escapeDensityPerFile: Number((escapeHatches / denom).toFixed(2)),
    filesOver1000Loc: oversized.slice(0, 10).map((f) => `${f.file} (${f.lines} LOC)`),
    directClockReads,
    clockDensityPerFile: Number((directClockReads / denom).toFixed(2)),
    ignoredSourcePaths: countIgnoredSourcePaths(repoRoot),
  };
}

function buildDoctorGaps(
  metrics: DoctorMetrics,
  blindSpots: readonly BlindSpotFinding[],
): readonly DoctorGap[] {
  const gaps: DoctorGap[] = [];
  const highBlindSpots = blindSpots.filter((b) => b.severity === "high");

  if (highBlindSpots.length > 0) {
    gaps.push({
      metric: "highBlindSpots",
      current: `${highBlindSpots.length} high (${blindSpots.length} total)`,
      goal: "0",
      why: "Silent guardrail blind spots give false confidence while letting bugs bypass CI.",
      how: highBlindSpots[0]!.remediation,
    });
  }
  if (metrics.ignoredSourcePaths > 0) {
    gaps.push({
      metric: "ignoredSourcePaths",
      current: `${metrics.ignoredSourcePaths} path(s) in .eslintignore`,
      goal: "0",
      why: "Ignored source folders blind custom lint and safety rules on real production code.",
      how: "Un-ignore source directories and freeze existing violations in a shrink-only baseline.",
    });
  }
  if (metrics.filesOver1000Loc.length > 0) {
    gaps.push({
      metric: "filesOver1000Loc",
      current: `${metrics.filesOver1000Loc.length} file(s) >1,000 LOC`,
      goal: "0",
      why: "High-fan-in God files blow up affected-test graphs, CI spend, and agent context.",
      how: "Carve pure FC/IS cores out of the largest hotspot in 1-outcome-per-PR strangler slices.",
    });
  }
  if (metrics.escapeHatches > 0) {
    gaps.push({
      metric: "escapeHatches",
      current: `${metrics.escapeHatches} (${metrics.escapeDensityPerFile}/file)`,
      goal: "0 (0.00/file)",
      why: "Type escapes and lint disables act as permission slips that agents copy into new code.",
      how: "Run `crucible ratchet init` to freeze today's count, then burn down touched files.",
    });
  }
  if (metrics.directClockReads > 0) {
    gaps.push({
      metric: "directClockReads",
      current: `${metrics.directClockReads} (${metrics.clockDensityPerFile}/file)`,
      goal: "0 (0.00/file)",
      why: "Direct Date.now()/new Date() calls block deterministic simulation testing (DST).",
      how: "Inject a Clock interface in pure cores and ban new direct clock reads in core paths.",
    });
  }
  return gaps;
}

function detectBlindSpots(
  repoRoot: string,
  files: readonly string[],
  hasTests: boolean,
): readonly BlindSpotFinding[] {
  const findings: BlindSpotFinding[] = [];
  const pkgText = fileContent(repoRoot, "package.json");
  const workflowFiles = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/i.test(f));
  const workflowContents = workflowFiles
    .map((f) => ({ file: f, text: stripYamlComments(fileContent(repoRoot, f) ?? "") }))
    .filter((w) => w.text.length > 0);

  // 1. tsconfig excludes tests without a wired tsconfig.test.json
  const rootTsConfig = fileContent(repoRoot, "tsconfig.json");
  if (rootTsConfig && hasTests) {
    const includesOnlySrc =
      /"include"\s*:\s*\[\s*"src\/\*\*\/\*/.test(rootTsConfig) && !/tests?/.test(rootTsConfig);
    const explicitlyExcludesTests = /"exclude"\s*:\s*\[[^\]]*tests?/.test(rootTsConfig);
    const hasTestTsConfigInScripts =
      pkgText !== null && /tsconfig\.test\.json|typecheck:tests/.test(pkgText);
    if ((includesOnlySrc || explicitlyExcludesTests) && !hasTestTsConfigInScripts) {
      findings.push({
        id: "tsconfig-excludes-tests",
        severity: "high",
        file: "tsconfig.json",
        summary: "Test files are excluded from `tsconfig.json` and no test typecheck config is wired.",
        remediation: "Add `tsconfig.test.json` extending `tsconfig.json` and run it inside `typecheck`.",
      });
    }
  }

  // 2. Any tsconfig setting noImplicitAny: false
  for (const rel of files.filter((f) => /(^|\/)tsconfig(\.[^/]+)?\.json$/i.test(f))) {
    const text = fileContent(repoRoot, rel);
    if (text && /"noImplicitAny"\s*:\s*false/.test(text)) {
      findings.push({
        id: "tsconfig-no-implicit-any-disabled",
        severity: "high",
        file: rel,
        summary: `\`${rel}\` sets \`noImplicitAny: false\`, weakening strict type checking.`,
        remediation: "Enable `noImplicitAny: true` (or freeze existing untyped files in a shrink-only ratchet).",
      });
    }
  }

  // 3. Broad .eslintignore blinding source directories
  const eslintIgnore = fileContent(repoRoot, ".eslintignore");
  if (eslintIgnore) {
    const ignoredCount = ignoredSourceLines(eslintIgnore).length;
    if (ignoredCount >= 5) {
      findings.push({
        id: "eslintignore-broad-source",
        severity: "high",
        file: ".eslintignore",
        summary: `\`.eslintignore\` ignores ${ignoredCount} paths under packages/apps/src, potentially blinding custom lint rules.`,
        remediation:
          "Un-ignore source directories for safety rules and freeze pre-existing violations in a shrink-only baseline.",
      });
    }
  }

  // 4. ESLint config disabling no-explicit-any for a source subtree
  for (const rel of files.filter((f) => /(^|\/)(\.eslintrc.*|eslint\.config\.[^/]+)$/i.test(f))) {
    const text = fileContent(repoRoot, rel);
    if (text && disablesExplicitAnyForSource(text)) {
      findings.push({
        id: "eslint-any-disabled",
        severity: "medium",
        file: rel,
        summary: `\`${rel}\` disables \`no-explicit-any\`, allowing unratcheted \`any\` escapes.`,
        remediation: "Re-enable `no-explicit-any` and freeze existing occurrences in a shrink-only suppression baseline.",
      });
    }
  }

  // 5. package.json lint script neutralizing warnings via --max-warnings > 0
  if (pkgText) {
    const maxWarnMatch = pkgText.match(/--max-warnings(?:=|\s+)([1-9]\d*)/);
    if (maxWarnMatch) {
      findings.push({
        id: "lint-max-warnings-relaxed",
        severity: "medium",
        file: "package.json",
        summary: `Lint script allows up to ${maxWarnMatch[1]} warnings (\`--max-warnings ${maxWarnMatch[1]}\`), neutralizing warning-level rules.`,
        remediation: "Use `--max-warnings 0` on new/changed files or freeze existing warnings in a shrink-only ratchet.",
      });
    }
  }

  // 6. knip installed/configured but never invoked in GitHub Actions CI
  const hasKnipConfig =
    files.some((f) => /(^|\/)knip\.json$/i.test(f)) ||
    (pkgText !== null && /"knip"\s*:/.test(pkgText));
  if (hasKnipConfig && workflowContents.length > 0) {
    const ciRunsKnip = workflowContents.some((w) => /\bknip\b|dead-code/.test(w.text));
    if (!ciRunsKnip) {
      findings.push({
        id: "knip-unwired-in-ci",
        severity: "medium",
        file: "knip.json",
        summary: "`knip` dead-code detection is present in the repo but never runs in `.github/workflows/`.",
        remediation: "Wire `knip` into CI with a committed shrink-only baseline so dead exports cannot accumulate.",
      });
    }
  }

  // 7. Single-tool hooks (.claude/hooks/*.sh) that don't enforce in CI or other agents
  const claudeHooks = files.filter((f) => /^\.claude\/hooks\/.+\.(sh|mjs|js|ts)$/i.test(f));
  if (claudeHooks.length > 0) {
    findings.push({
      id: "tool-only-hooks",
      severity: "medium",
      file: ".claude/hooks/",
      summary: `Found ${claudeHooks.length} Claude-specific hook script(s) that do not run in CI or for other agents.`,
      remediation: "Promote safety-critical hook checks into AST lint rules or repo scripts run by CI.",
    });
  }

  // 8. PR CI verification workflows running on draft PRs or missing cancel-in-progress
  const VERIFY_WORKFLOW_RE = /\b(test|lint|typecheck|build|check|verify|e2e|jest|vitest|pytest|cargo\s+test|go\s+test)\b/i;
  for (const wf of workflowContents) {
    if (!/\bpull_request\s*:/.test(wf.text)) continue;
    if (!VERIFY_WORKFLOW_RE.test(wf.text)) continue;
    if (!/pull_request\.draft/.test(wf.text)) {
      findings.push({
        id: "ci-runs-on-draft-prs",
        severity: "medium",
        file: wf.file,
        summary: `\`${wf.file}\` runs verification on draft pull requests, wasting CI minutes on WIP pushes.`,
        remediation: "Add `if: ${{ !github.event.pull_request.draft }}` to PR verification jobs.",
      });
    }
    // A `${{ ... }}` expression is a legitimate value (e.g. cancel only for PR events).
    if (!/cancel-in-progress\s*:\s*(true\b|\$\{\{)/.test(wf.text)) {
      findings.push({
        id: "ci-missing-cancel-in-progress",
        severity: "medium",
        file: wf.file,
        summary: `\`${wf.file}\` lacks \`concurrency: cancel-in-progress: true\`, letting stale PR runs pile up.`,
        remediation: "Add a PR-scoped `concurrency` block with `cancel-in-progress: true`.",
      });
    }
  }

  return findings;
}

function readRatchetTrend(
  repoRoot: string,
  current: Readonly<Record<string, number>>,
): DoctorRatchetTrend {
  const path = RATCHET_BASELINE_REL_PATH;
  const full = join(repoRoot, path);
  if (!existsSync(full)) return { kind: "missing", path };
  try {
    const baseline = parseRatchetBaseline(readFileSync(full, "utf8"));
    return { kind: "compared", path, ...summarizeRatchetTrend(baseline, current) };
  } catch (err) {
    return { kind: "invalid", path, error: (err as Error).message };
  }
}

function signedDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : `${delta}`;
}

/** Human-readable `crucible doctor` lines for the ratchet trend section. */
export function formatRatchetTrend(trend: DoctorRatchetTrend): readonly string[] {
  if (trend.kind === "missing") {
    return [
      `Ratchet Trend: no ${trend.path} baseline yet. Run \`crucible ratchet init\` (or \`crucible init --kit\`) to start measuring debt over time.`,
    ];
  }
  if (trend.kind === "invalid") {
    return [`Ratchet Trend: ✖ could not read ${trend.path}: ${trend.error}`];
  }
  const lines = [
    `Ratchet Trend vs ${trend.path} (baseline ${trend.baselineUpdatedAt}): ${trend.status.toUpperCase()}`,
  ];
  for (const c of trend.comparisons) {
    const mark = c.status === "regressed" ? "▲" : c.status === "improved" ? "▼" : "=";
    lines.push(`  ${mark} ${c.name}: ${c.current} (baseline ${c.baseline}, ${signedDelta(c.delta)})`);
  }
  if (trend.untracked.length > 0) {
    lines.push(
      `  · Not in baseline yet: ${trend.untracked.join(", ")} (\`crucible ratchet update\` starts tracking them)`,
    );
  }
  if (trend.stale.length > 0) {
    lines.push(`  · In baseline but not measured: ${trend.stale.join(", ")}`);
  }
  if (trend.status === "regressed") {
    lines.push(
      "  → Debt grew since the baseline. `crucible ratchet check` fails on this; fix the regression instead of raising the baseline.",
    );
  } else if (trend.status === "improved") {
    lines.push("  → Debt shrank. Run `crucible ratchet update` to lock in the lower ceilings.");
  }
  return lines;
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
  const files = listFilesShallow(repoRoot, 5);

  const primaryTsConfigs = files.filter((f) => /(^|\/)tsconfig\.json$/i.test(f));
  const hasStrictTs = primaryTsConfigs.some((rel) => {
    const text = fileContent(repoRoot, rel);
    return text !== null && /"strict"\s*:\s*true/.test(text);
  });
  const hasTests =
    detected.verifyCmds.some((c) => /test|pytest|cargo|go test|swift test/i.test(c)) ||
    files.some((f) => TEST_FILE_PATTERNS.some((p) => p.test(f)));

  const formalFound = matchEcosystems(repoRoot, files, FORMAL_PROBES);
  const propertyFound = matchEcosystems(repoRoot, files, PROPERTY_PROBES);
  const boundaryFound = matchEcosystems(repoRoot, files, BOUNDARY_PROBES);
  const mutationFound = matchEcosystems(repoRoot, files, MUTATION_PROBES);
  const runtimeFound = matchEcosystems(repoRoot, files, RUNTIME_INVARIANT_PROBES);
  const hasFormalCheck = formalFound.length > 0;
  const hasPropertyFuzz = propertyFound.length > 0;
  const hasBoundaryLints = boundaryFound.length > 0;
  const hasMutationTesting = mutationFound.length > 0;
  const hasRuntimeInvariants = runtimeFound.length > 0;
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
      id: "mutation-testing",
      level: "L2",
      label: "Mutation testing",
      passed: hasMutationTesting,
      detail: describeFound(mutationFound, "No mutation testing found (Stryker, mutmut, cargo-mutants, gremlins)"),
    },
    {
      id: "runtime-invariants",
      level: "L2",
      label: "Runtime invariants & exhaustiveness",
      passed: hasRuntimeInvariants,
      detail: describeFound(runtimeFound, "No runtime invariant / assertNever helpers found"),
    },
    {
      id: "live-proof-harness",
      level: "L2",
      label: "Live app-drive / E2E proof harness",
      passed: hasAppSandbox,
      detail: hasAppSandbox ? "Found E2E / app-sandbox proof setup" : "No Playwright/Cypress/XCUITest/E2E or app-sandbox skill found",
    },
  ];

  const blindSpots = detectBlindSpots(repoRoot, files, hasTests);
  const metrics = scanCodebaseMetrics(repoRoot, files);

  const uniqueHighBlindSpots = new Set(blindSpots.filter((b) => b.severity === "high").map((b) => b.id)).size;
  const uniqueMedBlindSpots = new Set(blindSpots.filter((b) => b.severity === "medium").map((b) => b.id)).size;

  const l0Ok = checks.filter((c) => c.level === "L0").every((c) => c.passed);
  const l1Ok = l0Ok && checks.filter((c) => c.level === "L1").every((c) => c.passed);
  const deepVerificationIds = new Set([
    "formal-state-checks",
    "property-fuzzing",
    "mutation-testing",
    "runtime-invariants",
    "live-proof-harness",
  ]);
  const deepPassed = checks.filter((c) => deepVerificationIds.has(c.id) && c.passed).length;

  let level: ReadinessLevel;
  if (!l1Ok) {
    level = "L0";
  } else if (uniqueHighBlindSpots > 0 || !hasBoundaryLints || deepPassed < 2) {
    level = "L1";
  } else if (uniqueMedBlindSpots === 0 && deepPassed >= 4 && metrics.filesOver1000Loc.length === 0) {
    level = "L3";
  } else {
    level = "L2";
  }

  const passedTotal = checks.filter((c) => c.passed).length;
  const rawScore = (passedTotal / checks.length) * 10;
  const penalty = uniqueHighBlindSpots * 1.5 + Math.min(1.5, uniqueMedBlindSpots * 0.35);
  const scoreOutOf10 = Number(Math.max(0, rawScore - penalty).toFixed(1));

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

  const gaps = buildDoctorGaps(metrics, blindSpots);
  const ratchetTrend = readRatchetTrend(repoRoot, extractDoctorRatchetMetrics({ blindSpots, metrics }));

  const nextSteps = [
    ...blindSpots.slice(0, 2).map((b) => `[blind-spot:${b.severity}] ${b.file}: ${b.remediation}`),
    ...checks
      .filter((c) => !c.passed)
      .slice(0, 3)
      .map((c) => `[${c.level}] ${c.label}: ${c.detail}`),
  ].slice(0, 4);

  return { level, scoreOutOf10, detected, checks, blindSpots, metrics, gaps, ratchetTrend, advisories, nextSteps };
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
