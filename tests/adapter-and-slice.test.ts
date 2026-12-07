import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectGenericRepo, detectPrTemplate, type FsProbe } from "../src/adapters/generic.js";
import { classifyRisk, validateSliceBrief } from "../src/core/slice.js";

function fakeFs(files: Record<string, string>): FsProbe {
  return {
    exists: (p) => Object.prototype.hasOwnProperty.call(files, p),
    readText: (p) => files[p] ?? null,
  };
}

describe("zero-config generic repo detection", () => {
  it("auto-detects pnpm node repos with no .crucible.json", () => {
    const detected = detectGenericRepo(
      fakeFs({
        "pnpm-lock.yaml": "",
        "package.json": JSON.stringify({
          scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" },
        }),
      }),
    );

    assert.equal(detected.stack, "node");
    assert.equal(detected.configSource, "auto-detected");
    assert.deepEqual(detected.verifyCmds, ["pnpm typecheck", "pnpm lint", "pnpm test"]);
  });

  it("auto-detects python, rust, go, and makefile repos", () => {
    assert.deepEqual(detectGenericRepo(fakeFs({ "pyproject.toml": "" })).verifyCmds, ["pytest"]);
    assert.deepEqual(detectGenericRepo(fakeFs({ "Cargo.toml": "" })).verifyCmds, ["cargo test"]);
    assert.deepEqual(detectGenericRepo(fakeFs({ "go.mod": "" })).verifyCmds, ["go test ./..."]);
    assert.deepEqual(
      detectGenericRepo(fakeFs({ Makefile: "test:\n\techo ok\n" })).verifyCmds,
      ["make test"],
    );
  });

  it("applies .crucible.json overrides when present", () => {
    const detected = detectGenericRepo(
      fakeFs({
        "package.json": JSON.stringify({ scripts: { test: "vitest" } }),
        ".crucible.json": JSON.stringify({
          trunk: "dev",
          verify: ["pnpm test:fast"],
          maxReviewRounds: 3,
        }),
      }),
    );
    assert.equal(detected.configSource, "crucible.json");
    assert.equal(detected.trunk, "dev");
    assert.deepEqual(detected.verifyCmds, ["pnpm test:fast"]);
    assert.equal(detected.maxReviewRounds, 3);
  });
});

describe("PR template detection", () => {
  it("detects .github/pull_request_template.md when present and omits it otherwise", () => {
    const withTemplate = detectGenericRepo(fakeFs({ ".github/pull_request_template.md": "## Summary\n" }));
    assert.equal(withTemplate.prTemplate, ".github/pull_request_template.md");
    assert.equal(detectPrTemplate(fakeFs({})), undefined);
    assert.equal("prTemplate" in detectGenericRepo(fakeFs({})), false);
  });

  it("detectPrTemplate(cwd) accepts a real directory path", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-prt-"));
    try {
      assert.equal(detectPrTemplate(dir), undefined);
      mkdirSync(join(dir, ".github"));
      writeFileSync(join(dir, ".github", "pull_request_template.md"), "## Summary\n");
      assert.equal(detectPrTemplate(dir), ".github/pull_request_template.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets .crucible.json prTemplate override auto-detection", () => {
    const detected = detectGenericRepo(
      fakeFs({
        ".github/pull_request_template.md": "x",
        ".crucible.json": JSON.stringify({ prTemplate: "docs/pr.md" }),
      }),
    );
    assert.equal(detected.prTemplate, "docs/pr.md");
  });
});

describe("SliceBrief validation & diff risk classification", () => {
  it("validates a well-formed SliceBrief and rejects malformed input", () => {
    const good = validateSliceBrief({
      slug: "add-dark-mode-toggle",
      outcome: "Users can toggle dark mode in settings and it persists on reload",
      skills: ["fcis-state-machine"],
    });
    assert.equal(good.ok, true);

    const bad = validateSliceBrief({ slug: "x", outcome: "hi" });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.errors.length >= 2);
  });

  it("classifies docs/tests as low, app code as standard, and auth/migrations as high", () => {
    assert.equal(classifyRisk(["README.md", "tests/foo.test.ts"]).level, "low");
    assert.equal(classifyRisk(["src/components/Button.tsx"]).level, "standard");

    const high = classifyRisk(["src/components/Button.tsx", "src/auth/session.ts"]);
    assert.equal(high.level, "high");
    assert.deepEqual(high.matchedHighRiskFiles, ["src/auth/session.ts"]);
  });
});
