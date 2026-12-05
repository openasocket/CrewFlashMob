# RelayGrid — 2026-Q2 Unit Economics Audit & Board Q&A Stress Test

**Author:** MeasureUp (`Delta Dana`, Lane 04 · `metrics`)  
**Source Receipt:** `receipts/unit-economics.json` (100% reconciled; zero unverified assumptions)  
**Cross-Reference:** `receipts/project-history.json` (42 active accounts; 2026-Q2 period)

---

## Executive Verdict

RelayGrid's Q2 unit economics are healthy and margin-positive, clearing standard B2B SaaS durability floors (**5.33x** LTV:CAC vs. `3.0x` floor; **7.5 months** CAC payback vs. `12-month` target) on **$201,600** verified ARR across **42 active customers**. Inflated figures from the earlier unverified draft were discarded and replaced with deterministic derivations straight from `receipts/unit-economics.json`.

---

## Receipt-Verified Unit Economics Ledger (2026-Q2)

| Metric | Formula / Receipt Input | Verified Value | Status |
| --- | --- | ---: | --- |
| Active Customers | `activeCustomers` | **42** | Verified |
| Monthly ARPA | `arpaMonthlyUsd` | **$400** | Verified |
| Monthly Recurring Revenue (MRR) | `42 × $400` | **$16,800** | Verified |
| Annual Recurring Revenue (ARR) | `42 × $400 × 12` | **$201,600** | Verified |
| Gross Margin % | `grossMarginPct` (`$80` COGS: `$48` compute/storage + `$20` obs/support + `$12` payments) | **80%** | Verified |
| Gross Margin Monthly Contribution | `$400 × 0.80` | **$320** | Verified |
| Customer Acquisition Cost (CAC) | `cacUsd` | **$2,400** | Verified |
| CAC Payback Period | `$2,400 / $320` | **7.5 months** | Verified |
| Monthly Logo Churn | `monthlyChurnPct` | **2.5%** | Verified |
| Implied Customer Lifetime | `1 / 0.025` | **40 months** | Verified |
| Gross-Margin LTV | `$320 × 40` | **$12,800** | Verified |
| LTV:CAC Ratio | `$12,800 / $2,400` | **5.33x** (`5.3x`) | Verified |

---

## Margin & COGS Decomposition (`$80/customer/mo`)

- **Cloud Compute & Storage:** `$48/mo` (12.0% of ARPA)
- **Observability & Support:** `$20/mo` (5.0% of ARPA)
- **Payment Processing:** `$12/mo` (3.0% of ARPA)
- **Total Monthly COGS:** `$80/mo` (20.0% of ARPA -> **80% gross margin**, **$320/mo** gross margin contribution per active customer)

*Pilot Economics Note:* The bounded 30-day pilot is priced at **$400** (matching standard monthly ARPA) and credits 100% toward the **$4,800** annual contract, preserving `80%` gross margin from Day 1 without discounting below floor.

---

## Boardroom Q&A Stress-Test & Downside Sensitivity Analysis

Every board chart must survive hostile Q&A. Below are deterministic stress scenarios holding ARPA constant at `$400/mo`:

| Stress Scenario | Churn / mo | Lifetime | Gross Margin | Monthly Contrib. | CAC | Payback (mo) | Gross-Margin LTV | LTV:CAC | Clears 3.0x Floor? |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Base Case (Verified Q2)** | 2.5% | 40.0 mo | 80% | $320 | $2,400 | **7.5 mo** | **$12,800** | **5.33x** | Yes |
| **Churn Shock (+150 bps)** | 4.0% | 25.0 mo | 80% | $320 | $2,400 | 7.5 mo | $8,000 | 3.33x | Yes |
| **CAC Inflation (+25%)** | 2.5% | 40.0 mo | 80% | $320 | $3,000 | 9.38 mo | $12,800 | 4.27x | Yes |
| **Margin Compression (-10 pp)** | 2.5% | 40.0 mo | 70% | $280 | $2,400 | 8.57 mo | $11,200 | 4.67x | Yes |
| **Combined Downside** | 3.5% | 28.6 mo | 75% | $300 | $2,800 | 9.33 mo | $8,571 | 3.06x | Yes (tight) |

### Key Board Q&A Defense Notes

1. **Where does LTV:CAC break the 3.0x floor?** At current `$400` ARPA, `80%` gross margin, and `$2,400` CAC, monthly logo churn would need to exceed **4.44%** (lifetime < 22.5 months), or CAC would need to rise above **$4,267** at `2.5%` churn, before LTV:CAC drops below `3.0x`.
2. **Where does CAC payback breach 12 months?** At `$320/mo` gross margin contribution, CAC can rise up to **$3,840** (+60% from today) before payback crosses 12 months.
3. **Why did we use gross-margin LTV instead of top-line revenue LTV?** Top-line LTV (`$400 × 40 = $16,000`) overstates cash contribution by ignoring the `$80/mo` COGS load. Board reporting stays on conservative gross-margin LTV (**$12,800**) and gross-margin payback (**7.5 months**).
4. **Cohort sample caveat:** With **42 active customers**, a single churned account shifts monthly logo churn by `2.38` percentage points in a given month. Trailing 3-month cohort medians should be tracked in Q3 alongside net dollar retention.

---

## MeasureUp Closing

- **Metric Verified:** `$201,600` ARR (`42 × $400 × 12`), `80%` gross margin (`$320/mo` contribution), `7.5 months` CAC payback, `40 months` lifetime, `$12,800` gross-margin LTV, and `5.33x` (`5.3x`) LTV:CAC.
- **Leak Cut:** Eliminated all unverified starter draft metrics, top-line LTV inflation, and untested assumptions from boardroom and sales materials.
- **Proof:** Every table cell recomputes deterministically from `receipts/unit-economics.json` with zero external dependencies and explicit downside break-even bounds.
