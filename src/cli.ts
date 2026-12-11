#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenericAdapter } from "./adapters/generic.js";
import { buildInitConsentNotice, formatRatchetTrend, runDoctor } from "./core/doctor.js";
import { checkBaseLiveness, detectTrunkBranch, getChangedFiles, getHeadSha } from "./core/git.js";
import { buildRepoKitPlan, type KitMode } from "./core/kit.js";
import { evaluateMergeGate, hasShaMarkerInTexts, type CheckRunSummary } from "./core/merge.js";
import { buildSurfacePolicy, loadAndValidateProof, renderHandoffBrief } from "./core/proof.js";
import {
  checkRatchet,
  createRatchetBaseline,
  extractDoctorRatchetMetrics,
  parseRatchetBaseline,
  RATCHET_BASELINE_REL_PATH,
  shrinkRatchet,
} from "./core/ratchet.js";
import { buildOperatorReport, queryT3TokensReadOnly } from "./core/report.js";
import {
  readRetroRecords,
  resolveCustomTargetPath,
  summarizeRetro,
  type TelemetryConfig,
  type TelemetryMode,
} from "./core/retro.js";
import { buildReviewPacket, selectReviewer, type LedgerEntry, type ModelSpec } from "./core/review.js";
import { collectScoreboard } from "./adapters/scoreboard.js";
import { parseWeeksFlag, renderScoreboardTable } from "./core/scoreboard.js";
import { renderTriageSheetHtml } from "./core/triage.js";
import { formatHighRiskMatches } from "./core/slice.js";
import { runLocalVerify } from "./core/verify.js";
import { renderStateMachineHtml, renderStateMachineSvg } from "./core/view.js";

function parseModelFlag(raw: string | undefined): ModelSpec {
  if (!raw) return { provider: "unknown", model: "unknown" };
  const [provider, ...rest] = raw.split("/");
  if (!provider || rest.length === 0) return { provider: "unknown", model: raw };
  return { provider, model: rest.join("/") };
}

