---
"@dinkuskit/reviews": patch
---

Replace full-collection rating scans on review writes and moderation transitions with incremental CAS updates storing 5-star breakdown counts, and add resumable cursor-based cron reconciliation within the 30-call sandbox bridge budget.
