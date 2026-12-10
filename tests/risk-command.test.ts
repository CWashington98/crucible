import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGenericAdapter, detectGenericRepo, type FsProbe } from "../src/adapters/generic.js";
import { deriveRiskSides } from "../src/adapters/risk-command.js";
import { resolveHighRiskRules } from "../src/core/adapter.js";
import {
  classifyRiskWithDerived,
  DEFAULT_RISK_COMMAND_TIMEOUT_MS,
  expandDerivedRule,
  interpretRiskCommandRun,
  MAX_RISK_COMMAND_TIMEOUT_MS,
  normalizeRiskPath,
  parseRiskCacheEntry,
  parseRiskCommandConfig,
  parseRiskCommandOutput,
  riskCacheKey,
  serializeRiskCacheEntry,
  type DerivedRiskSide,
} from "../src/core/risk-command.js";
import { DEFAULT_HIGH_RISK_PATTERNS, ratchetRisk, type HighRiskRule } from "../src/core/slice.js";

const out = (paths: unknown, version: unknown = 1): string => JSON.stringify({ version, paths });

describe("riskCommand output contract (parse at the boundary)", () => {
  it("accepts a valid version 1 document and keeps every path with its reason", () => {
    const parsed = parseRiskCommandOutput(
      out([
        { path: "src/payments/charge.ts", reason: "listed in payments registry" },
        { path: " src/webhooks/** ", reason: " inbound webhook handler " },
      ]),
    );
    assert.deepEqual(parsed, {
      ok: true,
      value: [
        { pattern: "src/payments/charge.ts", reason: "listed in payments registry" },
        { pattern: "src/webhooks/**", reason: "inbound webhook handler" },
      ],
    });
  });

  it("accepts an empty paths list (the repo derives nothing extra)", () => {
    assert.deepEqual(parseRiskCommandOutput(out([])), { ok: true, value: [] });
  });

  const rejects: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["malformed JSON", "{ version: 1,", /printed invalid JSON on stdout/],
    ["empty stdout", "", /printed nothing on stdout/],
    ["non-JSON log line before the document", `installing…\n${out([])}`, /printed invalid JSON/],
    ["a JSON array root", "[]", /must be a JSON object/],
    ["a missing version", JSON.stringify({ paths: [] }), /has no "version"/],
    ["an unknown version", out([], 2), /unsupported output version 2 \(expected 1\)/],
    ["a string version", out([], "1"), /unsupported output version "1"/],
    ["paths that is not an array", out({ a: 1 }), /"paths" must be an array/],
    ["an unknown top-level key", JSON.stringify({ version: 1, paths: [], extra: true }), /unknown key "extra"/],
    ["an entry that is not an object", out(["src/a.ts"]), /paths\[0\] must be an object/],
    ["an entry with no path", out([{ reason: "r" }]), /paths\[0\] has no "path"/],
    ["an entry with a blank path", out([{ path: "  ", reason: "r" }]), /paths\[0\] has no "path"/],
    ["an entry with no reason", out([{ path: "a.ts" }]), /paths\[0\] has no "reason"/],
    ["an entry with a blank reason", out([{ path: "a.ts", reason: "" }]), /paths\[0\] has no "reason"/],
    ["an entry with an unknown key", out([{ path: "a.ts", reason: "r", reasons: [] }]), /unknown key "reasons"/],
    ["an absolute path", out([{ path: "/etc/passwd", reason: "r" }]), /is absolute/],
    ["a Windows absolute path", out([{ path: "C:\\repo\\a.ts", reason: "r" }]), /is absolute/],
    ["a path escaping the repo", out([{ path: "src/../../x", reason: "r" }]), /"\.\." segment/],
    ["a multi-line reason", out([{ path: "a.ts", reason: "one\ntwo" }]), /reason must be one line/],
    ["an over-long reason", out([{ path: "a.ts", reason: "x".repeat(201) }]), /longer than 200 characters/],
  ];
  for (const [name, stdout, error] of rejects) {
    it(`rejects ${name}`, () => {
      const parsed = parseRiskCommandOutput(stdout);
      assert.equal(parsed.ok, false);
      if (!parsed.ok) assert.match(parsed.error, error);
    });
  }

  it("reports the index of the first bad entry", () => {
    const parsed = parseRiskCommandOutput(out([{ path: "a.ts", reason: "r" }, { path: "b.ts" }]));
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.match(parsed.error, /^paths\[1\] has no "reason"$/);
  });
});

