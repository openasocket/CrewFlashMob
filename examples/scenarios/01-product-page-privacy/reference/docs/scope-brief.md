# Launch Page Scope Brief (RainMaker Cutline)

- **Owner:** RainMaker (`value`, read-only scope triage) -> implemented by StoryTeller (`narrative`) in `site/index.html`
- **Target Buyer Decision:** Convince a Controller or VP of Finance to start a 14-day free trial via a single conversion form (`#signup-form` -> `POST /api/signup`).

## Cutline (Removed Below the Line)

To eliminate decision friction and ship a crisp launch page by Friday, the following elements from the draft were cut completely:

1. **Left sidebar (`<aside class="sidebar-left">`)** — Press links, Series B blog promo, partner directory, and webinar listings pulled buyers off the launch funnel.
2. **Right sidebar (`<aside class="sidebar-right">`)** — 48-page whitepaper promo and podcast pitch competed directly with the trial signup.
3. **Competing detour CTAs** — Cut "Book Enterprise Demo", "Download Whitepaper", and "Subscribe to Newsletter" so every primary call to action leads to one decision: **Start Your 14-Day Free Trial**.
4. **Dead link** — Removed broken `./pricing-missing.html` references rather than inventing a new pricing page before launch.

## Acceptance Proof

- Zero `<aside>` sidebars remain in `site/index.html`.
- Zero competing detour CTAs ("Book Enterprise Demo", "Download Whitepaper", "Subscribe to Newsletter") remain.
- Single primary conversion path routes cleanly to `#signup-form` (`POST /api/signup`).

---

- **Value targeted:** One unmistakable buyer decision (14-day free trial request) for finance leaders.
- **Scope cut:** Both sidebars, three competing detour CTAs, and unbuilt enterprise pricing matrix links.
- **Acceptance proof:** `verify.js` RainMaker lane checks pass on `site/index.html` and `docs/scope-brief.md`.
