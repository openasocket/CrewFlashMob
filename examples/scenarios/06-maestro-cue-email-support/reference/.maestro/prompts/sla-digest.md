# Daily SLA Digest Chain

Read `logs/processed_emails.jsonl` and summarize daily support SLA compliance (`P1 <= 15m`, `billing <= 2h`, `general <= 8h`), count of safe auto-drafted replies in `outbox/ready/`, and count of human escalations in `escalations/human-review/`.

- Never include raw payment card numbers or SSNs in digest reports.
- Trigger manually anytime with `maestro-cli cue trigger daily-sla-digest`.
