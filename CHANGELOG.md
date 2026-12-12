# Changelog

All notable changes to **Context Handoff** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.1] - 2026-12-12

### Fixed
- **Windows `.cmd`/`.bat` Shim Support (`install.mjs` & `lib/models.mjs`)**:
  - Replaced direct `spawnSync` calls for external CLIs (`claude`, `codex`, `npm`, and `agy`) with a cross-platform Windows executable resolver that prioritizes `.exe`/`.com`/`.cmd`/`.bat` over extensionless POSIX shims returned by `where` and invokes `.cmd`/`.bat` shims safely via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` and `cross-spawn`-grade argument escaping (protecting spaces, `&`, `'`, `"`, `%`, and CJK paths without hitting Node CVE-2024-27980 `ENOENT`/`EINVAL`).
  - Surfaced spawn error details (`res.error?.message` / exit code) on non-zero CLI invocations so failed MCP registration or removal is never silently swallowed.
- **Graceful `ignore-scripts=true` Handling (`install.mjs`)**:
  - Checks whether local Vite build sources (`ui/index.html`, `vite.config.js`, and local `vite`) exist before attempting `npm run build:ui` when `ui/dist/index.html` is missing.
  - Exits cleanly with an actionable guide explaining `ignore-scripts=true` and providing exact working commands (`npx --yes --ignore-scripts=false github:bayiwei64-dev/context-handoff` or Option 3 `git clone`) instead of crashing inside Rollup/Vite.
- **Custom Harness Directories (`lib/harnesses.mjs`)**:
  - `detectInstalledHarnesses()` now respects `CODEX_HOME` and `CLAUDE_CONFIG_DIR` environment variables instead of hardcoding `~/.codex` and `~/.claude`, matching `install.mjs` path resolution for `--status` and `--target auto`.

### Changed
- **Node >= 20 Requirement & Lockfile Packaging (`package.json`, `package-lock.json`)**:
  - Updated `engines.node` to `>=20.0.0` to match `@modelcontextprotocol/sdk` / `@hono/node-server` dependencies and CI coverage.
  - Added `package-lock.json` and `assets/preview-card.svg` to `package.json` `"files"` so `npx` runtime installs preserve pinned dependency versions.
- **Cross-Platform Line Endings & Installer UX (`.gitattributes`, `install.mjs`)**:
  - Added `.gitattributes` enforcing LF line endings (`eol=lf`) across source, config, script, markdown, and SVG files to prevent Windows CRLF regressions breaking macOS/Linux shebangs.
  - Printed the ready-to-paste `claude mcp add --scope user context-handoff -- node ...` command when `claude` CLI is not in `PATH` (or if `claude mcp add` fails).
  - Added a clear hint when `--target auto` detects zero installed harnesses and defaults to Antigravity, pointing Claude Code and Codex users to `--target claude-code` / `--target codex`.

## [1.3.0] - 2026-12-10

### Added
- **Silent Compaction Radar (静默压缩雷达)**:
  - Automatically detects unexpected background context compaction across harnesses using both structural compaction markers (`compact_boundary`, `isCompactSummary`, `contextCompaction`, `CORTEX_STEP_TYPE_CHECKPOINT`, compaction `CHECKPOINT`) and exact high-water mark sudden-drop tracking (`>= 60k` tokens dropping by `>= 25%` and `>= 30k` tokens) while keeping 5 MB `analyzeTranscript(fast)` scans under ~2 ms.
  - **Zero-False-Positive `/rewind` & Manual `/compact` Guards**: tracks monotonic transcript progress (`latestStepIndex || totalSteps || transcriptBytes`) so `/rewind` rollbacks never trigger false alerts, ignores user-initiated `/compact` commands, and deduplicates repeat alerts at the same progress watermark.
  - **Interactive Alert Banner & 1-Click Adaptive Pre-Emptive Threshold**: when silent compaction is detected, Antigravity pops up a high-contrast radar banner showing the exact drop (`from → to`, `-pct%`), `/rewind` rescue guidance before handoff, a **1-click adaptive button** (`⚡ 阈值下调至 <suggested>（抢跑本次压缩线）`, computed at 80% of pre-compaction tokens rounded down to 8k, floored at 64k), and a dismiss action (`app_dismiss_compaction_alert`).
  - Added `alertOnSilentCompaction` config option (default `true`) with an instant toggle in **⚙️ Settings** (`静默压缩雷达提醒`) and `silent_compaction_detected` trigger support in `show_handoff_prompt` + `rules/AGENTS.md`.
