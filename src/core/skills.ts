import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedArchitectureConfig, ResolvedPrinciplesConfig } from "./adapter.js";
import { matchGlob } from "./slice.js";

export type SkillTrigger = "plan" | "build" | "fixRetry2" | "statefulDiff" | "review";

export type SkillSource = "repo" | "global" | "bundled";

export interface SkillEntry {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly body: string;
  /** Leaf skills (`disable-model-invocation: true`) are injected by policy and never listed in the catalog. */
  readonly disableModelInvocation?: boolean;
  readonly source?: SkillSource;
}

export interface SkillSourceDir {
  readonly dir: string;
  readonly source: SkillSource;
}

export interface PrincipleDecision {
  readonly skill: string;
  readonly trigger: SkillTrigger;
  readonly source: SkillSource;
  readonly reason: string;
}

/**
 * Which toggle turns on which bundled principle, and at which stages it is injected.
 * The `triggers:` line in each principles/<name>/SKILL.md documents the same table;
 * a test keeps the two in step.
 */
export interface PrinciplePolicyEntry {
  readonly toggle: keyof ResolvedPrinciplesConfig;
  readonly skill: string;
  readonly triggers: readonly SkillTrigger[];
}

export const PRINCIPLE_POLICY: readonly PrinciplePolicyEntry[] = [
  { toggle: "fcis", skill: "fcis", triggers: ["build", "review"] },
  { toggle: "explicitStateMachines", skill: "explicit-state-machines", triggers: ["statefulDiff", "review"] },
  { toggle: "boundedFailClosed", skill: "bounded-fail-closed", triggers: ["build", "statefulDiff", "review"] },
  { toggle: "deterministicEffects", skill: "deterministic-effects", triggers: ["statefulDiff", "review"] },
  { toggle: "schemaDerivation", skill: "schema-derivation", triggers: ["build", "review"] },
  { toggle: "rootCauseOnRetry", skill: "root-cause-on-retry", triggers: ["fixRetry2"] },
];

/** Directory of the principles shipped with Crucible; works the same under tsx (src/) and compiled JS (dist/). */
export function getBundledPrinciplesDir(): string {
  return fileURLToPath(new URL("../../principles", import.meta.url));
}

export const DETERMINISTIC_TRIGGER_SKILLS: Readonly<Record<SkillTrigger, readonly string[]>> = {
  plan: [],
  build: [],
  fixRetry2: ["principle-fix-root-causes", "principle-attack-the-premise"],
  statefulDiff: ["formal-verification"],
  review: [],
};

export function parseSkillMarkdown(raw: string, filePath: string): SkillEntry | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();

  const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  const name = nameMatch?.[1]?.trim().replace(/^["']|["']$/g, "");
  const description = descMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";

  if (!name) return null;
  const disableMatch = frontmatter.match(/^disable-model-invocation:\s*(true|false)\s*$/im);
  return {
    name,
    description,
    path: filePath,
    body,
    ...(disableMatch ? { disableModelInvocation: disableMatch[1]!.toLowerCase() === "true" } : {}),
  };
}

export function loadSkillCatalog(searchDirs: readonly string[]): readonly SkillEntry[] {
  return loadSkillCatalogWithSources(searchDirs.map((dir) => ({ dir, source: "repo" as const }))).map(
    ({ source: _source, ...entry }) => entry,
  );
}

/** First directory wins per skill name, so list sources in precedence order: repo, global, bundled. */
export function loadSkillCatalogWithSources(sources: readonly SkillSourceDir[]): readonly SkillEntry[] {
  const seen = new Map<string, SkillEntry>();

  for (const { dir, source } of sources) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      const skillFile = join(dir, entry, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const parsed = parseSkillMarkdown(readFileSync(skillFile, "utf8"), skillFile);
        if (parsed && !seen.has(parsed.name)) {
          seen.set(parsed.name, { ...parsed, source });
        }
      } catch {
        // Ignore unreadable skill files.
      }
    }
  }

  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function formatCompactCatalog(catalog: readonly SkillEntry[]): string {
  const listed = catalog.filter((s) => s.disableModelInvocation !== true);
  if (listed.length === 0) return "";
  return listed
    .map((s) => `- ${s.name}: ${s.description.slice(0, 110)} (${s.path})`)
    .join("\n");
}

