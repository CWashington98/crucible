---
name: harden-for-agents
description: Audit any codebase across 8 layers (architecture, static analysis, testing, formal methods, runtime, feedback loops, agent instructions, historical failures) to make it harder for AI agents to introduce mistakes, producing a prioritized, read-only hardening roadmap. Use when asked to harden a repo for agents, make a codebase AI-native, audit agent failure modes, or plan a brownfield migration to deterministic guardrails.
license: MIT
---

# Harden for Agents

Audit the target repository and design a prioritized plan that pushes agent reliability **down the Trust Pyramid** — from fragile prose rules into deterministic codebase structure, static checks, diff-scoped feedback loops, and runtime invariants.

**Read-only contract:** Capture baseline `git status --short` first. Inspect files, git history, configs, and run read-only checks only; verify zero delta against baseline before finishing. Make zero edits to repository code until the user reviews the findings and approves specific slices.

Consult [`REFERENCE.md`](REFERENCE.md) when mapping findings to ecosystem-specific tools, curated custom-lint candidates, formal verification triggers, deterministic simulation patterns, or brownfield ratchet mechanics.

## Operating Principles

- **Trust Pyramid:** Push every recurring mistake to the lowest layer that can catch it mechanically: `Codebase Shape → Static Analysis → Testing → Formal Methods → Runtime → Feedback Loops → Agent Judgment (last resort)`.
- **Permission slips:** Legacy APIs, dead code, `eslint-disable`/`@ts-ignore` suppressions, and workaround comments are training examples agents copy. Flag them as active hazards, not passive debt.
- **Tight, diff-scoped loops:** Verification consumes the majority of agent tokens; every local hook and PR gate should be **diff-scoped** (skip unchanged workspaces/files; never run unconditional full-repo typechecks or tests on docs/single-package edits) and high-fan-in God files should be split so affected-test graphs stay fast.
- **Remediation-grade errors:** Every recommended custom lint rule or guard must emit an actionable error message naming the exact replacement API, wrapper, or file so agents self-fix in one shot.
- **Brownfield-safe:** Prefer shrink-only **ratchets** (freeze existing debt, block new debt from PR #1) and **strangler slices** over big-bang rewrites. Respect existing repo constraints (e.g., zero-runtime-dependency policies).

## Steps

### 1. Ground in Repository Reality & History (Layer 8 First)
Before proposing any guardrail, inspect the repo's actual stack, layout, CI workflows, and failure history:
- Record baseline `git status --short`.
- Identify all languages (including secondary-language islands like Python Lambdas or shell scripts in TS monorepos), package managers, monorepo boundaries, build/test/lint/hook commands, and existing `AGENTS.md`/`CLAUDE.md`/rules/skills.
- Mine recent git history (`git log --grep="revert" -i`, `git log --grep="fix" -n 50`, churn hotspots, largest files) to surface 5–15 real past bugs, regressions, and high-fan-in files.

*Done when:* You have a concrete inventory of the stack (including secondary languages), CI/hook setup, instruction files, and 5–15 real historical failures/hotspots grounded in commits and file paths.

### 2. Audit Layers 1–8 & Write Structured Recommendations
Evaluate every layer below and present each layer's findings **directly as structured recommendations** (avoid repeating findings twice). Ground every recommendation in exact `file:line` references from this repo — skip generic advice that does not apply here.

For **every** recommendation, include all five fields:
- **Files:** Exact file paths (and line ranges where relevant).
- **Problem:** The concrete agent mistake or failure mode it prevents (citing historical failures where applicable).
- **Tools / Techniques:** Specific tools, rules (with remediation-grade error messages), or patterns suited to this repo's stack (see [`REFERENCE.md`](REFERENCE.md)).
- **Effort:** `S` (<1 day / 1 PR), `M` (2–5 days / small stack), or `L` (1+ week / multi-slice strangler).
- **Verification:** The exact command, metric, or observable red-to-green proof that confirms the improvement works.

Layers to audit:
1. **Codebase Architecture (Layer 1 — make the right thing the easy thing):** Unclear module/process boundaries, weak or leaky types, illegal states representable, duplicate implementations, footgun APIs left open in product code (raw effects, wall-clock calls, direct `process.env`, mixed I/O + business logic), dead code and legacy patterns acting as permission slips, and repo-wide patterns needing AST codemods.
2. **Static Analysis & Guardrail Integrity (Layer 2 — catch before anything runs):**
   - **Audit existing guardrails for silent blind spots first:** Verify every configured tool actually runs on the files it claims to protect (check ignore files like `.eslintignore`, directory-level rule overrides, `tsconfig` excludes or `noImplicitAny: false` overrides, `--max-warnings`, overly broad `knip` entry points, unwired `package.json` scripts, and single-tool hooks that don't run in CI).
   - Check missing strict compiler flags, architectural/import-boundary rules, custom lint rules earned by Layer 8 history, dead-code detection, and unratcheted escape hatches (`any`, suppressions, workaround comments).
3. **Testing (Layer 3 — verify behavior on examples):** Uncovered critical behaviors, mock-heavy unit tests giving false confidence, **mock-contract drift** (duplicated/ad-hoc mocks diverging from real native or external runtime contracts), missing integration/E2E or contract/golden tests, and pure/stateful logic suited for property-based testing, differential testing, fuzzing, or scoped mutation testing.
4. **Formal Verification (Layer 4 — prove behavior on all inputs):** Critical state machines, concurrency, auth/billing, or protocol invariants where exhaustive state-space checks, model checking (`TLA+`), SMT solvers (`Z3`), proof assistants (`Lean`), or explicit design-by-contract earn their cost. Skip CRUD glue.
5. **Runtime Correctness (Layer 5 — verify what actually happens):** Missing runtime assertions/invariants, uninjected non-determinism (clocks, RNG, network) blocking deterministic simulation testing (DST) or record-and-replay, and gaps in production failure detection (tracing, feature flags, canaries, revert triggers).
6. **Feedback Loops (Layer 6 — shorten mistake-to-discovery time):** Unscoped local hooks (e.g., running full or wrong-workspace typechecks on every push), CI runtime & cost bottlenecks, redundant runs (drafts, re-running on `main`), non-hermetic/unreproducible builds, missing sandboxing, slow test loops, and high-fan-in God files blowing up affected-test graphs.
7. **Agent Instructions (Layer 7 — irreducible judgment only):** Audit every rule, skill, prompt, and `AGENTS.md`/`CLAUDE.md` entry (distinguish **repo-governing instructions** from **product-bundled skills** shipped for downstream users). Classify each repo-governing item as:
   - **Graduate:** Move into Layers 1–6 as a deterministic check or structural constraint.
   - **Prune:** Delete stale caches, sediment, or model no-ops.
   - **Keep + Eval:** Retain only genuine judgment calls, and define a concrete paired eval (control vs. treatment) to prove each kept instruction improves outcomes.
8. **Historical Failures (Layer 8 — empirical validation):** Map each historical bug/regression from Step 1 to the **lowest** layer (1–7) that would have prevented it mechanically.

*Done when:* Every layer (1–8) is audited with concrete repository citations, every recommendation has all five fields, and every historical failure is mapped to a preventive layer.

### 3. Produce the Prioritized Implementation Roadmap
Finish with a phased roadmap ranked by **Reliability × Token Efficiency ÷ Engineering Effort**:
- **Phase 1 — Freeze & Tighten:** Close silent guardrail blind spots, freeze existing debt (shrink-only ratchets), and make local hooks + CI **diff-scoped** and lean.
- **Phase 2 — Structural Seams:** Delete permission slips, enforce import/API boundaries, and carve pure cores out of high-fan-in hotspots in 1-outcome-per-PR strangler slices.
- **Phase 3 — Deep Verification:** Add property-based, mutation, DST, or formal checks on critical cores.
- **Phase 4 — Prune & Eval Prose:** Graduate enforceable rules out of `AGENTS.md`/skills and attach evals to the small remainder.

*Done when:* Baseline `git status --short` shows zero delta and the report is delivered to the user awaiting approval before any implementation begins.
