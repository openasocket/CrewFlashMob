# CrewFlashMob — Limits, Caps & Budget Calculation Guide

This document is the canonical memory and engineering contract for **all byte limits, turn budgets, count ceilings, and timeouts** in CrewFlashMob (paired with [[BRAINSTORM-MICROSPARK-CONTRACT]] in `docs/BRAINSTORM-MICROSPARK-CONTRACT.md` for Brainstorm & Micro-Spark wire parity, [[DOMAIN-FORGE-CONTRACT]] in `docs/DOMAIN-FORGE-CONTRACT.md` for Dynamic Domain Expert Forge & Privacy-First Feedback caps, and [[TOON-FORMAT-CONTRACT]] in `docs/TOON-FORMAT-CONTRACT.md` for TOON encode-only tabular serialization caps). Read this before introducing or modifying any `MAX_*` or `DEFAULT_*` constant.

---

## 1. The Two Cap Axes (Never Conflate Them)

Regressions happen when **Axis A (LLM context / stdout caps)** is accidentally applied to **Axis B (disk / archive / corpus caps)**, or when a new module invents a smaller magic number instead of mirroring the canonical source constant.

| Axis | Purpose | Scaling Rule |
| --- | --- | --- |
| **Axis A — LLM Stdout / Inline Context Caps** | Protect agent context windows and browser rendering from token/DOM bloat. | Fixed small ceilings (`1 KiB`–`8 KiB` for CLI `--json` stdout; `256 KiB` for inline HTML `<pre>` previews). Always truncate/summarize with `truncated: true` and point to full on-disk artifacts. |
| **Axis B — Disk Read / Export / Corpus Caps** | Guard against OOM / DoS while handling real-world multi-wave Crew repos without breaking legitimate runs. | Must clear observed real-world `Max` with **>= 4x–10x headroom**, mirror existing canonical constants, and support explicit env overrides with a hard ceiling for large CLI exports. |

**Rule of thumb:** `8 KiB` is for **CLI `--json` and `--format toon` stdout receipts** (`MAX_CLI_JSON_BYTES` / `MAX_TOON_OUTPUT_BYTES = 8192`), NEVER for `--out` export files, boards, claims ledgers, logs, or archives. Tabular `--format toon` surfaces cap *after* TOON encoding so agents receive higher row density within the same `<= 8 KiB` Axis A budget.

---

## 2. Canonical Cap Registry (Single Sources of Truth)

Always import or mirror these canonical constants rather than inventing new ad-hoc numbers:

### A. LLM-Facing Stdout & Inline Preview Caps (Axis A)

