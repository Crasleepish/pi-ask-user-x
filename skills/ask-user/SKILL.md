---
name: ask-user
description: Use for a decision that still needs the user after checking available evidence and existing authority.
---

# Ask User

Use available evidence first. Do not ask just because several reasonable options exist. For actual ambiguity, missing user knowledge, or a decision reserved for the user, call `ask_user` with a focused question and the relevant context. Batch only independent questions.

1. The first result is normally `review_required`, not a submitted question. Read the supplied policy. If it already delegates the decision, act within that authority; otherwise submit the same decision scope with `reviewId` and `necessityReason`.
2. Use a stable `decisionKey` for the same logical decision. For a reliable recommendation, set `options[].id` and `recommendation: {optionIds, reason}` on that question (inside each `questions[]` entry for a batch). Keep option titles neutral; don't append `(Recommended)` or `（推荐）`. Omit the field if no recommendation is reliable. Set `requiresHumanDecision` when only the user can decide.
3. `deferred` with a `pendingId` means no decision has been made. Pause only dependent work, continue independent work, and do not claim completion while it affects acceptance. Add genuine new evidence with `pending_decision`, not repeated prompts.
4. Save explicit long-term instructions via `ask_user_policy`; do not treat a single answer as durable authority. Keep uncertain authorizations as candidates. On delivery, verify applicability and previous execution and acknowledge the exact pending version once applied.

```json
{
  "question": "Keep this run's local fixture data?",
  "decisionKey": "fixture-retention-dry-run",
  "options": [{ "id": "keep", "title": "Keep" }, { "id": "drop", "title": "Discard" }],
  "recommendation": { "optionIds": ["keep"], "reason": "The next verification run can reuse it." }
}
```

[Call and result reference](references/ask-user-skill-extension-spec.md)
