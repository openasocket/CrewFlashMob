# Poll Support Inbox Chain

Check the configured support mailbox using environment-provided credentials (`IMAP_HOST`, `IMAP_USER`, `IMAP_TOKEN` — never hardcode passwords) and normalize newly arrived messages into `inbox/incoming/<emailId>.json`.

- Skip any `emailId` already recorded in `logs/processed_emails.jsonl`.
- Monitor live Cue polling with `maestro-cli cue list`, `maestro-cli cue activity`, and unattended mode via `maestro-cli cue engine`.
