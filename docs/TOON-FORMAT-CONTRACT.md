---
type: reference
title: TOON (Token-Oriented Object Notation) Cross-Repo Encode-Only Serialization Contract
created: 2026-12-23
tags:
  - contract
  - toon
  - token-efficiency
  - cross-repo-parity
related:
  - '[[LIMITS-AND-CAPS]]'
  - '[[DOMAIN-FORGE-CONTRACT]]'
  - '[[BRAINSTORM-MICROSPARK-CONTRACT]]'
---

# TOON (Token-Oriented Object Notation) — Cross-Repo Encode-Only Contract

This specification is the single source of truth for **TOON (Token-Oriented Object Notation)** adoption across:

- **`CrewFlashMob` (Node `>= 18` stdlib only, zero external npm dependencies):** `lib/toon-format.js`, `lib/domain-forge.js`, `lib/context-pack.js`, `lib/funnel-audit.js`, `lib/board-feed.js`, `bin/crew-flashmob.js`, and `lib/mcp-server.js`.
- **All 16 Standalone Crew Persona Repositories (`engine/` CLIs):** 15 zero-dependency Node.js `engine/*.js` CLIs plus `PaceMaker`'s zero-dependency Python stdlib `engine/*.py` CLI.
- **`Crew` Desktop (`crates/crew-core` Rust):** optional Rust TOON encoder for tabular prompt context injections (`crates/crew-core/src/toon.rs`).

Every implementation MUST conform to the encode-only subset, \(O(N)\) quoting/escaping rules, board-marker sanitization, and **Axis A** byte ceilings below (see [[LIMITS-AND-CAPS]]) with **zero drift** and **zero external runtime dependencies** (never add `@toon-format/toon` or third-party packages).

---

## 1. Architectural Invariant: Encode-Only (Read-Only for LLMs)

JSON repeats every field key on every element of an array of objects (`[{"id":"F-01","file":"src/auth.js","line":42,"sev":"high"}, ...]`). On Crew's tabular control-plane payloads — graph context packs, funnel shard manifests, ranked board feeds, claims ledgers, roster tables, and finding/SBOM/CBOM summaries — repeated keys and punctuation consume **35–55%** of the serialized UTF-8 bytes and tokens.

> [!IMPORTANT]
> **One-Way Data Flow (`Deterministic Tool -> LLM Context` Only):**
> 1. **Tools encode TOON; LLMs only READ TOON:** TOON is used exclusively for structured tabular data serialized by deterministic `$0.00` tools and fed **into** LLM context (`--format toon` CLI receipts, MCP tool replies, and internal prompt tables such as `buildTopicCheckPrompt()`).
> 2. **Zero TOON parsers in LLM output paths:** NEVER ask an LLM to generate TOON, and NEVER replace Crew's single-line \(O(N)\) pipe-delimited board markers (`FINDING |`, `DOSSIER |`, `IDEA |`, `SPARK_HYPOTHESIS |`) or YAML/JSON schemas (`crew.topic-check.v1`) with TOON. Indentation- and count-header-sensitive formats degrade LLM generation reliability, whereas LLMs comprehend TOON tables natively with zero syntax tutorials.
> 3. **100% `--json` & disk backward compatibility:** Every `--json` CLI flag, IPC payload, and on-disk artifact remains pure JSON/JSONL.

---

## 2. TOON Encode-Only Subset Specification (`toon-format/toon` Parity)

This subset implements deterministic, spec-compliant encoding compatible with `https://github.com/toon-format/toon` (`toon-format/spec`), bounded to \(O(N)\) linear time and zero backtracking regular expressions.

### 2.1 Value Domain & Pre-Encode Normalization

Before structural classification, values normalize cleanly onto the JSON data model without mutating caller inputs:

