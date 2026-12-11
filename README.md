# crucible

Deterministic TypeScript engineering harness for AI-native software delivery.

**Core idea:** Deterministic outer loop, probabilistic inner loop. `crucible` enforces explicit state transitions, zero-config local verification, mandatory SHA-pinned proof, cross-model delta reviews, and plain-English handoffs so engineers and non-technical teammates can ship changes with high confidence across any repository.

```mermaid
flowchart LR
  IN[INTAKE] --> PRE[PREFLIGHT<br/>Base Liveness]
  PRE -->|dead base| ESC[ESCALATE_HUMAN]
  PRE -->|live| B[BUILD]
  B --> V[VERIFY<br/>Local Checks]
  V -->|fail < cap| B
  V -->|cap hit| ESC
  V -->|pass| P[PROOF<br/>SHA-Pinned Bundle]
  P -->|missing/stale| B
  P -->|cap hit| ESC
  P -->|pass| R[REVIEW<br/>Cross-Model Delta]
  R -->|findings < cap| B
  R -->|cap hit| ESC
  R -->|approved| INT[INTEGRATE]
  INT --> RET[RETRO<br/>Opt-In Metrics]
```

## Quickstart

Requires **Node >= 22.0.0** (Node >= 22.13 or `--experimental-sqlite` for `report --db` / `triage --db`).

Run it in any repo straight from GitHub (the install builds `dist/` through the `prepare` script; no runtime dependencies):

```bash
npx github:CWashington98/crucible doctor
pnpm dlx github:CWashington98/crucible init --kit --mode brownfield
```

Or work on Crucible itself:

```bash
pnpm install
pnpm build
pnpm test

# Check repository readiness (L0–L2)
node dist/cli.js doctor

# Set explicit telemetry preference (defaults to local-only)
node dist/cli.js init --mode local

# Verify current branch against base + classify diff risk
node dist/cli.js verify --base main

# Validate .crucible/proof/<HEAD>/proof.json and render handoff brief
node dist/cli.js proof --base main
```

## CLI Commands

| Command | Purpose |
|---|---|
| `crucible doctor [--cwd <dir>] [--json]` | Score repo readiness (L0–L2) and list missing AI-native prerequisites. With a `.crucible/ratchets.json` baseline, also reports each debt metric as improved, unchanged or regressed (`ratchetTrend` in `--json`), so brownfield progress is measured over time. Report-only: `crucible ratchet check` is the gate. |
| `crucible init [--mode local\|custom\|public-anonymous\|off] [--custom-target <path>]` | Save `~/.crucible/config.json` with explicit telemetry consent. |
| `crucible verify [--base <ref>] [--cwd <dir>] [--json]` | Check base-branch liveness, classify diff risk, and run local verify commands. |
| `crucible proof [--base <ref>] [--cwd <dir>] [--json]` | Validate `.crucible/proof/<HEAD>/proof.json` and render the handoff brief + verdict. |
| `crucible review [--base <ref>] [--last-sha <sha>] [--ledger <file>] [--builder <p/m>] [--reviewer <p/m>] [--json]` | Build an immutable, noise-stripped review packet (full on round 1, delta-only on round 2+). |
| `crucible view [--svg] [--out <file>]` | Render the 9-stage state machine + retro counts as HTML or SVG. |
| `crucible retro [--json]` | Summarize `~/.crucible/retro.jsonl` and emit 1-line rule candidates. |
| `crucible report [--db <t3-sqlite> --threads <id1,id2>] [--json]` | Group runs into `ready-to-merge`, `needs-decision`, and `blocked`, plus optional read-only T3 SQLite token totals. |
| `crucible triage [--out <file>] [--db <t3-sqlite> --threads <id1,id2>]` | Generate a self-contained dark-mode HTML batch-approval sheet with a **Copy decisions** button. |

## Two Execution Modes

1. **T3 Code Durable Workflow (`dist/workflows/change.js`):** First-class multi-model orchestration that wires `INTAKE → PREFLIGHT → BUILD → VERIFY → PROOF → REVIEW → INTEGRATE → RETRO`, resumes the builder thread on verify-fix retries for prompt-cache reuse, injects root-cause skills on repeated failures, and enforces a conditional security pass on high-risk diffs.
2. **Standalone Library Runner (`runStandaloneSlice`):** Exported from `src/core/runner.ts` so local laptops or restricted environments without T3 Code can drive `PREFLIGHT → BUILD → VERIFY → PROOF` with any CLI builder driver.

## Privacy-First Telemetry

Telemetry is **local-only by default** (`~/.crucible/retro.jsonl`) and controlled by `~/.crucible/config.json`, `CRUCIBLE_TELEMETRY=off`, or `DO_NOT_TRACK=1`:

- `local` (default): writes full run records only to local `~/.crucible/retro.jsonl`.
- `custom`: writes the full run record to local `~/.crucible/retro.jsonl` and also appends a strictly sanitized numeric/enum copy (zero code, diffs, prompts, or repo names) to a local file path you choose.
- `public-anonymous`: remote upload is not yet active — currently stays local-only (behaves like `local` and uploads nothing).
- `off`: writes nothing.

