# Ask User X call reference

`ask_user` keeps the original option, multi-select, freeform, comment, batch and display parameters. `timeout` cannot override the user's mode. On the first call, review the returned policy before deciding whether to proceed. The second call keeps the decision and options unchanged, and adds `reviewId` and `necessityReason`.

```json
{
  "question": "Keep this run's local fixture data?",
  "decisionKey": "fixture-retention-dry-run",
  "options": [{ "id": "keep", "title": "Keep" }, { "id": "drop", "title": "Discard" }],
  "recommendation": { "optionIds": ["keep"], "reason": "The next verification run can reuse it." },
  "reviewId": "review_from_the_first_call",
  "necessityReason": "Only the user can choose whether this fixture should be retained."
}
```

`answered` identifies the actual source. `deferred` identifies persisted work, not consent. Continue independent tasks. `cancelled` differs from a deadline, and `error` means no successful deferral was returned. Record only verified user authorization in `ask_user_policy`; do not invent evidence or treat an auto-selection as a user's answer. Apply delivered decisions once and acknowledge the matching version through `pending_decision`.
