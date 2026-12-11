import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOperatorReport } from "../src/core/report.js";
import type { RetroRunRecord } from "../src/core/retro.js";
import { renderTriageSheetHtml } from "../src/core/triage.js";

describe("crucible triage batch-approval HTML sheet", () => {
  it("renders blocked, needs-decision, and ready-to-merge groups with Copy decisions button", () => {
    const records: RetroRunRecord[] = [
      {
        runId: "ready-1",
        timestamp: "2026-12-06T00:00:00Z",
        status: "approved",
        risk: "standard",
        verifyAttempts: 1,
        reviewRounds: 1,
        crossModel: true,
        securityCheckRan: false,
        triggeredSkills: [],
        tokenSource: "t3-sqlite",
        tokensInput: 10000,
        tokensCached: 8000,
        tokensOutput: 500,
        durationMs: 4000,
      },
      {
        runId: "high-1",
        timestamp: "2026-12-06T01:00:00Z",
        status: "approved",
        risk: "high",
        verifyAttempts: 1,
        reviewRounds: 2,
        crossModel: true,
        securityCheckRan: true,
        triggeredSkills: [],
        tokenSource: "t3-sqlite",
        tokensInput: 10000,
        tokensCached: 5000,
        tokensOutput: 700,
        durationMs: 8000,
      },
      {
        runId: "blocked-1",
        timestamp: "2026-12-06T02:00:00Z",
        status: "escalate",
        risk: "standard",
        verifyAttempts: 3,
        reviewRounds: 0,
        crossModel: false,
        securityCheckRan: false,
        triggeredSkills: [],
        tokenSource: "t3-sqlite",
        tokensInput: 5000,
        tokensCached: 2000,
        tokensOutput: 300,
        durationMs: 5000,
        escalationReason: "Verify cap hit",
      },
    ];

    const html = renderTriageSheetHtml(buildOperatorReport(records), {
      title: "Morning Triage",
      generatedAt: "2026-12-07T07:00:00Z",
    });

    assert.match(html, /Morning Triage/);
    assert.match(html, /Blocked — Needs Investigation \(1\)/);
    assert.match(html, /Needs Decision — High-Risk Approved \(1\)/);
    assert.match(html, /Ready to Merge \(1\)/);
    assert.match(html, /Copy decisions/);
    assert.match(html, /blocked-1/);
    assert.match(html, /high-1/);
    assert.match(html, /ready-1/);
  });

  it("escapes HTML and script-breakout characters in runId, reason, and title", () => {
    const records: RetroRunRecord[] = [
      {
        runId: "</script><img src=x onerror=alert(1)>",
        timestamp: "2026-12-06T00:00:00Z",
        status: "escalate",
        risk: "standard",
        verifyAttempts: 3,
        reviewRounds: 0,
        crossModel: false,
        securityCheckRan: false,
        triggeredSkills: [],
        tokenSource: "t3-sqlite",
        tokensInput: 100,
        tokensCached: 0,
        tokensOutput: 10,
        durationMs: 100,
        escalationReason: "<script>evil()</script>",
      },
    ];

    const html = renderTriageSheetHtml(buildOperatorReport(records), {
      title: "<b>Injected</b>",
    });

    assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
    assert.doesNotMatch(html, /<script>evil\(\)<\/script>/);
    assert.doesNotMatch(html, /<b>Injected<\/b>/);
    assert.match(html, /&lt;b&gt;Injected&lt;\/b&gt;/);
    assert.match(html, /\\u003c\/script>/);
  });

  it("renders a clean empty state when there are no runs", () => {
    const html = renderTriageSheetHtml(buildOperatorReport([]));
    assert.match(html, /No runs to triage yet/);
  });

  it("writes HTML via crucible triage --out CLI and rejects mismatched --db/--threads", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-triage-cli-"));
    try {
      const outPath = join(dir, "triage.html");
      const cli = join(process.cwd(), "src", "cli.ts");
      const ok = spawnSync(process.execPath, ["--import", "tsx", cli, "triage", "--out", outPath], {
        encoding: "utf8",
      });
      assert.equal(ok.status, 0);
      assert.equal(existsSync(outPath), true);
      assert.match(readFileSync(outPath, "utf8"), /Crucible Batch Triage Sheet/);

      const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "triage", "--db", "/tmp/x.sqlite"], {
        encoding: "utf8",
      });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /--db requires --threads/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
