import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  resolveArchitecture,
  resolveHighRiskRules,
  resolveMutation,
  resolvePrinciples,
  resolveSurfaces,
  resolveTimeouts,
  resolveVerifyTimeoutMs,
  type CrucibleConfig,
  type DetectedRepo,
  type RepoAdapter,
} from "../core/adapter.js";
import { classifyRiskWithDerived, parseRiskCommandConfig } from "../core/risk-command.js";
import { DEFAULT_HIGH_RISK_PATTERNS, type SliceBrief } from "../core/slice.js";
import { deriveRiskSides, pinRiskBase } from "./risk-command.js";

export interface FsProbe {
  exists(relPath: string): boolean;
  readText(relPath: string): string | null;
  /** Entry names directly inside `relDir`. Optional so minimal test probes keep working. */
  listDir?(relDir: string): readonly string[];
}

export function createFsProbe(cwd: string): FsProbe {
  return {
    exists: (relPath) => existsSync(join(cwd, relPath)),
    readText: (relPath) => {
      const full = join(cwd, relPath);
      if (!existsSync(full)) return null;
      return readFileSync(full, "utf8");
    },
    listDir: (relDir) => {
      try {
        return readdirSync(join(cwd, relDir));
      } catch {
        return [];
      }
    },
  };
}

function detectPackageManager(fs: FsProbe): "pnpm" | "bun" | "yarn" | "npm" {
  if (fs.exists("pnpm-lock.yaml")) return "pnpm";
  if (fs.exists("bun.lockb") || fs.exists("bun.lock")) return "bun";
  if (fs.exists("yarn.lock")) return "yarn";
  return "npm";
}

function runScriptCmd(pm: "pnpm" | "bun" | "yarn" | "npm", script: string): string {
  return pm === "npm" ? `npm run ${script}` : `${pm} ${script}`;
}

const PR_TEMPLATE_PATHS = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
] as const;

/** Returns the repo-relative path of the PR template if one exists. Accepts a cwd path or an FsProbe. */
export function detectPrTemplate(cwdOrFs: string | FsProbe): string | undefined {
  const fs = typeof cwdOrFs === "string" ? createFsProbe(cwdOrFs) : cwdOrFs;
  return PR_TEMPLATE_PATHS.find((p) => fs.exists(p));
}

function hasXcodeContainer(fs: FsProbe): boolean {
  return (fs.listDir?.(".") ?? []).some((entry) => /\.(xcodeproj|xcworkspace)$/.test(entry));
}

export function detectGenericRepo(fs: FsProbe, defaultTrunk = "main"): DetectedRepo {
  let overrides: CrucibleConfig = {};
  let rawOverrides: Readonly<Record<string, unknown>> = {};
  let configSource: "crucible.json" | "auto-detected" = "auto-detected";

  const rawConfig = fs.readText(".crucible.json");
  if (rawConfig !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawConfig);
    } catch (err) {
      throw new Error(`Invalid .crucible.json: ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid .crucible.json: root value must be a JSON object");
    }
    overrides = parsed as CrucibleConfig;
    rawOverrides = parsed as Readonly<Record<string, unknown>>;
    configSource = "crucible.json";
  }

  let stack: DetectedRepo["stack"] = "unknown";
  const detectedCmds: string[] = [];

  const pkgText = fs.readText("package.json");
  if (pkgText !== null) {
    stack = "node";
    try {
      const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      const pm = detectPackageManager(fs);
      for (const name of ["typecheck", "lint", "test"]) {
        const scriptVal = scripts[name];
        if (scriptVal && !scriptVal.includes("no test specified")) {
          detectedCmds.push(runScriptCmd(pm, name));
        }
      }
    } catch {
      // Fall through with empty detectedCmds.
    }
  } else if (fs.exists("Cargo.toml")) {
    stack = "rust";
    detectedCmds.push("cargo test");
  } else if (fs.exists("go.mod")) {
    stack = "go";
    detectedCmds.push("go test ./...");
  } else if (fs.exists("Package.swift")) {
    stack = "swift";
    detectedCmds.push("swift test");
  } else if (hasXcodeContainer(fs)) {
    // Scheme and destination are repo-specific, so verify commands come from .crucible.json.
    stack = "swift";
  } else if (fs.exists("pyproject.toml") || fs.exists("pytest.ini")) {
    stack = "python";
    detectedCmds.push("pytest");
  } else if (fs.exists("Makefile")) {
    stack = "make";
    const makefile = fs.readText("Makefile") ?? "";
    if (/^test\s*:/m.test(makefile)) detectedCmds.push("make test");
    else if (/^check\s*:/m.test(makefile)) detectedCmds.push("make check");
  }

  const prTemplate =
    typeof overrides.prTemplate === "string" && overrides.prTemplate.trim()
      ? overrides.prTemplate
      : detectPrTemplate(fs);

  const surfaces = resolveSurfaces(overrides.surfaces);
  const mutation = resolveMutation(overrides.mutation);
  const timeouts = resolveTimeouts(overrides.timeouts);
  const verifyTimeoutMs = resolveVerifyTimeoutMs(overrides.verifyTimeoutMs) ?? timeouts?.verifyMs;
  const riskCommand = parseRiskCommandConfig(rawOverrides, (m) => console.warn(m));
  if (!riskCommand.ok) throw new Error(`Invalid .crucible.json: ${riskCommand.error}`);
  const highRiskRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, overrides);

  return {
    trunk: overrides.trunk ?? defaultTrunk,
    stack,
    verifyCmds: overrides.verify ? [...overrides.verify] : detectedCmds,
    highRiskPaths: highRiskRules.map((r) => r.pattern),
    highRiskRules,
    ...(riskCommand.value !== undefined ? { riskCommand: riskCommand.value } : {}),
    maxReviewRounds: overrides.maxReviewRounds ?? 2,
    ...(prTemplate !== undefined ? { prTemplate } : {}),
    principles: resolvePrinciples(overrides.principles),
    architecture: resolveArchitecture(overrides.architecture),
    ...(surfaces !== undefined ? { surfaces } : {}),
    ...(mutation !== undefined ? { mutation } : {}),
    ...(timeouts !== undefined ? { timeouts } : {}),
    ...(verifyTimeoutMs !== undefined ? { verifyTimeoutMs } : {}),
    stranglerFig: overrides.stranglerFig === true,
    configSource,
  };
}

export function createGenericAdapter(defaultTrunk = "main"): RepoAdapter {
  return {
    name: "generic",
    detect(cwd: string): DetectedRepo {
      return detectGenericRepo(createFsProbe(cwd), defaultTrunk);
    },
    pinBase(cwd, ref) {
      return pinRiskBase(cwd, ref);
    },
    classifyRisk(changedFiles, detected, context) {
      // An empty diff has nothing to classify, so it never pays for a riskCommand run.
      const sides = changedFiles.length === 0 ? [] : deriveRiskSides(context);
      return classifyRiskWithDerived(changedFiles, detected.highRiskRules, sides);
    },
    resolveVerifyCmds(slice: Partial<SliceBrief>, detected: DetectedRepo) {
      return slice.verifyCmds && slice.verifyCmds.length > 0
        ? slice.verifyCmds
        : detected.verifyCmds;
    },
  };
}
