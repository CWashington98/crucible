# Crucible Architecture

`crucible` separates pure domain logic (`graph.ts`, `slice.ts`, `review.ts`, `triage.ts`, `view.ts`) from focused file/git/SQLite helpers (`git.ts`, `verify.ts`, `proof.ts`, `retro.ts`, `report.ts`) and outer orchestration shells (`src/cli.ts`, `src/workflows/change.ts`, `src/core/runner.ts`).

## 1. Module Map

```mermaid
flowchart TB
  subgraph Shell["Imperative Shell (I/O & Orchestration)"]
    CLI["src/cli.ts<br/>9 CLI commands"]
    WF["src/workflows/change.ts<br/>T3 Durable Workflow"]
    RUN["src/core/runner.ts<br/>Standalone Library Runner"]
  end

  subgraph Core["Functional Core (Pure Logic & Contracts)"]
    G["graph.ts<br/>9-Stage State Machine + BFS Invariants"]
    S["slice.ts<br/>SliceBrief + Risk Classifier + ratchetRisk"]
    P["proof.ts<br/>SHA-Pinned Proof Guard + Handoff"]
    RV["review.ts<br/>Delta Review Loop + Findings Ledger"]
    SK["skills.ts<br/>2-Tier Skill Injection"]
    RT["retro.ts<br/>Consent-Gated Telemetry + Rule Candidates"]
    RP["report.ts<br/>Operator Buckets + Read-Only T3 SQLite"]
    TR["triage.ts<br/>Batch-Approval HTML Sheet"]
    VW["view.ts<br/>SVG / HTML State Renderer"]
    DR["doctor.ts<br/>L0–L2 Readiness Scorecard"]
  end

  subgraph Adapters["Repo Detection & Git"]
    AD["adapters/generic.ts<br/>Zero-Config Stack Detection"]
    GT["core/git.ts<br/>Base Liveness + Scoped Diffs"]
    VF["core/verify.ts<br/>Local Verify Runner"]
  end

  CLI --> Core
  WF --> Core
  RUN --> Core
  Shell --> Adapters
```

## 2. State Machine & Formal Invariants (`src/core/graph.ts`)

Every run moves through explicit stages defined in `TRANSITION_TABLE`. `RunState` is a union keyed by `stage`, so each phase carries only the fields that are true in it: `headSha` (a branded non-empty `Sha`) exists from `VERIFY` onward, `INTEGRATE`/`RETRO` require it, and a high-risk approved run must carry a `securityCheckedSha`. Table edges have executable `when` guards that `transition()` shares, so the table and the code cannot drift. `tests/graph.test.ts` runs a BFS model check over every reachable (state, event) pair:

1. **No unverified integration:** `INTEGRATE` and `RETRO` are only reachable through `REVIEW_APPROVED` on `headSha`, and `REVIEW` is only reachable through verify and proof on that same `headSha` (the types make this unrepresentable otherwise).
2. **Evidence invalidation on every new commit:** `BUILD_COMPLETED` moves to `VERIFY` with a new `headSha`; `REVIEW` always starts with `securityCheckedSha: null`, so stale proof, review and security evidence can never pass.
3. **Bounded loops:** Exceeding `maxVerifyFailures` or `maxReviewRounds` always transitions to terminal `ESCALATE_HUMAN`.
4. **Root-cause escalation:** Failing verification or proof a second time emits `INJECT_ROOT_CAUSE_SKILLS` alongside `RESUME_BUILDER`.
5. **High-risk security gate:** Passing proof when `highRiskTouched` is true emits `RUN_SECURITY_CHECK`; `REVIEW_APPROVED` is rejected until `SECURITY_CHECK_PASSED` has recorded `securityCheckedSha === headSha`.
6. **Monotonic risk:** `highRiskTouched` never goes from true to false.
7. **Deadlock freedom and terminal absorption:** every non-terminal state accepts an event and can reach a terminal; `ESCALATE_HUMAN` accepts nothing and `RETRO` only idempotent `RETRO_RECORDED`.

## 3. Cross-Model Delta Review Loop (`src/core/review.ts`)

```mermaid
sequenceDiagram
  participant B as Builder
  participant C as Crucible Core
  participant R as Reviewer (Fresh Thread)
  participant S as Security Pass (High-Risk Only)

  B->>C: Commit HEAD + .crucible/proof/&lt;HEAD&gt;/proof.json
  C->>C: Verify local checks + validate SHA-pinned proof
  C->>R: Round 1 Packet (base..HEAD diff + proof, zero builder traces)
  opt High-Risk Files Touched
    C->>S: Security Check on HEAD
  end
  R-->>C: Structured JSON Verdict (4 finding classes, 0 style nits)
  alt Request Changes (rounds < cap)
    C->>B: Apply fixes (ratchetRisk never downgrades)
    B->>C: New HEAD + fresh verify + fresh proof
    C->>R: Round 2 Delta Packet (lastReviewedSha..HEAD + open ledger)
    opt High-Risk
      C->>S: Re-run Security Check on new HEAD
    end
  else Approve
    C->>C: Pin ReviewRecord to exact final HEAD SHA
  end
```

- **Cross-model preferred, single-provider safe:** `selectReviewer()` picks a different provider when available (`crossModel: true`) and falls back to fresh-thread adversarial same-model review (`crossModel: false`) in single-provider environments.
- **Monotonic risk ratchet:** `ratchetRisk(prev, next)` guarantees a fix round can raise risk (e.g., `standard → high`) but can never downgrade a high-risk change to skip the security pass.

## 4. Mandatory SHA-Pinned Proof Contract (`src/core/proof.ts`)

Every slice writes `.crucible/proof/<HEAD_SHA>/proof.json`:

```json
{
  "sha": "<exact 40-char git HEAD SHA>",
  "summary": ["Plain-English bullet of what changed"],
  "artifacts": [
    { "kind": "command_trace", "cmd": "pnpm test", "exitCode": 0, "output": "38 passed" }
  ],
  "notCovered": ["Explicit list of what was not tested"]
}
```

`loadAndValidateProof()` refuses missing files, mismatched SHAs, prose-only bundles without real artifacts, and empty `notCovered` arrays.

## 5. Native Stacked PRs (`gh stack`)

`crucible` supports stacked PRs cleanly via `SliceBrief.base` and `checkBaseLiveness()` (which refuses already-merged or missing parent branches). Pairing `crucible` with GitHub's native `gh stack` CLI (`github/gh-stack`) and `--delete-branch-on-merge` enables automatic child PR retargeting as each bottom layer lands:

```bash
gh stack init feat/layer-1
# commit work
gh stack add feat/layer-2
# commit work
gh stack submit --open
```
