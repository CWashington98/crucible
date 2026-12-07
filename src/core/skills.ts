import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SkillTrigger = "plan" | "build" | "fixRetry2" | "statefulDiff" | "review";

export interface SkillEntry {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly body: string;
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
  return { name, description, path: filePath, body };
}

export function loadSkillCatalog(searchDirs: readonly string[]): readonly SkillEntry[] {
  const seen = new Map<string, SkillEntry>();

  for (const dir of searchDirs) {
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
          seen.set(parsed.name, parsed);
        }
      } catch {
        // Ignore unreadable skill files.
      }
    }
  }

  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function formatCompactCatalog(catalog: readonly SkillEntry[]): string {
  if (catalog.length === 0) return "";
  return catalog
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
