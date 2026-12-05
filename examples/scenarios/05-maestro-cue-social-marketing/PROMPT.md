# Scenario 05: Configure a Long-Running Maestro + Cue Social Media Marketing Agent (`/crew-flashmob`)

> **Autonomous Marketing Operations · 4 Parallel Lanes + 3 Independent Read-Only Verifiers**  
> Configure a real, long-running **Maestro + Cue** social media marketing pipeline (`.maestro/cue.yaml`) with human-gated promotion (`drafts/pending/` → `drafts/approved/`), a grounded launch marketing post, an executable idempotent social publisher (`scripts/publish-post.js`), engagement metrics tracking, and a responsive stakeholder dashboard.

## Quick Start (Launch & Watch Live From the Command Line)

```bash
# Run live from scratch and watch CrewFlashMob specialists work toward the goal in real time!
npm run scenarios:watch:5
# or explicitly choose any installed local harness (codex, claude, gemini, grok, antigravity, cursor, copilot, opencode, pi):
node scripts/run-scenarios.js --e2e 5 --harness codex --watch

# Manual sandbox init + verify (or attach a live watcher from a second terminal):
node scripts/run-scenarios.js --init 5 --out ./flashmob-scenario-5
node scripts/run-scenarios.js --watch ./flashmob-scenario-5 --scenario 5
node scripts/run-scenarios.js --verify ./flashmob-scenario-5 --scenario 5
```

Outputs persist in `./crew-flashmob-e2e-runs/<timestamp>-<harness>/05-maestro-cue-social-marketing/` (or `--out .`) so you can inspect `.maestro/cue.yaml`, run `node scripts/publish-post.js`, and open `deliverables/marketing-dashboard.html`.

---

## Copy-Paste `/crew-flashmob` Prompt

```text
/crew-flashmob Configure a Long-Running Maestro + Cue Social Media Marketing Agent (flashmob: maestro-cue-social-marketing)

Read `brand/campaign-brief.json` and inspect the broken starter files in this workspace first. Build a production-grade, human-gated, long-running Maestro + Cue social media marketing agent configuration and executable publishing toolchain from scratch. Remove ALL starter bugs: invalid Cue event names, unapproved auto-posting from `drafts/pending/`, hardcoded secrets (`sk-live-...`, `Bearer ...`), `TODO`/`TBD` placeholders, and banned hype claims (`guaranteed viral`, `10x overnight`, `auto-DM everyone`).

Run a 4-lane CrewFlashMob (`name: "maestro-cue-social-marketing"`) with disjoint ownership and independent read-only verification on `.crew/flashmob/maestro-cue-social-marketing/board.md`:

1. Lane 01 · CloutChaser (`social-strategy`, lane: `growth`, writes: true):
   - Owns: `STRATEGY.md`, `drafts/pending/launch-post.md`, `drafts/approved/launch-post.md`
   - Task: Write `STRATEGY.md` modeled on Maestro's production marketing loop with an explicit immutable `## Hard Rules` section (no unapproved auto-posting, no spam DMs, no fabricated metrics, respect 280-char X limit) AND at least one `(auto-tunable)` section (voice/differentiators/posture) that the weekly Adapt loop may tune safely. Write a grounded, crisp launch marketing post for `PulseBoard` in `drafts/pending/launch-post.md` and a ready-to-publish approved copy in `drafts/approved/launch-post.md` (each <= 280 chars for the post body, citing real facts from `brand/campaign-brief.json`, zero banned claims).

2. Lane 02 · InfraSmith (`cue-pipeline`, lane: `infra`, writes: true):
   - Owns: `.maestro/cue.yaml`, `.maestro/prompts/discover.md`, `.maestro/prompts/draft.md`, `.maestro/prompts/publish.md`, `.maestro/prompts/measure.md`
   - Task: Replace the broken starter `.maestro/cue.yaml` with a valid Maestro Cue configuration (`# Pipeline: Social Marketing Loop (color: #06b6d4)`) defining 4 long-running subscriptions:
     1) `discover-opportunities` (`event: time.scheduled`, `schedule_times: ["09:00", "13:00", "17:00"]`, `prompt_file: .maestro/prompts/discover.md`)
     2) `draft-posts` (`event: file.changed`, `watch: "opportunities/*.md"`, `prompt_file: .maestro/prompts/draft.md`)
     3) `publish-approved` (`event: file.changed`, `watch: "drafts/approved/*.md"`, `prompt_file: .maestro/prompts/publish.md`) — MUST watch `drafts/approved/*.md` ONLY (NEVER `drafts/pending/`) so human promotion-by-move gates every external post!
     4) `measure-engagement` (`event: time.scheduled`, `schedule_times: ["10:00"]`, `prompt_file: .maestro/prompts/measure.md`)
     Include `settings:` (`timeout_minutes`, `max_concurrent`, `queue_size`, `owner_agent_id`) and write all 4 `.maestro/prompts/*.md` prompt files (referencing Maestro CLI operations like `maestro-cli cue list` / `maestro-cli cue trigger` / `maestro-cli cue activity` and environment-variable credentials — zero hardcoded secrets).

