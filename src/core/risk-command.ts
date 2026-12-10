import { createHash } from "node:crypto";
import {
  classifyRiskByRules,
  highRiskAssessment,
  matchHighRiskRules,
  type HighRiskMatch,
  type HighRiskRule,
  type RiskAssessment,
} from "./slice.js";

/**
 * The `riskCommand` contract (docs/risk-command.md). A repo command prints
 * `{ "version": 1, "paths": [{ "path": "<repo-relative file or glob>", "reason": "<short reason>" }] }`
 * on stdout. Everything here is pure: the adapter in src/adapters/risk-command.ts does the
 * spawning, git and cache I/O and hands the raw results to these functions.
 */
export const RISK_COMMAND_OUTPUT_VERSION = 1;
export const DEFAULT_RISK_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_RISK_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_RISK_REASON_LENGTH = 200;

export interface RiskCommandConfig {
  readonly command: string;
  readonly timeoutMs: number;
}

export type RiskSide = "base" | "head";

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/**
 * Reads `riskCommand` / `riskCommandTimeoutMs` from an already-parsed `.crucible.json` object.
 * A missing `riskCommand` means "not configured". A present but unusable one is an error, never
 * "not configured", so a typo cannot silently switch derived risk off. A bad timeout falls back to
 * the default with a warning, like `verifyTimeoutMs`.
 */
export function parseRiskCommandConfig(
  config: Readonly<Record<string, unknown>>,
  warn: (message: string) => void = () => {},
): Parsed<RiskCommandConfig | undefined> {
  const rawCommand = config.riskCommand;
  if (rawCommand === undefined) return { ok: true, value: undefined };
  if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
    return { ok: false, error: `riskCommand must be a non-empty string, got ${JSON.stringify(rawCommand)}` };
  }
  return {
    ok: true,
    value: { command: rawCommand.trim(), timeoutMs: parseRiskCommandTimeoutMs(config.riskCommandTimeoutMs, warn) },
  };
}

function parseRiskCommandTimeoutMs(val: unknown, warn: (message: string) => void): number {
  if (val === undefined) return DEFAULT_RISK_COMMAND_TIMEOUT_MS;
  if (typeof val !== "number" || !Number.isFinite(val) || Math.floor(val) < 1) {
    warn(
      `[crucible] Ignoring invalid riskCommandTimeoutMs=${JSON.stringify(val)}: expected a number >= 1 ms. Using ${DEFAULT_RISK_COMMAND_TIMEOUT_MS}ms.`,
    );
    return DEFAULT_RISK_COMMAND_TIMEOUT_MS;
  }
  const floored = Math.floor(val);
  if (floored > MAX_RISK_COMMAND_TIMEOUT_MS) {
    warn(`[crucible] Clamping riskCommandTimeoutMs=${floored}ms to maximum ${MAX_RISK_COMMAND_TIMEOUT_MS}ms.`);
    return MAX_RISK_COMMAND_TIMEOUT_MS;
  }
  return floored;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const TOP_LEVEL_KEYS = new Set(["version", "paths"]);
const ENTRY_KEYS = new Set(["path", "reason"]);

function unknownKey(obj: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(obj).find((k) => !allowed.has(k));
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Brings one output `path` to the repo-relative form that changed files have, or says why it cannot
 * be trusted. Lenient about spelling, strict about meaning:
 * - normalised: a leading `./`, `.` segments, repeated `/`, `\` separators, and a `..` that stays
 *   inside the repo. A trailing `/` names a folder, so it becomes `folder/**` (everything below it).
 * - Unicode: the result is NFC, the form git stores and prints, so a path in NFD (as `find` prints
 *   names on an HFS+ volume) still matches. Changed files are brought to NFC the same way (slice.ts).
 * - refused: control characters (C0 including NUL, DEL, C1 including NEL) and invisible format
 *   characters (Unicode Cf: zero-width, bidi controls, tag characters, the BOM), U+FFFD or a lone
 *   surrogate (the command printed bytes that are not UTF-8), an absolute or drive-letter path, a `..`
 *   that leaves the repo or that would cancel a wildcard segment, and a path that names the repo root.
 * A refused path fails the whole side, so the diff is rated high instead of matching nothing.
 */
export function normalizeRiskPath(raw: string): Parsed<string> {
  if (/[\p{Cc}\p{Cf}]/u.test(raw)) return { ok: false, error: "contains a control or invisible format character" };
  if (raw.includes("\uFFFD") || LONE_SURROGATE.test(raw)) {
    return { ok: false, error: "is not valid UTF-8 (contains U+FFFD or a lone surrogate)" };
  }
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    return { ok: false, error: "is absolute; paths must be repo-relative" };
  }
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") {
      segments.push(segment);
      continue;
    }
    const parent = segments.pop();
    if (parent === undefined) return { ok: false, error: 'has a ".." segment that leaves the repo' };
    if (/[*?]/.test(parent)) return { ok: false, error: `has a ".." segment after the wildcard "${parent}"` };
  }
  if (segments.length === 0) return { ok: false, error: "names the repo root, not a file, folder or glob" };
  if (slashed.endsWith("/") && segments[segments.length - 1] !== "**") segments.push("**");
  return { ok: true, value: segments.join("/").normalize("NFC") };
}

