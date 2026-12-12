<div align="center">

# Context Handoff

**English** | [简体中文](./README.zh-CN.md)

**Stop Context Rot & catch hidden silent compaction before it breaks your flow.** Real-time exact token monitor, Silent Compaction Radar, and one-click structured `HANDOFF.md` + fresh window launcher — built natively for **Antigravity**, **OpenAI Codex**, and **Claude Code**.

[![CI](https://github.com/bayiwei64-dev/context-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/bayiwei64-dev/context-handoff/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-v1.3.1-indigo)](https://github.com/bayiwei64-dev/context-handoff/releases/tag/v1.3.1)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

<br />

![Context Handoff Interactive Card](./assets/preview-card.svg)

</div>

---

## Why Context Handoff?

When an AI coding session stretches across dozens of turns and grows past **256k–500k+ tokens**, **Context Rot** sets in: models forget early constraints, repeat failed debugging loops, slow down, and burn tokens rapidly.

**Context Handoff** keeps your workflow uninterrupted and sharp:

1. **Real-Time Exact Token Monitoring** — tracks true per-turn context usage in milliseconds (`~1.4 ms` reverse tail-read on ~9 MB JSONL logs; `~45–53 ms` warm indexed read-only query on a 467 MB Codex SQLite history database).
2. **Non-Intrusive Threshold & Silent Compaction Alerts** — pops up an interactive MCP App handoff card in Antigravity (or a clear confirmation prompt in Claude Code) when crossing your threshold (default `256k`) **or when Silent Compaction Radar detects a sudden background compaction drop** — never hijacking or spawning windows without your explicit consent.
3. **High-Signal Structured Handoff Document** — distills the session into a crisp, zero-noise handoff brief covering goals, completed milestones, key file changes, hard-won pitfalls, and exact next steps.
4. **One-Click Fresh Window Continuation** — automatically launches a clean new conversation window carrying your chosen **Model** and **Reasoning Effort** to pick up seamlessly where you left off.

---

## Multi-Harness Capability Matrix (Honest & Exact)

| Capability | Antigravity | Claude Code | OpenAI Codex |
| --- | --- | --- | --- |
| **Automatic Context Monitor Hook** | ✅ Native `SessionStart` + `PreInvocation` hooks | ✅ `UserPromptSubmit` hook (safely merged into `~/.claude/settings.json` with automatic `.bak` backup) | ⚙️ MCP + Skill + live read-only SQLite/JSONL inspection (Codex CLI hooks require persistent trust and lack a stable standalone config CLI, so the installer **deliberately does not write** `~/.codex/hooks.json`) |
| **Exact Token Parsing** | ✅ `input_tokens + cache_read_tokens + output_tokens` (skips 0-token aborted rows; auto-resets alert state after compaction drops) | ✅ `input_tokens + cache_creation + cache_read + output_tokens` | ✅ Prioritizes exact per-turn `last_token_usage` + `model_context_window` from `.jsonl` / SQLite (**never misuses** cumulative `total_token_usage` or `threads.tokens_used`); post-compaction `thread_items` byte estimates are explicitly labeled `estimated` |
| **Session Store Discovery** | ✅ `~/.gemini/antigravity*/brain/*` + `annotations/*.pbtxt` | ✅ `~/.claude/projects/**/*.jsonl` (honors `CLAUDE_CONFIG_DIR`) | ✅ **Zero-dep read-only SQLite** (`~/.codex/state_5.sqlite` + `thread_history_1.sqlite` via built-in `node:sqlite` on Node 22+, `{ readOnly: true }`) + `sessions/*.jsonl` / `archived_sessions/*.jsonl` (auto-falls back to JSONL on Node 20; honors `CODEX_HOME`) |
| **Multi-Window Focus & Switching** | ✅ Reads `annotations/*.pbtxt` `last_user_view_time` for **instant passive tab-click syncing** + stale `aux-pane` cache replay guard + strict `0 tokens` for brand-new blank tabs + header conversation switcher | ✅ Honors `CLAUDE_SESSION_ID` first, then prioritizes sessions matching active project `cwd` while keeping other active directories selectable in the switcher | ✅ Honors `CODEX_THREAD_ID` first, then prioritizes threads matching active project `cwd` (normalizing Windows `\\?\` extended paths) and auto-filters background subagent threads |
| **User Interface** | ✅ Native **MCP App interactive card** (inline card + side pane + full panel) | ✅ MCP tools + `/handoff` slash command | ✅ MCP tools + `~/.codex/skills/context-handoff/SKILL.md` |
| **Fresh Window Spawning** | ✅ Native `ConversationService/CreateConversation` | ✅ Opens a new terminal running `claude --model ... --effort ...` (supports `--headless`) | ✅ Opens a new terminal running `codex --model ... -c model_reasoning_effort=...` (supports `--headless`) |
| **Dynamic Model & Reasoning Discovery** | ✅ Live `agy models` discovery (cached locally; hides redundant tier aliases; strictly isolated to Antigravity models) | ✅ Reads `~/.claude/settings.json`, recent usage, and official aliases (`opus` / `sonnet` / `haiku`) | ✅ Reads visible models and `supported_reasoning_levels` from `~/.codex/models_cache.json` |

---

## Key Highlights

- **Silent Compaction Radar & 1-Click Adaptive Pre-Emptive Threshold (`v1.3.0`)**:
  - **Catches Invisible Backend Compaction**: Monitors exact token high-water marks (sudden drops from `>= 60k` by `>= 25%` and `>= 30k` tokens) plus structural compaction markers (`compact_boundary`, `isCompactSummary`, `contextCompaction`, `CORTEX_STEP_TYPE_CHECKPOINT`) to alert you immediately when the host silently compresses history behind the scenes.
  - **Zero-False-Positive `/rewind` & `/compact` Guards**: Tracks monotonic transcript progress (`latestStepIndex` / steps / bytes) so rolling back with `/rewind` never triggers a false alarm, and ignores manual `/compact` commands.
  - **Rescue & Pre-Empt in One Click**: Shows the exact drop (`from → to`, `-pct%`), reminds you that `/rewind` + **One-Click Handoff** can rescue lost constraints, and offers a **1-click adaptive threshold button** (`⚡ Lower threshold to <80% ceiling>`) so your next session prompts *before* backend compaction hits again.
  - > **Pro Tip (Antigravity)**: Antigravity's backend may trigger automatic compaction around **~150k–256k tokens** depending on the model and session. To beat silent compaction proactively, set your threshold to **`128k`** in **⚙️ Settings** — or simply click the **1-click adaptive pre-emptive button** the first time the Silent Compaction Radar fires!
- **Zero-Latency Passive Window Switching & Multi-Terminal Awareness (`v1.2.0`)**:
  - **Antigravity**: Reads `last_user_view_time` from `annotations/*.pbtxt` so simply clicking another open tab syncs the side pane immediately — even before you send a message. Includes a replay guard preventing stale `aux-pane` cached results from overwriting fresh live data, and strictly reports `0 tokens` for newly opened blank conversations.
  - **OpenAI Codex**: Native zero-dependency read-only support for modern Codex SQLite storage (`state_5.sqlite` + `thread_history_1.sqlite`), seamlessly merged and deduplicated with `sessions/*.jsonl` and `archived_sessions/*.jsonl`. Gracefully falls back to JSONL scanning on Node 20 without native addons.
  - **Claude Code & Codex `cwd` Matching**: Binds to `CLAUDE_SESSION_ID` / `CODEX_THREAD_ID` when present, or automatically ranks concurrent terminals by active project `cwd` (labeling focus source clearly as `env`, `cwd-match`, `user-view`, or `activity`) while keeping sessions from other projects accessible in the switcher.
- **Zero-Hardcoding Dynamic Model Picker + Linked Reasoning Effort**:
  - Strictly isolates models per active harness — Codex models never bleed into Antigravity (and vice versa).
  - When live discovery succeeds, Antigravity displays only `Follow current conversation model` + real model families + `Custom model ID`.
  - **Reasoning Effort** pills adapt dynamically to the selected model family (e.g., `Low / Medium / High / XHigh`, `Low / Medium / High`, or `Carbon / Argon / Neon`), and support keeping the current model while only changing reasoning effort.
- **Built for the 1M+ Context Window Era**:
  - Default alert threshold: `256k` (presets: `128k / 256k / 512k / 768k / 1M` + custom).
  - Default reference context window: `1M` (presets: `200k / 512k / 1M / 2M` + custom up to `4M`).
- **Safe Cross-Platform Launching & Non-Destructive Install**:
  - Windows terminal spawning passes arguments via PowerShell UTF-16LE `-EncodedCommand`, completely immune to spaces, CJK titles, quotes, `;`, and `&` shell metacharacters; macOS AppleScript and Linux terminal launchers are similarly escaped and hardened.

---

## Quick Start

**Requirements**: **Node.js >= 20.0.0** (**Node.js 22+** recommended to enable built-in zero-dependency `node:sqlite` read-only queries for modern Codex databases; Node 20 automatically falls back to JSONL scanning) and **Git** (required for Option 2 `npx github:...` and Option 3 `git clone`). Custom **`CODEX_HOME`** and **`CLAUDE_CONFIG_DIR`** paths are detected and honored automatically.

### Option 1 — Ask Your AI (Zero Terminal, Best for Beginners)

Just copy and paste this single sentence into **Antigravity**, **Claude Code**, or **OpenAI Codex**:

```text
Install the context-handoff plugin for me from https://github.com/bayiwei64-dev/context-handoff
```

Your AI assistant will automatically download, build, and install the plugin for your active tool.

### Option 2 — One-Line Terminal Install (Requires Git)

```bash
# Auto-detect installed harnesses (Antigravity / Claude Code / Codex) and install
npx --yes github:bayiwei64-dev/context-handoff

# Check installation, hook, MCP, and Codex SQLite status anytime
npx --yes github:bayiwei64-dev/context-handoff --status

# Non-destructive uninstall (preserves your handoff history, config, and unrelated Claude hooks)
npx --yes github:bayiwei64-dev/context-handoff --uninstall
```

> **Note**: First-time cold `npx` takes **~1–2 minutes** to download dependencies and bundle the interactive UI — don't panic if terminal output pauses briefly while building. If you have `ignore-scripts=true` in `.npmrc` (or an enterprise npm policy), run with `--ignore-scripts=false` (e.g., `npx --yes --ignore-scripts=false github:bayiwei64-dev/context-handoff`) or use Option 3 below.
>
> **Tip**: Pass `--target antigravity`, `--target codex,claude-code`, or `--target all` to install for specific tools, `--dry-run` to preview changes safely, or `--uninstall --purge-data` for a full cleanup including saved handoff history. Custom `CODEX_HOME` and `CLAUDE_CONFIG_DIR` directories are automatically supported.

### Option 3 — Manual / Developer Install

```bash
git clone https://github.com/bayiwei64-dev/context-handoff.git
cd context-handoff
npm install
npm run build

# Auto-detect installed harnesses and install
node install.mjs --target auto
```

<details>
<summary><strong>More local CLI commands (status, dry-run, targeted install, uninstall)</strong></summary>

```bash
# Inspect installation status across all 3 harnesses
node install.mjs --status
# or: npm run status

# Install to specific harness(es) (comma-separated, supports --dry-run preview)
node install.mjs --target antigravity
node install.mjs --target codex,claude-code --dry-run
node install.mjs --target all

# Non-destructive uninstall
node install.mjs --uninstall --target auto
# or: npm run uninstall:local

# Full cleanup including local handoff documents and config
node install.mjs --uninstall --target all --purge-data
```

</details>

---

## 30-Second First Use

Once installed, here is exactly what happens next in each tool:

- **Antigravity**:
  1. Reload or open any conversation (the plugin is auto-discovered).
  2. Click the **`+`** button in the side pane and choose **Context Handoff** to inspect live tokens, switch tracked windows, or customize threshold / target model / reasoning effort in **⚙️ Settings**.
  3. Keep coding normally — when context crosses `256k` tokens (default), an interactive handoff card pops up automatically with **🚀 Save Handoff & Open Fresh Window**, **Snooze**, and **Mute**.
- **Claude Code**:
  1. Keep coding normally — the `UserPromptSubmit` hook automatically alerts you when context crosses `256k` tokens.
  2. Want to hand off manually at any time? Just type **`/handoff`** to distill a structured brief and launch a clean Claude Code terminal.
- **OpenAI Codex**:
  1. Start or continue any Codex session — the MCP server and `context-handoff` skill are already active.
  2. Ask Codex directly in chat (for example: *"Check my current context usage"* or *"Handoff this session to a fresh window"*) to inspect live tokens or launch a fresh Codex window.

---

## Architecture & Workflow

```text
Active AI Conversation (Antigravity / Claude Code / OpenAI Codex)
   │
   ├── Antigravity: SessionStart Hook + annotations/*.pbtxt (last_user_view_time) passive tab tracking
   ├── Claude Code: UserPromptSubmit Hook + CLAUDE_SESSION_ID / cwd-aware matching
   └── OpenAI Codex: Read-only SQLite (state_5 + thread_history_1) + JSONL + CODEX_THREAD_ID / cwd matching
   │
   ▼ PreInvocation / UserPromptSubmit Hook (scripts/context-monitor.mjs)
Reverse chunked tail-read (~1.4 ms on ~9 MB JSONL) -> Exact per-turn token count
   │
   ├─ Below threshold / Snoozed / Muted ──► Silent pass-through (zero interruption)
   │
   └─ Threshold crossed (default 256k tokens)
         │
         ▼ Antigravity renders MCP App interactive card / CLI harness shows confirmation prompt
   ┌──────────────────────────────────────────────────────────────┐
   │  Context Handoff                           [Threshold Alert] │
   │  Window: [⚡ Auto-follow active · Auth Refactor (268.9k)  ▾] │
   │  268.9k tokens (exact)       Threshold 256k · 100% of limit  │
   │  [🚀 Save Handoff & Open Fresh Window] [Snooze +128k] [Mute] │
   └──────────────────────────────────────────────────────────────┘
         │ User confirms
         ▼ handoff Skill
   1. Distills high-signal structured handoff brief -> saves via save_handoff_doc
   2. Runs scripts/spawn-window.mjs with resolved Model & Reasoning Effort
   3. Clean new conversation window resumes the task immediately
```

---

## Configuration Reference

Changes made in the Antigravity card's **⚙️ Settings** drawer take effect immediately and are atomically persisted to `config.json` in each harness's plugin data directory:

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable or pause automatic threshold monitoring |
| `alertOnSilentCompaction` | `true` | Enable **Silent Compaction Radar** alerts with `/rewind` rescue tips and 1-click adaptive pre-emptive threshold |
| `thresholdTokens` | `256000` | Alert threshold in tokens (`128k / 256k / 512k / 768k / 1M` or custom; set `128k` to pre-empt Antigravity's ~150k–256k backend compaction) |
| `contextWindowTokens` | `1000000` | Reference context window size (`200k / 512k / 1M / 2M` or custom up to `4M`) |
| `snoozeStepTokens` | `128000` | Token increment added when clicking **Snooze** |
| `minRepromptGapTokens` | `64000` | Minimum token growth before prompting again in the same session |
| `defaultModel` | `inherit` | Target model family for newly spawned windows (defaults to current conversation model) |
| `defaultReasoningEffort` | `inherit` | Target reasoning effort (dynamically adapts to the selected model; defaults to inherit) |
| `saveWorkspaceCopy` | `true` | Also writes `.context-handoff/HANDOFF.md` inside the active workspace |
| `autoArchiveOld` | `false` | Automatically archive the old Antigravity conversation after handoff |

---

## Measured Benchmarks

Both the synchronous hook hot path and multi-window discovery are benchmarked against real production data:

| Scenario | Measured Latency | Optimization |
| --- | --- | --- |
| **Exact Transcript Tail Parse** (~9 MB JSONL) | **~1.4 ms** (**40×+** faster) | `analyzeTranscript()` reverse chunked tail-read (`128 KB → 512 KB → 2 MB → 8 MB`) + substring pre-filtering |
| **Codex `state_5.sqlite` Indexed Query** (13.7 MB real DB) | **~2.4 ms** | Ordered scan via `idx_threads_updated_at_ms` — zero temp B-trees, zero locks |
| **Codex `thread_history_1.sqlite` Aggregation** (467 MB real DB) | **~26.8 ms** | Single-pass indexed aggregation via `idx_thread_items_page(thread_id, rollout_ordinal)` — no full-table scan |
| **Codex End-to-End 12-Thread Discovery** (13.7 MB + 467 MB DBs) | **~45–53 ms** warm / **~61 ms** cold | Strict `{ readOnly: true }` + `PRAGMA busy_timeout = 150` + deterministic `finally` connection close |
| **Model & Harness Discovery** | **< 1 ms** (cache hit) | Local model cache (on-demand `↻ Scan` refresh) + 60s in-memory TTL + `windowsHide: true` on Windows |

---

## Project Structure

```text
context-handoff/
├── plugin.json                 # Antigravity plugin manifest (v1.3.1)
├── hooks.json                  # SessionStart + PreInvocation hook definitions
├── mcp_config.json             # MCP Server launch configuration
├── assets/
│   ├── logo.svg                # Plugin icon
│   ├── preview-card.svg        # README interactive card preview
│   └── social-preview.svg      # GitHub social preview banner
├── lib/
│   ├── harnesses.mjs           # Multi-harness detection & cached probes
│   ├── models.mjs              # Harness-isolated dynamic model & reasoning discovery
│   └── store.mjs               # Config, state, Antigravity passive view tracking, Codex read-only SQLite & fast JSONL parser
├── scripts/
│   ├── context-monitor.mjs     # Cross-harness context monitor hook
│   ├── spawn-window.mjs        # Cross-harness fresh window launcher (UTF-16LE safe escaping)
│   └── test-hook.mjs           # Automated test & benchmark suite (18 assertions)
├── server/mcp-server.mjs       # MCP Server + MCP App resources & tools
├── skills/handoff/SKILL.md     # Universal structured handoff & continuation skill
├── rules/AGENTS.md             # Threshold alert coordination rules
├── ui/                         # Interactive MCP App card frontend (Vite single-file build)
├── install.mjs                 # Cross-harness install / status / non-destructive uninstall CLI
└── .github/workflows/ci.yml    # Ubuntu & Windows (Node 20 & 22) CI matrix
```

---

## Local Testing & CI

```bash
npm run build
npm test

# Optional: simulate Node 20 without node:sqlite and without agy CLI
CONTEXT_HANDOFF_DISABLE_AGY_CLI=1 CONTEXT_HANDOFF_DISABLE_SQLITE=1 npm test
```

GitHub Actions automatically runs across **Ubuntu** and **Windows** on both **Node 20** (verifying graceful JSONL fallback without `node:sqlite`) and **Node 22** (verifying built-in `node:sqlite` + explicit disabled-SQLite fallback), along with build, installer `--status`, and `--dry-run` install/uninstall checks.

---

## FAQ

<details>
<summary><strong>1. How does Context Handoff track my active window when multiple tabs or terminals are open?</strong></summary>

- **Antigravity**: Combines the `SessionStart` hook with live `last_user_view_time` reads from `annotations/*.pbtxt` (automatically excluding background subagents). Simply clicking into another existing conversation tab syncs the side pane immediately, while switching to a freshly opened blank tab strictly shows `0 tokens`.
- **Claude Code & OpenAI Codex**: Checks runtime environment variables (`CLAUDE_SESSION_ID` / `CODEX_THREAD_ID`) first. When unset, sessions matching your current project `cwd` are ranked first while concurrent sessions in other directories remain one click away in the dropdown switcher.
</details>

<details>
<summary><strong>2. Will Codex support fail on Node.js 20 (where built-in <code>node:sqlite</code> is unavailable)?</strong></summary>

No. `node:sqlite` is lazy-loaded with zero native dependencies. On Node 20 it silently falls back to scanning `~/.codex/sessions/*.jsonl` and `archived_sessions/*.jsonl` without crashing or requiring compilation. Upgrading to **Node.js 22+** automatically unlocks read-only indexed support for `state_5.sqlite` and `thread_history_1.sqlite`.
</details>

<details>
<summary><strong>3. Why didn't a brand-new model appear in the dropdown immediately?</strong></summary>

To keep the side pane opening in milliseconds, discovered models are cached locally. Click the **↻ Scan** button next to the model picker in **⚙️ Settings** to refresh live models on demand — or choose `✎ Enter custom model ID…` for any preview/custom model.
</details>

<details>
<summary><strong>4. Where are handoff documents and settings stored, and does uninstall delete them?</strong></summary>

- **Antigravity**: `~/.gemini/antigravity/plugin_data/context-handoff/`
- **OpenAI Codex**: `${CODEX_HOME:-~/.codex}/plugin-data/context-handoff/` (`CODEX_HOME` is supported automatically)
- **Claude Code**: `${CLAUDE_CONFIG_DIR:-~/.claude}/plugin-data/context-handoff/` (`CLAUDE_CONFIG_DIR` is supported automatically)
- When `saveWorkspaceCopy` is enabled, a copy is also saved to `<workspace>/.context-handoff/HANDOFF.md`.

`node install.mjs --uninstall` **preserves** your handoff history and configuration by default; pass `--purge-data` explicitly if you want them removed.
</details>

<details>
<summary><strong>5. What happens when a conversation is silently compacted in the background?</strong></summary>

Two things happen automatically:
1. **Silent Compaction Radar** (`alertOnSilentCompaction: true`) detects the unexpected drop (while ignoring `/rewind` rollbacks and manual `/compact`), pops up an alert showing `from → to (-pct%)` with `/rewind` rescue guidance, and offers a **1-click adaptive button** to lower your threshold below the observed compaction ceiling (e.g., `172k → 136k` or `128k`) so future sessions hand off *before* silent compaction occurs.
2. The monitor automatically resets `lastPromptedAtTokens` so future threshold alerts continue to fire reliably as context grows again.
</details>

---

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for the full release history.

## Contributing & License

Issues and Pull Requests are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) first.

Released under the [MIT License](./LICENSE).
