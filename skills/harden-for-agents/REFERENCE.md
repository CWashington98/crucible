# Harden for Agents — Technique & Tool Reference

Disclosed reference for [`SKILL.md`](SKILL.md). Consult when matching audit findings to concrete tools, formal/runtime patterns, or brownfield migration mechanics.

## 1. Ecosystem Tool Matrix (Layers 1–5)

| Layer | TypeScript / JS | Python | Rust | Go |
|---|---|---|---|---|
| **1. Shape & Codemods** | Branded types, discriminated unions, `ts-morph`, `ast-grep`, jscodeshift | `pydantic` / `NewType` / `Literal`, `libcst`, `ast-grep` | Newtypes, typestate pattern, `enums`, `ast-grep` | Internal packages (`internal/`), typed IDs, `go/ast` |
| **2. Static Analysis** | `tsc --strict` + `noUncheckedIndexedAccess`, `oxlint` / ESLint boundaries, `dependency-cruiser`, `knip` (dead code), `ast-grep` | `pyright`/`mypy --strict`, `ruff`, `import-linter`, `vulture` (dead code) | `cargo clippy -D warnings`, workspace crate boundaries, `cargo-udeps` / `cargo-machete` | `golangci-lint`, `go vet`, `depguard`, `deadcode` |
| **3. Testing** | Vitest/Jest integration, `fast-check` (PBT), `Stryker` (mutation), Playwright/contract tests | `pytest` integration, `hypothesis` (PBT), `mutmut` (mutation), `schemathesis` | `proptest` / `quickcheck`, `insta` (snapshots), `cargo-mutants` | `testing/quick`, `rapid` (PBT), `go test -fuzz`, `gremlins` |
| **4. Formal Methods** | Exhaustive BFS state-machine checks in TS tests, `TLA+` (Apalache/TLC) for protocols, `Z3` via bindings | `TLA+`, `z3-solver`, `icontract` / `deal` | `Kani`, `Verus`, `Prusti`, `TLA+` | `TLA+` (TLC), `Z3` |
| **5. Runtime & DST** | `invariant()` + `assertNever()`, injectable `Clock`/`Rng` + seeded simulation runner, OpenTelemetry | `assert` / `beartype`, injectable clock/RNG, deterministic simulator | `debug_assert!` / `assert!`, `turmoil` / `madsim` (DST), `tracing` | Injected `clock`/faults, `testing/synctest`, OpenTelemetry |

## 2. High-Leverage Patterns Worth Checking

### Permission-Slip Removal & Guardrail Integrity (Layer 1 & 2)
- **Guardrail blind-spot audit:** Mature repos often have tools installed that silently skip the highest-risk code. Always check `.eslintignore` / flat-config `ignores`, directory overrides disabling `no-explicit-any`, `tsconfig` `exclude` (e.g., skipping `tests/`) or `noImplicitAny: false` overriding `strict: true`, `--max-warnings 999`, over-broad `knip` `entry` globs, unwired scripts, and single-tool hooks (e.g., `.claude/hooks/`) that bypass CI and other agents.
- **Footgun API bans:** Restrict error-prone primitives in product code (e.g., raw `useEffect` in React product code, direct `Date.now()` / `Math.random()` in domain logic, direct `process.env` outside a typed config module, raw SQL/HTTP/SDK clients bypassing shared wrappers) to designated adapter directories via lint/boundary rules.
- **Remediation-grade error messages:** Every custom lint rule should tell the agent *the exact replacement API, wrapper, or file to import* (e.g., `"Import safeFetch from '@/lib/http' with explicit timeoutMs instead of raw fetch()"`), turning a lint failure into a 1-shot self-fix.
- **Suppression & comment hygiene:** Ban new `eslint-disable`, `@ts-ignore`, `# type: ignore`, `#[allow(...)]`, and `any` casts in changed files; agents frequently use suppressions and explanatory comments to bypass broken abstractions instead of fixing root causes.
- **Process / layer isolation:** Enforce unidirectional dependencies (e.g., `core` never imports `shell`/DB/UI; Electron renderer never imports main; client never imports server).

