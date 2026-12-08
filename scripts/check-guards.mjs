#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shrink-only baseline of existing src/core/ files that still import node I/O
 * or adapters. New files in src/core/ must stay pure; remove entries here as
 * Phase 2 extracts imperative shells.
 */
export const CORE_IO_ALLOWLIST = new Set([
  "src/core/doctor.ts",
  "src/core/git.ts",
  "src/core/proof.ts",
  "src/core/report.ts",
  "src/core/retro.ts",
  "src/core/runner.ts",
  "src/core/skills.ts",
  "src/core/verify.ts",
]);

/** Shrink-only ceiling for `as unknown as` casts across `src/`. */
export const MAX_DOUBLE_CASTS = 4;

const CORE_FORBIDDEN_IMPORT_RE =
  /from\s+["'](node:(?:fs|child_process|os|sqlite)|\.\.\/adapters\/[^"']+)["']/g;
const FORBIDDEN_ESCAPE_PATTERNS = [
  {
    name: "@ts-ignore / @ts-expect-error",
    re: /@ts-(?:ignore|expect-error)\b/g,
    remediation: "Fix the underlying type error in src/ instead of suppressing TypeScript.",
  },
  {
    name: "eslint-disable",
    re: /eslint-disable\b/g,
    remediation: "Fix the rule violation instead of adding an eslint-disable permission slip.",
  },
  {
    name: "explicit any",
    re: /(?::\s*any\b|\bas\s+any\b)/g,
    remediation: "Use `unknown` and narrow with a type guard instead of `any`.",
  },
];

function walkTsFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

export function checkGuards(rootDir) {
  const srcDir = join(rootDir, "src");
  const files = walkTsFiles(srcDir);
  const violations = [];
  let doubleCastCount = 0;

  for (const absPath of files) {
    const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
    const content = readFileSync(absPath, "utf8");

    if (relPath.startsWith("src/core/") && !CORE_IO_ALLOWLIST.has(relPath)) {
      const matches = [...content.matchAll(CORE_FORBIDDEN_IMPORT_RE)];
      for (const m of matches) {
        violations.push(
          `${relPath}: forbidden import "${m[1]}" in pure core module. Move I/O or adapter calls into src/adapters/ or src/workflows/ and pass data/ports into src/core/.`,
        );
      }
    }

    for (const pattern of FORBIDDEN_ESCAPE_PATTERNS) {
      if (pattern.re.test(content)) {
        pattern.re.lastIndex = 0;
        violations.push(`${relPath}: forbidden ${pattern.name}. ${pattern.remediation}`);
      }
    }

    const doubleCasts = content.match(/\bas\s+unknown\s+as\b/g);
    if (doubleCasts) doubleCastCount += doubleCasts.length;
  }

  if (doubleCastCount > MAX_DOUBLE_CASTS) {
    violations.push(
      `src/: found ${doubleCastCount} \`as unknown as\` casts (shrink-only ceiling is ${MAX_DOUBLE_CASTS}). Narrow with a runtime type guard instead of adding a new double cast.`,
    );
  }

  return {
    ok: violations.length === 0,
    filesChecked: files.length,
    doubleCastCount,
    violations,
  };
}

const isDirectRun =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectRun) {
  const rootDir = resolve(process.cwd());
  const res = checkGuards(rootDir);
  if (!res.ok) {
    for (const v of res.violations) {
      console.error(`✖ ${v}`);
    }
    process.exit(1);
  }
  console.log(
    `✔ guards passed (${res.filesChecked} src files checked; as-unknown-as=${res.doubleCastCount}/${MAX_DOUBLE_CASTS})`,
  );
}