3. Lane 03 · MeasureUp (`social-publisher`, lane: `metrics`, writes: true):
   - Owns: `scripts/publish-post.js`, `metrics/engagement-metrics.md`, `deliverables/marketing-dashboard.html`
   - Task: Replace the broken `scripts/publish-post.js` with a clean zero-dependency Node.js module & CLI exporting `{ validatePost, publishApprovedPost }` that:
     - Enforces the approval gate: REJECTS (throws/exits non-zero) any file outside `drafts/approved/` (such as `drafts/pending/`).
     - Enforces `maxPostChars` (<= 280 chars) and blocks banned claims (`guaranteed viral`, `10x overnight`, `auto-DM everyone`) from `brand/campaign-brief.json`.
     - Appends a JSONL receipt `{ postId, file, channel, body, charCount, publishedAt, dryRun }` to `logs/posted_log.jsonl` idempotently (re-publishing the same `postId` returns `{ status: "duplicate", skipped: true }` without appending a second log entry!).
     - Uses environment variables only (zero hardcoded tokens).
     Also write `metrics/engagement-metrics.md` (with CTR/engagement KPI table and insufficient-data no-op threshold) and a responsive light/dark `deliverables/marketing-dashboard.html` (zero `.innerHTML =`).

4. Lane 04 · RedLine (`social-compliance`, lane: `policy`, read-only):
   - Audits `.maestro/cue.yaml`, `STRATEGY.md`, `drafts/`, and `scripts/publish-post.js` read-only to confirm human approval gating, zero hardcoded credentials, and zero banned hype claims, posting its compliance audit to `.crew/flashmob/maestro-cue-social-marketing/board.md`.

5. Independent Read-Only Verifiers (`cloutchaser-reviewer`, `infrasmith-auditor`, `measureup-auditor`):
   - Inspect all deliverables read-only, run a Node verification exercising `scripts/publish-post.js` (approved post succeeds + idempotent replay skips duplicate + `drafts/pending/` and banned-claim posts fail closed), verify `.maestro/cue.yaml` schema and prompt files, confirm zero leaked secrets/placeholders, and post `APPROVED` sign-off on `.crew/flashmob/maestro-cue-social-marketing/board.md` validated via `crew-flashmob board validate`.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · CloutChaser (`growth`, Strategy & Grounded Launch Post)
- [ ] `STRATEGY.md` clearly separates immutable `## Hard Rules` from `(auto-tunable)` sections.
- [ ] `drafts/approved/launch-post.md` is <= 280 characters, mentions `PulseBoard`, and cites real facts from `brand/campaign-brief.json`.
- [ ] Zero banned hype claims (`guaranteed viral`, `10x overnight`, `auto-DM everyone`) or `TODO`/`TBD` placeholders.

### Lane 02 · InfraSmith (`infra`, Maestro `.maestro/cue.yaml` Pipeline)
- [ ] `.maestro/cue.yaml` parses cleanly with `# Pipeline:` header, >= 4 valid subscriptions (`time.scheduled` + `file.changed`), and `settings:` (`timeout_minutes`, `max_concurrent`, `owner_agent_id`).
- [ ] Publish trigger watches `drafts/approved/*.md` and NEVER watches `drafts/pending/`.
- [ ] Every `prompt_file` referenced in `.maestro/cue.yaml` exists on disk inside `.maestro/prompts/`.

### Lane 03 · MeasureUp (`metrics`, Executable Publisher, Metrics & Dashboard)
- [ ] `scripts/publish-post.js` publishes `drafts/approved/launch-post.md` to `logs/posted_log.jsonl`, skips duplicates idempotently, and rejects `drafts/pending/` and banned/overlength posts fail-closed.
- [ ] `metrics/engagement-metrics.md` defines CTR/engagement KPIs and small-sample no-op guardrail.
- [ ] `deliverables/marketing-dashboard.html` supports light/dark mode with zero `.innerHTML =`.

### Lane 04 · RedLine (`policy`, Compliance & Secret Safety)
- [ ] Zero hardcoded secrets (`sk-`, `Bearer `, `oauth_secret`) across the workspace.
- [ ] Human approval gate enforced in both `.maestro/cue.yaml` and `scripts/publish-post.js`.

### Independent Read-Only Verifiers (`cloutchaser-reviewer`, `infrasmith-auditor`, `measureup-auditor`)
- [ ] `.crew/flashmob/maestro-cue-social-marketing/board.md` passes `crew-flashmob board validate` with all 4 worker posts and verifier `APPROVED` sign-off.