describe("riskCommand output paths are normalised or refused (F6)", () => {
  const sendTs = "src/sms/send.ts";
  const okSide = (rules: readonly HighRiskRule[]): DerivedRiskSide => ({
    status: "ok",
    side: "head",
    command: "c",
    treeHash: "t",
    rules,
    cached: false,
  });

  // Each spelling used to be accepted verbatim and then matched nothing, so a change to
  // src/sms/send.ts was rated standard. Now each one is rewritten to the form git diff prints.
  const normalised: ReadonlyArray<readonly [string, string]> = [
    ["./src/sms/send.ts", "src/sms/send.ts"],
    ["src//sms/send.ts", "src/sms/send.ts"],
    ["src/sms//send.ts", "src/sms/send.ts"],
    ["src/sms/./send.ts", "src/sms/send.ts"],
    ["src\\sms\\send.ts", "src/sms/send.ts"],
    ["src/other/../sms/send.ts", "src/sms/send.ts"],
    ["src/sms/", "src/sms/**"],
    ["./src/sms//", "src/sms/**"],
    ["src/**/", "src/**"],
    ["src/sms/*.ts", "src/sms/*.ts"],
  ];
  for (const [input, expected] of normalised) {
    it(`normalises ${JSON.stringify(input)} to ${JSON.stringify(expected)}, and it matches ${sendTs}`, () => {
      const parsed = parseRiskCommandOutput(out([{ path: input, reason: "registry" }]));
      assert.deepEqual(parsed, { ok: true, value: [{ pattern: expected, reason: "registry" }] });
      assert.ok(parsed.ok);
      const risk = classifyRiskWithDerived([sendTs], [], [okSide(parsed.value)]);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches, [{ file: sendTs, reasons: ["registry (riskCommand, HEAD)"] }]);
    });
  }

  const refused: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["a NUL byte", "src/sms/send.ts\u0000.bak", /contains a control or invisible format character/],
    ["an ANSI escape", "\u001b[2Ksrc/sms/send.ts", /contains a control or invisible format character/],
    ["a tab", "src/sms/\tsend.ts", /contains a control or invisible format character/],
    ["DEL", "src/sms/send.ts\u007f", /contains a control or invisible format character/],
    ["NEL (C1, U+0085)", "src/sms/send.ts\u0085", /contains a control or invisible format character/],
    ["a C1 CSI (U+009B)", "src/sms/\u009b0msend.ts", /contains a control or invisible format character/],
    ["a zero-width space (U+200B)", "src/sms/send.ts\u200b", /contains a control or invisible format character/],
    ["a right-to-left override (U+202E)", "src/sms/\u202esend.ts", /contains a control or invisible format character/],
    ["a soft hyphen (U+00AD)", "src/sms/se\u00adnd.ts", /contains a control or invisible format character/],
    ["a byte-order mark (U+FEFF) inside the path", "src/sms/\ufeffsend.ts", /contains a control or invisible format character/],
    ["a Unicode tag character (U+E0041)", "src/sms/send.ts\u{E0041}", /contains a control or invisible format character/],
    ["U+FFFD (bytes that were not UTF-8)", "src/sms/env\uFFFDo.ts", /is not valid UTF-8/],
    ["a lone high surrogate", "src/sms/\uD800.ts", /is not valid UTF-8/],
    ["a lone low surrogate", "src/sms/\uDC00.ts", /is not valid UTF-8/],
    ["a POSIX absolute path", "/etc/passwd", /is absolute/],
    ["a UNC-style path", "//server/share/x.ts", /is absolute/],
    ["a backslash absolute path", "\\src\\x.ts", /is absolute/],
    ["a drive-letter path", "C:\\repo\\a.ts", /is absolute/],
    ["a drive-relative path", "C:a.ts", /is absolute/],
    ["a leading ..", "../outside.ts", /"\.\." segment that leaves the repo/],
    ["a .. that escapes after normalising", "src/./../../outside.ts", /"\.\." segment that leaves the repo/],
    ["a .. after a wildcard", "src/*/../send.ts", /"\.\." segment after the wildcard "\*"/],
    ["the repo root", "./", /names the repo root/],
    ["only dots and slashes", ".//./", /names the repo root/],
  ];
  for (const [name, input, error] of refused) {
    it(`refuses ${name} and fails closed: the whole diff is high with a reason`, () => {
      const parsed = parseRiskCommandOutput(out([{ path: input, reason: "registry" }]));
      assert.equal(parsed.ok, false);
      if (parsed.ok) return;
      assert.match(parsed.error, /^paths\[0\] path ".*" /);
      assert.match(parsed.error, error);

      const run = interpretRiskCommandRun({ kind: "exited", exitCode: 0, stdout: out([{ path: input, reason: "registry" }]) });
      assert.equal(run.ok, false);
      if (run.ok) return;
      const risk = classifyRiskWithDerived(
        ["src/ui/button.ts", "docs/notes.md"],
        [],
        [{ status: "failed", side: "head", reason: run.error }],
      );
      assert.equal(risk.level, "high", "a UI + docs diff would be standard without the refusal");
      assert.deepEqual([...risk.matchedHighRiskFiles].sort(), ["docs/notes.md", "src/ui/button.ts"]);
      assert.match(risk.reason, /^riskCommand failed on HEAD: paths\[0\] path /);
      assert.match(risk.reason, error);
      assert.match(risk.reason, /Whole diff treated as high risk\.$/);
    });
  }

  // Review N1 (#52): git stores and prints NFC; `find` on an HFS+ volume prints NFD.
  const nfc = "src/sms/env\u00edo.ts";
  const nfd = "src/sms/envi\u0301o.ts";
  for (const [rule, file] of [[nfd, nfc], [nfc, nfd], [nfd, nfd], [nfc, nfc]] as const) {
    it(`a ${rule === nfc ? "NFC" : "NFD"} rule matches the same file spelled ${file === nfc ? "NFC" : "NFD"}`, () => {
      const parsed = parseRiskCommandOutput(out([{ path: rule, reason: "registry" }]));
      assert.ok(parsed.ok);
      assert.equal(parsed.value[0]!.pattern, nfc, "patterns come out in NFC");
      assert.equal(classifyRiskWithDerived([file], [], [okSide(parsed.value)]).level, "high");
    });
  }
  it("static globs compare in NFC too", () => {
    assert.equal(classifyRiskWithDerived([nfc], [{ pattern: "src/sms/envi\u0301o.*", reason: "static" }], []).level, "high");
  });

  // Review N3 (#52): a plain path can name a folder, and git can't hold a file and a folder at one path.
  it("a plain path with no trailing slash matches itself and everything below it, and nothing beside it", () => {
    const parsed = parseRiskCommandOutput(out([{ path: "src/sms", reason: "sms folder" }]));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, [{ pattern: "src/sms", reason: "sms folder" }], "the contract output itself is unchanged");
    const risk = classifyRiskWithDerived(["src/sms/send.ts", "src/sms/deep/x.ts", "src/smsx/a.ts", "src/sms.ts"], [], [okSide(parsed.value)]);
    assert.deepEqual(risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["sms folder (riskCommand, HEAD)"] },
      { file: "src/sms/deep/x.ts", reasons: ["sms folder (riskCommand, HEAD)"] },
    ]);
  });
  it("a path ending in a wildcard stays a glob: src/sms/*.ts does not reach a nested folder", () => {
    const parsed = parseRiskCommandOutput(out([{ path: "src/sms/*.ts", reason: "r" }]));
    assert.ok(parsed.ok);
    assert.deepEqual(expandDerivedRule(parsed.value[0]!), parsed.value);
    assert.equal(classifyRiskWithDerived(["src/sms/a.ts/x.ts"], [], [okSide(parsed.value)]).level, "standard");
  });

  // Ported from the #52 reviewer's f6extra.mjs: every spelling of a risky path either matches or fails
  // closed. None may be accepted and then match nothing.
  const probe: ReadonlyArray<readonly [string, string]> = [
    ["src/sms/send.ts", "src/sms/send.ts"], ["./src/sms/send.ts", "src/sms/send.ts"], ["src/sms/", "src/sms/send.ts"],
    ["src/sms", "src/sms/send.ts"], ["src//sms/send.ts", "src/sms/send.ts"], ["src/sms/./send.ts", "src/sms/send.ts"],
    ["src/sms/../sms/send.ts", "src/sms/send.ts"], ["src\\sms\\send.ts", "src/sms/send.ts"], ["src\\sms\\", "src/sms/send.ts"],
    [".\\src\\sms\\send.ts", "src/sms/send.ts"], ["src/sms/send.ts\u0000", "src/sms/send.ts"], ["src/sms/\u0000send.ts", "src/sms/send.ts"],
    ["src/sms/send\uFFFD.ts", "src/sms/send.ts"], ["src/sms/\uD800x.ts", "src/sms/send.ts"], ["../src/sms/send.ts", "src/sms/send.ts"],
    ["src/../../x", "src/sms/send.ts"], ["src/**/../send.ts", "src/sms/send.ts"], ["/src/sms/send.ts", "src/sms/send.ts"],
    ["C:/src/sms/send.ts", "src/sms/send.ts"], ["\\\\srv\\share\\x", "src/sms/send.ts"], ["c:src/x", "src/sms/send.ts"],
    [".", "src/sms/send.ts"], ["./", "src/sms/send.ts"], ["SRC/SMS/SEND.TS", "src/sms/send.ts"], ["src/sms/send.ts", "SRC/sms/Send.ts"],
    [nfc, nfc], [nfd, nfc], [nfc, nfd], [nfd, nfd],
    ["src/sms/send.ts\u200b", "src/sms/send.ts"], ["src/sms/send.ts\u00a0", "src/sms/send.ts"], ["src/sms/send.ts\u2028", "src/sms/send.ts"],
    ["src/sms/\u001b[0msend.ts", "src/sms/send.ts"], ["src/sms/send.ts\u0085", "src/sms/send.ts"],
  ];
  it(`all ${probe.length} reviewer spellings of a risky path are high or fail closed`, () => {
    const results = probe.map(([path, file]) => {
      const run = interpretRiskCommandRun({ kind: "exited", exitCode: 0, stdout: out([{ path, reason: "r" }]) });
      const side: DerivedRiskSide = run.ok ? okSide(run.value) : { status: "failed", side: "head", reason: run.error };
      return `${JSON.stringify(path)} vs ${JSON.stringify(file)} -> ${classifyRiskWithDerived([file], [], [side]).level}`;
    });
    assert.deepEqual(results.filter((r) => !r.endsWith("-> high")), [], "accepted but matched nothing");
  });

  it("prints a refused path JSON-escaped, so the reason stays one printable line", () => {
    const parsed = parseRiskCommandOutput(out([{ path: "a\u0000\u001b[31m.ts", reason: "r" }]));
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.equal(parsed.error, 'paths[0] path "a\\u0000\\u001b[31m.ts" contains a control or invisible format character');
  });

  it("normalising is idempotent, so a cache entry re-parses to the same rules", () => {
    for (const [input] of normalised) {
      const first = normalizeRiskPath(input);
      assert.ok(first.ok);
      assert.deepEqual(normalizeRiskPath(first.value), first);
    }
  });
});