Each run row records `durationMs` (wall time from the run's first durable step to the end) and where its token counts came from. `tokenSource: "t3-sqlite"` rows carry `tokensInput`, `tokensCached` and `tokensOutput` read from T3's SQLite DB. `"none"` (no agent threads, or no usage rows for them) and `"error"` (the DB query failed) rows carry no counts, only a short local `tokenError`. Rows written before this field existed read back as unknown. `crucible retro` prints unknown tokens as unknown, never as 0. The `custom` sanitized copy (`schemaVersion: 2`) carries `tokenSource` as an enum and token counts only for `t3-sqlite` rows; it never carries `tokenError`.

## Bundled Principles

Crucible ships six short, leaf principles in `principles/` (`fcis`, `explicit-state-machines`, `bounded-fail-closed`, `deterministic-effects`, `schema-derivation`, `root-cause-on-retry`). They are marked `disable-model-invocation: true`, so they never appear in the skill catalog; the workflow injects each one only at its stage and only when enabled. A skill with the same name in `.claude/skills` (or `~/.crucible/skills`) overrides the bundled one.

Turn them on in `.crucible.json`. Without it, only `boundedFailClosed` and `rootCauseOnRetry` are on, and `rootCauseOnRetry` fires only after two failed verify attempts:

```json
{
  "principles": { "fcis": true, "explicitStateMachines": true, "deterministicEffects": true, "schemaDerivation": true },
  "architecture": { "corePaths": ["src/core/**"], "statefulPaths": ["**/machines/**", "**/workflows/**"] }
}
```

Agents may report `principleDecisions` (short strings) in their result. `retro.jsonl` records `activePrinciples`, `principleDecisionCount` and those strings locally; the public telemetry event never includes them.

## Surface-Matched Proof

"Unit tests pass" is not proof for a screen, an endpoint or a state machine. Tell Crucible which paths belong to which surface and it refuses approval until the proof matches the surfaces the diff touched:

```json
{
  "surfaces": {
    "statefulPaths": ["**/machines/**"],
    "corePaths": ["src/core/**"],
    "apiPaths": ["**/api/**"],
    "uiPaths": ["apps/web/**"],
    "mobilePaths": ["ios/**", "android/**"]
  },
  "mutation": { "enabled": true, "cmd": "npx stryker run --mutate {files}", "minScore": 90, "maxFiles": 5 }
}
```

| Diff touches | Proof must include |
| --- | --- |
| `uiPaths` or `mobilePaths` | a `media` screenshot or recording, or a `live_trace` on `browser` or `mobile` |
| `statefulPaths` | a `model_check` (`statesVisited`, `invariantsChecked`, `passed: true`) |
| `apiPaths` | a `live_trace` on `http` against a real server |
| `corePaths` or `statefulPaths`, with `mutation.enabled` and 1 to `maxFiles` changed files | a `mutation` artifact with `scorePct >= minScore` (defaults: 80, 5 files) |

`measurement` (`metric`, `before`, `after`, `unit`) records a real before/after number. Without `surfaces` or `mutation` in `.crucible.json`, proof rules are unchanged.

## `.crucible.json` Risk Paths & Verify Timeout

- **`highRiskPaths` / `extendHighRiskPaths` (merge by default):** Any patterns in `highRiskPaths` or `extendHighRiskPaths` are merged with Crucible's 21 built-in high-risk defaults (auth, payments, billing, migrations, security, workflows, lockfiles, etc.) so adding repo-specific paths never silently drops security-critical defaults.
  - *Migration note:* Existing `.crucible.json` files that previously set `highRiskPaths` now inherit the built-in defaults automatically. If you intentionally want to replace the built-in defaults instead of merging, set `"replaceHighRiskPaths": true` alongside a non-empty `highRiskPaths` list (an empty list with `replaceHighRiskPaths: true` fails closed).
- **`verifyTimeoutMs` / `timeouts.verifyMs`:** Overrides the default `300000` ms (5 min) per-command timeout for `crucible verify` and workflow verify stages (valid range: `1` to `3600000` ms; values above 1 hour are clamped with a warning).
- **`riskCommand` / `riskCommandTimeoutMs` (derived high-risk paths):** a repo command that prints `{ "version": 1, "paths": [{ "path": "<repo-relative file or glob>", "reason": "<short reason>" }] }` on stdout, built from the repo's own registries. Crucible runs it on both the base tree and the HEAD tree in clean temporary worktrees, and adds both results to the defaults and static lists. A path is high if either side lists it, so a PR cannot edit a registry and declassify itself. If the command exits non-zero, times out, or prints anything that breaks the contract, the whole diff is high risk, with a one-line reason. Successful results are cached per (tree, command) in the git directory. Nothing runs unless `riskCommand` is set. Every high-risk file now carries its reasons (`risk.highRiskMatches`). See [docs/risk-command.md](docs/risk-command.md) for the contract, the fail-closed table, the cache and what it does not cover.
- **`crucible init --kit`** writes both knobs into the new `.crucible.json`: `"extendHighRiskPaths": []` (add repo paths here; the built-in defaults stay on) and `"verifyTimeoutMs": 300000`. It never writes `replaceHighRiskPaths`.

## Deep Dive

Read [docs/architecture.md](docs/architecture.md) for the FC/IS module map, formal state-machine invariants, cross-model delta review loop, and `gh stack` workflow.

## License

MIT
