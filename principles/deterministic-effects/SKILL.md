---
name: deterministic-effects
description: Return effect descriptions from pure transitions and run them in one imperative driver.
disable-model-invocation: true
triggers: statefulDiff, review
---

# Deterministic effects

- A pure transition returns the next state plus a list of effect descriptors, for example `{ type: "send-email", to, template }`. It never performs the effect.
- One driver loop owns all I/O: it takes the descriptors, runs them, and feeds the outcomes back into the transition as events.
- Descriptors are plain data, so tests assert on them without mocks and replay a whole run from a list of events.
- Effects must be safe to repeat: give each one a stable key so a retry after a crash does not duplicate its result.
- Time, randomness, and IDs enter through events or arguments, never through calls inside the transition.

Blocking in review: a transition that performs I/O directly, effects scattered across several modules instead of one driver, or an effect with no stable key that a retry would duplicate.