describe("riskCommand run interpretation (every failure mode is a failure)", () => {
  it("passes only exit 0 with valid output", () => {
    assert.equal(interpretRiskCommandRun({ kind: "exited", exitCode: 0, stdout: out([]) }).ok, true);
  });
  const failures: ReadonlyArray<readonly [Parameters<typeof interpretRiskCommandRun>[0], RegExp]> = [
    [{ kind: "exited", exitCode: 2, stdout: out([]) }, /^exited with code 2$/],
    [{ kind: "exited", exitCode: 0, stdout: "nope" }, /invalid JSON/],
    [{ kind: "exited", exitCode: 0, stdout: out([], 9) }, /unsupported output version 9/],
    [{ kind: "timedOut", timeoutMs: 250 }, /^timed out after 250ms$/],
    [{ kind: "signalled", signal: "SIGKILL" }, /killed by SIGKILL/],
    [{ kind: "outputTooLarge", maxBytes: 10 }, /more than 10 bytes/],
    [{ kind: "spawnFailed", message: "ENOENT" }, /could not start \(ENOENT\)/],
  ];
  for (const [run, error] of failures) {
    it(`fails on ${run.kind}${run.kind === "exited" ? ` (${run.exitCode})` : ""}`, () => {
      const res = interpretRiskCommandRun(run);
      assert.equal(res.ok, false);
      if (!res.ok) assert.match(res.error, error);
    });
  }
});

