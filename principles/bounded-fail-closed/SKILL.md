---
name: bounded-fail-closed
description: Cap every retry and loop, and reject invalid input at the boundary instead of letting it through.
disable-model-invocation: true
triggers: build, statefulDiff, review
---

# Bounded and fail-closed

- Every retry, polling loop, and recursion has an explicit numeric cap and an explicit result when the cap is hit. "Loop until it works" is not a plan.
- Every wait has a timeout.
- When input or state is invalid, stop and report it at the boundary where it entered. Do not substitute a default, skip the item, or continue.
- Never swallow an error with an empty `catch`, a bare fallback value, or a log line that lets execution continue as if nothing happened.
- When a check cannot run (missing data, unreadable file, unknown variant), treat it as a failure, not a pass.
- Unknown values in a switch or match go to a rejecting branch, never to a silent default.

Blocking in review: an unbounded loop or retry, a swallowed error, or a fallthrough that treats unknown input as acceptable.