### High-Signal Custom Lint Candidates (Earn via Layer 8 Only)
Never drop a giant lint checklist onto a repo unprompted. Recommend a custom rule **only** when Layer 8 history or an active hotspot shows that failure class exists:
- **Fail-closed & boundedness:** No empty `catch` / silent error swallowing, explicit timeouts on external HTTP/subprocess calls, no unbounded `Promise.all` concurrency on dynamic lists, no skipped tests without an issue ref, no placeholder stubs in production code.
- **Boundaries & clients:** No direct `process.env` outside config, no direct external client instantiation (DB/SDK/storage/LLM) outside shared wrappers, versioned names for durable workflows.
- **AI / agent application code:** No direct LLM calls outside the model gateway, no hardcoded model IDs outside a central registry, explicit token/iteration budgets on agent loops, structured output schemas at model boundaries.

### Functional Core, Imperative Shell (FC/IS) & Fan-In Splitting (Layer 1 & 6)
- High-fan-in "God files" (files imported by dozens/hundreds of modules) blow up import-graph affected-test selection and force agents to load massive context.
- Extract pure decision logic into small, side-effect-free `core/` modules; leave I/O in thin shells. Pure cores run in milliseconds, enabling cheap property-based tests, mutation testing, and exhaustive state-space checks without mocks.

### Formal Verification Selection Filter (Layer 4)
Recommend formal methods **only** where bugs are expensive and state spaces are subtle:
- Multi-step state machines (payments, auth/session lifecycles, retries, sync engines, job queues) → exhaustive BFS transition/invariant checker or `TLA+`.
- Permission/policy engines, pricing/eligibility rules, scheduling constraints → `Z3` SMT solver or design-by-contract.
- Never recommend `TLA+`/`Lean` for stateless CRUD endpoints or UI layout.

### Deterministic Simulation Testing (DST) (Layer 5)
FoundationDB / Antithesis pattern for stateful or distributed systems:
1. Inject all non-determinism behind interfaces (`Clock`, `Rng`, `Transport`, `Storage`).
2. Drive the real state machine/core with a seeded PRNG over thousands of randomized event/fault sequences (reorders, drops, timeouts, crashes, clock skew).
3. Assert system-wide invariants after every step; on failure, log the single integer `seed` for 100% deterministic replay.

### Feedback-Loop Optimization (Layer 6)
- **Fewer runs:** Skip CI on draft PRs, enable `concurrency: cancel-in-progress: true`, avoid re-running identical suites on `main` that already passed on the PR head.
- **Cheaper runs:** Consolidate tiny matrix jobs (amortize checkout/install), run affected-only tests on PRs (`vitest related`, import-graph runners), push heavy/nightly suites off the PR critical path.
- **Hermeticity:** Pin toolchains/lockfiles and containerize or sandbox agent test runs so local green == CI green.

### Agent Instruction Triage & Evals (Layer 7)
For every rule in `AGENTS.md`, `CLAUDE.md`, or skills:
1. **Can a compiler, linter, boundary check, or test enforce it?** → Graduate it to Layers 1–6 and delete the prose.
2. **Does the model already do it by default, or does it restate `package.json`/config?** → Prune it (no-op / stale cache).
3. **Does it require genuine judgment?** → Keep it and define a **paired ablation eval**: run N representative tasks with and without the instruction (same model, same repo snapshot) and measure defect rate + token spend. Keep only instructions that measurably win.

## 3. Brownfield Rollout Mechanics

1. **Baseline & Freeze:** Record current counts (suppressions, `any`, files > N LOC, mock density, direct clock calls, CI p90 duration) in a committed ratchet file. CI fails if any metric **increases**; shrinking updates the baseline downward.
2. **Strangler Slices:** When migrating legacy hotspots, pair every structural refactor with characterization tests first, carve out one pure slice per PR, and tighten the ratchet in the same PR.
3. **Retro Loop:** Whenever an agent or human catches a recurring bug in review or production, ask: *"Which layer below prose would have caught this automatically?"* — then land that check instead of another line in `AGENTS.md`.
