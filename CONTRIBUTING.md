# Contributing to Context Handoff

Thank you for your interest in contributing to **Context Handoff**!

## Prerequisites

- **Node.js 18+** (CI tests Node 20 for graceful JSONL fallback and Node 22 for built-in `node:sqlite` read-only support)
- **npm**
- At least one supported AI coding harness if testing end-to-end (Antigravity, OpenAI Codex, or Claude Code)

## Development Setup

```bash
git clone https://github.com/bayiwei64-dev/context-handoff.git
cd context-handoff
npm ci
npm run build
npm test
```

### Useful Scripts

| Command | Description |
| --- | --- |
| `npm run build` | Bundle the MCP App interactive card (`ui/dist/index.html`) |
| `npm test` | Run the automated test & transcript performance benchmark suite |
| `npm run status` | Show installation status across Antigravity, Codex, and Claude Code |
| `npm run install:local` | Install locally for detected harnesses (`node install.mjs --target auto`) |
| `npm run uninstall:local` | Cleanly uninstall local plugin/hooks/MCP registrations |

## Architecture Guidelines

1. **Keep the hot path fast**: `scripts/context-monitor.mjs` executes synchronously before model invocations. Keep imports minimal, avoid spawning external binaries in the hook path, ensure `analyzeTranscript()` stays `< 10 ms` even on multi-megabyte JSONL files, and keep SQLite reads strictly `{ readOnly: true }` and indexed (`< 60 ms` on large Codex DBs).
2. **Respect harness isolation & graceful degradation**: Never mix models or paths from one harness into another. Model discovery must remain dynamic without hardcoding ephemeral model version numbers, and `node:sqlite` usage must always degrade cleanly to JSONL on Node 18/20 (test with `CONTEXT_HANDOFF_DISABLE_SQLITE=1 npm test`).
3. **Never corrupt user config**: Any installer or uninstaller changes to `~/.claude/settings.json` or `~/.codex/` must preserve unrelated user entries and create backups before modifying settings.
4. **No personal paths or secrets**: Never commit user-specific paths, API keys, or local session transcripts.
5. **Cross-platform safety**: Test path quoting, atomic writes, and process spawning (`windowsHide: true` on Windows) for Windows, macOS, and Linux.

## Submitting a Pull Request

1. Fork the repository and create a descriptive branch (`feat/...` or `fix/...`).
2. Add or update tests in `scripts/test-hook.mjs` covering your changes.
3. Run `npm run build && npm test` and verify everything passes cleanly.
4. Open a Pull Request explaining the problem, root cause, and verification results.