describe("riskCommand config (.crucible.json)", () => {
  it("is not configured when riskCommand is absent, even if a timeout is set", () => {
    assert.deepEqual(parseRiskCommandConfig({ riskCommandTimeoutMs: 5 }), { ok: true, value: undefined });
  });
  it("defaults the timeout to 60s", () => {
    assert.deepEqual(parseRiskCommandConfig({ riskCommand: " pnpm -s crucible:risk " }), {
      ok: true,
      value: { command: "pnpm -s crucible:risk", timeoutMs: DEFAULT_RISK_COMMAND_TIMEOUT_MS },
    });
  });
  it("floors, clamps and rejects timeouts like verifyTimeoutMs, with a warning", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const timeout = (raw: unknown) => {
      const res = parseRiskCommandConfig({ riskCommand: "x", riskCommandTimeoutMs: raw }, warn);
      assert.equal(res.ok, true);
      return res.ok ? res.value?.timeoutMs : undefined;
    };
    assert.equal(timeout(1500.9), 1500);
    assert.equal(timeout(10_000_000), MAX_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(timeout(0), DEFAULT_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(timeout("30s"), DEFAULT_RISK_COMMAND_TIMEOUT_MS);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0]!, /Clamping riskCommandTimeoutMs=10000000ms to maximum 600000ms/);
    assert.match(warnings[1]!, /Ignoring invalid riskCommandTimeoutMs=0/);
  });
  for (const bad of ["", "   ", 42, true, ["pnpm"], null]) {
    it(`treats riskCommand=${JSON.stringify(bad)} as an error, never as "not configured"`, () => {
      const res = parseRiskCommandConfig({ riskCommand: bad });
      assert.equal(res.ok, false);
    });
  }
  it("detect() exposes a configured riskCommand and refuses an unusable one", () => {
    const fs = (config: unknown): FsProbe => ({
      exists: (p) => p === ".crucible.json",
      readText: (p) => (p === ".crucible.json" ? JSON.stringify(config) : null),
    });
    const detected = detectGenericRepo(fs({ riskCommand: "node risk.mjs", riskCommandTimeoutMs: 5000 }));
    assert.deepEqual(detected.riskCommand, { command: "node risk.mjs", timeoutMs: 5000 });
    assert.equal(detectGenericRepo(fs({})).riskCommand, undefined);
    assert.throws(() => detectGenericRepo(fs({ riskCommand: "" })), /Invalid \.crucible\.json: riskCommand must be a non-empty string/);
  });
});

