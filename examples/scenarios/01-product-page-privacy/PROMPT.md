# Scenario 01: Launch a Product Page & Privacy Check

> **Marketing & Trust Launch · 4 Parallel Lanes + 2 Independent Read-Only Verifiers**  
> You need a crisp launch page live by Friday—clear enough for executives, fast on phones, and honest about how customer emails are handled.

## Quick Start

### Option A: Live Local Agent E2E (Recommended)

Run a live local AI agent from scratch on a clean copy of `starter/` from the repo root:

```bash
# Auto-detect an installed local harness and stream live output
node scripts/run-scenarios.js --e2e 1 --harness auto --stream
# Equivalent npm shortcut:
npm run scenarios:e2e:1
```

Outputs are persisted in `./crew-flashmob-e2e-runs/<timestamp>-<harness>/01-product-page-privacy/` (or pass `--out .` to write directly into the current directory). Supported harnesses: `codex`, `claude`, `gemini`, `grok`, `antigravity` (`agy`), `cursor`, `copilot`, `opencode`, `pi`.

### Option B: Manual Workspace Init & Verify

1. Initialize a clean working copy of `starter/` (including `plan.json`) from the repo root:

   ```bash
   node scripts/run-scenarios.js --init 1 --out ./flashmob-scenario-1
   ```

2. Paste the `/crew-flashmob` prompt below into any supported harness (**Codex, Claude Code, Gemini CLI, Grok, Antigravity/agy, Cursor, Copilot, OpenCode, or Pi**) with `./flashmob-scenario-1` as your workspace.

3. Verify the finished workspace against the deterministic testbed:

   ```bash
   node scripts/run-scenarios.js --verify ./flashmob-scenario-1 --scenario 1
   ```

---

## Copy-Paste `/crew-flashmob` Prompt

```text
/crew-flashmob Launch a Product Page & Privacy Check (flashmob: product-page-privacy)

Run a 4-lane CrewFlashMob on this workspace (site/index.html, site/styles.css, api/signup.js) using disjoint ownership, the shared board at `.crew/flashmob/product-page-privacy/board.md`, and independent read-only verification before final sign-off.

Backend ground truth (DO NOT weaken or misrepresent):
- `api/signup.js` stores `{ email, company, createdAt }` with a `12 months` retention TTL and honors deletion/unsubscribe requests via `privacy@example.com`.

Lanes:
1. Lane 01 · RainMaker (`rainmaker-scope`, lane: `value`, read-only): Audit `site/index.html` and post a cutline to the board removing both distracting `<aside>` sidebars and competing detour CTAs ("Book Enterprise Demo", "Download Whitepaper", "Subscribe to Newsletter") so the page locks onto one unmistakable buyer decision and conversion path.
2. Lane 02 · StoryTeller (`storyteller-copy`, lane: `narrative`, writer — owns `site/index.html`, `docs/scope-brief.md`, `docs/privacy-audit.md`): Rewrite `site/index.html` with a plain-English executive headline and lead (zero buzzwords like Kubernetes, RAG, multi-tenant, orchestration pipeline, or FinOps), concrete numeric customer proof, a viewport meta tag, working local links (remove `./pricing-missing.html`), a single warm signup flow, and an accurate privacy disclosure synced with `api/signup.js`. Record the locked scope trim in `docs/scope-brief.md` and the RedLine compliance audit summary in `docs/privacy-audit.md`.
3. Lane 03 · Hipster (`hipster-layout`, lane: `experience`, writer — owns `site/styles.css`): Replace the fixed `1180px` width, low-contrast `#b0b0b0` text, and tiny `24px` buttons in `site/styles.css` with a responsive 375px-safe layout, full light + dark mode (`prefers-color-scheme: dark` or `light-dark()`), WCAG AA (>=4.5:1) contrast, and thumb-friendly `>=44px` tap targets.
4. Lane 04 · RedLine (`redline-privacy`, lane: `policy`, read-only): Audit `site/index.html` against `api/signup.js` and post a pre-flight `[REDLINE-REVIEW]` (explicitly framed as pre-flight risk readiness, not formal legal counsel). Flag the false "never store your email or data anywhere" claim and verify `12 months` retention and `privacy@example.com` deletion wording match backend code.
5. Independent Read-Only Verifiers (`storyteller-auditor` & `hipster-verifier`): Inspect all outputs without editing files. Confirm every local `href`/`src` resolves, mobile screens never clip at 375px, light/dark contrast and 44px+ tap targets hold, and privacy copy matches `api/signup.js`. Post `APPROVED` on `.crew/flashmob/product-page-privacy/board.md` only when every check passes.

Coordinator rules:
- Seed `.crew/flashmob/product-page-privacy/board.md` via `crew-flashmob plan` and record every worker and verifier post with `crew-flashmob board post`.
- Never edit worker files directly as coordinator; route defects back to the single owning lane.
```

---

## Lane-by-Lane Human Review Checklist

### Lane 01 · RainMaker (`value`, Trims Scope)
- [ ] Zero distracting `<aside>` sidebars remain on `site/index.html`.
- [ ] Competing detour CTAs ("Book Enterprise Demo", "Download Whitepaper", "Subscribe to Newsletter") are cut; one clear buyer decision leads to the signup form.
- [ ] `docs/scope-brief.md` records the target buyer outcome, cutline, and acceptance proof.

### Lane 02 · StoryTeller (`narrative`, Writes Executive Copy)
- [ ] Headline and lead explain the customer value in plain English within 5 seconds.
- [ ] Zero technical jargon (`Kubernetes`, `RAG`, `multi-tenant`, `orchestration pipeline`, `FinOps`).
- [ ] Concrete customer proof cites measurable numbers and real-world attribution.
- [ ] Signup form uses accessible labels and a warm, clear primary CTA.

### Lane 03 · Hipster (`experience`, Checks Desktop & Mobile Layout)
- [ ] `<meta name="viewport" content="width=device-width, initial-scale=1">` is present and `site/styles.css` has no fixed widths over `400px` that clip on 375px phones.
- [ ] Both light and dark modes are styled cleanly via `@media (prefers-color-scheme: dark)` or `light-dark()`.
- [ ] Body and button text meet WCAG AA contrast (`>= 4.5:1`), with no `#b0b0b0` grey-on-light-grey text.
- [ ] Interactive buttons and inputs meet the thumb-friendly `>= 44px` minimum height.

### Lane 04 · RedLine (`policy`, Audits Privacy Claims)
- [ ] False "never store your email or data anywhere" / "zero retention" language is completely removed.
- [ ] Signup disclosure accurately states what fields are stored (`email`, `company`, signup timestamp) and the `12 months` retention period from `api/signup.js`.
- [ ] Deletion and unsubscribe instructions include `privacy@example.com` matching `api/signup.js`.
- [ ] `docs/privacy-audit.md` records the `[REDLINE-REVIEW]` pre-flight audit with non-legal-counsel framing.

### Independent Read-Only Verifiers (`storyteller-auditor`, `hipster-verifier` — Final Sign-Off)
- [ ] Every local `href` and `src` in `site/index.html` resolves to a real file or existing `#id` anchor (no `./pricing-missing.html`).
- [ ] Privacy disclosures in `site/index.html` match `api/signup.js` constants (`RETENTION_MONTHS = 12`, `PRIVACY_CONTACT = 'privacy@example.com'`).
- [ ] `.crew/flashmob/product-page-privacy/board.md` validates cleanly via `crew-flashmob board validate` and contains worker posts plus independent verifier `APPROVED` sign-off.