| Surface | Canonical Constant | Value | Canonical File |
| --- | --- | ---: | --- |
| All CLI `--json` & `--format toon` stdout payloads | `MAX_*_OUTPUT_BYTES` / `MAX_CLI_JSON_BYTES` / `MAX_RESOURCE_LIMITS_CLI_BYTES` / `MAX_LESSONS_OUTPUT_BYTES` / `MAX_BRAINSTORM_OUTPUT_BYTES` / `MAX_FORGE_OUTPUT_BYTES` / `MAX_TEAM_OUTPUT_BYTES` / `MAX_TOON_OUTPUT_BYTES` | **8,192 B (8 KiB)** | `lib/report-aggregate.js`, `lib/wave-driver.js`, `lib/claim-ledger.js`, `lib/evidence-bundle.js`, `lib/turn-cap-control.js`, `lib/resource-limits.js`, `lib/hq-telemetry.js`, `lib/wave-telemetry.js`, `lib/lessons-store.js`, `lib/policy-router.js`, `lib/pre-review-gate.js`, `lib/semantic-overlap.js`, `lib/slice-audit.js`, `lib/board-audit.js`, `lib/board-feed.js`, `lib/context-pack.js`, `lib/brainstorm.js`, `lib/domain-forge.js`, `lib/team-store.js`, `lib/community-feedback.js`, `lib/toon-format.js` |
| TOON `--format toon` stdout cap & max structural depth | `MAX_TOON_OUTPUT_BYTES` (`8192`) / `MAX_TOON_DEPTH` (`16`) | **8,192 B (8 KiB)** (`MAX_TOON_DEPTH = 16`) | `lib/toon-format.js` (caps *after* TOON encoding; fail-closed above depth `16`; see [[TOON-FORMAT-CONTRACT]]) |
| Closed-loop lessons, Micro-Spark & forged ultra-lean brief directives | `MAX_LESSONS_DIRECTIVE_BYTES` / `MAX_MICROSPARK_DIRECTIVE_BYTES` / `MAX_FORGED_DIRECTIVE_BYTES` | **512 B** (`0 B` when empty/disabled) | `lib/lessons-store.js`, `lib/brainstorm.js`, `lib/domain-forge.js`, `lib/prompt-compiler.js` |
| Tier-1 succinct topic-check classifier prompt | `MAX_TOPIC_CHECK_PROMPT_BYTES` | **4,096 B (4 KiB)** | `lib/domain-forge.js` |
| Opt-in anonymized community signal payload (`crew.community-signal.v1`) | `MAX_COMMUNITY_SIGNAL_BYTES` | **2,048 B (2 KiB)** (`< 1 KiB` target) | `lib/community-feedback.js`, `lib/hq-server.js` |
| `wave next` verdict envelope | `MAX_WAVE_NEXT_OUTPUT_BYTES` | **2,048 B (2 KiB)** | `lib/wave-driver.js` |
| `wave ingest-output` receipt | `MAX_WAVE_INGEST_OUTPUT_BYTES` | **1,024 B (1 KiB)** | `lib/wave-driver.js` |
| `board feed` default page (`--json` & `--format toon`) | `DEFAULT_FEED_MAX_BYTES` / `DEFAULT_FEED_TOON_MAX_BYTES` | **4,096 B (4 KiB)** | `lib/board-feed.js`, `lib/toon-format.js` |
| Static HTML inline `<pre>` preview | `MAX_INDEX_INLINE_PREVIEW_BYTES` | **256 KiB** | `lib/evidence-bundle.js` (full file always preserved inside the ZIP) |
| Loopback HTTP JSON POST body | `MAX_POST_BODY_BYTES` | **16 KiB** | `lib/hq-server.js` |

### B. Disk Read, Ledger, Archive & Corpus Caps (Axis B)