describe("merge order: defaults + static lists + derived paths", () => {
  const ok = (side: "base" | "head", rules: readonly HighRiskRule[]): DerivedRiskSide => ({
    status: "ok",
    side,
    command: "node risk.mjs",
    treeHash: "t",
    rules,
    cached: false,
  });
  const reasonsOf = (assessment: ReturnType<typeof classifyRiskWithDerived>, file: string) =>
    assessment.highRiskMatches.find((m) => m.file === file)?.reasons;

  it("each source contributes, and every match says why", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {
      highRiskPaths: ["infra/**"],
      extendHighRiskPaths: ["ops/deploy.sh"],
    });
    const risk = classifyRiskWithDerived(
      ["src/auth/oauth.ts", "infra/main.tf", "ops/deploy.sh", "src/sms/send.ts", "src/ui/button.tsx"],
      staticRules,
      [ok("base", [{ pattern: "src/sms/**", reason: "sends SMS (registry: channels)" }]), ok("head", [])],
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/auth/oauth.ts", "infra/main.tf", "ops/deploy.sh", "src/sms/send.ts"]);
    assert.deepEqual(reasonsOf(risk, "src/auth/oauth.ts"), [
      'Crucible default high-risk pattern "**/auth/**"',
      'Crucible default high-risk pattern "**/*auth*"',
    ]);
    assert.deepEqual(reasonsOf(risk, "infra/main.tf"), ['.crucible.json highRiskPaths "infra/**"']);
    assert.deepEqual(reasonsOf(risk, "ops/deploy.sh"), ['.crucible.json extendHighRiskPaths "ops/deploy.sh"']);
    assert.deepEqual(reasonsOf(risk, "src/sms/send.ts"), ["sends SMS (registry: channels) (riskCommand, base)"]);
  });

  it("replaceHighRiskPaths drops the defaults but never the derived paths", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {
      highRiskPaths: ["infra/**"],
      replaceHighRiskPaths: true,
    });
    const risk = classifyRiskWithDerived(["src/auth/session.ts", "src/sms/send.ts"], staticRules, [
      ok("head", [{ pattern: "src/sms/send.ts", reason: "sends SMS" }]),
    ]);
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/sms/send.ts"]);
    assert.throws(
      () => resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, { replaceHighRiskPaths: true }),
      /requires a non-empty highRiskPaths list/,
    );
  });

  it("uses the union of base and HEAD: either side alone makes a file high", () => {
    const risk = classifyRiskWithDerived(["a.ts", "b.ts", "c.ts"], [], [
      ok("base", [{ pattern: "a.ts", reason: "base registry" }]),
      ok("head", [{ pattern: "b.ts", reason: "new HEAD registry" }]),
    ]);
    assert.deepEqual(reasonsOf(risk, "a.ts"), ["base registry (riskCommand, base)"]);
    assert.deepEqual(reasonsOf(risk, "b.ts"), ["new HEAD registry (riskCommand, HEAD)"]);
    assert.equal(reasonsOf(risk, "c.ts"), undefined);
  });

  it("without a configured command on either side, behaves exactly like the static classifier", () => {
    const staticRules = resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {});
    const sides: DerivedRiskSide[] = [{ status: "notConfigured", side: "base" }, { status: "notConfigured", side: "head" }];
    assert.equal(classifyRiskWithDerived(["src/app.ts"], staticRules, sides).level, "standard");
    assert.equal(classifyRiskWithDerived(["docs/a.md"], staticRules, sides).level, "low");
  });

  it("fails closed: any failed side makes every changed file high, with a one-line reason", () => {
    const risk = classifyRiskWithDerived(
      ["src/app.ts", "docs/readme.md", "src/auth/oauth.ts"],
      resolveHighRiskRules(DEFAULT_HIGH_RISK_PATTERNS, {}),
      [ok("base", []), { status: "failed", side: "head", reason: "exited with code 2" }],
    );
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.matchedHighRiskFiles, ["src/app.ts", "docs/readme.md", "src/auth/oauth.ts"]);
    assert.equal(risk.reason, "riskCommand failed on HEAD: exited with code 2. Whole diff treated as high risk.");
    assert.doesNotMatch(risk.reason, /\n/);
    assert.deepEqual(reasonsOf(risk, "src/auth/oauth.ts")?.[0], "riskCommand failed on HEAD: exited with code 2");
    assert.equal(reasonsOf(risk, "src/auth/oauth.ts")?.length, 3);
  });

  it("ratchetRisk keeps every reason when two high rounds merge", () => {
    const a = classifyRiskWithDerived(["a.ts"], [], [ok("base", [{ pattern: "a.ts", reason: "r1" }])]);
    const b = classifyRiskWithDerived(["a.ts", "b.ts"], [], [ok("head", [{ pattern: "*.ts", reason: "r2" }])]);
    const merged = ratchetRisk(a, b);
    assert.deepEqual(merged.highRiskMatches, [
      { file: "a.ts", reasons: ["r1 (riskCommand, base)", "r2 (riskCommand, HEAD)"] },
      { file: "b.ts", reasons: ["r2 (riskCommand, HEAD)"] },
    ]);
    assert.deepEqual(merged.matchedHighRiskFiles, ["a.ts", "b.ts"]);
  });
});

