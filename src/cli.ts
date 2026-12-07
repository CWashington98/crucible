#!/usr/bin/env node
import { createGenericAdapter } from "./adapters/generic.js";
import { checkBaseLiveness, detectTrunkBranch, getChangedFiles, getHeadSha } from "./core/git.js";
import { loadAndValidateProof, renderHandoffBrief } from "./core/proof.js";
import { buildReviewPacket, selectReviewer } from "./core/review.js";
import { runLocalVerify } from "./core/verify.js";

function parseArgs(argv: readonly string[]): {
  readonly command: string;
  readonly base?: string;
  readonly lastSha?: string;
  readonly json: boolean;
  readonly cwd: string;
} {
  const command = argv[0] ?? "help";
  let base: string | undefined;
  let lastSha: string | undefined;
  let json = false;
  let cwd = process.cwd();

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--base" && argv[i + 1]) base = argv[++i];
    else if (arg === "--last-sha" && argv[i + 1]) lastSha = argv[++i];
    else if (arg === "--cwd" && argv[i + 1]) cwd = argv[++i]!;
  }

  return {
    command,
    ...(base !== undefined ? { base } : {}),
    ...(lastSha !== undefined ? { lastSha } : {}),
    json,
    cwd,
  };
}

function printHelp(): void {
  console.log(`crucible — Deterministic TypeScript engineering harness

Usage:
  crucible verify [--base <ref>] [--cwd <dir>] [--json]
      Check base-branch liveness, classify diff risk, and run local verification.

  crucible proof [--base <ref>] [--cwd <dir>] [--json]
      Validate the SHA-pinned proof bundle at .crucible/proof/<sha>/proof.json
      and render the plain-English handoff brief + approval verdict.

  crucible review [--base <ref>] [--last-sha <sha>] [--cwd <dir>] [--json]
      Build an immutable, noise-stripped review packet (full on round 1,
      delta-only when --last-sha is set) after verifying proof on HEAD.
`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help" || args.command === "--help" || args.command === "-h") {
    printHelp();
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
  const risk = adapter.classifyRisk(changedFiles, detected);

  if (args.command === "verify") {
    const cmds = adapter.resolveVerifyCmds({}, detected);
    const verify = runLocalVerify(args.cwd, headSha, cmds);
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
    const proof = loadAndValidateProof(args.cwd, headSha);
    const cmds = adapter.resolveVerifyCmds({}, detected);
    const brief = renderHandoffBrief({
      headSha,
      base,
      risk,
      verifyPassed: true,
      hasVerifyCmds: cmds.length > 0,
      proof,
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
    const proof = loadAndValidateProof(args.cwd, headSha);
    if (!proof.ok || !proof.bundle) {
      if (args.json) {
        console.log(JSON.stringify({ ok: false, step: "proof_required", errors: proof.errors }, null, 2));
      } else {
        console.error("✖ Cannot build review packet before proof passes on HEAD:");
        for (const err of proof.errors) console.error(`  - ${err}`);
      }
      process.exit(1);
    }

    const round = args.lastSha ? 2 : 1;
    const packet = buildReviewPacket({
      round,
      base,
      headSha,
      lastReviewedSha: args.lastSha ?? null,
      brief: { slug: "current-slice", outcome: proof.bundle.summary[0] ?? "Verify current branch" },
      risk,
      proof: proof.bundle,
      ledger: [],
      reviewerSelection: selectReviewer(
        { provider: "default", model: "builder" },
        [{ provider: "cross", model: "reviewer" }],
      ),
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

main();