| Surface | Canonical Constant | Value | Canonical File & Mirror Rule |
| --- | --- | ---: | --- |
| Small config / lock / pointer JSON, forged `.md` persona & saved team `.md` files | `MAX_CONFIG_FILE_BYTES` / `MAX_STATE_FILE_BYTES` / `MAX_RESOURCE_CONFIG_BYTES` / `MAX_MICROSPARK_CONFIG_BYTES` / `MAX_FORGED_AGENT_FILE_BYTES` / `MAX_TEAM_FILE_BYTES` / `MAX_SHARING_CONFIG_BYTES` | **16 KiB** (`MAX_LOCK_BYTES = 4 KiB`) | `lib/turn-cap-control.js`, `lib/auto-update.js`, `lib/resource-limits.js`, `lib/brainstorm.js`, `lib/domain-forge.js`, `lib/team-store.js`, `lib/community-feedback.js`, `lib/fs-safe.js` (`crew.agent.v1`, `crew.team.v1` `.md` files & `sharing.json` MUST mirror `MAX_CONFIG_FILE_BYTES`) |
| Tail output inspection (telemetry & canary) | `MAX_TELEMETRY_OUTPUT_TAIL_BYTES` / `MAX_CANARY_OUTPUT_INSPECT_BYTES` | **32 KiB** | `lib/agent-runner.js` (canary MUST mirror telemetry tail) |
| Single board post body | `MAX_POST_BODY_BYTES` | **64 KiB** (ceiling `256 KiB`) | `lib/wave-driver.js` |
| Checkpoint & brainstorm session JSON | `MAX_CHECKPOINT_FILE_BYTES` / `MAX_BRAINSTORM_SESSION_BYTES` | **1 MiB (1,048,576 B)** | `lib/turn-cap-control.js`, `lib/brainstorm.js` (`session.json` MUST mirror `MAX_CHECKPOINT_FILE_BYTES`) |
| Flashmob `board.md`, `claims.md`, `lessons.jsonl`, forged lifecycle events & brainstorm `board.md` | `MAX_BOARD_FILE_BYTES` / `MAX_BOARD_TEXT_BYTES` / `MAX_CLAIMS_FILE_BYTES` / `MAX_LESSONS_FILE_BYTES` / `MAX_FORGED_EVENTS_FILE_BYTES` / `MAX_BRAINSTORM_BOARD_BYTES` | **4 MiB** (`MAX_LESSON_LINE_BYTES = 4 KiB`) | `lib/board-audit.js`, `lib/turn-cap-control.js`, `lib/hq-telemetry.js`, `lib/claim-ledger.js`, `lib/lessons-store.js`, `lib/brainstorm.js` (`claims.md`, `lessons.jsonl`, `forged-agents-events.jsonl` & brainstorm boards MUST mirror `board.md`) |
| Finding / Claim / Lesson / Brainstorm idea count ceiling | `MAX_TOTAL_FINDINGS` / `MAX_CLAIMS_COUNT` / `MAX_LESSONS_COUNT` / `MAX_BRAINSTORM_IDEAS` | **1,000** | `lib/report-aggregate.js`, `lib/claim-ledger.js`, `lib/lessons-store.js`, `lib/brainstorm.js` (`claims`, `lessons` & brainstorm ideas MUST mirror `MAX_TOTAL_FINDINGS`) |
| Audit `plan.json`, baselines, transcripts, single-file reads | `MAX_PLAN_FILE_BYTES` / `MAX_BASELINE_BYTES` / `MAX_TRANSCRIPT_READ_BYTES` / `DEFAULT_MAX_SINGLE_FILE_READ_BYTES` | **8 MiB** | `lib/turn-cap-control.js`, `lib/report-aggregate.js`, `lib/hq-telemetry.js`, `lib/audit-coverage.js` |
| Git diffs, wins JSONL, model runs | `MAX_GIT_DIFF_BYTES` / `MAX_WINS_FILE_BYTES` / `MAX_RUNS_JSON_BYTES` | **16 MiB** | `lib/pre-review-gate.js`, `lib/slice-audit.js`, `lib/hq-telemetry.js`, `lib/model-profiles.js` |
| Code graphs, single export inputs, loopback HTTP ZIP export | `MAX_GRAPH_BYTES` / `MAX_SOURCE_FILE_BYTES` / `MAX_HTTP_EXPORT_BYTES` | **64 MiB** | `lib/funnel-audit.js`, `lib/evidence-bundle.js`, `lib/hq-server.js` |
| Multi-file workspace scan budget | `DEFAULT_MAX_TOTAL_SCAN_READ_BYTES` / `MAX_FALLBACK_TOTAL_BYTES` | **128 MiB** | `lib/audit-coverage.js`, `lib/semantic-overlap.js` |
| CLI archive export (`--out <path.zip>`) | `DEFAULT_MAX_EXPORT_BYTES` / `CEILING_MAX_EXPORT_BYTES` | **256 MiB** default / **512 MiB** ceiling (`CREW_MAX_EXPORT_BYTES`) | `lib/evidence-bundle.js` |

### C. Turn Budgets, Review Rounds & Wall-Clock Timeouts

All turn budgets MUST derive from `WORK_VOLUME_TIERS` / `DEFAULT_AGENT_TURN_LIMITS` in `lib/harness.js` (never hardcoded below the `small` tier floor):

| Role / Wave | Small (`<8 MiB`, `<1k` items) | Medium (`8–75 MiB`) | Large (`75–250 MiB`) | XLarge (`>=250 MiB`) | Hard Ceiling | Source |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **Verifier** | **40** | 60 | 85 | 110 | **500** (`hardMax`) | `lib/harness.js` |
| **Audit** | **60** | 95 | 140 | 190 | **500** (`hardMax`) | `lib/harness.js` |
| **Worker** | **80** | 130 | 190 | 260 | **500** (`hardMax`) | `lib/harness.js` |
| **Solo** | **100** | 160 | 240 | 320 | **500** (`hardMax`) | `lib/harness.js` |
| **Repair Wave (`dispatch_repair`)** | **`40`** (`DEFAULT_AGENT_TURN_LIMITS.verifier`), **`$5.00`**, **`600s`** | scales via `RepairWaveBudget` | scales via `RepairWaveBudget` | scales via `RepairWaveBudget` | **`500`** turns / `$1000` / `86400s` | `lib/turn-cap-control.js` |