describe("riskCommand cache entries", () => {
  it("keys on both tree and command", () => {
    assert.notEqual(riskCacheKey("tree1", "cmd"), riskCacheKey("tree2", "cmd"));
    assert.notEqual(riskCacheKey("tree1", "cmd"), riskCacheKey("tree1", "cmd2"));
    assert.equal(riskCacheKey("tree1", "cmd"), riskCacheKey("tree1", "cmd"));
  });
  it("round-trips, and treats a mismatched or corrupt entry as a miss", () => {
    const rules = [{ pattern: "a.ts", reason: "r" }];
    const text = serializeRiskCacheEntry("tree1", "cmd", rules);
    assert.deepEqual(parseRiskCacheEntry(text, "tree1", "cmd"), rules);
    assert.equal(parseRiskCacheEntry(text, "tree2", "cmd"), undefined);
    assert.equal(parseRiskCacheEntry(text, "tree1", "other"), undefined);
    assert.equal(parseRiskCacheEntry("{", "tree1", "cmd"), undefined);
    const tampered = JSON.stringify({ treeHash: "tree1", command: "cmd", output: { version: 1, paths: [{ path: "/abs", reason: "r" }] } });
    assert.equal(parseRiskCacheEntry(tampered, "tree1", "cmd"), undefined);
  });
});

// ---------------------------------------------------------------------------
// Fixture repos: real git, a real node script as riskCommand, real worktrees.
// ---------------------------------------------------------------------------