- **One-Line `npx` GitHub Installer**:
  - Added `#!/usr/bin/env node` shebang to `install.mjs`, `"bin": { "context-handoff": "./install.mjs" }`, explicit `"files"` manifest (ensuring built `ui/dist/` is included in `npx` git tarballs), and a safe `prepare` script so users can install, inspect status, or uninstall directly via `npx --yes github:bayiwei64-dev/context-handoff`.
  - Added `--ignore-scripts` to runtime bundle `npm install --omit=dev` inside `install.mjs` so installed plugin directories never attempt to invoke `vite` without devDependencies.
  - Added a tailored **Next steps (30-second quick start)** summary at the end of installation for each installed harness (Antigravity, Claude Code, OpenAI Codex).
- **Beginner-Friendly Bilingual Onboarding (`README.md` & `README.zh-CN.md`)**:
  - Reorganized Quick Start into 3 progressive paths: Ask Your AI (1-sentence zero-terminal install), One-Line `npx` Terminal Install, and Manual / Developer Install.
  - Added a **30-Second First Use** / **装完怎么用（30 秒上手）** guide right below Quick Start.

## [1.2.0] - 2026-12-08

### Added
- **Antigravity Passive Window Switching (`annotations/*.pbtxt`)**:
  - Reads Antigravity's `annotations/*.pbtxt` `last_user_view_time` timestamps so passively clicking between open conversation tabs immediately updates the focused window in the side pane — even without sending a new prompt.
  - Added strict empty-window 0-token guarantee so switching to a brand-new conversation with no transcript yet always shows `0 tokens` instead of leaking an older window's metrics.
- **OpenAI Codex Read-Only SQLite Support (`state_5.sqlite` & `thread_history_1.sqlite`)**:
  - Added a zero-dependency, lazy-loaded `node:sqlite` reader strictly in `{ readOnly: true }` mode with `PRAGMA busy_timeout = 150` and guaranteed `finally` cleanup.
  - Merges modern Codex SQLite threads (where `.jsonl` rollouts may have been migrated away) with `sessions/*.jsonl` and `archived_sessions/*.jsonl`, filtering out subagent/attached child threads automatically.
  - Prioritizes exact per-turn `last_token_usage` + `model_context_window` (never misusing cumulative `threads.tokens_used` or `total_token_usage`), and honestly marks post-compaction `thread_items` byte estimates as `tokenSource: 'estimated'`.
  - Gracefully falls back to `.jsonl` scanning on Node 18/20 without `node:sqlite` (and respects `CONTEXT_HANDOFF_DISABLE_SQLITE=1` for deterministic fallback testing).