export function selectStepSkills(
  trigger: SkillTrigger,
  sliceSkills: readonly string[],
  catalog: readonly SkillEntry[],
): readonly SkillEntry[] {
  const byName = new Map(catalog.map((s) => [s.name, s]));
  const wanted = new Set<string>([
    ...DETERMINISTIC_TRIGGER_SKILLS[trigger],
    ...(trigger === "build" || trigger === "plan" ? sliceSkills : []),
  ]);

  const selected: SkillEntry[] = [];
  for (const name of wanted) {
    const found = byName.get(name);
    if (found) selected.push(found);
  }
  return selected;
}

/** Matches changed files against globs; an empty glob list matches nothing. */
function touchesAny(changedFiles: readonly string[], globs: readonly string[]): boolean {
  return changedFiles.some((file) => globs.some((glob) => matchGlob(file, glob)));
}

export function isCoreDiff(changedFiles: readonly string[], architecture: ResolvedArchitectureConfig): boolean {
  return touchesAny(changedFiles, architecture.corePaths);
}

const STATEFUL_FILENAME_HINT = /(^|\/)[^/]*(graph|machine|workflow|state)[^/]*\.(ts|tsx|js|jsx|mjs|py|rs|go|swift)$/i;
const TEST_FILE_HINT = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.|_test\./i;

/**
 * True when the diff touches stateful code: files matching `architecture.statefulPaths`, or, when the repo
 * enabled `explicitStateMachines` without listing any paths, files whose names suggest a state machine.
 */
export function isStatefulDiff(
  changedFiles: readonly string[],
  architecture: ResolvedArchitectureConfig,
  principles?: Pick<ResolvedPrinciplesConfig, "explicitStateMachines">,
): boolean {
  if (architecture.statefulPaths.length > 0) return touchesAny(changedFiles, architecture.statefulPaths);
  if (principles?.explicitStateMachines !== true) return false;
  return changedFiles.some((file) => {
    const normalized = file.replace(/\\/g, "/");
    return STATEFUL_FILENAME_HINT.test(normalized) && !TEST_FILE_HINT.test(normalized);
  });
}

export interface PolicySkillInput {
  readonly trigger: SkillTrigger;
  readonly changedFiles: readonly string[];
  readonly sliceSkills: readonly string[];
  readonly principles: ResolvedPrinciplesConfig;
  readonly architecture: ResolvedArchitectureConfig;
  readonly catalog: readonly SkillEntry[];
}

export interface PolicySkillSelection {
  readonly skills: readonly SkillEntry[];
  readonly decisions: readonly PrincipleDecision[];
}

/**
 * Pure, deterministic skill choice for one stage: the fixed trigger skills and slice-requested skills,
 * plus every bundled principle whose toggle is on and whose stage matches.
 * `statefulDiff` selects nothing unless the diff really is stateful. `fcis` is limited to diffs that
 * touch `corePaths` when the repo lists any; with none listed it applies to every diff.
 */
export function selectPolicySkills(input: PolicySkillInput): PolicySkillSelection {
  const { trigger, changedFiles, sliceSkills, principles, architecture, catalog } = input;
  if (trigger === "statefulDiff" && !isStatefulDiff(changedFiles, architecture, principles)) {
    return { skills: [], decisions: [] };
  }

  const byName = new Map(catalog.map((s) => [s.name, s]));
  const skills: SkillEntry[] = [];
  const decisions: PrincipleDecision[] = [];
  const add = (entry: SkillEntry, reason: string): void => {
    if (skills.some((s) => s.name === entry.name)) return;
    skills.push(entry);
    decisions.push({ skill: entry.name, trigger, source: entry.source ?? "repo", reason });
  };

  for (const entry of selectStepSkills(trigger, sliceSkills, catalog)) {
    add(entry, sliceSkills.includes(entry.name) ? "requested by slice" : `fixed ${trigger} trigger`);
  }

  for (const policy of PRINCIPLE_POLICY) {
    if (!principles[policy.toggle] || !policy.triggers.includes(trigger)) continue;
    if (policy.toggle === "fcis" && architecture.corePaths.length > 0 && !isCoreDiff(changedFiles, architecture)) {
      continue;
    }
    const entry = byName.get(policy.skill);
    if (entry) add(entry, `principles.${policy.toggle} enabled`);
  }

  return { skills, decisions };
}