/**
 * Parses the command's stdout. Strict on purpose. Every deviation from version 1 is an error, and
 * the caller treats an error as "whole diff is high risk". New fields need a new version.
 */
export function parseRiskCommandOutput(stdout: string): Parsed<readonly HighRiskRule[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch (err) {
    const detail = (err as Error).message.split("\n")[0];
    return { ok: false, error: stdout.trim() === "" ? "printed nothing on stdout" : `printed invalid JSON on stdout (${detail})` };
  }
  if (!isPlainObject(raw)) return { ok: false, error: "output must be a JSON object" };
  if (raw.version !== RISK_COMMAND_OUTPUT_VERSION) {
    return {
      ok: false,
      error:
        raw.version === undefined
          ? `output has no "version" (expected ${RISK_COMMAND_OUTPUT_VERSION})`
          : `unsupported output version ${JSON.stringify(raw.version)} (expected ${RISK_COMMAND_OUTPUT_VERSION})`,
    };
  }
  const extraTop = unknownKey(raw, TOP_LEVEL_KEYS);
  if (extraTop !== undefined) return { ok: false, error: `output has unknown key "${extraTop}"` };
  if (!Array.isArray(raw.paths)) return { ok: false, error: `output "paths" must be an array` };

  const rules: HighRiskRule[] = [];
  for (const [i, entry] of raw.paths.entries()) {
    const at = `paths[${i}]`;
    if (!isPlainObject(entry)) return { ok: false, error: `${at} must be an object` };
    const extra = unknownKey(entry, ENTRY_KEYS);
    if (extra !== undefined) return { ok: false, error: `${at} has unknown key "${extra}"` };
    if (typeof entry.path !== "string" || entry.path.trim() === "") {
      return { ok: false, error: `${at} has no "path"` };
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      return { ok: false, error: `${at} has no "reason"` };
    }
    const path = normalizeRiskPath(entry.path.trim());
    const reason = entry.reason.trim();
    if (!path.ok) return { ok: false, error: `${at} path ${JSON.stringify(entry.path.trim())} ${path.error}` };
    if (/[\r\n]/.test(reason)) return { ok: false, error: `${at} reason must be one line` };
    if (reason.length > MAX_RISK_REASON_LENGTH) {
      return { ok: false, error: `${at} reason is longer than ${MAX_RISK_REASON_LENGTH} characters` };
    }
    rules.push({ pattern: path.value, reason });
  }
  return { ok: true, value: rules };
}

/** What happened when the adapter ran the command, before any interpretation. */
export type RiskCommandRun =
  | { readonly kind: "exited"; readonly exitCode: number; readonly stdout: string }
  | { readonly kind: "signalled"; readonly signal: string }
  | { readonly kind: "timedOut"; readonly timeoutMs: number }
  | { readonly kind: "outputTooLarge"; readonly maxBytes: number }
  | { readonly kind: "spawnFailed"; readonly message: string };

/** Turns a raw run into rules, or into the one-line reason it failed. Only exit 0 + valid JSON passes. */
export function interpretRiskCommandRun(run: RiskCommandRun): Parsed<readonly HighRiskRule[]> {
  switch (run.kind) {
    case "exited":
      return run.exitCode === 0
        ? parseRiskCommandOutput(run.stdout)
        : { ok: false, error: `exited with code ${run.exitCode}` };
    case "signalled":
      return { ok: false, error: `was killed by ${run.signal}` };
    case "timedOut":
      return { ok: false, error: `timed out after ${run.timeoutMs}ms` };
    case "outputTooLarge":
      return { ok: false, error: `printed more than ${run.maxBytes} bytes on stdout` };
    case "spawnFailed":
      return { ok: false, error: `could not start (${run.message})` };
  }
}

