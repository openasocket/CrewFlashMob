# Publish Approved Posts Chain

Triggered ONLY when a human moves a reviewed file into `drafts/approved/*.md` (`{{CUE_FILE_PATH}}`).

- Run `node scripts/publish-post.js "{{CUE_FILE_PATH}}"` using environment-provided credentials (`SOCIAL_POST_TOKEN`, defaulting to `--dry-run` if unset).
- Confirm an idempotent receipt is appended to `logs/posted_log.jsonl`.
- Never bypass the `drafts/approved/` directory gate. Verify status via `maestro-cli cue activity`.
