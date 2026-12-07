---
name: fcis
description: Keep domain logic pure in the core paths and push side effects to thin shell adapters.
disable-model-invocation: true
triggers: build, review
---

# Functional core, imperative shell

Apply this to code under the repo's `architecture.corePaths`.

- Core code takes plain values and returns plain values. It does not read the clock, randomness, environment variables, files, the network, or global mutable state.
- If the core needs the time, an ID, or a random number, the caller passes it in as an argument.
- Side effects (I/O, logging, persistence, process calls) live in a thin shell that gathers inputs, calls the core, and applies the result.
- The core never imports from the shell. Dependencies point inward only.
- Test the core with plain inputs and outputs. If a core test needs a mock, the effect belongs in the shell.

Blocking in review: any I/O, clock, randomness, or environment read inside a core path, or a core module importing a shell module.