/** The outcome of one side (base or HEAD) of the diff. */
export type DerivedRiskSide =
  | { readonly status: "notConfigured"; readonly side: RiskSide }
  | {
      readonly status: "ok";
      readonly side: RiskSide;
      readonly command: string;
      readonly treeHash: string;
      readonly rules: readonly HighRiskRule[];
      readonly cached: boolean;
    }
  | { readonly status: "failed"; readonly side: RiskSide; readonly reason: string };

/**
 * Cache key: one entry per (tree, command). The tree hash pins every byte the command can read
 * from the repo, and the command string pins what runs. sha256 keeps the file name fixed-length.
 */
export function riskCacheKey(treeHash: string, command: string): string {
  return createHash("sha256").update(`crucible-risk-v${RISK_COMMAND_OUTPUT_VERSION}\0${treeHash}\0${command}`).digest("hex");
}

export function serializeRiskCacheEntry(treeHash: string, command: string, rules: readonly HighRiskRule[]): string {
  return `${JSON.stringify({
    treeHash,
    command,
    output: { version: RISK_COMMAND_OUTPUT_VERSION, paths: rules.map((r) => ({ path: r.pattern, reason: r.reason })) },
  })}\n`;
}

/**
 * Reads a cache file back through the same output parser as a live run. Anything that does not
 * match the expected tree and command, or does not parse, is a miss (undefined), never a failure.
 */
export function parseRiskCacheEntry(
  text: string,
  treeHash: string,
  command: string,
): readonly HighRiskRule[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(raw) || raw.treeHash !== treeHash || raw.command !== command) return undefined;
  const parsed = parseRiskCommandOutput(JSON.stringify(raw.output));
  return parsed.ok ? parsed.value : undefined;
}

/** Labels a derived rule with where it came from, so reports say which side made a file high. */
export function labelDerivedRule(rule: HighRiskRule, side: RiskSide): HighRiskRule {
  return { pattern: rule.pattern, reason: `${rule.reason} (riskCommand, ${side === "base" ? "base" : "HEAD"})` };
}

/**
 * The rules one derived path stands for. A path whose last segment has no wildcard (`src/sms`,
 * `src/sms/send.ts`) can name a file or a folder, and a command that prints folder names (`dirname`,
 * `git ls-files --directory`) means the folder. git can't hold a file and a folder at the same path,
 * so matching the path itself *and* everything below it never guesses wrong: for a file the second
 * rule matches nothing. A path ending in a wildcard (`src/*.ts`, `src/**`) is a glob and stays as is.
 */
export function expandDerivedRule(rule: HighRiskRule): readonly HighRiskRule[] {
  const last = rule.pattern.slice(rule.pattern.lastIndexOf("/") + 1);
  return /[*?]/.test(last) ? [rule] : [rule, { pattern: `${rule.pattern}/**`, reason: rule.reason }];
}

export function describeSideFailure(failure: Extract<DerivedRiskSide, { status: "failed" }>): string {
  return `riskCommand failed on ${failure.side === "base" ? "base" : "HEAD"}: ${failure.reason}`;
}

/**
 * Classifies a diff with static rules plus whatever each side's risk command derived.
 * A path is high if either side says so (union). If any configured side failed, every
 * changed file is high and the assessment's reason names the failure: fail closed.
 */
export function classifyRiskWithDerived(
  changedFiles: readonly string[],
  staticRules: readonly HighRiskRule[],
  sides: readonly DerivedRiskSide[],
): RiskAssessment {
  const derivedRules = sides.flatMap((s) =>
    s.status === "ok" ? s.rules.flatMap((r) => expandDerivedRule(labelDerivedRule(r, s.side))) : [],
  );
  const rules = [...staticRules, ...derivedRules];
  const failures = sides.flatMap((s) => (s.status === "failed" ? [describeSideFailure(s)] : []));
  if (failures.length === 0) return classifyRiskByRules(changedFiles, rules);

  const ruleReasons = new Map(matchHighRiskRules(changedFiles, rules).map((m) => [m.file, m.reasons]));
  const matches: HighRiskMatch[] = changedFiles.map((file) => ({
    file,
    reasons: [...failures, ...(ruleReasons.get(file) ?? [])],
  }));
  return highRiskAssessment(matches, `${failures.join("; ")}. Whole diff treated as high risk.`);
}
