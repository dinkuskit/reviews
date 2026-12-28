---
"@dinkuskit/reviews": patch
---

If the store's SMTP connection closes unexpectedly, Reviews now keeps the original review and stop links working instead of sending a second copy. A clear refusal still gets a retry.
