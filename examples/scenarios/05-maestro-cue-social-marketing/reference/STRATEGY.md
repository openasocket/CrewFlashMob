# PulseBoard Social Marketing Strategy (`STRATEGY.md`)

- **Account:** `@PulseBoardOps`
- **Product:** `PulseBoard` (automated incident status pages & postmortem digests for engineering teams)
- **Maestro Pipeline:** `Social Marketing Loop` (`.maestro/cue.yaml`)

## Hard Rules

*(Immutable — automated Cue Adapt runs MUST NEVER edit this section.)*

- **Human Promotion Gate:** Every external post or reply starts in `drafts/pending/` and is published ONLY after a human moves it to `drafts/approved/`. Never auto-publish unapproved drafts.
- **Character Limit:** X/social posts must stay `<= 280` characters.
- **Verified Claims Only:** Cite only facts verified in `brand/campaign-brief.json` (40% faster incident updates, 99.95% uptime SLA, <5-minute Slack & PagerDuty sync). Never use banned hype (`guaranteed viral`, `10x overnight`, `auto-DM everyone`).
- **Zero Secret Leakage:** Read API tokens strictly from environment variables; never hardcode tokens in configs, prompts, or scripts.
- **Zero Spam Automation:** Never send unsolicited automated DMs.

## Voice Formula (auto-tunable)

- Lead with one concrete engineering incident-communication pain point.
- Follow with one verified operational metric (`40% faster incident updates`, `<5 min` Slack/PagerDuty sync).
- Close with a low-friction practitioner invitation (no exclamation-heavy sales hype).

## Active Differentiators (auto-tunable)

- Real-time webhook status feeds backed by a 99.95% uptime SLA.
- Automatic postmortem digest summaries synced directly from Slack incident channels.
- Zero-config PagerDuty & Slack onboarding in under 5 minutes.

## Posture (auto-tunable, phase-gated)

| Phase | Cadence | Promotion Gate |
| :--- | :--- | :--- |
| **Crawl (Current)** | 3×/day discovery, 1 approved launch post/day | Manual move `drafts/pending/` → `drafts/approved/` |
| **Walk (Proposed >= 0.5% CTR)** | 3×/day discovery + targeted SRE replies | Manual move `drafts/pending/` → `drafts/approved/` |