Other canonical operational limits:
- `DEFAULT_TIMEOUT_MS = 600_000` (**600s / 10 min**), `MAX_TIMEOUT_SEC = 3600` (`lib/agent-runner.js`).
- `DEFAULT_RAISE_STEP_TURNS = 30`, `DEFAULT_PROMPT_TIMEOUT_SECONDS = 60`, `default_quit = true` (`lib/turn-cap-control.js`).
- `DEFAULT_MAX_REVIEW_ROUNDS = 3`, `MAX_ALLOWED_REVIEW_ROUNDS = 100` (`lib/board-audit.js`).
- `CANARY_MIN_WORKERS = 3` (`lib/agent-runner.js`).
- Pull-queue scaling (`lib/flashmob.js`, `lib/wave-driver.js`, `lib/policy-router.js`): lockstep default `MAX_SLICES = 8` / `MAX_POSTS = 200`; pull-queue ceiling `MAX_SCALED_SLICES = 32` / `MAX_SCALED_POSTS = 600`; active worker concurrency `DEFAULT_PULL_QUEUE_CONCURRENCY = 6`, hard ceiling `MAX_ACTIVE_CONCURRENCY = 16` (mirrors `Crew/crates/crew-core/src/orchestrator.rs::MAX_CONCURRENT_SLICE_WORKERS`). Scaled `plan --json --write-artifacts` writes full `plan.json` to disk (Axis B, `8 MiB`) and emits a compact `<= 8 KiB` receipt on stdout (Axis A).
- Domain Expert Forge & Saved Teams registry bounds (`lib/domain-forge.js`, `lib/team-store.js`, `lib/flashmob.js`): `MAX_CUSTOM_AGENTS_PER_TIER = 128` `.md` persona files per overlay tier (`session`, `project`, `global`), `MAX_TEAMS_PER_TIER = 128` saved team `.md` files per tier (`project`, `global`), `MAX_TEAM_MEMBERS = 16` members per saved team, and `MAX_FORGED_SLICES_PER_PLAN = 4` forged specialist slices per plan.

### D. Hardware-Aware Concurrency & Toolchain Parallelism (`lib/resource-limits.js`)

Portable config: `$CREW_CONFIG_DIR/resource-limits.json` (`schema: "crew.resource-limits.v1"`, `0o600`, serialized via `withExclusiveLock` on `resource-limits.json.lock`).

- **Hardware detection:** Reads CPU count, total RAM, and Linux cgroup v2 `cpu.max` / `memory.max` quotas; classifies machines into `constrained`, `standard`, `workstation`, or `heavy`.
- **Profiles:** `conservative` (55% RAM, 3.5 GiB & 2.5 cores/agent, global cap 8), `balanced` (default: 75% RAM, 2.5 GiB & 2.0 cores/agent, global cap 12), `aggressive` (85% RAM, 2.0 GiB & 1.5 cores/agent, global cap 16).
- **Per-harness ceilings (`HARNESS_AGENT_CEILINGS`):** `claude=8`, `codex=12`, `antigravity=8`, `grok=4`, `gemini=8`, `cursor=8`, `copilot=6`, `opencode=8`, `pi=8`, `crew=12` (always `min(machineOptimal, harnessCeiling)`).
- **Per-agent build/runtime budgets** (sized for `concurrentBuilds = ceil(maxConcurrentAgents / 2)` overlapping builds to avoid CPU thrashing and LLVM/rustc OOM):
  - Rust/Cargo: `CARGO_BUILD_JOBS` (`~1.5 GiB/job` balanced), `RAYON_NUM_THREADS`, `RUST_TEST_THREADS` (plus `cargoSoloBuildJobs` for single-build usage).
  - Node/JS/TS: `UV_THREADPOOL_SIZE` (4–16), `JEST_WORKERS`, `VITEST_MAX_THREADS`, `nodeMaxOldSpaceMb` (opt-in `NODE_OPTIONS` only; never injected into `agent-runner.js` child env).
  - Go / C++ / Python / JVM / .NET / Bazel / `crew-graph`: `GOMAXPROCS`, `GOMEMLIMIT`, `CMAKE_BUILD_PARALLEL_LEVEL`, `CTEST_PARALLEL_LEVEL`, `OMP_NUM_THREADS` / `OPENBLAS_NUM_THREADS` / `MKL_NUM_THREADS` (capped `<= 4` per agent), `PYTEST_XDIST_WORKERS`, Gradle/Maven workers, .NET MSBuild CPU count, Bazel local CPU resources, and `CREW_GRAPH_JOBS` (`toolchains.graph.crewGraphJobs` per concurrent worker / `crewGraphSoloJobs` for solo coordinator builds, passed via `--jobs <n>`).
