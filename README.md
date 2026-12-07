# crucible

Deterministic TypeScript engineering harness for AI-native software delivery.

**Core idea:** Deterministic outer loop, probabilistic inner loop. `crucible` enforces explicit state transitions, zero-config local verification, mandatory SHA-pinned proof, and plain-English handoffs so both engineers and non-technical teammates can ship changes with high confidence across any repository.

## Architecture

- **Pure FC/IS core (`src/core/`)** — explicit state machine (`graph.ts`), `SliceBrief` contract, zero-config repo auto-detection (`src/adapters/generic.ts`), local verification, and mandatory SHA-pinned proof guard.
- **Zero-config Day-1 drop-in** — auto-detects trunk branch, package manager, and verify commands (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`). Optional `.crucible.json` overrides when needed.
- **Plain-English handoff & safety rail** — every run produces a non-technical summary (`What changed`, `Proof`, `Not covered`) and a deterministic verdict (`Ready to approve` vs. `Needs an engineer` whenever high-risk paths are touched or verification is incomplete).

## Status

Active development — starting with a lean 3-PR POC:
1. **PR 1:** Pure FC/IS core (`graph`, `slice`, `adapter`, `git`, `verify`, `proof`) + `crucible verify` & `crucible proof` CLI.
2. **PR 2:** Code-held cross-model delta review (`crucible review`), findings ledger, and conditional security pass.
3. **PR 3:** First-class T3 durable workflow (`workflows/change.ts`), `crucible report`, `crucible view`, and opt-in `crucible retro`.

## License

MIT