- **Claude Code & Codex `cwd`-Aware Multi-Terminal Matching**:
  - Checks runtime session env vars (`CODEX_THREAD_ID`, `CLAUDE_SESSION_ID`) first when no explicit conversation is pinned.
  - Prioritizes sessions matching the active project working directory (`preferredCwd` from MCP `extra._meta`, `CLAUDE_PROJECT_DIR`, or `process.cwd()`, rejecting plugin/home/tmp/root directories and normalizing Windows `\\?\` extended paths) while keeping concurrent sessions from other directories visible in `recentSessions`.
  - Surfaced accurate `focusSource` values (`pinned`, `host-meta`, `env`, `cwd-match`, `user-view`, `activity`) in both MCP tool payloads and the MCP App conversation switcher UI.
- **Installer & CI Release Upgrades**:
  - Updated `install.mjs --status` to report Codex read-only SQLite + JSONL store detection and unified `v1.2.0` banners across `--help`, `--status`, `--dry-run`, and `--uninstall`.
  - Expanded GitHub Actions CI (Ubuntu & Windows × Node 20 & Node 22) to verify both `node:sqlite` mode and explicit `CONTEXT_HANDOFF_DISABLE_SQLITE=1` JSONL fallback plus dry-run uninstall.

### Performance
- Indexed Codex SQLite discovery on real 13.7 MB `state_5.sqlite` + 467 MB `thread_history_1.sqlite` completes in **~45–53 ms** warm (~61 ms cold) end-to-end (`state_5` indexed query ~2.4 ms, `thread_history_1` single-pass indexed aggregation ~27 ms) with zero sequential scans and zero database locks.

### Fixed
- Guarded `ui/main.js` against stale `aux-pane` `callToolResultJson` replays overwriting fresher live `app_get_dashboard` metrics when restoring or switching side-pane views.

## [1.1.0] - 2026-12-08

### Added
- **Live Window Switching & Conversation Selector**:
  - Added `SessionStart` hook alongside `PreInvocation` so opening a new conversation window immediately registers a 0-token session.
  - Added live transcript discovery across Antigravity (`~/.gemini/antigravity*/brain/*`), OpenAI Codex (`~/.codex/sessions/` & `archived_sessions/`), and Claude Code (`~/.claude/projects/`), filtering out background subagent/swarm-worker transcripts by default and extracting clean title snippets.
  - Added a 1-click **Conversation Switcher** dropdown right in the MCP App card header (with snippet/title, token count, and `最新` / `自动跟随最新` support) plus automatic focus/visibility refresh when switching windows.
  - Inspected MCP `extra._meta` for any host-injected conversation/session identifiers.
- **Dynamic Per-Harness Model Picker & Reasoning Effort**:
  - Strictly scoped model discovery to the active harness (never mixing Codex models into Antigravity or vice versa).
  - Removed `pro / flash / flash_lite` tier alias clutter from Antigravity's normal dropdown when live `agy models` discovery succeeds (kept strictly as emergency fallback).
  - Added dynamic **Reasoning Effort** pills (`Low / Medium / High / XHigh / Max / Carbon / Argon / Neon`) adapting to the selected model family, with `inherit` support.
- **Production Installer CLI (`install.mjs`)**:
  - Added `--status` to inspect Antigravity, Codex, and Claude Code installation state.
  - Added `--uninstall` to cleanly remove plugin bundles, MCP registrations, and Claude Code hooks without corrupting other user settings.
  - Added `--dry-run` and multi-target support (`--target auto|all|antigravity|codex|claude-code`).
- **Open-Source Infrastructure**:
  - Added GitHub Actions CI matrix (Ubuntu & Windows × Node 20 & 22).
  - Added `CONTRIBUTING.md`, `CHANGELOG.md`, `engines` constraints, and explicit `zod` dependency.

### Performance
- Rewrote `analyzeTranscript()` with reverse chunked tail-reading + substring pre-filtering (~48× faster on ~10 MB transcripts, `< 5 ms` typical).
- Cached `detectInstalledHarnesses()` and added `windowsHide: true` to child process probes on Windows.
- Defaulted `list_available_models` `forceRefresh` to `false` to prevent 10s blocking stalls from `agy models` unless explicitly requested.
- Optimized Vite single-file production build (`es2022`, `esbuild` minification, `cssMinify`, legal comments stripped).

### Fixed
- Fixed dashboard refreshes corrupting `latestConversationId` in `sessions.json` (read-only refreshes now pass `{ touchLatest: false }`).
- Fixed default `PLUGIN_DATA` fallback path to match Antigravity's `~/.gemini/antigravity/plugin_data/context-handoff`.
- Fixed Codex token measurement accidentally falling back to cumulative `total_token_usage` instead of per-turn `last_token_usage`.
- Fixed Antigravity & Claude Code token parsing accepting 0-token aborted/errored rows, and reset `lastPromptedAtTokens` after context compaction drops.
- Fixed Windows terminal spawning in `spawn-window.mjs` using PowerShell `-EncodedCommand` (UTF-16LE) so spaces, Chinese characters, quotes, `;`, and `&` never break; fixed macOS AppleScript backslash escaping.
- Hardened atomic JSON writes on Windows against transient `EPERM` / `EBUSY` rename contention.

## [1.0.0] - 2026-12-01

### Added
- Initial release of Context Handoff with Antigravity `PreInvocation` hook, MCP App interactive card, structured `handoff` skill, and initial multi-harness installer.
