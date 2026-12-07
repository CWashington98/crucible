---
name: explicit-state-machines
description: Model lifecycle and workflow states as tagged unions with a pure transition function.
disable-model-invocation: true
triggers: statefulDiff, review
---

# Explicit state machines

Apply this when a change adds or edits something that moves through stages (jobs, sessions, orders, retries, review loops).

- Name every state as one variant of a tagged union. Each variant carries only the data that is valid in that state.
- Write one pure `transition(state, event)` function that returns the next state, or an explicit rejection for an event that is not allowed in the current state.
- Do not encode state as a combination of booleans or nullable fields (`isLoading && !hasError && data == null`). If two flags can disagree, they are one state variable.
- Terminal states are listed and accept no further events.
- Handle every variant with an exhaustive switch so adding a state fails the build until each caller decides what to do.

Blocking in review: a new boolean-flag combination standing in for a state, a transition that mutates state in place, or an unhandled variant.