- **Runtime overrides:** `CREW_RESOURCE_PROFILE`, `CREW_MAX_AGENTS`, `CREW_CARGO_BUILD_JOBS`, `CREW_GRAPH_JOBS`, and `CREW_RESOURCE_LIMITS=0` (disable). User-supplied env vars are never overwritten.

---

## 3. Empirical Baseline (Measured Across Real Crew Runs)

Baseline measured across local Crew repositories (`itsavibe.ai`, `Maestro`, `AntigravityCLI-VIBES`, `SlopPrint`, `GattDamn`, `ClaudeCode-VIBES`, `Codex-VIBES`, `Trogdor`, `CrewFlashMob`) and `~/.config/crew` (Dec 2026):

- **198 `board.md` files:** P50 = `13.9 KiB`, P95 = `62.7 KiB`, Max = `284.8 KiB` (multi-wave repo total up to `1.06 MiB`) → `4 MiB` cap gives ~14x single-board headroom.
- **57 `plan.json` files:** P50 = `24.6 KiB`, P95 = `63.6 KiB`, Max = `82.2 KiB` → `8 MiB` plan cap gives ~100x headroom.
- **652 archived HQ reports (`~/.config/crew/telemetry/reports/`):** P50 = `1.7 KiB`, P95 = `5.0 KiB`, `index.json` = `130.5 KiB`, `dashboard.html` = `418.2 KiB`, `ledger.db` = `7.0 MiB`.
- **Single-run logs / diffs / coverage inside `.crew/flashmob/<run>/`:** up to `5.44 MiB` (`wrangler.log`), `4.01 MiB` (`coverage.json`), `423.5 KiB` (`code_diff.patch`).
- **Graph caches & `.ai-audit/` manifests:** up to `29.2 MiB` (`Maestro/.crew/graph-cache.json`) and `50.6 MiB` (`AntigravityCLI-VIBES/.ai-audit/manifest.json`) → `64 MiB` single-file export cap clears all real artifacts.
- **Full `.crew/flashmob/<run>/` dirs including `scratch/`:** up to `90.7 MiB`–`617 MiB` → CLI `--out` export defaults to `256 MiB` (configurable to `512 MiB` via `CREW_MAX_EXPORT_BYTES`), while loopback HTTP `GET /export.zip` caps in-memory assembly at `64 MiB`.

---

## 4. How to Calculate Any New Cap (4-Step Protocol)

Before adding or editing any limit constant:

1. **Classify the axis first:** Is it LLM stdout / inline preview (**Axis A** → `<= 8 KiB` stdout / `<= 256 KiB` inline preview) or disk / archive / runtime budget (**Axis B**)?
2. **Import or mirror an existing constant:** Never invent a smaller ad-hoc cap for a sibling artifact (e.g., `claims.md` must mirror `board.md`; `canary` tail inspect must mirror `MAX_TELEMETRY_OUTPUT_TAIL_BYTES`; repair turns must never drop below `DEFAULT_AGENT_TURN_LIMITS.verifier`; repair wall-clock must never drop below `DEFAULT_TIMEOUT_MS / 1000`).
3. **Verify real-world headroom:** Confirm the limit provides **>= 4x–10x** headroom above observed P99/Max in Section 3 (or re-measure if a new artifact class is introduced).
4. **Pin the invariant in tests:** Add an assertion in `test/context-budget-guardrails.test.js` (or the feature's test file) verifying the mirror relationship so future edits cannot silently regress the cap.