| Input Value | Normalized Form | Notes |
| --- | --- | --- |
| `null` | `null` | Literal unquoted `null`. |
| `boolean` | `true` \| `false` | Literal unquoted `true` or `false`. |
| Finite `number` | Canonical decimal | `Object.is(v, -0)` normalizes to `0`; otherwise `String(v)`. |
| Non-finite `number` (`NaN`, `±Infinity`) | `null` | Matches `JSON.stringify` and `toon-format/spec`. |
| `BigInt` | Safe integer or quoted decimal string | If within `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER` (`±(2^53 - 1)`), normalized to `Number(v)` (unquoted integer, e.g. `42n` → `42`); outside safe integer bounds, normalized to `v.toString()` and double-quoted `"..."` to prevent IEEE-754 precision loss. |
| `string` | Sanitized UTF-8 string | Sanitized per Section 2.5 and quoted/escaped per Section 2.4. |
| Object with callable `.toJSON()` (e.g. `Date`) | Result of `val.toJSON()` | Matches `JSON.stringify` (`Date` becomes ISO-8601 string). |
| `undefined` / `function` / `symbol` | Omitted in objects; `null` at root or in arrays | Matches `JSON.stringify` property omission and array slot preservation. |
| Forbidden prototype keys | Omitted | Own keys in `FORBIDDEN_PROTO_KEYS` (`__proto__`, `constructor`, `prototype`) are skipped during plain-object enumeration. All internal key sets/maps MUST use `Set`, `Map`, or `Object.create(null)` + `Object.hasOwn`. |

### 2.2 Objects & 2-Space Indentation

- Default indentation step is **`indent = 2` spaces** per nesting depth (`pad = " ".repeat(depth * indent)`).
- **Primitive property:** `<pad><key>: <primitive>`
- **Nested non-empty object property:**
  ```text
  meta:
    host: antigravity
    truncated: false
  ```
- **Empty object (`{}`):**
  - At document root: `""` (empty string).
  - As a keyed object property (`{ meta: {} }`): `<pad><key>:` (header line with no indented children).
  - As an element inside a YAML-style list array: `<pad>-` (bare hyphen).

### 2.3 Arrays (Four Deterministic Forms)

Arrays declare their exact element count `[N]` in the header so LLMs see cardinality upfront and truncation metadata stays verifiable:

1. **Empty Array (`N === 0`):**
   - Keyed property: `<pad><key>[0]:`
   - Root array: `[0]:`

2. **Inline Primitive Array (`N >= 1`, every normalized element is primitive):**
   - Keyed property: `<pad><key>[<N>]: <v0>,<v1>,...,<vN-1>`
   - Root array: `[<N>]: <v0>,<v1>,...,<vN-1>`
   - Example:
     ```text
     tags[3]: security,graph,toon
     ```

