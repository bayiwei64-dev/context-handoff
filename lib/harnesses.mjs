import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HARNESS_META = {
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity (反重力)',
    shortLabel: 'Antigravity',
    supportsNativeWindowSpawn: true,
    supportsMcpAppUi: true,
    defaultContextWindow: 1000000,
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude Code',
    supportsNativeWindowSpawn: true,
    supportsMcpAppUi: false,
    defaultContextWindow: 1000000,
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    shortLabel: 'Codex',
    supportsNativeWindowSpawn: true,
    supportsMcpAppUi: false,
    defaultContextWindow: 272000,
  },
  generic: {
    id: 'generic',
    label: 'Generic MCP Harness',
    shortLabel: 'Generic',
    supportsNativeWindowSpawn: false,
    supportsMcpAppUi: false,
    defaultContextWindow: 256000,
  },
};

const INSTALLED_HARNESSES_CACHE_TTL_MS = 60 * 1000;
let installedHarnessesCache = null;
let installedHarnessesCacheAt = 0;

function commandExists(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(probe, [cmd], { stdio: 'ignore', windowsHide: true });
  return res.status === 0;
}

/**
 * Detect which harness is actively hosting this process right now.
 */
export function detectActiveHarness({ explicitHarness, hookPayload, env = process.env } = {}) {
  if (explicitHarness && explicitHarness !== 'auto' && HARNESS_META[explicitHarness]) {
    return explicitHarness;
  }

  if (env.CONTEXT_HANDOFF_HARNESS && HARNESS_META[env.CONTEXT_HANDOFF_HARNESS]) {
    return env.CONTEXT_HANDOFF_HARNESS;
  }

  // 1. Inspect hook payload shape if present
  if (hookPayload && typeof hookPayload === 'object') {
    if ('conversationId' in hookPayload || 'transcriptPath' in hookPayload || 'invocationNum' in hookPayload) {
      return 'antigravity';
    }
    if ('session_id' in hookPayload || 'thread_id' in hookPayload || 'transcript_path' in hookPayload || 'hook_event_name' in hookPayload) {
      // Distinguish Codex vs Claude Code hook payloads
      const tp = String(hookPayload.transcript_path || '');
      if ('thread_id' in hookPayload || tp.includes('.codex')) return 'codex';
      return 'claude-code';
    }
  }

  // 2. Inspect runtime environment variables
  if (
    env.ANTIGRAVITY_LS_ADDRESS ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.ANTIGRAVITY_PROJECT_ID ||
    env.ANTIGRAVITY_CSRF_TOKEN
  ) {
    return 'antigravity';
  }
  if (env.CLAUDE_CODE || env.CLAUDE_PROJECT_DIR || env.CLAUDE_SESSION_ID || env.ANTHROPIC_CLAUDE_CODE) {
    return 'claude-code';
  }
  if (env.CODEX_HOME || env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CLI_VERSION) {
    return 'codex';
  }

  // 3. Fallback by plugin installation path
  const pluginRoot = String(env.PLUGIN_ROOT || '');
  if (pluginRoot.includes('.gemini')) return 'antigravity';
  if (pluginRoot.includes('.claude')) return 'claude-code';
  if (pluginRoot.includes('.codex')) return 'codex';

  return 'antigravity';
}

/**
 * Detect all AI coding harnesses installed on the current machine.
 * Results are cached in memory for 60s to avoid repeatedly spawning `where`/`which` on UI refreshes.
 */
export function detectInstalledHarnesses({ force = false } = {}) {
  const now = Date.now();
  if (
    !force &&
    installedHarnessesCache &&
    now - installedHarnessesCacheAt < INSTALLED_HARNESSES_CACHE_TTL_MS
  ) {
    return installedHarnessesCache.map((item) => ({ ...item }));
  }

  const home = os.homedir();
  const found = [];

  const hasAntigravity =
    fs.existsSync(path.join(home, '.gemini', 'config')) ||
    fs.existsSync(path.join(home, '.gemini', 'antigravity')) ||
    commandExists('agy');
  if (hasAntigravity) {
    found.push({
      ...HARNESS_META.antigravity,
      configDir: path.join(home, '.gemini', 'config'),
      pluginDir: path.join(home, '.gemini', 'config', 'plugins', 'context-handoff'),
      installedPlugin: fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'context-handoff', 'plugin.json')),
    });
  }

  const hasCodex = fs.existsSync(path.join(home, '.codex')) || commandExists('codex');
  if (hasCodex) {
    found.push({
      ...HARNESS_META.codex,
      configDir: path.join(home, '.codex'),
      pluginDir: path.join(home, '.codex', 'skills', 'context-handoff'),
      installedPlugin: fs.existsSync(path.join(home, '.codex', 'skills', 'context-handoff', 'SKILL.md')),
    });
  }

  const hasClaude = fs.existsSync(path.join(home, '.claude')) || commandExists('claude');
  if (hasClaude) {
    found.push({
      ...HARNESS_META['claude-code'],
      configDir: path.join(home, '.claude'),
      pluginDir: path.join(home, '.claude', 'context-handoff'),
      installedPlugin: fs.existsSync(path.join(home, '.claude', 'commands', 'handoff.md')),
    });
  }

  installedHarnessesCache = found;
  installedHarnessesCacheAt = now;
  return found.map((item) => ({ ...item }));
}
