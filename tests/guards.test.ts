import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkGuards, MAX_DOUBLE_CASTS } from "../scripts/check-guards.mjs";

function withTempSrc(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "crucible-guards-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/check-guards.mjs static boundary & escape-hatch ratchet", () => {
  it("passes on clean pure core modules", () => {
    withTempSrc({ "src/core/pure.ts": "export const add = (a: number, b: number) => a + b;\n" }, (dir) => {
      const res = checkGuards(dir);
      assert.equal(res.ok, true);
      assert.deepEqual(res.violations, []);
    });
  });

  it("blocks new src/core/ files from importing node:fs or ../adapters/", () => {
    withTempSrc(
      {
        "src/core/leaky.ts": 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
      },
      (dir) => {
        const res = checkGuards(dir);
        assert.equal(res.ok, false);
        assert.match(res.violations[0] ?? "", /forbidden import "node:fs"/);
        assert.match(res.violations[0] ?? "", /Move I\/O or adapter calls into/);
      },
    );
  });

  it("blocks @ts-ignore, eslint-disable, and explicit any in src/", () => {
    withTempSrc(
      {
        "src/bad.ts": "// @ts-ignore\nexport const x: any = 1;\n",
      },
      (dir) => {
        const res = checkGuards(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("@ts-ignore")));
        assert.ok(res.violations.some((v) => v.includes("explicit any")));
      },
    );
  });

  it("blocks adding as unknown as casts above the shrink-only ceiling", () => {
    const casts = Array.from({ length: MAX_DOUBLE_CASTS + 1 }, (_, i) => `const v${i} = (${i} as unknown as string);`).join("\n");
    withTempSrc({ "src/casts.ts": casts }, (dir) => {
      const res = checkGuards(dir);
      assert.equal(res.ok, false);
      assert.match(res.violations[0] ?? "", /shrink-only ceiling/);
    });
  });
});

describe("package contract for drop-in installs (npx / pnpm dlx / npm link from git)", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
    bin?: Record<string, string>;
    files?: string[];
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
  };

  it("builds dist/ on git install, because dist/ is gitignored and a git clone has no CLI otherwise", () => {
    // npm and pnpm run `prepare` when installing a git dependency; npm ignores `prepack` there.
    assert.equal(pkg.scripts?.prepare, pkg.scripts?.build);
    assert.match(readFileSync(join(process.cwd(), ".gitignore"), "utf8"), /^dist\/$/m);
  });

  it("ships the bin target with a node shebang and needs no runtime dependencies", () => {
    const binTarget = pkg.bin?.crucible;
    assert.equal(binTarget, "./dist/cli.js");
    assert.ok(pkg.files?.includes("dist"), "bin target must be inside a published `files` entry");
    assert.equal(readFileSync(join(process.cwd(), "src", "cli.ts"), "utf8").split("\n")[0], "#!/usr/bin/env node");
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  });
});
