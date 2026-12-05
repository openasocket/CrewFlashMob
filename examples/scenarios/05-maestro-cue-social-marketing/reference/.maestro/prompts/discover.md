# Discover Opportunities Chain

Scan monitored engineering, SRE, and DevOps social threads for relevant incident-communication pain points matching `brand/campaign-brief.json`.

- Write high-signal threads to `opportunities/{{CUE_DATE}}.md`.
- Log rejected/off-strategy threads under a `## Skipped` section so the weekly review can mine recurring themes.
- Read credentials strictly from environment variables (`SOCIAL_READ_TOKEN`) — never log or hardcode secrets.
- Inspect live subscriptions with `maestro-cli cue list` and recent runs with `maestro-cli cue activity`.