3. **Tabular Uniform Primitive-Object Array (`isUniformPrimitiveObjectArray`):**
   - Selected when `arr.length >= minTabularRows` (default **`minTabularRows = 2`**, configurable `>= 1` for fixed-schema tables) AND every element is a non-null plain object whose effective own keys (after omitting `undefined`/`function`/`symbol` values and `FORBIDDEN_PROTO_KEYS`) satisfy:
     - `columns.length >= 1` (non-empty objects),
     - **identical key sets** across all elements (column order fixed by `arr[0]`'s key order; subsequent rows emit values in `columns` order even if their JS key insertion order differs), and
     - **primitive-only field values** (`string | number | boolean | null`, including non-finite numbers normalized to `null`; zero nested objects or arrays).
   - Keyed syntax:
     ```text
     items[2]{id,file,line,sev}:
       F-01,src/auth.js,42,high
       F-02,src/db.js,108,med
     ```
   - Root syntax:
     ```text
     [2]{id,file,line,sev}:
       F-01,src/auth.js,42,high
       F-02,src/db.js,108,med
     ```

4. **YAML-Style List Fallback (Non-Uniform, Single-Row, Mixed, or Nested Arrays):**
   - Whenever a non-empty array is neither all-primitive nor a uniform primitive-object array (for example: `arr.length < minTabularRows`, heterogeneous object keys across rows, empty objects, nested objects/arrays inside rows, or mixed primitives and objects), the encoder MUST fall back to list form (`<key>[<N>]:` followed by `<pad+2>- ...` items) — **never dropping extra keys or mangling irregular structures**:
     ```text
     events[2]:
       - id: E-01
         kind: pushback
         paths[2]: lib/a.js,lib/b.js
       - id: E-02
         kind: note
         detail:
           round: 2
     ```
   - List item alignment rules at list item indent `itemPad = " ".repeat((depth + 1) * indent)` and continuation indent `contPad = " ".repeat((depth + 2) * indent)`:
     - Primitive element: `<itemPad>- <primitive>`
     - Empty object `{}`: `<itemPad>-`
     - Non-empty object: first property attaches after `- ` (`<itemPad>- <k0>: <v0>`, `<itemPad>- <k0>:\n<contPad+2>...`, or `<itemPad>- <k0>[M]...`); remaining properties align at `<contPad><k_i>: ...`.
     - Nested array element: `<itemPad>- [<M>]...` with rows/items indented at `<contPad>`.

### 2.4 Strict \(O(N)\) Quoting & Escaping Rules (`toon-format/spec §7.2–§7.3`)

All quoting predicates and string escapes MUST run via single-pass character-code loops with **zero backtracking regular expressions**:

1. **Object Keys & Tabular Header Column Names (`§7.3`):**
   - Every object key and tabular `{col}` column name MUST first undergo **Section 2.5 sanitization** (NUL/control-byte stripping, lone-surrogate replacement, and `safeBoardMarkers` neutralization) before identifier testing or quoting.
   - Emit **unquoted** iff the sanitized key is non-empty and every character matches `^[A-Za-z_][A-Za-z0-9_.]*$` (first char `A-Z`, `a-z`, or `_`; subsequent chars `A-Z`, `a-z`, `0-9`, `_`, or `.`).
   - Otherwise wrap the sanitized key in double quotes `"..."` using the escape table below.

2. **String Scalar Values (`§7.2`):**
   - Emit **double-quoted** `"..."` whenever **any** of the following conditions holds (after Section 2.5 sanitization):
     1. Empty string (`""`).
     2. Leading or trailing whitespace (first or last code unit `<= 0x20`, `0xA0`, or Unicode whitespace).
     3. Exact reserved literal match: `"true"`, `"false"`, `"null"`, `"NaN"`, `"Infinity"`, `"-Infinity"`, or `"+Infinity"`.
     4. **Numeric-like string (`isNumericLikeStringLinear`, mandatory zero-drift rule across JS/Python/Rust):** a non-empty string `s` MUST be treated as numeric-like and double-quoted iff, letting `start = (s[0] === '+' || s[0] === '-') ? 1 : 0`:
        - `start < s.length`, AND
        - either `s[start]` is an ASCII digit `'0'..'9'`, OR (`s[start] === '.'` and `start + 1 < s.length` and `s[start + 1]` is an ASCII digit `'0'..'9'`), AND
        - every character `s[i]` for `i >= start` belongs to `[0-9A-Fa-f._xXoObB+-]`.
        This single deterministic \(O(N)\) character-code scan quotes `"0"`, `"42"`, `"01"`, `"0x1f"`, `"0x10"`, `"0o755"`, `"0b1010"`, `"3.14"`, `"-3.14"`, `"+1"`, `".5"`, `"1e-6"`, `"100_000"`, and `"2026-12-23"` identically in every language while keeping identifiers/paths like `F-01`, `src/auth.js`, and `v1.2.0` unquoted.
     5. Contains the active delimiter (default `,`, or configured `\t` / `|`), colon (`:`), double quote (`"`), backslash (`\`), brackets (`[`, `]`), or braces (`{`, `}`).
     6. Starts with `-` (`0x2D`) or `#` (`0x23`).
     7. Contains any newline, carriage return, tab, or Unicode line/paragraph separator (`\n`, `\r`, `\t`, `\u2028`, `\u2029`).

3. **Single-Pass Escape Sequence Table (Inside `"..."`):**
   - `\` (`0x5C`) → `\\`
   - `"` (`0x22`) → `\"`
   - `\n` (`0x0A`) → `\n`
   - `\r` (`0x0D`) → `\r`
   - `\t` (`0x09`) → `\t`
   - `LS` (`0x2028`) → `\u2028`
   - `PS` (`0x2029`) → `\u2029`

### 2.5 Security Sanitization, Board-Marker Neutralization & Depth/Cycle Guards

1. **NUL, C0/C1 Control & Bidi-Override Stripping:**
   - Strip NUL (`0x00`), disallowed ASCII C0/DEL/C1 control codepoints (`0x01..0x08`, `0x0B`, `0x0C`, `0x0E..0x1F`, `0x7F..0x9F`, including `0x85` NEL and `0x9B` CSI), and Trojan-Source Unicode bidi overrides (`0x061C`, `0x200E`, `0x200F`, `0x202A..0x202E`, `0x2066..0x2069`) in \(O(N)\) time across both keys/column names and scalar values prior to `FORBIDDEN_PROTO_KEYS` filtering or quoting.
   - Replace lone UTF-16 surrogates with `\uFFFD` so `Buffer.byteLength(out, 'utf8')` is deterministic across engines.
2. **Closed-Marker `board.md` Safety (`safeBoardMarkers = true` by default):**
   - CrewFlashMob coordination boards wrap posts in HTML comment open (`"<!" + "--"` / `0x3C 0x21 0x2D 0x2D`) and close (`"--" + ">"` / `0x2D 0x2D 0x3E`) post tags. Unescaped HTML comment delimiters inside tool outputs or dynamic keys pasted onto a board could break or spoof post boundaries in `parseBoard()`.
   - When `safeBoardMarkers !== false` (the default), neutralize comment delimiters across **both keys/column names and string values** in two sequential linear passes before quoting:
     1. Pass 1: replace every 4-byte HTML comment open token (`"<!" + "--"`) with `"<!- -"`.
     2. Pass 2: replace every 3-byte HTML comment close token (`"--" + ">"`) with `"- ->"`.
   - Executing Pass 1 before Pass 2 mathematically eliminates **100%** of raw HTML comment open/close substrings in \(O(N)\) time across all inputs — including overlapping adversarial inputs such as `"<!" + "---" + ">"` (`"<!- -" + "->"` → `"<!- - ->"`), `"<!" + "----" + ">"`, `"---" + ">"`, and `"--" + "><!" + "--"`.
3. **Max Depth, Delimiter Validation & Cycle Rejection (Fail-Closed):**
   - **`MAX_TOON_DEPTH = 16`:** Root value/container starts at `depth = 0` (`pad = ""`); each nested object property value or list-item sub-container increments `depth + 1`. Exceeding `maxDepth` (`depth > maxDepth`, default `16`, hard max `16`) throws a fail-closed error (`code: 'MAX_DEPTH_EXCEEDED'`).
   - **Delimiter Allowlist:** `delimiter` MUST be one of `','` (default), `'\t'`, or `'|'` (`VALID_TOON_DELIMITERS = Object.freeze([',', '\t', '|'])`); any other value throws fail-closed (`code: 'INVALID_DELIMITER'`). Per `toon-format/spec`, non-comma delimiters declare the delimiter inside the bracket length header (`items[2\t]{id\tfile}:` or `items[2|]{id|file}:`), while default `','` omits it (`items[2]{id,file}:`).
   - **Active-Ancestor Cycle Detection:** Track currently open object/array ancestors in a `WeakSet` (adding on descent, deleting on return). True circular references throw fail-closed (`code: 'CIRCULAR_REFERENCE'`), whereas non-cyclic shared DAG references (such as a shared `microSpark` metadata object referenced in two branches) serialize cleanly.

---

## 3. Canonical `lib/toon-format.js` Module Interface

`CrewFlashMob` (`lib/toon-format.js`) defines the reference zero-dependency Node `>= 18` API mirrored by persona helpers:

```js
const MAX_TOON_OUTPUT_BYTES = 8192;      // Mirrors MAX_CLI_JSON_BYTES (Axis A)
const DEFAULT_FEED_TOON_MAX_BYTES = 4096; // Mirrors DEFAULT_FEED_MAX_BYTES (Axis A)
const MAX_TOON_DEPTH = 16;
const VALID_OUTPUT_FORMATS = Object.freeze(['json', 'toon']);
```

| Export | Contract |
| --- | --- |
| `isUniformPrimitiveObjectArray(arr, options)` | Returns `{ uniform: true, columns: string[] }` when `arr` meets Section 2.3(3) (`options.minTabularRows ?? 2`), else `{ uniform: false, columns: [] }`. |
| `encodeToon(value, options)` | Deterministic \(O(N)\) TOON encoder (`indent = 2`, `delimiter = ','`, `safeBoardMarkers = true`, `maxDepth = MAX_TOON_DEPTH`, `minTabularRows = 2`). Root starts at `depth = 0`; returns a UTF-8 `string` (no trailing newline). |
| `capToonPayload(value, maxBytes = MAX_TOON_OUTPUT_BYTES, options)` | Fail-closed when `!Number.isInteger(maxBytes) \|\| maxBytes < 64`. Fast path: if `Buffer.byteLength(toon, 'utf8') <= maxBytes`, returns `toon` directly. When over budget, operates on a structural clone (never mutating `value`; wrapping root `Array` as `{ items: [...], truncated: true, omittedRows }` or clamping root primitive strings on UTF-8 codepoint boundaries) via a deterministic 3-stage ladder: **(A)** binary-search trim whole rows from the largest top-level/nested arrays first, setting `truncated: true` and `omittedRows: <droppedArrayElements>`; **(B)** if non-array string scalars (such as `plan.board` on 8-slice plans) still push output above `maxBytes`, clamp oversized string scalars (`> 128 B`, largest first) on UTF-8 codepoint boundaries with `'...'` and re-encode; **(C)** if still over budget, emit a minimal valid TOON truncation envelope retaining core identity keys (`schema`, `schemaVersion`, `ok`, `name`, `stage`, `slice`, `handle`) plus `truncated: true` and `omittedRows: <n>`. **Never slices serialized TOON mid-line or leaves stale `[N]` counts.** |
| `estimateToonSavings(value, options)` | Computes `{ jsonBytes, toonBytes, savedBytes, savedPct, estJsonTokens, estToonTokens }` at `$0.00` token cost using **compact** `JSON.stringify(value)` (zero pretty-print whitespace; `BigInt`-safe replacer mirroring Section 2.1), `toonBytes = Buffer.byteLength(encodeToon(value, options), 'utf8')`, `savedBytes = jsonBytes - toonBytes`, **`savedPct` on a `0..100` percentage-point scale** rounded to 2 decimals (`jsonBytes > 0 ? Math.round(((savedBytes / jsonBytes) * 100) * 100) / 100 : 0`, e.g. `41.25` for `41.25%`), and `Math.ceil(bytes / 4)` token estimates. |
| `parseOutputFormatFlag(raw, defaultFmt = 'json')` | Fail-closed validator returning `'json'` or `'toon'` (`defaultFmt` when `raw === undefined \|\| raw === null`; throws on empty or unknown format values such as `'bogus'`, `'yaml'`, `'csv'`). |

### 3.1 CLI Flag Resolution (`--format <json|toon>`, `--toon`, `--json`)

- **Default (no format flags):** Human-readable text output remains 100% unchanged.
- **`--json` or `--format json`:** Emits existing JSON stdout receipt verbatim (`100%` backward compatible).
- **`--format toon` or `--toon`:** Emits TOON stdout receipt capped at `<= MAX_TOON_OUTPUT_BYTES` (`8,192 B` including trailing `\n`, i.e., `capToonPayload(payload, MAX_TOON_OUTPUT_BYTES - 1) + '\n'`).
- **Fail-Closed Conflicts & Bogus Values:** Passing an unknown `--format <val>` or contradictory `--json` + `--format toon` (or `--json` + `--toon`) MUST exit non-zero with a clear validation error so shell pipelines expecting JSON never silently receive TOON.

---

## 4. Where TOON IS Adopted (High-Payoff Tabular LLM-Read Surfaces)

### 4.1 `CrewFlashMob` CLI, Prompt Tables & MCP Server

| Surface | Module | TOON Behavior & Axis A Budget |
| --- | --- | --- |
| `pack` | `lib/context-pack.js` | `--format toon` serializes target `files`, 1-hop `deps`/`rdeps`/`testFiles`, `neighborSignatures`, `structuralMatches`, and `graphSinks` in TOON (`<= 8,192 B`), fitting more graph rows before truncation than JSON. (`--out <path>` file writes remain JSON.) |
| `funnel plan`, `funnel pr-plan`, `audit-plan` | `lib/funnel-audit.js` | `--format toon` serializes subsystem shards, wave slice tables, PR scope, and bypass chains in TOON (`<= 8,192 B`), preserving `microSpark` and `graph` metadata. |
| `board feed` | `lib/board-feed.js` | `--format toon` serializes `urgent` and `digest` post tables in TOON (`<= maxBytes`, default `DEFAULT_FEED_TOON_MAX_BYTES = 4,096 B`, ceiling `8,192 B`), packing ~35–55% more posts per page. |
| `plan`, `report`, `claims list`, `agent list`, `telemetry summary`, `models recommend` | `bin/crew-flashmob.js` | `--format toon` serializes tabular receipts via `capToonPayload(payload, 8191) + '\n'` (`<= 8,192 B`) while keeping `--json` fields 100% verbatim. |
| `topic-check --prompt` (`buildTopicCheckPrompt()`) | `lib/domain-forge.js` | Internal prompt table encodes built-in roster as `builtin_crew[16]{id,handle,priority,focus}:` and discovered saved experts as `saved_agents[N]{id,handle,domain,archetype,tooling}:` (`minTabularRows: 1`) under `MAX_TOPIC_CHECK_PROMPT_BYTES = 4,096 B`. `parseTopicCheckResult()` stays YAML/JSON only. |
| `lib/mcp-server.js` (MCP tools) | `lib/mcp-server.js` | `crew_funnel`, `crew_ztcp` (`pack`), `crew_board` (`feed`), and `crew_forge` (`list`) support optional `format: "toon" \| "json"` (`<= 8,192 B`). |

### 4.2 All 16 Standalone Crew Persona `engine/` CLIs (`--format toon`, `<= 8 KiB`)

Each of the 16 standalone Crew persona repositories ships a local zero-dependency encode-only helper mirroring `lib/toon-format.js` (Node.js stdlib for 15 personas; Python stdlib for `PaceMaker`) and wires opt-in `--format toon` on tabular stdout receipts (`<= 8,192 B`) without altering on-disk JSON/SARIF/CBOM/DuckDB artifacts:

- **Build & Verification Squad:**
  - `NeckBeard`: `engine/{gate-scan,risk-diff,sarif-osv,perf-bench}.js`
  - `PropellerHead`: `engine/{arch-audit,graph-query,variant-scan,slice-verify,compact}.js`
  - `EdgeLord`: `engine/{cli,static-gate-audit,chaos-runner,sarif-bridge}.js`
  - `Hipster`: `engine/{contrast-svg-cli,glass-analyzers,live-glass,slop-density-audit}.js`
  - `RainMaker`: `engine/{roi-calc,datasets}.js`
- **Domaincraft Security & Cryptography Squad:**
  - `TinFoil`: `engine/{cli,attack-graph,correlate,sbom-reach,dast-gate}.js` (on-disk SARIF/SBOM files stay JSON)
  - `CipherPunk`: `engine/{cli,cbom-scan,migration-planner,wire-budget}.js` (on-disk `cbom.cdx.json` and `findings.sarif` stay strictly JSON)
- **Governance, Operations, Growth & Delivery Squad:**
  - `HeadHoncho`: `engine/{rollup,audit,compliance,arbitrate}.js`
  - `InfraSmith`: `engine/{infra-audit,finops-offline,rollout-audit}.js`
  - `StoryTeller`: `engine/{claim-parity,copy-seo-lint,attribution-lint}.js`
  - `CloutChaser`: `engine/social-guard.js`
  - `UserChamp`: `engine/{ticket-cluster,kb-drift,repro-correlator,support-engine}.js`
  - `RedLine`: `engine/{legal-audit,spdx-compat,attribution-audit,privacy-controls}.js`
  - `MeasureUp`: `engine/{track-audit,stats-margin,pricing-store}.js`
  - `DealMaker`: `engine/{deal-engine,gate-auditors,evidence-loader}.js`
  - `PaceMaker`: Python `engine/{compute_metrics,analyze_velocity,dora_ingest,bus_factor}.py` (DuckDB/JSON exports stay untouched)

### 4.3 `Crew` Desktop (`crates/crew-core` Rust)

- `crates/crew-core` MAY include an optional zero-drift Rust TOON encoder (`crates/crew-core/src/toon.rs` walking `serde_json::Value`) implementing Section 2 for tabular prompt context injections: pre-baked graph context packs, funnel shard manifests, baseline finding tables, and durable lessons/telemetry summaries injected into worker briefs.
- Tauri v2 IPC DTOs (`bindings.rs`), persisted workspaces, and frontend stores remain 100% typed JSON.

---

## 5. Where TOON Is STRICTLY FORBIDDEN

1. **LLM-Generated Outputs:** Never prompt or expect an LLM to output TOON. Keep single-line \(O(N)\) pipe-delimited board markers (`FINDING |`, `DOSSIER |`, `EDGE_ASSUMPTION |`, `ANOMALY |`, `VERIFY_FINDING |`, `COVERAGE |`, `IDEA |`, `QUESTION |`, `BUILD_ON |`, `SHARPEN |`, `SPARK_HYPOTHESIS |`, `LESSON |`) and YAML/JSON (`crew.topic-check.v1`).
2. **Machine-to-Machine CLI Contracts (`--json`):** Every `--json` flag and programmatic JS/Rust return value MUST stay pure JSON.
3. **On-Disk Configs, Ledgers, Graphs & Standards Files (Axis B):** `plan.json`, `settings.json`, `resource-limits.json`, `microspark.json`, `sharing.json`, `cursors.json`, `session.json`, `wins.jsonl`, `lessons.jsonl`, `forged-agents-events.jsonl`, `.crew/graph.json`, `dossiers/index.json`, `cbom.cdx.json` (CycloneDX), `findings.sarif` (SARIF 2.1.0), SQLite (`wave-telemetry.sqlite`, `ledger.db`), and DuckDB files MUST NEVER be written in TOON.
4. **Tiny Irregular Envelopes (`< 15%` Savings):** Small non-tabular health/state envelopes such as `doctor`, `wave next`, and `wave ingest-output` (where savings are `< 15%`) omit TOON to keep surface complexity minimal.

---

## 6. Axis A Cap Rules, Anti-Double-Truncation & Quality Gate

| Constant | Axis | Exact Value | Mirror / Purpose |
| --- | :---: | ---: | --- |
| `MAX_TOON_OUTPUT_BYTES` | **Axis A** | `8192` (`8 KiB`) | Hard UTF-8 stdout byte ceiling for all `--format toon` CLI and MCP responses (mirrors `MAX_CLI_JSON_BYTES` in [[LIMITS-AND-CAPS]]). |
| `DEFAULT_FEED_TOON_MAX_BYTES` | **Axis A** | `4096` (`4 KiB`) | Default UTF-8 byte budget for `board feed --format toon` pages (mirrors `DEFAULT_FEED_MAX_BYTES` in `lib/board-feed.js`). |
| `MAX_TOPIC_CHECK_PROMPT_BYTES` | **Axis A** | `4096` (`4 KiB`) | Hard UTF-8 byte ceiling for `buildTopicCheckPrompt()` with embedded TOON `builtin_crew` and `saved_agents` tables. |
| `MAX_TOON_DEPTH` | **Structural** | `16` | Maximum object/array nesting depth permitted by `encodeToon()` / `capToonPayload()` (fail-closed above `16`). |

### 6.1 Cap *After* TOON Encoding (Anti-Double-Truncation Invariant)

> [!WARNING]
> **Never Pre-Truncate in JSON Before Encoding to TOON:**
> Because TOON compresses uniform tabular rows by **~35–55%**, calling `encodeToon(capJsonPayload(raw, 8192))` would discard rows at the JSON byte limit and leave ~3–4 KiB of unused Axis A headroom. Tabular `--format toon` surfaces (`pack`, `funnel plan`, `funnel pr-plan`, `audit-plan`, `board feed`, `agent list`, `claims list`, `report`) MUST evaluate byte budgets **after** TOON encoding (or pass the uncapped/higher-tier structure directly into `capToonPayload(raw, maxBytes - 1)`) so agents receive **strictly higher row density** within the exact same `<= 8,192 B` (`<= 4,096 B` for `board feed`) Axis A ceiling.

### 6.2 Empirical Savings & `crew-bench` Quality Gate

- **`$0.00` Compression Proof:** Uniform tabular Crew payloads (`pack`, `funnel plan`, `board feed`, `topic-check` roster tables, and persona `engine/` tables) MUST verify **`>= 30%` UTF-8 byte/token savings** via `estimateToonSavings()` in hermetic unit tests.
- **Opt-In Rollout Gate:** TOON remains opt-in (`--format toon`) until verified **equal or better** on task ship rate and finding recall in `crew-bench` A/B trials per `AGENTS.md` ("only ship token optimizations verified to achieve equal or better output quality and task success").
