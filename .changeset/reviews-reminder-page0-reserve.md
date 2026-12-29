---
"@dinkuskit/reviews": patch
---

Enforce `REMIND_QUERY_RESERVE` on page 0 in `sendDue` when reminders are due so initial review request backlogs cannot starve reminders while keeping every invocation within the 30-call sandbox bridge limit.