/** The riskCommand script: prints registry.json as contract output, counting each run. */
const RISK_SCRIPT = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
if (process.env.RISK_TEST_COUNTER) appendFileSync(process.env.RISK_TEST_COUNTER, process.cwd() + "\\n");
if (process.env.RISK_TEST_FAIL_FLAG && existsSync(process.env.RISK_TEST_FAIL_FLAG)) {
  console.error("flag set: failing on purpose");
  process.exit(3);
}
console.error("stderr is ignored but logged");
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
console.log(JSON.stringify({ version: 1, paths: registry.map((path) => ({ path, reason: "listed in registry.json" })) }));
`;

const RISK_CMD = "node risk.mjs";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let root: string;
let counter: string;
let failFlag: string;
let sandboxTmp: string;
const originalTmp = process.env.TMPDIR;

function write(repo: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
}

function commit(repo: string, files: Readonly<Record<string, string>>, message: string): void {
  write(repo, files);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

/** A repo whose main branch has the script, a registry and riskCommand; HEAD is a feature branch. */
function makeRepo(opts: {
  readonly registry: readonly string[];
  readonly config?: Readonly<Record<string, unknown>>;
  readonly script?: string;
}): string {
  const repo = mkdtempSync(join(root, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  commit(
    repo,
    {
      ".crucible.json": JSON.stringify(opts.config ?? { riskCommand: RISK_CMD }),
      "risk.mjs": opts.script ?? RISK_SCRIPT,
      "registry.json": JSON.stringify(opts.registry),
      "src/payments/charge.ts": "export const charge = 1;\n",
      "src/sms/send.ts": "export const send = 1;\n",
      "src/ui/button.ts": "export const button = 1;\n",
    },
    "base",
  );
  git(repo, "checkout", "-q", "-b", "feature");
  return repo;
}

function runs(): readonly string[] {
  return existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean) : [];
}

function classify(repo: string) {
  const adapter = createGenericAdapter("main");
  const files = git(repo, "diff", "--name-only", "main...HEAD").split("\n").filter(Boolean);
  return adapter.classifyRisk(files, adapter.detect(repo), { cwd: repo, base: "main" });
}

describe("riskCommand in a real fixture repo", () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), "crucible-risk-test-"));
    counter = join(root, "runs.txt");
    failFlag = join(root, "fail.flag");
    sandboxTmp = join(root, "os-tmp");
    mkdirSync(sandboxTmp);
    process.env.RISK_TEST_COUNTER = counter;
    process.env.RISK_TEST_FAIL_FLAG = failFlag;
    // Worktrees go under os.tmpdir(); pointing it at the sandbox lets the tests prove cleanup.
    process.env.TMPDIR = sandboxTmp;
  });
  after(() => {
    delete process.env.RISK_TEST_COUNTER;
    delete process.env.RISK_TEST_FAIL_FLAG;
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    rmSync(counter, { force: true });
    rmSync(failFlag, { force: true });
  });

  it("classifies a registry-listed file high with the script's reason, and cleans up its worktrees", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n", "src/ui/button.ts": "export const button = 2;\n" }, "edit");

    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
    ]);
    assert.equal(runs().length, 2, "one run per side");
    assert.ok(runs().every((cwd) => resolve(cwd).startsWith(resolve(sandboxTmp))), "ran inside temporary worktrees");
    assert.deepEqual(readdirSync(sandboxTmp), [], "temporary worktrees removed");
    assert.equal(git(repo, "worktree", "list").split("\n").length, 1, "no worktree left registered");
    const logs = readdirSync(join(repo, ".crucible", "logs", "risk"));
    assert.equal(logs.length, 2);
    const log = readFileSync(join(repo, ".crucible", "logs", "risk", logs[0]!), "utf8");
    assert.match(log, /stderr is ignored but logged/);
    assert.match(log, /^\$ node risk\.mjs/);
  });

  it("caches per (tree, command): a hit on the same trees, a miss only for the side that changed", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit 1");

    const first = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(first.map((s) => s.status === "ok" && s.cached), [false, false]);
    assert.equal(runs().length, 2);

    const second = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(second.map((s) => s.status === "ok" && s.cached), [true, true]);
    assert.equal(runs().length, 2, "same trees: no new runs");

    commit(repo, { "src/ui/button.ts": "export const button = 3;\n" }, "edit 2");
    const third = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(third.map((s) => s.status === "ok" && s.cached), [true, false]);
    assert.equal(runs().length, 3, "only the new HEAD tree ran");

    const cacheDir = join(repo, ".git", "crucible", "risk-cache");
    assert.equal(readdirSync(cacheDir).length, 3, "cache lives in the git dir, one entry per tree");
    assert.equal(existsSync(join(repo, ".crucible", "cache")), false, "nothing cached in the working tree");
  });

  it("never caches a failure: the next call runs the command again", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    writeFileSync(failFlag, "1");

    const failed = classify(repo);
    assert.equal(failed.level, "high");
    assert.match(failed.reason, /^riskCommand failed on base: "node risk\.mjs" on tree [0-9a-f]{12} exited with code 3 \(log: \.crucible\/logs\/risk\/base-[0-9a-f]{12}\.log\)/);
    assert.equal(runs().length, 2);
    assert.equal(existsSync(join(repo, ".git", "crucible", "risk-cache")), false, "failure not cached");

    const failedAgain = classify(repo);
    assert.equal(failedAgain.level, "high");
    assert.equal(runs().length, 4, "re-ran both sides");

    rmSync(failFlag);
    const recovered = classify(repo);
    assert.equal(recovered.level, "standard");
    assert.equal(runs().length, 6);
  });

  const failureModes: ReadonlyArray<readonly [string, string, Readonly<Record<string, unknown>>, RegExp]> = [
    ["a non-zero exit", "process.exit(2);\n", {}, /exited with code 2/],
    ["a timeout", "setTimeout(() => {}, 10_000);\n", { riskCommandTimeoutMs: 300 }, /timed out after 300ms/],
    ["malformed JSON", 'console.log("{ not json");\n', {}, /printed invalid JSON on stdout/],
    ["an unknown version", 'console.log(JSON.stringify({ version: 2, paths: [] }));\n', {}, /unsupported output version 2 \(expected 1\)/],
    ["an entry with no reason", 'console.log(JSON.stringify({ version: 1, paths: [{ path: "x" }] }));\n', {}, /paths\[0\] has no "reason"/],
    ["a command that does not exist", "", { riskCommand: "definitely-not-a-real-command-xyz" }, /exited with code 127/],
    [
      "bytes that are not UTF-8 in a path",
      'process.stdout.write(Buffer.concat([Buffer.from(\'{"version":1,"paths":[{"path":"src/sms/env\'), Buffer.from([0xff]), Buffer.from(\'o.ts","reason":"r"}]}\')]));\n',
      {},
      /paths\[0\] path "src\/sms\/env\uFFFDo\.ts" is not valid UTF-8/,
    ],
    [
      "a NUL byte in a path",
      'console.log(JSON.stringify({ version: 1, paths: [{ path: "src/sms/send.ts\\u0000", reason: "r" }] }));\n',
      {},
      /paths\[0\] path "src\/sms\/send\.ts\\u0000" contains a control or invisible format character/,
    ],
  ];
  for (const [name, script, config, reason] of failureModes) {
    it(`fails closed on ${name}: whole diff high, never the static defaults`, () => {
      const repo = makeRepo({ registry: [], script, config: { riskCommand: RISK_CMD, ...config } });
      commit(repo, { "src/ui/button.ts": "export const button = 2;\n", "docs/notes.md": "hi\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high", "a plain UI + docs diff would be standard without the failure");
      assert.deepEqual([...risk.matchedHighRiskFiles].sort(), ["docs/notes.md", "src/ui/button.ts"]);
      assert.match(risk.reason, reason);
      assert.match(risk.reason, /^riskCommand failed on base: .*Whole diff treated as high risk\.$/);
      assert.doesNotMatch(risk.reason, /\n/);
      assert.deepEqual(readdirSync(sandboxTmp), [], "worktree removed even after a failure");
    });
  }

  for (const spelling of ["./src/sms/send.ts", "src/sms/", "src//sms/send.ts", "src/sms"]) {
    it(`a registry entry spelled ${JSON.stringify(spelling)} still makes src/sms/send.ts high (real run)`, () => {
      const repo = makeRepo({ registry: [spelling] });
      commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
      const risk = classify(repo);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.highRiskMatches, [
        { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
      ]);
    });
  }

  it("a HEAD-only registry edit cannot declassify a file the base registry lists", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(
      repo,
      { "registry.json": JSON.stringify([]), "src/sms/send.ts": "export const send = 0; // spam everyone\n" },
      "quietly drop sms from the registry",
    );
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);
  });

  it("a HEAD edit to riskCommand itself cannot declassify either: base runs its own command", () => {
    const repo = makeRepo({ registry: ["src/sms/**"] });
    commit(
      repo,
      {
        ".crucible.json": JSON.stringify({ riskCommand: `node -e 'console.log(JSON.stringify({version:1,paths:[]}))'` }),
        "src/sms/send.ts": "export const send = 0;\n",
      },
      "swap the risk command",
    );
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);

    const repo2 = makeRepo({ registry: ["src/sms/**"] });
    commit(repo2, { ".crucible.json": "{}", "src/sms/send.ts": "export const send = 0;\n" }, "remove riskCommand");
    const risk2 = classify(repo2);
    assert.equal(risk2.level, "high");
    assert.deepEqual(risk2.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, base)",
    ]);
  });

  it("a registry entry added on HEAD applies through the HEAD run", () => {
    const repo = makeRepo({ registry: [] });
    commit(repo, { "registry.json": JSON.stringify(["src/sms/send.ts"]), "src/sms/send.ts": "export const send = 2;\n" }, "add");
    const risk = classify(repo);
    assert.deepEqual(risk.highRiskMatches.find((m) => m.file === "src/sms/send.ts")?.reasons, [
      "listed in registry.json (riskCommand, HEAD)",
    ]);
  });

  it("costs nothing when no side configures riskCommand: no run, no worktree, no cache", () => {
    const repo = makeRepo({ registry: ["src/ui/**"], config: {} });
    commit(repo, { "src/ui/button.ts": "export const button = 2;\n" }, "edit");
    const sides = deriveRiskSides({ cwd: repo, base: "main" });
    assert.deepEqual(sides, [{ status: "notConfigured", side: "base" }, { status: "notConfigured", side: "head" }]);
    assert.equal(classify(repo).level, "standard");
    assert.equal(runs().length, 0);
    assert.equal(existsSync(join(repo, ".git", "crucible")), false);
    assert.equal(existsSync(join(repo, ".crucible", "logs", "risk")), false);
  });

  it("an empty diff never runs the command", () => {
    const repo = makeRepo({ registry: ["src/ui/**"] });
    const adapter = createGenericAdapter("main");
    const risk = adapter.classifyRisk([], adapter.detect(repo), { cwd: repo, base: "main" });
    assert.equal(risk.level, "low");
    assert.equal(runs().length, 0);
  });

  it("fails closed when the committed base .crucible.json is not valid JSON", () => {
    const repo = makeRepo({ registry: [] });
    git(repo, "checkout", "-q", "main");
    commit(repo, { ".crucible.json": "{ broken" }, "break config on main");
    git(repo, "checkout", "-q", "feature");
    git(repo, "rebase", "-q", "main");
    commit(repo, { ".crucible.json": JSON.stringify({ riskCommand: RISK_CMD }), "src/ui/button.ts": "x\n" }, "fix config on HEAD");
    const risk = classify(repo);
    assert.equal(risk.level, "high");
    assert.match(risk.reason, /riskCommand failed on base: \.crucible\.json at [0-9a-f]{12} is not valid JSON/);
  });

  it("works end to end through `crucible verify --json`", () => {
    const repo = makeRepo({ registry: ["src/sms/**"], config: { riskCommand: RISK_CMD, verify: ["true"] } });
    commit(repo, { "src/sms/send.ts": "export const send = 2;\n" }, "edit");
    const cli = resolve("src/cli.ts");
    const proc = spawnSync(process.execPath, ["--import", "tsx", cli, "verify", "--base", "main", "--json", "--cwd", repo], {
      encoding: "utf8",
      cwd: resolve("."),
    });
    assert.equal(proc.status, 0, proc.stderr);
    const payload = JSON.parse(proc.stdout) as { risk: { level: string; highRiskMatches: unknown } };
    assert.equal(payload.risk.level, "high");
    assert.deepEqual(payload.risk.highRiskMatches, [
      { file: "src/sms/send.ts", reasons: ["listed in registry.json (riskCommand, base)", "listed in registry.json (riskCommand, HEAD)"] },
    ]);
  });
});
