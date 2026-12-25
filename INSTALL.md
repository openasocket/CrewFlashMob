# Installing CrewFlashMob (Standalone)

CrewFlashMob installs directly into every detected local AI harness without requiring the full Crew Desktop/Tauri application. Start with the scenario table below to pick the fastest path for your machine.

## Quick Pick — Choose Your Setup

| Your Machine / Setup | Node.js Required? | Fast Path |
| :--- | :---: | :--- |
| **Windows + Claude Desktop ONLY** (Chat / Cowork — no Node, no Git, no terminal) | **No** | [Scenario 1: Claude Desktop Without Node.js](#scenario-1-windows--macos--claude-desktop-only-no-nodejs) |
| **Claude Desktop "Code" Tab / Claude Code** (in-app plugin install, no `git clone`) | **No** *(for skills)* / **Yes** *(for CLI)* | [Scenario 1B: In-App Claude Plugin Marketplace](#option-b-in-app-claude-plugin-marketplace-claude-desktop-code-tab--claude-code) |
| **Windows + PowerShell** (fresh PC, full CLI + all 16 Crew personas) | **Yes** (`winget` 1-liner) | [Scenario 2: Windows PowerShell (Full Install)](#scenario-2-windows--powershell-full-cli--all-16-personas) |
| **Windows Corporate / Locked-Down PC** (no admin rights, no `winget`, or air-gapped) | Portable ZIP *(no admin)* | [Scenario 3: Locked-Down / Corporate / Offline Windows](#scenario-3-locked-down-corporate-no-admin-or-offline-windows) |
| **Windows + WSL2** | Inside WSL2 or Host | [Scenario 4: Windows WSL2 vs. Native Windows](#scenario-4-windows-wsl2-vs-native-windows) |
| **macOS / Linux** (all detected harnesses + all 16 personas) | **Yes** (`>= 18`) | [Scenario 5: macOS & Linux One-Command Install](#scenario-5-macos--linux-one-command-install) |
| **Multiple Claude Profiles / Isolated Homes** (`CLAUDE_CONFIG_DIR` / `HOME`) | **Yes** (`>= 18`) | [Scenario 6: Multiple Profiles & Isolated Agent Homes](#scenario-6-multiple-claude-profiles--isolated-homes) |

---

## Scenario 1: Windows / macOS — Claude Desktop Only (No Node.js)

If you only have **Claude Desktop** installed (no Node.js, no Git, no terminal tooling), you can still install and use CrewFlashMob's skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`, `/crew-brainstorm`, `/crew-teams`) right inside Claude Desktop.

### What Works Without Node.js vs. What Unlocks With Node.js `>= 18`

| Capability | Claude Desktop Only (No Node.js) | With Node.js `>= 18` + Local CLI |
| :--- | :---: | :---: |
| `/crew-brainstorm` (First-Principles, Balanced, Refine prompt brainstorming) | **Yes** | **Yes** |
| `/crew`, `/crew-plan`, `/crew-flashmob` skill methodologies & persona lenses | **Yes** | **Yes** |
| Micro-Spark assumption checks (inline in prompts) | **Yes** | **Yes** (+ persistent `$CREW_CONFIG_DIR/microspark.json` toggle) |
| Deterministic `$0` CLI (`crew-flashmob plan`, `board audit`, `funnel plan`, `route`, `doctor`) | **No** *(requires Node `>= 18`)* | **Yes** |
| One-command sync of all 16 Crew personas across 9 harnesses (`install-personas.js`) | **No** | **Yes** |
| Local SQLite telemetry, HQ Dashboard, & ZTCP graph packs | **No** | **Yes** |

### Option A: Upload Skills Directly in Claude Desktop / Cowork (Zero Terminal, Zero Node)

Claude Desktop (Chat & Cowork) lets you upload skills as `.zip` archives directly through the UI:

1. Download the repository ZIP from GitHub:
   `https://github.com/openasocket/CrewFlashMob/archive/refs/heads/main.zip`
2. Unzip it in Windows File Explorer (`Right-click → Extract All…`) and open the `CrewFlashMob-main\skills\` folder. You will see 6 skill folders:
   - `crew\`
   - `crew-plan\`
   - `crew-flashmob\`
   - `crew-mob\`
   - `crew-brainstorm\`
   - `crew-teams\`
3. Zip any skill folder you want (for example, right-click the **`crew-brainstorm`** folder itself → **Compress to ZIP file**).
   > **Important ZIP structure rule:** The `.zip` **must** contain the skill folder as its single root directory — NOT `SKILL.md` loose at the top level of the archive:
   > ```text
   > crew-brainstorm.zip
   > └── crew-brainstorm/
   >     ├── SKILL.md
   >     └── agents/openai.yaml
   > ```
   > If you select the files *inside* the folder and zip them flat, Claude Desktop will reject or ignore the upload.
4. In **Claude Desktop**:
   - Open **Customize → Skills** (or inside **Cowork → Plugins / Skills**).
   - Click **Add / Upload Skill** and select your `.zip` file(s) (start with `crew-brainstorm.zip` and `crew.zip`, or upload all 6).
   - *(Optional)* Enable **Code Execution / File Creation** in Claude Desktop settings if you want Claude to write `.crew/brainstorm/<slug>/ideas.md` artifacts in Cowork.
5. *(Optional — individual Crew personas)* Repeat the same steps for any of the 16 public persona repos under `https://github.com/openasocket/` (`NeckBeard`, `RainMaker`, `PropellerHead`, `Hipster`, `EdgeLord`, etc.) by zipping their `skills/<persona>/` folder.

### Option B: In-App Claude Plugin Marketplace (Claude Desktop "Code" Tab / Claude Code)

Because CrewFlashMob ships a native `.claude-plugin/marketplace.json`, users on Claude Desktop's **Code** tab (or Claude Code CLI) can install the full plugin directly inside Claude without running `git clone` or Node scripts:

```text
/plugin marketplace add openasocket/CrewFlashMob
/plugin install crew-flashmob@crew-flashmob
```

- Plugins installed on your Claude account automatically sync between Claude Desktop and Claude Code when signed into the same account.
- If you later install Node.js `>= 18` (see Scenario 2), the deterministic `crew-flashmob` CLI unlocks automatically.

---

## Scenario 2: Windows — PowerShell (Full CLI + All 16 Personas)

Use this path on Windows 10/11 when you want the full zero-dependency CLI (`crew-flashmob.cmd`), automatic sync across Claude Desktop's Code tab / Claude Code / Codex / Cursor / Antigravity / Gemini, and all 16 public Crew personas.

### Step 1: Install Node.js LTS and Git (if not already installed)

Open **PowerShell** (Start Menu → type `PowerShell`) and run:

```powershell
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id Git.Git
```

**Close and reopen PowerShell** so `node` and `git` are loaded onto your `PATH`, then confirm:

```powershell
node -v    # must print v18.x or newer (v22 LTS recommended)
git --version
```

### Step 2: Create `%USERPROFILE%\.local\bin` and Add It to Your User `PATH`

`scripts/install-all.js` writes `crew-flashmob.cmd` and `crew-mob.cmd` into `%USERPROFILE%\.local\bin` **only when that directory exists**. Creating it first ensures `crew-flashmob` works from any terminal:

```powershell
$binDir = Join-Path $env:USERPROFILE ".local\bin"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ';' | Where-Object { $_ -eq $binDir })) {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$binDir", "User")
  $env:Path = "$env:Path;$binDir"
}
```

### Step 3: Clone & Install CrewFlashMob + All 16 Public Crew Personas

*(Commands are on separate lines so they work identically in both Windows PowerShell 5.1 and PowerShell 7+.)*

```powershell
git clone https://github.com/openasocket/CrewFlashMob.git
Set-Location CrewFlashMob
node scripts/install-personas.js
```

Or install only the **Founding 5** or **CrewFlashMob alone**:

```powershell
node scripts/install-personas.js --founding-5
# or CrewFlashMob only:
node scripts/install-all.js
```

### Step 4: Verify on Windows

Open a fresh PowerShell window and run:

```powershell
crew-flashmob --version
crew-flashmob doctor
crew-flashmob microspark status
```

*(If `crew-flashmob` is not recognized yet, run `node bin\crew-flashmob.js doctor` from the cloned repo and verify `%USERPROFILE%\.local\bin` is in your User `PATH`.)*

---

## Scenario 3: Locked-Down, Corporate (No Admin), or Offline Windows

If your Windows machine blocks `winget`, Chocolatey, admin elevation, or `git`:

1. **No Git? Download the ZIP instead:**
   - Download `https://github.com/openasocket/CrewFlashMob/archive/refs/heads/main.zip` and extract it to `%USERPROFILE%\Tools\CrewFlashMob`.
2. **No Admin Rights for Node.js? Use the Official Portable Node.js ZIP:**
   - Download the **Windows Binary (.zip)** (`win-x64` or `win-arm64`) from `https://nodejs.org/en/download`.
   - Extract it to `%LOCALAPPDATA%\Programs\nodejs` (no administrator privileges required).
   - Add `%LOCALAPPDATA%\Programs\nodejs` to your **User** `PATH` (not System `PATH`):
     ```powershell
     $nodeDir = Join-Path $env:LOCALAPPDATA "Programs\nodejs"
     $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
     if (-not ($userPath -split ';' | Where-Object { $_ -eq $nodeDir })) {
       [Environment]::SetEnvironmentVariable("Path", "$userPath;$nodeDir", "User")
       $env:Path = "$env:Path;$nodeDir"
     }
     node -v
     ```
3. **Install CrewFlashMob Locally Without Network Pulls:**
   ```powershell
   Set-Location "$env:USERPROFILE\Tools\CrewFlashMob"
   node scripts/install-all.js --no-pull
   ```
   *(If you only have Claude Desktop with no CLI harness detected yet, use [Scenario 1A](#option-a-upload-skills-directly-in-claude-desktop--cowork-zero-terminal-zero-node) for the UI skills and run `node bin\crew-flashmob.js ...` locally when you need the CLI.)*
4. **Air-Gapped / Enclave Operation:**
   Set `CREW_ENCLAVE=1` and verify offline readiness:
   ```powershell
   $env:CREW_ENCLAVE = "1"
   node bin\crew-flashmob.js doctor --enclave --json
   ```

---

## Scenario 4: Windows WSL2 vs. Native Windows

Install CrewFlashMob in **the same OS environment where your AI harness runs**:

| Where Your Harness Runs | Where to Run the Installer | Config / Plugin Root |
| :--- | :--- | :--- |
| **Claude Desktop / Cursor / Codex on Windows host** | **Windows PowerShell** (Scenario 2) | `%USERPROFILE%\.claude`, `%USERPROFILE%\.cursor`, `%USERPROFILE%\.codex`, `%USERPROFILE%\.config\crew` |
| **Claude Code / Codex / Antigravity / Gemini inside WSL2** | **WSL2 bash** (Scenario 5) | `~/.claude`, `~/.codex`, `~/.gemini`, `~/.config/crew` (inside Linux `$HOME`) |

- **Avoid cross-filesystem symlinks across `/mnt/c`:** Keep your repo clone and config directory inside the Linux filesystem (`~/dev/CrewFlashMob`) when using WSL2, or inside the Windows filesystem (`%USERPROFILE%\dev\CrewFlashMob`) when using native Windows.
- CrewFlashMob resolves `$CREW_CONFIG_DIR` consistently to `~/.config/crew` on macOS/Linux/WSL2 and `%USERPROFILE%\.config\crew` on Windows (never `%APPDATA%\crew`), keeping `microspark.json`, `model-profiles.json`, and `registry/` portable.

---

## Scenario 5: macOS & Linux One-Command Install

### Prerequisites

- Node.js `>= 18` (`node -v`)
- `git` (for `install-personas.js`; optional if downloading a tarball/ZIP and running `install-all.js --no-pull`)
- At least one supported harness installed (`agy`, `claude`, `codex`, `grok`, Cursor (`~/.cursor`), `gemini`, `copilot`, `pi`/`omp`, `opencode`/`kilo`)

### Install CrewFlashMob + All 16 Public Crew Personas (Recommended)

```bash
git clone https://github.com/openasocket/CrewFlashMob.git && cd CrewFlashMob && node scripts/install-personas.js
```

Equivalent via `install-all.js` or `npm`:

```bash
node scripts/install-all.js --with-personas     # CrewFlashMob + all 16 personas
node scripts/install-all.js --founding-5        # CrewFlashMob + Founding 5
# or:
npm run install:personas
npm run install:founding5
npm run update:personas   # pull latest & re-sync all 16 personas + CrewFlashMob
npm run personas:status   # check local checkouts, versions, and Crew registry
```

Choose **All 16**, **Founding 5**, **any custom selection**, or an **interactive picker**:

```bash
node scripts/install-personas.js --all-personas
node scripts/install-personas.js --founding-5
node scripts/install-personas.js --preset executive
node scripts/install-personas.js --persona neckbeard,edgelord,tinfoil,cipherpunk --harness claude,codex,antigravity
node scripts/install-personas.js --founding-5 --persona tinfoil,cipherpunk,pacemaker
node scripts/install-personas.js --interactive
node scripts/install-personas.js --dry-run
```

`scripts/install-personas.js` clones/updates all **16** public persona repositories under `openasocket/` (`NeckBeard`, `RainMaker`, `EdgeLord`, `PropellerHead`, `Hipster`, `HeadHoncho`, `InfraSmith`, `StoryTeller`, `CloutChaser`, `UserChamp`, `RedLine`, `MeasureUp`, `DealMaker`, `PaceMaker`, `TinFoil`, `CipherPunk`) into `~/.local/share/crew-flashmob/repos` (or detects existing sibling checkouts alongside `CrewFlashMob`; override with `--repos-dir <path>` or `CREW_PERSONAS_DIR`) and runs each repo's `scripts/install-all.js`. It is 100% standalone and never requires the Crew desktop app.

### Install CrewFlashMob Only

```bash
node scripts/install-all.js
```

---

## Scenario 6: Multiple Claude Profiles & Isolated Homes

- **Custom Claude config directory:** Set `CLAUDE_CONFIG_DIR` (e.g., `~/.claude-work` or `C:\Users\<you>\.claude-work`) before running `install-all.js`. By default, `install-all.js` syncs `~/.claude` and any detected sibling `.claude-*` profiles automatically.
- **Isolated Antigravity / agent profile `$HOME`:** If your shell runs inside an isolated profile directory (such as `~/.crew-homes/<profile>`), prefix install commands with your real user `HOME` so host `~/.claude`, `~/.gemini`, and `~/.local/bin` are updated:
  ```bash
  HOME=/Users/<you> node scripts/install-personas.js --update --all-harnesses
  ```

---

## Installer Options Reference

```text
--dry-run                             Inspect detected harnesses without writing files
--with-personas                       Also clone/update and sync all 16 public Crew personas (alias: --all-personas)
--founding-5                          Sync the Founding 5 build squad (NeckBeard, RainMaker, EdgeLord, PropellerHead, Hipster)
--preset <name>                       Select a preset (all, founding-5, executive, build, ops, growth); composable with --persona
--persona <slug[,slug...]>            Sync specific public Crew persona(s) or preset (repeatable/CSV; alias: --personas)
-i, --interactive                     Interactively choose All 16, Founding 5, or a custom persona selection (TTY)
--personas-only                       (install-personas.js) Skip CrewFlashMob itself; only sync selected personas
--repos-dir <path>                    Directory for cloned public persona repos (env: CREW_PERSONAS_DIR)
--status, --list                      (install-personas.js) Inspect local checkouts, versions, and registry status
--harness <id[,id...]>                Limit install to specific harness(es) (repeatable/CSV; alias: --harnesses): claude, codex, copilot, grok, antigravity, gemini, pi, opencode, cursor
--all-harnesses                       (install-personas.js) Sync all detected harnesses (default)
--antigravity-mode=<skills|agents>    Antigravity billing mode (default: skills for 1x quota; env: CREW_ANTIGRAVITY_MODE=skills|agents)
--antigravity-skills                  Shorthand for --antigravity-mode=skills (1x default)
--antigravity-agents                  Shorthand for --antigravity-mode=agents (reversible rollback)
--mirror-skills                       Also copy skills into ~/.<harness>/skills/ for Claude Code, Codex, Grok, and Cursor (off by default to prevent duplicates)
--no-bin-link                         Skip creating ~/.local/bin/crew-flashmob and crew-mob executable shims (.cmd on Windows)
--no-pull                             Skip git pull --ff-only before syncing
--json                                Emit machine-readable JSON summary
-h, --help                            Show usage
```

> **Plugin-only default (no duplicate skills):** **Claude Code**, **OpenAI Codex**, **Grok CLI**, and **Cursor** default to plugin-only installs and automatically prune stale standalone `crew*` duplicates from `~/.<harness>/skills/` unless you explicitly pass `--mirror-skills`.

---

## Where Files Are Installed

| Harness | macOS / Linux / WSL2 | Windows (`%USERPROFILE%`) |
| :--- | :--- | :--- |
| **Claude Desktop (Chat / Cowork UI)** | Uploaded via **Customize → Skills** / **Cowork → Plugins** (account-managed) | Uploaded via **Customize → Skills** / **Cowork → Plugins** (account-managed) |
| **Claude Code / Desktop Code Tab** | `~/.claude/plugins/{marketplaces,cache}/crew-flashmob/` (or `$CLAUDE_CONFIG_DIR`) | `%USERPROFILE%\.claude\plugins\{marketplaces,cache}\crew-flashmob\` |
| **Antigravity CLI (`1×` skills-only)** | `~/.gemini/config/plugins/crew-flashmob/` + `rules/AGENTS.md` + fenced block in `~/.gemini/GEMINI.md` | `%USERPROFILE%\.gemini\config\plugins\crew-flashmob\` + `%USERPROFILE%\.gemini\GEMINI.md` |
| **OpenAI Codex** | `~/.codex/plugins/cache/crew-flashmob/` + `~/.codex/config.toml` (or `$CODEX_HOME`) | `%USERPROFILE%\.codex\plugins\cache\crew-flashmob\` + `%USERPROFILE%\.codex\config.toml` |
| **Grok CLI** | `~/.grok/installed-plugins/crew-flashmob-local/` + `~/.grok/config.toml` | `%USERPROFILE%\.grok\installed-plugins\crew-flashmob-local\` |
| **Gemini CLI** | `~/.gemini/extensions/crew-flashmob/` | `%USERPROFILE%\.gemini\extensions\crew-flashmob\` |
| **Cursor** | `~/.cursor/plugins/crew-flashmob/` | `%USERPROFILE%\.cursor\plugins\crew-flashmob\` |
| **GitHub Copilot CLI** | `~/.copilot/plugins/crew-flashmob/` (or `$COPILOT_HOME`) | `%USERPROFILE%\.copilot\plugins\crew-flashmob\` |
| **Pi / Oh My Pi** | `~/.pi/agent/skills/crew*` | `%USERPROFILE%\.pi\agent\skills\crew*` |
| **OpenCode** | `~/.config/opencode/skills/crew*` | `%USERPROFILE%\.config\opencode\skills\crew*` |
| **Shared Crew Config & Registry** | `$CREW_CONFIG_DIR` (default `~/.config/crew/`: `microspark.json`, `model-profiles.json`, `registry/`) | `$CREW_CONFIG_DIR` (default `%USERPROFILE%\.config\crew\`) |
| **CLI on PATH** | `~/.local/bin/crew-flashmob` & `~/.local/bin/crew-mob` (when `~/.local/bin` exists) | `%USERPROFILE%\.local\bin\crew-flashmob.cmd` & `crew-mob.cmd` (when `%USERPROFILE%\.local\bin` exists) |

---

## Optional Local CLI Tools (`scripts/install-tools.js`)

CrewFlashMob runs zero-dependency out of the box and **never auto-installs system binaries**. When you want optional local graph, context-compression, or SQLite/JSON CLIs (`crew-graph`, `sloptimize`/`st`, `jq`, `sqlite3`), inspect and install them explicitly with [`scripts/install-tools.js`](scripts/install-tools.js):

```bash
# Read-only status check (human-readable or <= 8 KiB JSON)
npm run tools:check
node scripts/install-tools.js --check --json

# Preview exact non-shell install commands without changing anything
npm run tools:dry-run
node scripts/install-tools.js --dry-run --platform win32 --json

# Install all supported tools, one category (graph|context|telemetry|all), or specific tools
npm run install:tools
node scripts/install-tools.js --tools crew-graph,sloptimize,jq,sqlite3
node scripts/install-tools.js --category telemetry --no-sudo --fail-fast
```

Security posture of [`scripts/install-tools.js`](scripts/install-tools.js):
- Strict `shell: false` argv arrays everywhere — zero `curl | sh`, `wget | sh`, `irm | iex`, or `bash -c` pipes.
- Scrubbed child environment stripping `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `GIT_SSH_COMMAND`, `GIT_EXEC_PATH`, and ambient secret variables.
- Cross-platform recipes for macOS (`brew`/`cargo`), Linux (`apt`/`dnf`/`pacman`/`brew`/`cargo`), and Windows (`winget`/`scoop`/`choco`/`cargo`, resolving `.cmd` shims safely to sibling regular `.ps1` files), with explicit `manual-required` guidance when no safe package manager is present.
- Unknown flags, categories, tool IDs, or platforms fail closed with exit code `2`.

---

## Updating, Doctor & Clean Uninstall

### Update Everything

```bash
# macOS / Linux / WSL2
cd CrewFlashMob && git pull --ff-only && npm run update:personas
```

```powershell
# Windows PowerShell
Set-Location CrewFlashMob
git pull --ff-only
npm run update:personas
```

### Readiness Doctor (`<= 8 KiB` JSON)

```bash
crew-flashmob doctor
crew-flashmob doctor --json
crew-flashmob doctor --enclave --json   # verify offline/enclave-safe operation
```

`doctor` checks your detected runtime harness, Antigravity `1×` skills-only cleanliness, local CLI availability (`crew-graph`, `st`, `jq`, `sqlite3`, optional `crew`), `.crew/graph.json` freshness, `.local/wave-telemetry.sqlite` status, Micro-Spark config health, and offline dataset readiness.

- **Offline Crew Datasets (`$CREW_CONFIG_DIR/datasets/`):** When the full `crew` CLI is installed, you can sync offline datasets such as `litellm-model-pricing` (`crew datasets sync --dataset litellm-model-pricing`). [`lib/crew-infra.js`](lib/crew-infra.js) loads verified bundles strictly on demand with `O_NOFOLLOW` + SHA-256 verification and zero network I/O, and falls back gracefully to built-in cost estimates when absent.
- **Read-Only MCP Connectors (`INV-16`):** External MCP connectors validated by [`lib/crew-infra.js`](lib/crew-infra.js) require environment-variable-only authentication, stay read-only by default, block under `CREW_ENCLAVE=1`, and fence external payloads in `<untrusted_external_human_data>`.
- **Auto-Discovery Metadata:** [`crew-persona.json`](crew-persona.json) declares repo-contained relative `"tooling"` paths while keeping all 6 skills (`/crew`, `/crew-plan`, `/crew-flashmob`, `/crew-mob`, `/crew-brainstorm`, `/crew-teams`) in strict standby mode (`disable-model-invocation: true`, `description <= 140` UTF-8 bytes). See [`SPEC.md`](SPEC.md) for full details.

### Uninstall

- **Claude Desktop (UI uploads):** Open **Customize → Skills** (or **Cowork → Plugins**) and remove the uploaded skill(s).
- **Claude Code / Code tab:** Run `/plugin uninstall crew-flashmob@crew-flashmob` (or remove `~/.claude/plugins/{marketplaces,cache}/crew-flashmob`).
- **CLI shims & registry:** Delete `~/.local/bin/crew-flashmob*` and `~/.local/bin/crew-mob*` (`.cmd` on Windows), plus `$CREW_CONFIG_DIR/registry/personas/flashmob.json` and the cloned repos directory (`~/.local/share/crew-flashmob/repos`).

---

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| **Claude Desktop rejects `.zip` skill upload** | `SKILL.md` was zipped flat at the archive root without an enclosing folder | Re-zip the **`crew-brainstorm/` folder itself** (so the archive contains `crew-brainstorm/SKILL.md`), not the files inside it. |
| **`crew-flashmob` is not recognized on Windows** | `%USERPROFILE%\.local\bin` did not exist when `install-all.js` ran, or is not on User `PATH` | Run Step 2 of [Scenario 2](#step-2-create-userprofilelocalbin-and-add-it-to-your-user-path), re-run `node scripts/install-all.js`, and open a new PowerShell window. |
| **`The token '&&' is not a valid statement separator`** | Running bash `&&` commands inside Windows PowerShell 5.1 | Run each command on its own line (as shown in [Scenario 2](#scenario-2-windows--powershell-full-cli--all-16-personas)) or use PowerShell 7 (`pwsh`). |
| **`node: command not found` / Node `< 18`** | Node.js is missing or older than v18 | Use [Scenario 1](#scenario-1-windows--macos--claude-desktop-only-no-nodejs) (no Node needed for Claude Desktop skills), or install Node LTS via `winget install -e --id OpenJS.NodeJS.LTS` / portable ZIP ([Scenario 3](#scenario-3-locked-down-corporate-no-admin-or-offline-windows)). |
| **Installer says `0 harnesses detected` on Windows** | Only Claude Desktop Chat/Cowork is installed (`%USERPROFILE%\.claude` doesn't exist yet) | Use [Scenario 1A](#option-a-upload-skills-directly-in-claude-desktop--cowork-zero-terminal-zero-node) (Skill ZIP upload) or open Claude Desktop's **Code** tab once so `%USERPROFILE%\.claude` initializes, then re-run `node scripts/install-all.js`. |
| **Duplicate `/crew` or persona commands appear** | Old manual copies in `~/.<harness>/skills/` alongside plugin installs | Re-run `node scripts/install-all.js` (without `--mirror-skills`) to prune stale standalone copies automatically. |
| **Installer fails with `Refused symlink`** | A target config/plugin path or ancestor directory is a symlink (fail-closed security guard) | Replace the symlink with a regular directory/file or point the harness override env (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CREW_CONFIG_DIR`) at the canonical directory. |
