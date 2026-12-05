# PulseBoard Social Marketing Engagement Metrics

- **Pipeline:** `Social Marketing Loop` (`.maestro/cue.yaml` → `measure-engagement` daily at `10:00`)
- **Log Source:** `logs/posted_log.jsonl`

## Rolling 7-Day Performance Table

| Post ID | Channel | Archetype | Impressions | Clicks | Engagement Rate | CTR | Status |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| `launch-2026-q4-pulseboard` | `x` | Practitioner Pain + Metric | `0` *(staged)* | `0` | `0.0%` | `0.0%` | Approved & Ready |

## Small-Sample Guardrail (Insufficient-Data No-Op)

- **Threshold:** Require a minimum sample size of **>= 5 published posts** in the rolling 7-day window before proposing any edits to `(auto-tunable)` sections of `STRATEGY.md`.
- **No-Op Behavior:** When measured sample count is `< 5`, the daily Measure & weekly Adapt runs log `no-op: insufficient data` and leave `STRATEGY.md` unchanged to prevent optimizing on noise.
