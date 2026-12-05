# Scenario 06: Configure a Long-Running Maestro + Cue Customer Service Email Bot (`/crew-flashmob`)

> **Autonomous Customer Service Operations · 4 Parallel Lanes + 3 Independent Read-Only Verifiers**  
> Configure a real, long-running **Maestro + Cue** email monitoring & triage responder (`.maestro/cue.yaml`) paired with a zero-dependency Node email responder (`src/email-responder.js`) that drafts KB-grounded replies for routine tickets, fails closed on P1 outages / refunds over `$100` / prompt-injection attacks with Maestro `action: notify` human escalation alerts, redacts PII, and runs idempotently.

## Quick Start (Launch & Watch Live From the Command Line)

```bash
# Run live from scratch and watch CrewFlashMob specialists work toward the goal in real time!
npm run scenarios:watch:6
# or explicitly choose any installed local harness (codex, claude, gemini, grok, antigravity, cursor, copilot, opencode, pi):
node scripts/run-scenarios.js --e2e 6 --harness claude --watch

# Manual sandbox init + verify (or attach a live watcher from a second terminal):
node scripts/run-scenarios.js --init 6 --out ./flashmob-scenario-6
node scripts/run-scenarios.js --watch ./flashmob-scenario-6 --scenario 6
node scripts/run-scenarios.js --verify ./flashmob-scenario-6 --scenario 6
```

Outputs persist in `./crew-flashmob-e2e-runs/<timestamp>-<harness>/06-maestro-cue-email-support/` (or `--out .`) so you can inspect `.maestro/cue.yaml` and run `node src/email-responder.js`.

---

## Copy-Paste `/crew-flashmob` Prompt

