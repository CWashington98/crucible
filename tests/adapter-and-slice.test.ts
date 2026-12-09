import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ARCHITECTURE,
  DEFAULT_PRINCIPLES,
  resolveArchitecture,
  resolveMutation,
  resolvePrinciples,
  resolveSurfaces,
} from "../src/core/adapter.js";
import { createFsProbe, detectGenericRepo, detectPrTemplate, type FsProbe } from "../src/adapters/generic.js";
import { classifyRisk, DEFAULT_HIGH_RISK_PATTERNS, matchGlob, validateSliceBrief } from "../src/core/slice.js";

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

  it("merges highRiskPaths and extendHighRiskPaths over defaults unless replaceHighRiskPaths is true", () => {
    const merged = detectGenericRepo(
      fakeFs({
        ".crucible.json": JSON.stringify({
          highRiskPaths: ["packages/convex/compliance/**"],
          extendHighRiskPaths: ["packages/convex/a2p/**"],
        }),
      }),
    );
    assert.ok(merged.highRiskPaths.includes("packages/convex/compliance/**"));
    assert.ok(merged.highRiskPaths.includes("packages/convex/a2p/**"));
    assert.ok(merged.highRiskPaths.some((p) => p.includes("auth")));
    assert.ok(merged.highRiskPaths.some((p) => p.includes("payment")));

    const replaced = detectGenericRepo(
      fakeFs({
        ".crucible.json": JSON.stringify({
          highRiskPaths: ["only/this/**"],
          replaceHighRiskPaths: true,
        }),
      }),
    );
    assert.deepEqual(replaced.highRiskPaths, ["only/this/**"]);

    // Non-boolean truthy values for replaceHighRiskPaths must NOT drop defaults.
    for (const badFlag of ["true", 1]) {
      const stillMerged = detectGenericRepo(
        fakeFs({
          ".crucible.json": JSON.stringify({
            highRiskPaths: ["only/this/**"],
            replaceHighRiskPaths: badFlag,
          }),
        }),
      );
      assert.ok(stillMerged.highRiskPaths.includes("only/this/**"));
      assert.ok(stillMerged.highRiskPaths.some((p) => p.includes("auth")));
    }

    // replaceHighRiskPaths: true with empty or missing list must fail closed.
    assert.throws(
      () =>
        detectGenericRepo(
          fakeFs({
            ".crucible.json": JSON.stringify({ replaceHighRiskPaths: true }),
          }),
        ),
      /replaceHighRiskPaths: true requires a non-empty highRiskPaths list/,
    );
    assert.throws(
      () =>
        detectGenericRepo(
          fakeFs({
            ".crucible.json": JSON.stringify({
              highRiskPaths: ["   "],
              replaceHighRiskPaths: true,
            }),
          }),
        ),
      /replaceHighRiskPaths: true requires a non-empty highRiskPaths list/,
    );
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

describe("multi-ecosystem lockfile risk patterns", () => {
  const lockfiles = [
    "Cargo.lock",
    "crates/foo/Cargo.lock",
    "go.sum",
    "services/api/go.sum",
    "uv.lock",
    "poetry.lock",
    "ios/Podfile.lock",
    "Gemfile.lock",
    "bun.lock",
    "apps/web/bun.lock",
    "bun.lockb",
  ];

  for (const file of lockfiles) {
    it(`flags ${file} as high risk`, () => {
      const risk = classifyRisk([file], DEFAULT_HIGH_RISK_PATTERNS);
      assert.equal(risk.level, "high");
      assert.deepEqual(risk.matchedHighRiskFiles, [file]);
    });
  }

  it("does not flag look-alike files", () => {
    for (const file of ["src/Cargo.lock.md", "docs/go.sum.txt", "src/gemfile_lock_parser.rb", "poetry.lock.bak"]) {
      assert.equal(
        DEFAULT_HIGH_RISK_PATTERNS.some((p) => matchGlob(file, p)),
        false,
        file,
      );
    }
  });
});

describe("Swift / Xcode stack detection", () => {
  it("detects Package.swift as swift with `swift test`", () => {
    const detected = detectGenericRepo(fakeFs({ "Package.swift": "// swift-tools-version:5.9" }));
    assert.equal(detected.stack, "swift");
    assert.deepEqual(detected.verifyCmds, ["swift test"]);
  });

  it("detects an .xcodeproj or .xcworkspace at the root as swift without guessing a verify command", () => {
    for (const entry of ["App.xcodeproj", "App.xcworkspace"]) {
      const detected = detectGenericRepo({ ...fakeFs({}), listDir: () => [entry, "README.md"] });
      assert.equal(detected.stack, "swift", entry);
      assert.deepEqual(detected.verifyCmds, [], entry);
    }
  });

  it("lets .crucible.json supply the xcodebuild verify command", () => {
    const detected = detectGenericRepo({
      ...fakeFs({ ".crucible.json": JSON.stringify({ verify: ["xcodebuild test -scheme App"] }) }),
      listDir: () => ["App.xcodeproj"],
    });
    assert.equal(detected.stack, "swift");
    assert.deepEqual(detected.verifyCmds, ["xcodebuild test -scheme App"]);
  });

  it("keeps working for probes without listDir and does not treat other entries as Xcode projects", () => {
    assert.equal(detectGenericRepo(fakeFs({})).stack, "unknown");
    const lookalike = detectGenericRepo({ ...fakeFs({}), listDir: () => ["notes.xcodeproj.md", "xcodeproj"] });
    assert.equal(lookalike.stack, "unknown");
  });

  it("prefers node over a nested ios project and reads the real file system via createFsProbe", () => {
    const dir = mkdtempSync(join(tmpdir(), "crucible-swift-"));
    try {
      mkdirSync(join(dir, "ios", "App.xcodeproj"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
      assert.equal(detectGenericRepo(createFsProbe(dir)).stack, "node");

      const swiftDir = mkdtempSync(join(tmpdir(), "crucible-swift-"));
      try {
        mkdirSync(join(swiftDir, "App.xcworkspace"));
        const probe = createFsProbe(swiftDir);
        assert.deepEqual(probe.listDir?.("."), ["App.xcworkspace"]);
        assert.deepEqual(probe.listDir?.("missing"), []);
        assert.equal(detectGenericRepo(probe).stack, "swift");
      } finally {
        rmSync(swiftDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe(".crucible.json principles and architecture policy", () => {
  it("defaults to lightweight principles and empty architecture when .crucible.json is absent", () => {
    const detected = detectGenericRepo(fakeFs({ "package.json": "{}" }));
    assert.deepEqual(detected.principles, DEFAULT_PRINCIPLES);
    assert.deepEqual(detected.architecture, DEFAULT_ARCHITECTURE);
    assert.deepEqual(
      { ...DEFAULT_PRINCIPLES },
      {
        fcis: false,
        explicitStateMachines: false,
        boundedFailClosed: true,
        deterministicEffects: false,
        schemaDerivation: false,
        rootCauseOnRetry: true,
      },
    );
  });

  it("reads opt-in toggles and architecture globs from .crucible.json over the defaults", () => {
    const detected = detectGenericRepo(
      fakeFs({
        ".crucible.json": JSON.stringify({
          principles: { fcis: true, explicitStateMachines: true, rootCauseOnRetry: false },
          architecture: { corePaths: ["src/core/**"], statefulPaths: ["**/machines/**"] },
        }),
      }),
    );
    assert.equal(detected.configSource, "crucible.json");
    assert.deepEqual(detected.principles, {
      ...DEFAULT_PRINCIPLES,
      fcis: true,
      explicitStateMachines: true,
      rootCauseOnRetry: false,
    });
    assert.deepEqual(detected.architecture, { corePaths: ["src/core/**"], statefulPaths: ["**/machines/**"] });
  });

  it("ignores malformed values instead of trusting them", () => {
    assert.deepEqual(resolvePrinciples({ fcis: "yes", boundedFailClosed: 0, schemaDerivation: true }), {
      ...DEFAULT_PRINCIPLES,
      schemaDerivation: true,
    });
    assert.deepEqual(resolvePrinciples("nope"), DEFAULT_PRINCIPLES);
    assert.deepEqual(resolvePrinciples(["fcis"]), DEFAULT_PRINCIPLES);
    assert.deepEqual(resolveArchitecture({ corePaths: ["a/**", 3, "", "  b/** "], statefulPaths: "x" }), {
      corePaths: ["a/**", "b/**"],
      statefulPaths: [],
    });
    assert.deepEqual(resolveArchitecture(null), DEFAULT_ARCHITECTURE);
  });

  it("does not let a malformed principles section break detection of verify commands", () => {
    const detected = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ verify: ["make check"], principles: 5, architecture: [] }) }),
    );
    assert.deepEqual(detected.verifyCmds, ["make check"]);
    assert.deepEqual(detected.principles, DEFAULT_PRINCIPLES);
  });
});

describe(".crucible.json surfaces and mutation policy", () => {
  it("leaves surfaces and mutation unset when .crucible.json does not configure them", () => {
    for (const files of [{}, { ".crucible.json": JSON.stringify({ verify: ["make check"] }) }]) {
      const detected = detectGenericRepo(fakeFs(files));
      assert.equal(detected.surfaces, undefined);
      assert.equal(detected.mutation, undefined);
      assert.equal("surfaces" in detected, false);
      assert.equal("mutation" in detected, false);
    }
  });

  it("reads surface globs and mutation policy from .crucible.json", () => {
    const detected = detectGenericRepo(
      fakeFs({
        ".crucible.json": JSON.stringify({
          surfaces: {
            statefulPaths: ["**/machines/**"],
            corePaths: ["src/core/**", " lib/** "],
            apiPaths: ["**/api/**"],
            uiPaths: ["apps/web/**"],
            mobilePaths: ["ios/**", "android/**"],
          },
          mutation: { enabled: true, cmd: "npx stryker run --mutate {files}", minScore: 90, maxFiles: 3 },
        }),
      }),
    );
    assert.deepEqual(detected.surfaces, {
      statefulPaths: ["**/machines/**"],
      corePaths: ["src/core/**", "lib/**"],
      apiPaths: ["**/api/**"],
      uiPaths: ["apps/web/**"],
      mobilePaths: ["ios/**", "android/**"],
    });
    assert.deepEqual(detected.mutation, {
      enabled: true,
      cmd: "npx stryker run --mutate {files}",
      minScore: 90,
      maxFiles: 3,
    });
  });

  it("fills in the missing surface keys with empty lists and the mutation defaults", () => {
    assert.deepEqual(resolveSurfaces({ uiPaths: ["web/**"] }), {
      statefulPaths: [],
      corePaths: [],
      apiPaths: [],
      uiPaths: ["web/**"],
      mobilePaths: [],
    });
    assert.deepEqual(resolveMutation({}), { enabled: false, minScore: 80, maxFiles: 5 });
    assert.deepEqual(resolveMutation({ enabled: true }), { enabled: true, minScore: 80, maxFiles: 5 });
  });

  it("ignores malformed values instead of trusting them", () => {
    assert.equal(resolveSurfaces("nope"), undefined);
    assert.equal(resolveSurfaces(["web/**"]), undefined);
    assert.equal(resolveSurfaces({ uiPaths: "web/**", apiPaths: [1, "", "  "] }), undefined);
    assert.equal(resolveMutation(true), undefined);
    assert.equal(resolveMutation(null), undefined);
    assert.equal(resolveMutation([1]), undefined);
    assert.deepEqual(
      resolveMutation({ enabled: "yes", cmd: "  ", minScore: 150, maxFiles: 0 }),
      { enabled: false, minScore: 80, maxFiles: 5 },
    );
    assert.deepEqual(resolveMutation({ enabled: 1, minScore: Number.NaN, maxFiles: 2.5 }), {
      enabled: false,
      minScore: 80,
      maxFiles: 5,
    });
    assert.equal(resolveMutation({ minScore: 0 })?.minScore, 0);
    assert.equal(resolveMutation({ minScore: 100 })?.minScore, 100);
  });

  it("does not let a malformed surfaces section break detection of verify commands", () => {
    const detected = detectGenericRepo(
      fakeFs({ ".crucible.json": JSON.stringify({ verify: ["make check"], surfaces: 7, mutation: "on" }) }),
    );
    assert.deepEqual(detected.verifyCmds, ["make check"]);
    assert.equal(detected.surfaces, undefined);
    assert.equal(detected.mutation, undefined);
  });
});

describe(".crucible.json unknown top-level keys", () => {
  function detectWarnings(config: Record<string, unknown>): {
    readonly detected: ReturnType<typeof detectGenericRepo>;
    readonly warnings: readonly string[];
  } {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => warnings.push(a.map(String).join(" "));
    try {
      const detected = detectGenericRepo(fakeFs({ ".crucible.json": JSON.stringify(config) }));
      return { detected, warnings };
    } finally {
      console.warn = origWarn;
    }
  }

  it("warns once per misspelled key and suggests the key it was probably meant to be", () => {
    const { detected, warnings } = detectWarnings({
      verifyTimeout: 600_000,
      extendHighRiskPath: ["infra/**"],
      Trunk: "develop",
    });
    assert.equal(warnings.length, 3);
    assert.match(warnings[0]!, /unknown \.crucible\.json key "verifyTimeout".*did you mean "verifyTimeoutMs"\?/);
    assert.match(warnings[1]!, /unknown \.crucible\.json key "extendHighRiskPath".*did you mean "extendHighRiskPaths"\?/);
    assert.match(warnings[2]!, /unknown \.crucible\.json key "Trunk".*did you mean "trunk"\?/);
    // The misspelled keys are still ignored, not guessed at.
    assert.equal(detected.verifyTimeoutMs, undefined);
    assert.equal(detected.highRiskPaths.includes("infra/**"), false);
    assert.equal(detected.trunk, "main");
  });

  it("lists the known keys when nothing is close", () => {
    const { warnings } = detectWarnings({ reviewers: ["someone"] });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unknown \.crucible\.json key "reviewers"/);
    assert.match(warnings[0]!, /Known keys: .*verifyTimeoutMs/);
    assert.doesNotMatch(warnings[0]!, /did you mean/);
  });

  it("stays silent for a config that uses every known key", () => {
    const { warnings } = detectWarnings({
      trunk: "main",
      verify: ["pnpm test"],
      highRiskPaths: ["infra/**"],
      extendHighRiskPaths: ["ops/**"],
      replaceHighRiskPaths: false,
      maxReviewRounds: 3,
      prTemplate: ".github/pull_request_template.md",
      principles: { fcis: true },
      architecture: { corePaths: ["src/core/**"] },
      surfaces: { apiPaths: ["src/api/**"] },
      mutation: { enabled: false },
      timeouts: { build: "30m" },
      verifyTimeoutMs: 300_000,
      stranglerFig: false,
    });
    assert.deepEqual(warnings, []);
  });
});
