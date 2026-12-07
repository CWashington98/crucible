---
name: schema-derivation
description: Define each boundary contract once and derive types and runtime checks from it.
disable-model-invocation: true
triggers: build, review
---

# Schema derivation

- Each external contract (request body, config file, queue message, tool output) is described once, in one schema or validator.
- The static type, the runtime check, and any documentation or example are derived from that single description. Do not hand-write a parallel interface and a parallel guard.
- Parse at the boundary. After parsing, inner code trusts the typed value and does not re-validate it.
- Parsing returns a result with a reason on failure. It never coerces a bad value into a plausible one.
- When a contract changes, change the schema and let the compiler and tests point to every consumer.

Blocking in review: the same shape validated by hand in two places, a type that can drift from its runtime check, or inner code re-checking data the boundary already parsed.