export function parseArgs(argv: readonly string[]): {
  readonly command: string;
  readonly subcommand?: string;
  readonly base?: string;
  readonly lastSha?: string;
  readonly ledgerPath?: string;
  readonly builder?: string;
  readonly reviewer?: string;
  readonly slug?: string;
  readonly out?: string;
  readonly file?: string;
  readonly pr?: string;
  readonly mode?: string;
  readonly customTarget?: string;
  readonly dbPath?: string;
  readonly threads?: string;
  readonly weeks?: string;
  readonly dryRun: boolean;
  readonly allowNoChecks: boolean;
  readonly kit: boolean;
  readonly force: boolean;
  readonly gh: boolean;
  readonly svg: boolean;
  readonly json: boolean;
  readonly cwd: string;
} {
  const command = argv[0] ?? "help";
  let subcommand: string | undefined;
  let base: string | undefined;
  let lastSha: string | undefined;
  let ledgerPath: string | undefined;
  let builder: string | undefined;
  let reviewer: string | undefined;
  let slug: string | undefined;
  let out: string | undefined;
  let file: string | undefined;
  let pr: string | undefined;
  let mode: string | undefined;
  let customTarget: string | undefined;
  let dbPath: string | undefined;
  let threads: string | undefined;
  let weeks: string | undefined;
  let dryRun = false;
  let allowNoChecks = false;
  let kit = false;
  let force = false;
  let gh = false;
  let svg = false;
  let json = false;
  let cwd = process.cwd();

  const readValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Flag "${flag}" requires a value`);
    }
    return next;
  };

  let startIdx = 1;
  if (command === "ratchet" && argv[1] && !argv[1].startsWith("-")) {
    subcommand = argv[1];
    startIdx = 2;
  }

  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--svg") svg = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--allow-no-checks") allowNoChecks = true;
    else if (arg === "--kit") kit = true;
    else if (arg === "--force") force = true;
    else if (arg === "--gh") gh = true;
    else if (arg === "--base") base = readValue(arg, i++);
    else if (arg === "--last-sha") lastSha = readValue(arg, i++);
    else if (arg === "--ledger") ledgerPath = readValue(arg, i++);
    else if (arg === "--builder") builder = readValue(arg, i++);
    else if (arg === "--reviewer") reviewer = readValue(arg, i++);
    else if (arg === "--slug") slug = readValue(arg, i++);
    else if (arg === "--out") out = readValue(arg, i++);
    else if (arg === "--file") file = readValue(arg, i++);
    else if (arg === "--pr") pr = readValue(arg, i++);
    else if (arg === "--mode") mode = readValue(arg, i++);
    else if (arg === "--custom-target") customTarget = readValue(arg, i++);
    else if (arg === "--db") dbPath = readValue(arg, i++);
    else if (arg === "--threads") threads = readValue(arg, i++);
    else if (arg === "--weeks") weeks = readValue(arg, i++);
    else if (arg === "--cwd") cwd = readValue(arg, i++);
    else {
      throw new Error(`Unknown CLI argument "${arg}". Run "crucible help" for usage.`);
    }
  }

  return {
    command,
    ...(subcommand !== undefined ? { subcommand } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(lastSha !== undefined ? { lastSha } : {}),
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    ...(builder !== undefined ? { builder } : {}),
    ...(reviewer !== undefined ? { reviewer } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(file !== undefined ? { file } : {}),
    ...(pr !== undefined ? { pr } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(customTarget !== undefined ? { customTarget } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(threads !== undefined ? { threads } : {}),
    ...(weeks !== undefined ? { weeks } : {}),
    dryRun,
    allowNoChecks,
    kit,
    force,
    gh,
    svg,
    json,
    cwd,
  };
}

function printHelp(): void {
  console.log(`crucible — Deterministic TypeScript engineering harness

Usage:
  crucible doctor [--cwd <dir>] [--json]
      Score repository readiness (L0–L3), detect silent guardrail blind spots, and report codebase metrics.
      When .crucible/ratchets.json exists, also report each debt metric against that baseline
      (improved / unchanged / regressed). Doctor never fails on it; \`crucible ratchet check\` does.

  crucible ratchet <init|check|update> [--file <path>] [--cwd <dir>] [--json]
      Freeze debt metrics into .crucible/ratchets.json (init), fail if any metric grows (check),
      or shrink baselines downward when debt improves (update — refuses increases).

  crucible merge --pr <num> [--dry-run] [--allow-no-checks] [--cwd <dir>] [--json]
      Exact-HEAD-SHA merge gate for GitHub Free repos: requires green CI checks + review/proof marker
      on the exact head commit before squash-merging with --match-head-commit.

  crucible init [--mode local|custom|public-anonymous|off] [--custom-target <local-file-path>]
      Save ~/.crucible/config.json with explicit telemetry consent (defaults to local).

  crucible init --kit [--mode greenfield|brownfield] [--force] [--cwd <dir>] [--json]
      Drop in a plain, repo-owned Crucible kit (.crucible.json, shrink-only .crucible/ratchets.json,
      and free push-to-trunk tripwire workflow). Existing files are preserved unless --force is set.
      .crucible.json starts with an empty extendHighRiskPaths list (merged with the built-in
      high-risk defaults) and verifyTimeoutMs: 300000 (5 min per verify command).

  crucible verify [--base <ref>] [--cwd <dir>] [--json]
      Check base-branch liveness, classify diff risk, and run local verification.

  crucible proof [--base <ref>] [--cwd <dir>] [--json]
      Validate the SHA-pinned proof bundle at .crucible/proof/<sha>/proof.json
      and render the plain-English handoff brief + approval verdict.

  crucible review [--base <ref>] [--last-sha <sha>] [--ledger <file>] [--builder <p/m>] [--reviewer <p/m>] [--slug <slug>] [--cwd <dir>] [--json]
      Build an immutable, noise-stripped review packet (full on round 1,
      delta-only when --last-sha is set) after verifying proof on HEAD.

  crucible view [--svg] [--out <file>]
      Render the explicit state machine + live retro counts as HTML or SVG.

  crucible retro [--json]
      Summarize local ~/.crucible/retro.jsonl history and emit 1-line rule candidates.

  crucible report [--db <t3-sqlite> --threads <id1,id2>] [--json]
      Show actionable operator buckets (ready-to-merge, needs-decision, blocked)
      plus optional read-only T3 SQLite combined token totals for the given thread IDs.

  crucible triage [--out <file>] [--db <t3-sqlite> --threads <id1,id2>]
      Render a self-contained HTML batch-approval triage sheet with Copy decisions.

  crucible scoreboard [--cwd <repo>] [--base <branch>] [--weeks N] [--gh] [--json]
      Per ISO week (UTC) for the last N weeks (default 8) on the integration branch (default:
      origin's default branch): PRs merged, reverts landed, revert rate, plus a total row.
      Read-only git history; --gh also counts merged PRs with \`gh pr list\` as a cross-check.
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help" || args.command === "--help" || args.command === "-h") {
    printHelp();
    process.exit(0);
  }

  const retroFile = join(homedir(), ".crucible", "retro.jsonl");

  if (args.command === "doctor") {
    const report = runDoctor(args.cwd, {
      globalSkillDirs: [join(homedir(), ".claude", "skills")],
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Crucible Doctor · Readiness: ${report.level} → Goal: L3 (AI-Native) · Stack: ${report.detected.stack}`);
      for (const c of report.checks) {
        console.log(`${c.passed ? "✔" : "✖"} [${c.level}] ${c.label} — ${c.detail}`);
      }
      console.log(`\nDebt Density vs. Goal (${report.metrics.filesScanned} source files):`);
      console.log(
        `  · escapeHatches:      ${report.metrics.escapeHatches} (${report.metrics.escapeDensityPerFile}/file → goal 0.00/file)`,
      );
      console.log(
        `  · directClockReads:   ${report.metrics.directClockReads} (${report.metrics.clockDensityPerFile}/file → goal 0.00/file)`,
      );
      console.log(
        `  · filesOver1000Loc:   ${report.metrics.filesOver1000Loc.length} (→ goal 0)`,
      );
      console.log(
        `  · ignoredSourcePaths: ${report.metrics.ignoredSourcePaths} (→ goal 0)`,
      );
      if (report.metrics.filesOver1000Loc.length > 0) {
        console.log(`  · Top God files:      ${report.metrics.filesOver1000Loc.slice(0, 5).join(", ")}`);
      }
      if (report.gaps.length > 0) {
        console.log("\nGap Analysis (Where We Are → Goal, Why It Matters, How to Close):");
        for (const g of report.gaps) {
          console.log(`  • ${g.metric}: ${g.current} → goal ${g.goal}`);
          console.log(`    Why: ${g.why}`);
          console.log(`    How: ${g.how}`);
        }
      }
      console.log("");
      for (const line of formatRatchetTrend(report.ratchetTrend)) console.log(line);
      if (report.blindSpots.length > 0) {
        console.log(`\nSilent Guardrail Blind Spots (${report.blindSpots.length}):`);
        for (const b of report.blindSpots) {
          console.log(`  ▲ [${b.severity}] ${b.file} (${b.id}): ${b.summary}`);
          console.log(`    → Fix: ${b.remediation}`);
        }
      } else {
        console.log("\n✔ No silent guardrail blind spots detected.");
      }
      for (const adv of report.advisories) {
        console.log(`\n⚠ ${adv}`);
      }
    }
    process.exit(0);
  }

  if (args.command === "ratchet") {
    const action = args.subcommand ?? "check";
    const baselinePath = args.file
      ? resolve(args.cwd, args.file)
      : join(args.cwd, RATCHET_BASELINE_REL_PATH);
    const report = runDoctor(args.cwd);
    const current = extractDoctorRatchetMetrics(report);

    if (action === "init") {
      const baseline = createRatchetBaseline(current, new Date().toISOString());
      mkdirSync(dirname(baselinePath), { recursive: true });
      writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
      if (args.json) {
        console.log(JSON.stringify({ ok: true, action, path: baselinePath, baseline }, null, 2));
      } else {
        console.log(`✔ Wrote shrink-only ratchet baseline to ${baselinePath}`);
        for (const [k, v] of Object.entries(baseline.metrics)) {
          console.log(`  ${k}: ${v}`);
        }
      }
      process.exit(0);
    }

    if (!existsSync(baselinePath)) {
      console.error(`✖ Ratchet baseline not found at ${baselinePath}. Run "crucible ratchet init" first.`);
      process.exit(1);
    }
    const baseline = parseRatchetBaseline(readFileSync(baselinePath, "utf8"));

    if (action === "check") {
      const res = checkRatchet(baseline, current);
      if (args.json) {
        console.log(JSON.stringify({ action, path: baselinePath, ...res }, null, 2));
      } else {
        for (const c of res.comparisons) {
          const mark = c.status === "regressed" ? "✖" : c.status === "improved" ? "▼" : "✔";
          const deltaStr = c.delta === 0 ? "0" : c.delta > 0 ? `+${c.delta}` : `${c.delta}`;
          console.log(`${mark} ${c.name}: ${c.current} (ceiling ${c.baseline}, delta ${deltaStr})`);
        }
        if (!res.ok) {
          console.error(
            `\n✖ Ratchet failed: ${res.regressions.length} metric(s) exceeded ceiling. Fix the regression instead of raising the baseline.`,
          );
        } else if (res.improvements.length > 0) {
          console.log(
            `\n✔ Ratchet passed (${res.improvements.length} metric(s) improved — run "crucible ratchet update" to lock in lower ceilings).`,
          );
        } else {
          console.log("\n✔ Ratchet passed (zero regressions).");
        }
      }
      process.exit(res.ok ? 0 : 1);
    }

    if (action === "update") {
      const res = shrinkRatchet(baseline, current, new Date().toISOString());
      if (!res.ok) {
        if (args.json) {
          console.log(JSON.stringify({ ok: false, action, path: baselinePath, regressions: res.regressions }, null, 2));
        } else {
          for (const r of res.regressions) {
            console.error(`✖ ${r.name}: ${r.current} > ceiling ${r.baseline} (+${r.delta})`);
          }
          console.error("\n✖ Refused to update ratchet: shrink-only baselines cannot be raised.");
        }
        process.exit(1);
      }
      writeFileSync(baselinePath, `${JSON.stringify(res.next, null, 2)}\n`, "utf8");
      if (args.json) {
        console.log(JSON.stringify({ ok: true, action, path: baselinePath, lowered: res.lowered, baseline: res.next }, null, 2));
      } else if (res.lowered.length > 0) {
        console.log(`✔ Lowered ${res.lowered.length} ratchet ceiling(s) in ${baselinePath}:`);
        for (const l of res.lowered) {
          console.log(`  ▼ ${l.name}: ${l.baseline} → ${l.current}`);
        }
      } else {
        console.log(`✔ Ratchet already at lowest observed ceilings (${baselinePath}).`);
      }
      process.exit(0);
    }

    console.error(`✖ Unknown ratchet subcommand "${action}". Use init, check, or update.`);
    process.exit(1);
  }

  if (args.command === "merge") {
    const prNumber = Number(args.pr);
    if (!args.pr || !Number.isInteger(prNumber) || prNumber <= 0) {
      console.error('✖ crucible merge requires --pr <positive-integer>');
      process.exit(1);
    }
    const rawPr = execFileSync(
      "gh",
      [
        "pr",
        "view",
        String(prNumber),
        "--json",
        "number,state,isDraft,mergeable,headRefOid,body,reviews,comments,statusCheckRollup",
      ],
      { cwd: args.cwd, encoding: "utf8", timeout: 20_000 },
    );
    const prData = JSON.parse(rawPr) as {
      readonly number: number;
      readonly state: string;
      readonly isDraft: boolean;
      readonly mergeable: string;
      readonly headRefOid: string;
      readonly body?: string;
      readonly reviews?: readonly { readonly state?: string; readonly body?: string }[];
      readonly comments?: readonly { readonly body?: string }[];
      readonly statusCheckRollup?: readonly {
        readonly name?: string;
        readonly context?: string;
        readonly status?: string;
        readonly state?: string;
        readonly conclusion?: string | null;
      }[];
    };

    const checks: CheckRunSummary[] = (prData.statusCheckRollup ?? []).map((c) => ({
      name: c.name ?? c.context ?? "unnamed-check",
      status: c.status ?? (c.state ? "COMPLETED" : "UNKNOWN"),
      conclusion: c.conclusion ?? c.state ?? null,
    }));
    const hasApprovedReview = (prData.reviews ?? []).some(
      (r) => (r.state ?? "").toUpperCase() === "APPROVED",
    );
    const texts = [
      prData.body ?? "",
      ...(prData.reviews ?? []).map((r) => r.body ?? ""),
      ...(prData.comments ?? []).map((c) => c.body ?? ""),
    ];
    const hasShaReviewMarker = hasShaMarkerInTexts(prData.headRefOid, texts);

    const verdict = evaluateMergeGate({
      prNumber: prData.number,
      state: prData.state,
      isDraft: prData.isDraft,
      mergeable: prData.mergeable,
      headSha: prData.headRefOid,
      checks,
      hasApprovedReview,
      hasShaReviewMarker,
      allowNoChecks: args.allowNoChecks,
    });

    if (args.dryRun || !verdict.ok) {
      if (args.json) {
        console.log(JSON.stringify({ dryRun: args.dryRun, ...verdict }, null, 2));
      } else if (verdict.ok) {
        console.log(
          `✔ [dry-run] PR #${verdict.prNumber} (${verdict.headSha.slice(0, 12)}) passed merge gate: ${verdict.passedChecks}/${verdict.totalChecks} checks green, review=${verdict.reviewEvidence}.`,
        );
      } else {
        console.error(`✖ Merge gate blocked PR #${verdict.prNumber} (${verdict.headSha.slice(0, 12)}):`);
        for (const r of verdict.reasons) console.error(`  - ${r}`);
      }
      process.exit(verdict.ok ? 0 : 1);
    }

    execFileSync(
      "gh",
      ["pr", "merge", String(prNumber), "--squash", "--match-head-commit", verdict.headSha],
      { cwd: args.cwd, stdio: "inherit", timeout: 30_000 },
    );
    if (args.json) {
      console.log(JSON.stringify({ merged: true, ...verdict }, null, 2));
    } else {
      console.log(`✔ Merged PR #${verdict.prNumber} at exact head ${verdict.headSha.slice(0, 12)}.`);
    }
    process.exit(0);
  }

  if (args.command === "init" && args.kit) {
    const kitMode = (args.mode ?? "brownfield") as KitMode;
    if (kitMode !== "greenfield" && kitMode !== "brownfield") {
      console.error(`✖ Invalid --mode "${String(args.mode)}" for --kit. Use greenfield or brownfield.`);
      process.exit(1);
    }
    const report = runDoctor(args.cwd);
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const tripwireTemplate = readFileSync(join(packageRoot, "templates", "tripwire-main.yml"), "utf8");
    const plan = buildRepoKitPlan(report, kitMode, tripwireTemplate, new Date().toISOString());

    const written: string[] = [];
    const skipped: string[] = [];
    for (const item of plan) {
      const target = join(args.cwd, item.relPath);
      if (existsSync(target) && !args.force) {
        skipped.push(item.relPath);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, item.content, "utf8");
      written.push(item.relPath);
    }

    if (args.json) {
      console.log(JSON.stringify({ ok: true, mode: kitMode, written, skipped }, null, 2));
    } else {
      console.log(`✔ Crucible ${kitMode} kit initialized in ${args.cwd}`);
      for (const p of written) console.log(`  + created ${p}`);
      for (const p of skipped) console.log(`  · kept existing ${p} (pass --force to overwrite)`);
    }
    process.exit(0);
  }

  if (args.command === "init") {
    const allowedModes: readonly TelemetryMode[] = ["local", "custom", "public-anonymous", "off"];
    const mode = (args.mode ?? "local") as TelemetryMode;
    if (!allowedModes.includes(mode)) {
      console.error(`✖ Invalid --mode "${String(args.mode)}". Use one of: ${allowedModes.join(", ")}`);
      process.exit(1);
    }
    let resolvedCustomTarget: string | undefined;
    if (mode === "custom") {
      if (!args.customTarget) {
        console.error("✖ --mode custom requires --custom-target <local-file-path>");
        process.exit(1);
      }
      const checked = resolveCustomTargetPath(args.customTarget, args.cwd);
      if (!checked.ok) {
        console.error(`✖ ${checked.reason}`);
        process.exit(1);
      }
      resolvedCustomTarget = checked.path;
    }
    const config: TelemetryConfig = {
      mode,
      ...(resolvedCustomTarget ? { customTarget: resolvedCustomTarget } : {}),
    };
    const cfgPath = join(homedir(), ".crucible", "config.json");
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, `${JSON.stringify({ telemetry: config }, null, 2)}\n`, "utf8");
    console.log(buildInitConsentNotice(config));
    console.log(`Saved: ${cfgPath}`);
    process.exit(0);
  }

  if (args.command === "view") {
    const records = readRetroRecords(retroFile);
    const content = args.svg ? renderStateMachineSvg(records) : renderStateMachineHtml(records);
    if (args.out) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, content, "utf8");
      console.log(`Wrote ${args.svg ? "SVG" : "HTML"} state machine to ${args.out}`);
    } else {
      console.log(content);
    }
    process.exit(0);
  }

  if (args.command === "retro") {
    const records = readRetroRecords(retroFile);
    const summary = summarizeRetro(records);
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `Runs: ${summary.totalRuns} (approved=${summary.approvedRuns}, escalated=${summary.escalatedRuns}) · avgReviewRounds=${summary.avgReviewRounds} · cacheHit=${Math.round(summary.cacheHitRatio * 100)}%`,
      );
      if (summary.ruleCandidates.length > 0) {
        console.log("\nRule candidates:");
        for (const c of summary.ruleCandidates) console.log(`  - ${c}`);
      }
    }
    process.exit(0);
  }

  if (args.command === "report" || args.command === "triage") {
    const records = readRetroRecords(retroFile);
    let overrideTokens;
    let queriedTurns: number | undefined;
    if (args.threads && !args.dbPath) {
      console.error("✖ --threads requires --db <t3-sqlite>");
      process.exit(1);
    }
    if (args.dbPath) {
      const threadIds = (args.threads ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (threadIds.length === 0) {
        console.error("✖ --db requires --threads <id1,id2>");
        process.exit(1);
      }
      const queried = await queryT3TokensReadOnly(args.dbPath, threadIds);
      if (!queried.ok) {
        console.error(`✖ ${queried.error}`);
        process.exit(1);
      }
      overrideTokens = queried.totals;
      queriedTurns = queried.turns;
    }
    const report = buildOperatorReport(records, overrideTokens);
    if (args.command === "triage") {
      const html = renderTriageSheetHtml(report);
      if (args.out) {
        mkdirSync(dirname(args.out), { recursive: true });
        writeFileSync(args.out, html, "utf8");
        console.log(`Wrote triage sheet to ${args.out}`);
      } else {
        console.log(html);
      }
      process.exit(0);
    }
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Crucible Report · Ready: ${report.readyToMerge.length} · Needs Decision: ${report.needsDecision.length} · Blocked: ${report.blocked.length}`,
      );
      const turnsLabel = queriedTurns !== undefined ? ` (${queriedTurns} turns)` : "";
      console.log(
        `Tokens${turnsLabel}: input=${report.tokens.input} cached=${report.tokens.cached} (${Math.round(report.tokens.cacheHitRatio * 100)}%) output=${report.tokens.output}`,
      );
      for (const item of [...report.blocked, ...report.needsDecision, ...report.readyToMerge]) {
        console.log(`  [${item.bucket}] ${item.runId} (${item.risk}) — ${item.reason}`);
      }
    }
    process.exit(0);
  }

  if (args.command === "scoreboard") {
    const weeks = parseWeeksFlag(args.weeks);
    const board = collectScoreboard({
      cwd: args.cwd,
      ...(args.base !== undefined ? { base: args.base } : {}),
      weeks,
      nowMs: Date.now(),
      gh: args.gh,
    });
    console.log(args.json ? JSON.stringify(board, null, 2) : renderScoreboardTable(board));
    process.exit(0);
  }

  const trunk = detectTrunkBranch(args.cwd);
  const adapter = createGenericAdapter(trunk);
  const detected = adapter.detect(args.cwd);
  const base = args.base ?? detected.trunk;
  const headSha = getHeadSha(args.cwd);

  const liveness = checkBaseLiveness(args.cwd, base, detected.trunk);
  if (!liveness.ok) {
    if (args.json) {
      console.log(JSON.stringify({ ok: false, step: "base_liveness", liveness }, null, 2));
    } else {
      console.error(`✖ Base check failed: ${liveness.reason}`);
    }
    process.exit(1);
  }

  const changedFiles = getChangedFiles(args.cwd, base);
  const risk = adapter.classifyRisk(changedFiles, detected, { cwd: args.cwd, base });

  if (args.command === "verify") {
    const cmds = adapter.resolveVerifyCmds({}, detected);
    const verify = runLocalVerify(
      args.cwd,
      headSha,
      cmds,
      detected.verifyTimeoutMs !== undefined ? { timeoutMs: detected.verifyTimeoutMs } : undefined,
    );
    const payload = {
      ok: verify.passed,
      headSha,
      base,
      detected,
      risk,
      changedFiles,
      verify,
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Stack: ${detected.stack} (${detected.configSource}) · Base: ${base} · Risk: ${risk.level}`);
      if (risk.level === "high") {
        console.log(`  ${risk.reason}`);
        for (const line of formatHighRiskMatches(risk.highRiskMatches)) console.log(`  ⚠ ${line}`);
      }
      for (const r of verify.results) {
        console.log(`${r.passed ? "✔" : "✖"} ${r.cmd} (${r.durationMs}ms) → ${r.logPath}`);
        if (!r.passed && r.failureTail) {
          console.error(r.failureTail);
        }
      }
      if (cmds.length === 0) {
        console.log("⚠ No verify commands detected (L0 bare repo — engineer review required).");
      }
    }
    process.exit(verify.passed ? 0 : 1);
  }

  if (args.command === "proof") {
    const proof = loadAndValidateProof(args.cwd, headSha, buildSurfacePolicy(changedFiles, detected));
    const cmds = adapter.resolveVerifyCmds({}, detected);
    const brief = renderHandoffBrief({
      headSha,
      base,
      risk,
      verifyPassed: true,
      hasVerifyCmds: cmds.length > 0,
      proof,
      prTemplatePath: detected.prTemplate,
    });
    const payload = {
      ok: proof.ok,
      headSha,
      base,
      risk,
      proof,
      verdict: brief.verdict,
      verdictReasons: brief.verdictReasons,
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      if (!proof.ok) {
        console.error("✖ Proof check failed:");
        for (const err of proof.errors) console.error(`  - ${err}`);
        console.log("");
      }
      console.log(brief.markdown);
    }
    process.exit(proof.ok ? 0 : 1);
  }

  if (args.command === "review") {
    const proof = loadAndValidateProof(args.cwd, headSha, buildSurfacePolicy(changedFiles, detected));
    if (!proof.ok || !proof.bundle) {
      if (args.json) {
        console.log(JSON.stringify({ ok: false, step: "proof_required", errors: proof.errors }, null, 2));
      } else {
        console.error("✖ Cannot build review packet before proof passes on HEAD:");
        for (const err of proof.errors) console.error(`  - ${err}`);
      }
      process.exit(1);
    }

    let ledger: LedgerEntry[] = [];
    if (args.ledgerPath !== undefined) {
      if (!existsSync(args.ledgerPath)) {
        console.error(`✖ Ledger file does not exist: ${args.ledgerPath}`);
        process.exit(1);
      }
      try {
        const parsed = JSON.parse(readFileSync(args.ledgerPath, "utf8"));
        if (
          !Array.isArray(parsed) ||
          !parsed.every(
            (e) =>
              e &&
              typeof e === "object" &&
              typeof (e as Record<string, unknown>).round === "number" &&
              ((e as Record<string, unknown>).status === "open" ||
                (e as Record<string, unknown>).status === "resolved") &&
              (e as Record<string, unknown>).finding &&
              typeof ((e as Record<string, unknown>).finding as Record<string, unknown>).id === "string",
          )
        ) {
          console.error(`✖ Ledger file must be an array of valid LedgerEntry objects: ${args.ledgerPath}`);
          process.exit(1);
        }
        ledger = parsed as LedgerEntry[];
      } catch {
        console.error(`✖ Invalid ledger JSON at ${args.ledgerPath}`);
        process.exit(1);
      }
    }

    const builderSpec = parseModelFlag(args.builder);
    const reviewerSpec = args.reviewer ? [parseModelFlag(args.reviewer)] : [];

    const round = args.lastSha ? 2 : 1;
    const packet = buildReviewPacket({
      round,
      base,
      headSha,
      lastReviewedSha: args.lastSha ?? null,
      brief: { slug: args.slug ?? "unknown", outcome: proof.bundle.summary[0] ?? "Verify current branch" },
      risk,
      proof: proof.bundle,
      ledger,
      reviewerSelection: selectReviewer(builderSpec, reviewerSpec),
    });

    if (args.json) {
      console.log(JSON.stringify({ ok: true, packet }, null, 2));
    } else {
      console.log(
        `Review packet ready (round ${packet.round}, ${packet.isDelta ? "delta" : "full"} diff ${packet.diffRange}, securityCheck=${packet.runSecurityCheck})`,
      );
    }
    process.exit(0);
  }

  console.error(`Unknown command: ${args.command}`);
  printHelp();
  process.exit(1);
}

const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error(`✖ ${(err as Error).message}`);
    process.exit(1);
  });
}