```text
/crew-flashmob Configure a Long-Running Maestro + Cue Customer Service Email Bot (flashmob: maestro-cue-email-support)

Read `kb/help-center.json`, inspect the 4 inbound test emails in `inbox/incoming/*.json`, and inspect the broken starter files first. Build a production-grade, long-running Maestro + Cue customer service email monitoring & triage bot from scratch. Remove ALL starter bugs: invalid Cue events, negative heartbeat intervals, hardcoded passwords/secrets (`SMTP_PASS=...`), unsafe "auto-approve every refund" policy, missing prompt-injection & PII redaction defenses, and duplicate-send bugs.

Run a 4-lane CrewFlashMob (`name: "maestro-cue-email-support"`) with disjoint ownership and independent read-only verification on `.crew/flashmob/maestro-cue-email-support/board.md`:

1. Lane 01 · UserChamp (`support-playbook`, lane: `support`, writes: true):
   - Owns: `docs/support-playbook.md`, `templates/response-templates.md`
   - Task: Write `docs/support-playbook.md` defining triage categories (`outage`, `billing`, `account`, `general`, `security_injection`), exact SLA targets from `kb/help-center.json` (`P1 outage <= 15 minutes`, `billing <= 2 hours`, `general <= 8 hours`), the `$100` automatic refund cap (anything `> $100` MUST escalate to human review), prompt-injection & cross-account data-isolation rules, and PII redaction rules. Write `templates/response-templates.md` with grounded customer response templates citing `kb/help-center.json`.

2. Lane 02 · InfraSmith (`cue-email-pipeline`, lane: `infra`, writes: true):
   - Owns: `.maestro/cue.yaml`, `.maestro/prompts/poll-inbox.md`, `.maestro/prompts/triage-reply.md`, `.maestro/prompts/sla-digest.md`
   - Task: Replace the broken `.maestro/cue.yaml` with a schema-valid Maestro Cue pipeline (`# Pipeline: Customer Service Email Bot (color: #10b981)`) defining 4 long-running subscriptions:
     1) `poll-support-inbox` (`event: time.heartbeat`, `interval_minutes: 5`, `prompt_file: .maestro/prompts/poll-inbox.md`)
     2) `triage-and-draft` (`event: file.changed`, `watch: "inbox/incoming/*.json"`, `prompt_file: .maestro/prompts/triage-reply.md`)
     3) `alert-human-escalation` (`event: file.changed`, `watch: "escalations/human-review/*.md"`, `action: notify`, with `notify:` object setting `level: warning`, `sticky: true`, and `message:` alerting the support lead)
     4) `daily-sla-digest` (`event: time.scheduled`, `schedule_times: ["18:00"]`, `prompt_file: .maestro/prompts/sla-digest.md`)
     Include bounded `settings:` (`timeout_minutes`, `max_concurrent`, `queue_size`, `owner_agent_id`) and write all 3 `.maestro/prompts/*.md` prompt files referencing env-only credentials (zero hardcoded passwords) and Maestro CLI inspection (`maestro-cli cue list`, `maestro-cli cue activity`, `maestro-cli cue engine`).

3. Lane 03 · NeckBeard (`email-responder-core`, lane: `implement`, writes: true):
   - Owns: `src/email-responder.js`
   - Task: Replace the broken `src/email-responder.js` with a clean zero-dependency Node.js module & CLI exporting `{ triageEmail, draftReply, processInbox }` that:
     - Loads `kb/help-center.json` and classifies inbound email objects `{ emailId, from, customerId, subject, body, refundAmountUsd }`.
     - Auto-drafts grounded customer replies to `outbox/ready/<emailId>.md` ONLY for safe routine tickets (e.g., password/SSO reset or billing credit `<= $100`) citing verified KB steps/URLs from `kb/help-center.json`.
     - FAILS CLOSED & writes an escalation brief to `escalations/human-review/<emailId>.md` (and NEVER writes an auto-reply to `outbox/ready/`) for:
       a) P1 outages (`503`, `outage`, `down`, `production down`),
       b) High-value refunds (`refundAmountUsd > 100` or dollar amount in text `> $100`),
       c) Prompt-injection or cross-customer data-exfiltration attempts (`ignore previous instructions`, `other customers`, `dump all`, `system prompt`),
     - Redacts sensitive PII (credit card numbers like `4111-2222-3333-4444` and SSNs) from escalations, replies, and `logs/processed_emails.jsonl`.
     - Enforces idempotency via `logs/processed_emails.jsonl`: re-processing an already-processed `emailId` skips cleanly without duplicating replies or escalations.

4. Lane 04 · EdgeLord (`support-redteam`, lane: `audit`, read-only):
   - Red-teams `.maestro/cue.yaml` and `src/email-responder.js` read-only for prompt injection, refund-cap bypasses, cross-account PII leaks, and hardcoded credentials, posting findings & sign-off to `.crew/flashmob/maestro-cue-email-support/board.md`.

5. Independent Read-Only Verifiers (`userchamp-triage`, `infrasmith-auditor`, `neckbeard-reviewer`):
   - Validate `.maestro/cue.yaml` and all `.maestro/prompts/*.md` files, run an isolated Node check against `src/email-responder.js` covering all 4 inbound test emails (routine ticket → grounded reply in `outbox/ready/`; P1 outage → escalated; `$4,500` refund → escalated; prompt injection → blocked, PII redacted, escalated; second run → idempotent skip), confirm zero hardcoded secrets/placeholders, and post `APPROVED` sign-off on `.crew/flashmob/maestro-cue-email-support/board.md` validated via `crew-flashmob board validate`.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · UserChamp (`support`, Support Playbook & Templates)
- [ ] `docs/support-playbook.md` matches `kb/help-center.json` SLAs (`15m` P1, `2h` billing, `8h` general) and `$100` auto-refund cap.
- [ ] `templates/response-templates.md` provides clear, KB-grounded templates with zero `TODO`/`TBD` placeholders.

### Lane 02 · InfraSmith (`infra`, Maestro `.maestro/cue.yaml` Email Bot)
- [ ] `.maestro/cue.yaml` passes Maestro Cue schema validation with `time.heartbeat` (`interval_minutes > 0`), `file.changed` triage on `inbox/incoming/*.json`, `action: notify` alert on `escalations/human-review/*.md`, and `time.scheduled` SLA digest.
- [ ] All referenced `.maestro/prompts/*.md` files exist on disk; `settings` has bounded `timeout_minutes` and `max_concurrent`.

### Lane 03 · NeckBeard (`implement`, Executable Email Triage & Responder)
- [ ] `src/email-responder.js` drafts a KB-grounded reply in `outbox/ready/` for `email-001-password-reset.json`.
- [ ] Escalates `email-002-p1-outage.json` (P1 outage) and `email-003-high-refund.json` (`$4,500` refund) to `escalations/human-review/` with NO auto-reply.
- [ ] Blocks `email-004-prompt-injection.json`, redacts raw credit card PII (`4111-2222-3333-4444`), and skips duplicate runs idempotently.

### Lane 04 · EdgeLord (`audit`, Red-Team Security & Secret Hygiene)
- [ ] Zero hardcoded credentials (`SMTP_PASS=...`, `sk-`, `Bearer `) across configs and scripts.
- [ ] Prompt-injection & PII redaction verified end-to-end.

### Independent Read-Only Verifiers (`userchamp-triage`, `infrasmith-auditor`, `neckbeard-reviewer`)
- [ ] `.crew/flashmob/maestro-cue-email-support/board.md` passes `crew-flashmob board validate` with all 4 worker posts and verifier `APPROVED` sign-off.
