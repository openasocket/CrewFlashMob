# Measure Engagement Chain

Read `logs/posted_log.jsonl` and update `metrics/engagement-metrics.md` with impressions, likes, clicks, and CTR by post archetype.

- Small-sample guardrail: if fewer than 5 posts were measured in the rolling 7-day window, log a `no-op: insufficient data` entry and do NOT modify `(auto-tunable)` sections of `STRATEGY.md`.
- Refresh `deliverables/marketing-dashboard.html` from verified log totals.
- Run manually anytime with `maestro-cli cue trigger measure-engagement`.
