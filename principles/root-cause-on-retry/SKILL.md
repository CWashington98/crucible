---
name: root-cause-on-retry
description: After two failed verify attempts, stop patching symptoms and fix the upstream cause.
disable-model-invocation: true
triggers: fixRetry2
---

# Root cause on retry

Verification has failed twice. Another patch on the same symptom will probably fail too.

1. Write down the assumption your last two fixes shared (for example "the input is already normalized").
2. Test that assumption directly: print the real value, run the smallest command that shows it, or read the code that produces it. Do not reason about it from memory.
3. If the assumption is false, find the first place the system went wrong and fix it there, not where the error finally surfaced.
4. Remove any guard, special case, or retry you added for the old symptom if the real fix makes it unnecessary.
5. Re-run the full failing command, not a narrowed one, before you say it is fixed.

In your result, name the assumption you tested and what you found.
