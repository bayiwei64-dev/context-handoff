#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstalledHarnesses } from './lib/harnesses.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();

function parseArgs(argv) {
  const args = {
    target: 'auto',
    dryRun: false,
    status: false,
    uninstall: false,
    purgeData: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--status') {
      args.status = true;
    } else if (token === '--uninstall') {
      args.uninstall = true;
    } else if (token === '--purge-data') {
      args.purgeData = true;
    } else if (token === '--target' && argv[i + 1]) {
      args.target = argv[i + 1];
      i += 1;
    } else if (token.startsWith('--target=')) {
      args.target = token.slice('--target='.length);
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    }
  }
  return args;
}

const WIN_CMD_META_RE = /([()[\]%!^"`<>&|;, *?])/g;
const WIN_ARG_NEEDS_QUOTE_RE = /[\s"()[\]%!^`<>&|;, *?]/;
const WIN_BATCH_EXT_RE = /\.(cmd|bat)$/i;
const WIN_EXEC_EXTS = ['.com', '.exe', '.bat', '.cmd'];

function escapeWinCmdCommand(cmd) {
  return String(cmd).replace(WIN_CMD_META_RE, '^$1');
}

function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (!s) return '""';
  if (!WIN_ARG_NEEDS_QUOTE_RE.test(s)) return s;
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

function isFileSync(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function getWindowsExecExts() {
  const raw = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const ordered = [];
  for (const part of raw.split(';')) {
    const ext = part.trim().toLowerCase();
    if (WIN_EXEC_EXTS.includes(ext) && !ordered.includes(ext)) {
      ordered.push(ext);
    }
  }
  for (const ext of WIN_EXEC_EXTS) {
    if (!ordered.includes(ext)) ordered.push(ext);
  }
  return ordered;
}

function resolveWindowsCommand(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw) return null;

  const exts = getWindowsExecExts();
  const lower = raw.toLowerCase();
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext));

  if (/[\\/:]/.test(raw)) {
    if (hasKnownExt && isFileSync(raw)) return raw;
    for (const ext of exts) {
      if (isFileSync(`${raw}${ext}`)) return `${raw}${ext}`;
    }
    return isFileSync(raw) ? raw : null;
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    if (hasKnownExt) {
      const exact = path.join(dir, raw);
      if (isFileSync(exact)) return exact;
      continue;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, `${raw}${ext}`);
      if (isFileSync(candidate)) return candidate;
    }
  }

  return null;
}

function commandExists(cmd) {
  if (process.platform === 'win32') {
    return Boolean(resolveWindowsCommand(cmd));
  }
  return spawnSync('which', [cmd], { stdio: 'ignore', windowsHide: true }).status === 0;
}

function runCommand(cmd, args = [], opts = {}) {
  if (process.platform === 'win32') {
    const resolved = resolveWindowsCommand(cmd) || cmd;
    if (WIN_BATCH_EXT_RE.test(resolved)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const cmdLine = [
        escapeWinCmdCommand(resolved),
        ...args.map(quoteWinCmdArg),
      ].join(' ');
      return spawnSync(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
        windowsHide: true,
        windowsVerbatimArguments: true,
        ...opts,
      });
    }
    return spawnSync(resolved, args, {
      windowsHide: true,
      ...opts,
    });
  }
  return spawnSync(cmd, args, {
    windowsHide: true,
    ...opts,
  });
}

function formatCommandFailure(res) {
  if (res?.error?.message) return ` (${res.error.message})`;
  if (typeof res?.status === 'number') return ` (exit code ${res.status})`;
  if (res?.signal) return ` (signal ${res.signal})`;
  return '';
}

function runNpm(args, cwd) {
  return runCommand('npm', args, { cwd, stdio: 'inherit' });
}

function canBuildUiLocally() {
  const hasUiSource =
    fs.existsSync(path.join(__dirname, 'ui', 'index.html')) &&
    fs.existsSync(path.join(__dirname, 'vite.config.js'));
  if (!hasUiSource) return false;
  const localVitePkg = path.join(__dirname, 'node_modules', 'vite', 'package.json');
  if (fs.existsSync(localVitePkg)) return true;
  const localViteBin = path.join(
    __dirname,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vite.cmd' : 'vite',
  );
  return fs.existsSync(localViteBin);
}

function getAntigravityPaths() {
  return {
    configDir: path.join(home, '.gemini', 'config'),
    pluginDir: path.join(home, '.gemini', 'config', 'plugins', 'context-handoff'),
    dataDir: path.join(home, '.gemini', 'antigravity', 'plugin_data', 'context-handoff'),
  };
}

function getCodexPaths() {
  const codexHome = (process.env.CODEX_HOME || '').trim() || path.join(home, '.codex');
  return {
    codexHome,
    runtimeDir: path.join(codexHome, 'context-handoff'),
    dataDir: path.join(codexHome, 'plugin-data', 'context-handoff'),
    skillDir: path.join(codexHome, 'skills', 'context-handoff'),
    configToml: path.join(codexHome, 'config.toml'),
  };
}

function getClaudePaths() {
  const claudeHome = (process.env.CLAUDE_CONFIG_DIR || '').trim() || path.join(home, '.claude');
  return {
    claudeHome,
    runtimeDir: path.join(claudeHome, 'context-handoff'),
    dataDir: path.join(claudeHome, 'plugin-data', 'context-handoff'),
    commandsDir: path.join(claudeHome, 'commands'),
    commandFile: path.join(claudeHome, 'commands', 'handoff.md'),
    settingsPath: path.join(claudeHome, 'settings.json'),
  };
}

function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, ok: true, data: {} };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return { exists: true, ok: true, data: {} };
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, error: 'Root JSON value is not an object' };
    }
    return { exists: true, ok: true, data: parsed };
  } catch (err) {
    return { exists: true, ok: false, error: err?.message || String(err) };
  }
}

function writeJsonWithBackup(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.copyFileSync(tmpPath, filePath);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

function readInstalledVersion(dir) {
  for (const name of ['plugin.json', 'package.json']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) {
      try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (data?.version) return String(data.version);
      } catch {
        // ignore
      }
    }
  }
  return '';
}

function copyRuntimeBundle(targetDir, { dryRun }) {
  const filesToCopy = [
    'plugin.json',
    'hooks.json',
    'mcp_config.json',
    'package.json',
    'package-lock.json',
    'README.md',
    'README.zh-CN.md',
    'CHANGELOG.md',
    'LICENSE',
  ];
  const dirsToCopy = [
    'assets',
    'lib',
    'rules',
    'scripts',
    'server',
    'skills',
    path.join('ui', 'dist'),
  ];

  if (dryRun) {
    console.log(`  [dry-run] Would copy runtime bundle to: ${targetDir}`);
    return;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of filesToCopy) {
    const src = path.join(__dirname, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(targetDir, file));
  }
  for (const relDir of dirsToCopy) {
    const src = path.join(__dirname, relDir);
    const dst = path.join(targetDir, relDir);
    if (fs.existsSync(src)) {
      fs.rmSync(dst, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }
  }

  const npmInstall = runNpm(
    ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'],
    targetDir,
  );
  if (npmInstall.status !== 0) {
    throw new Error(
      `Failed to install runtime dependencies in ${targetDir}${formatCommandFailure(npmInstall)}`,
    );
  }
}

function installAntigravity({ dryRun }) {
  const paths = getAntigravityPaths();
  console.log(`\n[Antigravity] Installing native plugin -> ${paths.pluginDir}`);
  copyRuntimeBundle(paths.pluginDir, { dryRun });
  if (!dryRun) {
    const cacheFile = path.join(paths.dataDir, 'antigravity-models-cache.json');
    if (fs.existsSync(cacheFile)) {
      console.log('[Antigravity] Preserved existing live model cache for instant side-pane open.');
    }
  }
  console.log('[Antigravity] Done! Auto-discovered with SessionStart/PreInvocation Hooks + MCP App Card + Skill.');
}

function uninstallAntigravity({ dryRun, purgeData }) {
  const paths = getAntigravityPaths();
  console.log(`\n[Antigravity] Uninstalling plugin <- ${paths.pluginDir}`);
  if (fs.existsSync(paths.pluginDir)) {
    if (dryRun) {
      console.log(`  [dry-run] Would remove directory: ${paths.pluginDir}`);
    } else {
      fs.rmSync(paths.pluginDir, { recursive: true, force: true });
      console.log(`  Removed ${paths.pluginDir}`);
    }
  } else {
    console.log('  Plugin directory not found (already uninstalled).');
  }

  if (purgeData && fs.existsSync(paths.dataDir)) {
    if (dryRun) {
      console.log(`  [dry-run] Would purge plugin data: ${paths.dataDir}`);
    } else {
      fs.rmSync(paths.dataDir, { recursive: true, force: true });
      console.log(`  Purged plugin data ${paths.dataDir}`);
    }
  } else if (fs.existsSync(paths.dataDir)) {
    console.log(`  Preserved user config & handoffs at: ${paths.dataDir} (use --purge-data to remove)`);
  }
}

function installCodex({ dryRun }) {
  const paths = getCodexPaths();
  const serverScript = path.join(paths.runtimeDir, 'server', 'mcp-server.mjs');

  console.log(`\n[Codex] Installing runtime & skill -> ${paths.runtimeDir}`);
  copyRuntimeBundle(paths.runtimeDir, { dryRun });

  if (dryRun) {
    console.log(`  [dry-run] Would install Codex skill to: ${path.join(paths.skillDir, 'SKILL.md')}`);
    console.log(
      `  [dry-run] Would register MCP server: codex mcp add context_handoff -- node "${serverScript}" --harness codex --data-dir "${paths.dataDir}" --plugin-root "${paths.runtimeDir}"`,
    );
    console.log(
      '  [dry-run] Codex hooks.json intentionally untouched (uses MCP + Skill + read-only SQLite/JSONL inspection).',
    );
    return;
  }

  fs.mkdirSync(paths.skillDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'skills', 'handoff', 'SKILL.md'),
    path.join(paths.skillDir, 'SKILL.md'),
  );

  if (commandExists('codex')) {
    runCommand('codex', ['mcp', 'remove', 'context_handoff'], { stdio: 'ignore' });
    const addRes = runCommand(
      'codex',
      [
        'mcp',
        'add',
        'context_handoff',
        '--',
        'node',
        serverScript,
        '--harness',
        'codex',
        '--data-dir',
        paths.dataDir,
        '--plugin-root',
        paths.runtimeDir,
      ],
      { stdio: 'inherit' },
    );
    if (addRes.status === 0) {
      console.log('[Codex] Registered MCP server "context_handoff" via `codex mcp add`.');
    } else {
      console.warn(
        `[Codex] \`codex mcp add\` failed${formatCommandFailure(addRes)}; you can add it manually in ${paths.configToml}.`,
      );
    }
  } else {
    console.log(`[Codex] \`codex\` CLI not found in PATH. Add this to ${paths.configToml}:`);
    console.log(
      `\n[mcp_servers.context_handoff]\ncommand = "node"\nargs = [${JSON.stringify(serverScript)}, "--harness", "codex", "--data-dir", ${JSON.stringify(paths.dataDir)}, "--plugin-root", ${JSON.stringify(paths.runtimeDir)}]\n`,
    );
  }
}

function uninstallCodex({ dryRun, purgeData }) {
  const paths = getCodexPaths();
  console.log(`\n[Codex] Uninstalling runtime, skill & MCP registration <- ${paths.codexHome}`);

  if (commandExists('codex')) {
    if (dryRun) {
      console.log('  [dry-run] Would run: codex mcp remove context_handoff');
    } else {
      const rmRes = runCommand('codex', ['mcp', 'remove', 'context_handoff'], { stdio: 'ignore' });
      if (rmRes.status === 0) {
        console.log('  Removed MCP server "context_handoff" via `codex mcp remove`.');
      } else if (rmRes.error) {
        console.warn(`  Warning: failed to invoke \`codex mcp remove\`${formatCommandFailure(rmRes)}.`);
      } else {
        console.log('  MCP server "context_handoff" not registered or already removed.');
      }
    }
  } else if (fs.existsSync(paths.configToml)) {
    const content = fs.readFileSync(paths.configToml, 'utf8');
    if (content.includes('[mcp_servers.context_handoff]')) {
      console.log(`  Note: \`codex\` CLI not in PATH; remove [mcp_servers.context_handoff] manually from ${paths.configToml}.`);
    }
  }

  for (const dir of [paths.skillDir, paths.runtimeDir]) {
    if (fs.existsSync(dir)) {
      if (dryRun) {
        console.log(`  [dry-run] Would remove directory: ${dir}`);
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`  Removed ${dir}`);
      }
    }
  }

  if (purgeData && fs.existsSync(paths.dataDir)) {
    if (dryRun) {
      console.log(`  [dry-run] Would purge plugin data: ${paths.dataDir}`);
    } else {
      fs.rmSync(paths.dataDir, { recursive: true, force: true });
      console.log(`  Purged plugin data ${paths.dataDir}`);
    }
  } else if (fs.existsSync(paths.dataDir)) {
    console.log(`  Preserved user data at: ${paths.dataDir} (use --purge-data to remove)`);
  }
}

function isContextMonitorHook(hookEntry) {
  return String(hookEntry?.command || '').includes('context-monitor.mjs');
}

function upsertClaudeHook(settingsPath, hookCmd, { dryRun }) {
  const parsed = readJsonStrict(settingsPath);
  if (!parsed.ok) {
    console.error(
      `[Claude Code] Refusing to modify ${settingsPath}: existing JSON is invalid (${parsed.error}). Please fix it first.`,
    );
    return false;
  }

  const settings = parsed.data;
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  settings.hooks.UserPromptSubmit = Array.isArray(settings.hooks.UserPromptSubmit)
    ? settings.hooks.UserPromptSubmit
    : [];

  let updatedExisting = false;
  let alreadyExact = false;

  for (const group of settings.hooks.UserPromptSubmit) {
    if (!Array.isArray(group?.hooks)) continue;
    for (const h of group.hooks) {
      if (isContextMonitorHook(h)) {
        if (h.command === hookCmd) {
          alreadyExact = true;
        } else {
          h.type = h.type || 'command';
          h.command = hookCmd;
          updatedExisting = true;
        }
      }
    }
  }

  if (dryRun) {
    if (alreadyExact) {
      console.log(`  [dry-run] UserPromptSubmit hook already up to date in: ${settingsPath}`);
    } else if (updatedExisting) {
      console.log(`  [dry-run] Would update existing UserPromptSubmit hook in: ${settingsPath}`);
    } else {
      console.log(`  [dry-run] Would add UserPromptSubmit hook to: ${settingsPath}`);
    }
    return true;
  }

  if (alreadyExact && !updatedExisting) {
    console.log(`[Claude Code] Hook already up to date in ${settingsPath}.`);
    return true;
  }

  if (!updatedExisting) {
    settings.hooks.UserPromptSubmit.push({
      hooks: [{ type: 'command', command: hookCmd }],
    });
  }

  writeJsonWithBackup(settingsPath, settings);
  console.log(
    updatedExisting
      ? `[Claude Code] Updated UserPromptSubmit hook path in ${settingsPath} (backup saved).`
      : `[Claude Code] Added UserPromptSubmit hook to ${settingsPath} (backup saved).`,
  );
  return true;
}

function removeClaudeHook(settingsPath, { dryRun }) {
  const parsed = readJsonStrict(settingsPath);
  if (!parsed.exists) return true;
  if (!parsed.ok) {
    console.error(
      `[Claude Code] Refusing to modify ${settingsPath}: existing JSON is invalid (${parsed.error}).`,
    );
    return false;
  }

  const settings = parsed.data;
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    console.log('  No hooks section in settings.json.');
    return true;
  }

  let removedCount = 0;
  for (const eventName of ['UserPromptSubmit', 'SessionStart']) {
    const list = settings.hooks[eventName];
    if (!Array.isArray(list)) continue;

    const nextList = [];
    for (const group of list) {
      if (!Array.isArray(group?.hooks)) {
        nextList.push(group);
        continue;
      }
      const remainingHooks = group.hooks.filter((h) => {
        if (isContextMonitorHook(h)) {
          removedCount += 1;
          return false;
        }
        return true;
      });
      if (remainingHooks.length > 0) {
        nextList.push({ ...group, hooks: remainingHooks });
      }
    }

    if (nextList.length > 0) {
      settings.hooks[eventName] = nextList;
    } else {
      delete settings.hooks[eventName];
    }
  }

  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  if (removedCount === 0) {
    console.log('  No context-handoff hook entries found in settings.json.');
    return true;
  }

  if (dryRun) {
    console.log(`  [dry-run] Would remove ${removedCount} hook entry(s) from: ${settingsPath}`);
    return true;
  }

  writeJsonWithBackup(settingsPath, settings);
  console.log(`  Removed ${removedCount} hook entry(s) from ${settingsPath} (other settings preserved, backup saved).`);
  return true;
}

function installClaudeCode({ dryRun }) {
  const paths = getClaudePaths();
  const monitorScript = path.join(paths.runtimeDir, 'scripts', 'context-monitor.mjs');
  const serverScript = path.join(paths.runtimeDir, 'server', 'mcp-server.mjs');
  const hookCmd = `node "${monitorScript}" --harness claude-code --data-dir "${paths.dataDir}"`;

  console.log(`\n[Claude Code] Installing runtime, hook & /handoff command -> ${paths.runtimeDir}`);
  copyRuntimeBundle(paths.runtimeDir, { dryRun });

  if (dryRun) {
    console.log(`  [dry-run] Would install /handoff command to: ${paths.commandFile}`);
    upsertClaudeHook(paths.settingsPath, hookCmd, { dryRun: true });
    console.log(`  [dry-run] Hook command: ${hookCmd}`);
    console.log(
      `  [dry-run] Would register MCP server: claude mcp add --scope user context-handoff -- node "${serverScript}" --harness claude-code --data-dir "${paths.dataDir}" --plugin-root "${paths.runtimeDir}"`,
    );
    return;
  }

  fs.mkdirSync(paths.commandsDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'skills', 'handoff', 'SKILL.md'),
    paths.commandFile,
  );

  upsertClaudeHook(paths.settingsPath, hookCmd, { dryRun: false });

  const manualClaudeCmd = `claude mcp add --scope user context-handoff -- node "${serverScript}" --harness claude-code --data-dir "${paths.dataDir}" --plugin-root "${paths.runtimeDir}"`;

  if (commandExists('claude')) {
    runCommand('claude', ['mcp', 'remove', '--scope', 'user', 'context-handoff'], { stdio: 'ignore' });
    const addRes = runCommand(
      'claude',
      [
        'mcp',
        'add',
        '--scope',
        'user',
        'context-handoff',
        '--',
        'node',
        serverScript,
        '--harness',
        'claude-code',
        '--data-dir',
        paths.dataDir,
        '--plugin-root',
        paths.runtimeDir,
      ],
      { stdio: 'inherit' },
    );
    if (addRes.status === 0) {
      console.log('[Claude Code] Registered MCP server "context-handoff" via `claude mcp add`.');
    } else {
      console.warn(
        `[Claude Code] \`claude mcp add\` failed${formatCommandFailure(addRes)}; check \`claude mcp list\` or run manually:`,
      );
      console.warn(`\n  ${manualClaudeCmd}\n`);
    }
  } else {
    console.log('[Claude Code] `claude` CLI not found in PATH. Register the MCP server manually by running:');
    console.log(`\n  ${manualClaudeCmd}\n`);
  }
}

function uninstallClaudeCode({ dryRun, purgeData }) {
  const paths = getClaudePaths();
  console.log(`\n[Claude Code] Uninstalling runtime, hook, /handoff command & MCP <- ${paths.claudeHome}`);

  removeClaudeHook(paths.settingsPath, { dryRun });

  if (commandExists('claude')) {
    if (dryRun) {
      console.log('  [dry-run] Would run: claude mcp remove --scope user context-handoff');
    } else {
      const rmRes = runCommand('claude', ['mcp', 'remove', '--scope', 'user', 'context-handoff'], {
        stdio: 'ignore',
      });
      if (rmRes.status === 0) {
        console.log('  Removed MCP server "context-handoff" via `claude mcp remove`.');
      } else if (rmRes.error) {
        console.warn(`  Warning: failed to invoke \`claude mcp remove\`${formatCommandFailure(rmRes)}.`);
      } else {
        console.log('  MCP server "context-handoff" not registered or already removed.');
      }
    }
  }

  if (fs.existsSync(paths.commandFile)) {
    if (dryRun) {
      console.log(`  [dry-run] Would remove file: ${paths.commandFile}`);
    } else {
      fs.unlinkSync(paths.commandFile);
      console.log(`  Removed ${paths.commandFile}`);
    }
  }

  if (fs.existsSync(paths.runtimeDir)) {
    if (dryRun) {
      console.log(`  [dry-run] Would remove directory: ${paths.runtimeDir}`);
    } else {
      fs.rmSync(paths.runtimeDir, { recursive: true, force: true });
      console.log(`  Removed ${paths.runtimeDir}`);
    }
  }

  if (purgeData && fs.existsSync(paths.dataDir)) {
    if (dryRun) {
      console.log(`  [dry-run] Would purge plugin data: ${paths.dataDir}`);
    } else {
      fs.rmSync(paths.dataDir, { recursive: true, force: true });
      console.log(`  Purged plugin data ${paths.dataDir}`);
    }
  } else if (fs.existsSync(paths.dataDir)) {
    console.log(`  Preserved user data at: ${paths.dataDir} (use --purge-data to remove)`);
  }
}

function printStatus() {
  const detected = new Set(detectInstalledHarnesses().map((h) => h.id));
  const repoVersion = readInstalledVersion(__dirname) || 'unknown';
  const ag = getAntigravityPaths();
  const cx = getCodexPaths();
  const cc = getClaudePaths();

  console.log(`Context Handoff Installer Status (source v${repoVersion})\n`);

  // 1. Antigravity
  const agInstalled = fs.existsSync(path.join(ag.pluginDir, 'plugin.json'));
  const agVersion = agInstalled ? readInstalledVersion(ag.pluginDir) : '';
  const agCache = fs.existsSync(path.join(ag.dataDir, 'antigravity-models-cache.json'));
  console.log(`[Antigravity]`);
  console.log(`  Harness detected : ${detected.has('antigravity') ? 'yes' : 'no'}`);
  console.log(`  Plugin installed : ${agInstalled ? `yes (v${agVersion || 'unknown'})` : 'no'}`);
  console.log(`  Plugin path      : ${ag.pluginDir}`);
  console.log(`  Data directory   : ${ag.dataDir} (${fs.existsSync(ag.dataDir) ? 'exists' : 'not created yet'})`);
  console.log(`  Live model cache : ${agCache ? 'present' : 'not cached yet'}`);

  // 2. Codex
  const cxRuntime = fs.existsSync(path.join(cx.runtimeDir, 'server', 'mcp-server.mjs'));
  const cxVersion = cxRuntime ? readInstalledVersion(cx.runtimeDir) : '';
  const cxSkill = fs.existsSync(path.join(cx.skillDir, 'SKILL.md'));
  let cxMcpConfigured = false;
  if (fs.existsSync(cx.configToml)) {
    try {
      cxMcpConfigured = fs.readFileSync(cx.configToml, 'utf8').includes('[mcp_servers.context_handoff]');
    } catch {
      cxMcpConfigured = false;
    }
  }
  const cxHasSqlite =
    fs.existsSync(path.join(cx.codexHome, 'state_5.sqlite')) ||
    fs.existsSync(path.join(cx.codexHome, 'thread_history_1.sqlite'));
  console.log(`\n[OpenAI Codex]`);
  console.log(`  Harness detected : ${detected.has('codex') ? 'yes' : 'no'}`);
  console.log(`  Runtime installed: ${cxRuntime ? `yes (v${cxVersion || 'unknown'})` : 'no'}`);
  console.log(`  Skill installed  : ${cxSkill ? 'yes' : 'no'} (${path.join(cx.skillDir, 'SKILL.md')})`);
  console.log(`  MCP registered   : ${cxMcpConfigured ? 'yes (config.toml)' : 'no'}`);
  console.log(`  Live store       : ${cxHasSqlite ? 'SQLite (read-only) + JSONL' : 'JSONL'}`);
  console.log(`  Data directory   : ${cx.dataDir}`);

  // 3. Claude Code
  const ccRuntime = fs.existsSync(path.join(cc.runtimeDir, 'server', 'mcp-server.mjs'));
  const ccVersion = ccRuntime ? readInstalledVersion(cc.runtimeDir) : '';
  const ccCommand = fs.existsSync(cc.commandFile);
  let ccHookConfigured = false;
  const parsedCc = readJsonStrict(cc.settingsPath);
  if (parsedCc.ok && Array.isArray(parsedCc.data?.hooks?.UserPromptSubmit)) {
    ccHookConfigured = parsedCc.data.hooks.UserPromptSubmit.some(
      (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isContextMonitorHook(h)),
    );
  }
  console.log(`\n[Claude Code]`);
  console.log(`  Harness detected : ${detected.has('claude-code') ? 'yes' : 'no'}`);
  console.log(`  Runtime installed: ${ccRuntime ? `yes (v${ccVersion || 'unknown'})` : 'no'}`);
  console.log(`  /handoff command : ${ccCommand ? 'yes' : 'no'} (${cc.commandFile})`);
  console.log(`  Hook configured  : ${ccHookConfigured ? 'yes (settings.json)' : 'no'}`);
  console.log(`  Data directory   : ${cc.dataDir}`);
}

function resolveTargets(targetArg, installedHarnesses) {
  if (targetArg === 'all') {
    return ['antigravity', 'codex', 'claude-code'];
  }
  if (targetArg === 'auto') {
    return installedHarnesses.length ? installedHarnesses.map((h) => h.id) : ['antigravity'];
  }
  return targetArg
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function printHelp() {
  const repoVersion = readInstalledVersion(__dirname) || 'unknown';
  console.log(`Context Handoff Installer / Uninstaller (v${repoVersion})

Usage:
  npx --yes github:bayiwei64-dev/context-handoff [options]
  node install.mjs [options]

Options:
  --target <list>   Target harness(es): auto | all | antigravity | codex | claude-code
                    Comma-separated lists are supported (e.g. --target codex,claude-code)
  --status          Show installation status for Antigravity, Codex, and Claude Code
  --uninstall       Remove plugin bundle, hooks, and MCP server registration cleanly
  --purge-data      With --uninstall, also delete saved config, sessions, and handoff docs
  --dry-run         Preview actions without modifying any files or running mutating CLIs
  -h, --help        Show this help message
`);
}

function printNextSteps(installedTargets) {
  const uniqueTargets = [...new Set(installedTargets)];
  console.log('\n================================================================');
  console.log('Installation complete! Next steps (30-second quick start):');
  console.log('================================================================');

  if (uniqueTargets.includes('antigravity')) {
    console.log('\n[Antigravity]');
    console.log('  1. Open or reload any conversation in Antigravity (auto-discovered plugin).');
    console.log('  2. Click "+" in the side pane -> select "Context Handoff" to view live tokens & settings.');
    console.log('  3. Keep coding — an interactive handoff card pops up automatically at 256k tokens (configurable).');
  }

  if (uniqueTargets.includes('claude-code')) {
    console.log('\n[Claude Code]');
    console.log('  1. Start or continue a Claude Code session (UserPromptSubmit hook & MCP server are active).');
    console.log('  2. Alerts fire automatically at 256k tokens — or type /handoff anytime to hand off manually.');
  }

  if (uniqueTargets.includes('codex')) {
    console.log('\n[OpenAI Codex]');
    console.log('  1. Start or continue a Codex session (MCP server & context-handoff skill are active).');
    console.log('  2. Ask Codex to "check context usage" or "handoff this session" anytime.');
  }

  console.log('\nUseful commands:');
  console.log('  Check status : npx --yes github:bayiwei64-dev/context-handoff --status');
  console.log('  Uninstall    : npx --yes github:bayiwei64-dev/context-handoff --uninstall');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.status) {
    printStatus();
    return;
  }

  const repoVersion = readInstalledVersion(__dirname) || 'unknown';
  const installed = detectInstalledHarnesses();
  const targets = resolveTargets(args.target, installed);

  if (args.uninstall) {
    console.log(`Uninstalling Context Handoff v${repoVersion} for targets: ${targets.join(', ')}`);
    for (const t of targets) {
      if (t === 'antigravity') uninstallAntigravity(args);
      else if (t === 'codex') uninstallCodex(args);
      else if (t === 'claude-code') uninstallClaudeCode(args);
      else console.warn(`Unknown harness target skipped: ${t}`);
    }
    console.log(args.dryRun ? '\nDry-run uninstall complete.' : '\nUninstall finished.');
    return;
  }

  const uiDistFile = path.join(__dirname, 'ui', 'dist', 'index.html');
  if (!fs.existsSync(uiDistFile) && !args.dryRun) {
    if (!canBuildUiLocally()) {
      console.error(
        '\n[Context Handoff] Prebuilt UI bundle (ui/dist/index.html) is missing, and local Vite build files are not present.',
      );
      console.error(
        'This usually happens when npm skipped the `prepare` UI build because `ignore-scripts=true` is enabled in your npm configuration (.npmrc or NPM_CONFIG_IGNORE_SCRIPTS).',
      );
      console.error('\nRun one of the following commands instead:');
      console.error('  1) Allow scripts for this npx install:');
      console.error('     npx --yes --ignore-scripts=false github:bayiwei64-dev/context-handoff');
      console.error('  2) Or use Option 3 (manual git clone + build):');
      console.error('     git clone https://github.com/bayiwei64-dev/context-handoff.git');
      console.error('     cd context-handoff && npm install && npm run build && node install.mjs\n');
      process.exit(1);
    }
    console.log('UI bundle not found — building UI first...');
    const build = runNpm(['run', 'build:ui'], __dirname);
    if (build.status !== 0) {
      console.error(`UI build failed${formatCommandFailure(build)}.`);
      process.exit(1);
    }
  }

  console.log(`Installing Context Handoff v${repoVersion}`);
  console.log(
    'Detected harnesses on this machine:',
    installed.length ? installed.map((h) => h.id).join(', ') : '(none detected, defaulting to antigravity)',
  );
  if (args.target === 'auto' && installed.length === 0) {
    console.log(
      'Note: No Antigravity, Claude Code, or OpenAI Codex installation was detected, so `--target auto` defaulted to Antigravity.',
    );
    console.log(
      '      If you use Claude Code or Codex instead, re-run with `--target claude-code`, `--target codex`, or `--target all`.',
    );
  }

  const installedTargets = [];
  for (const t of targets) {
    if (t === 'antigravity') {
      installAntigravity(args);
      installedTargets.push(t);
    } else if (t === 'codex') {
      installCodex(args);
      installedTargets.push(t);
    } else if (t === 'claude-code') {
      installClaudeCode(args);
      installedTargets.push(t);
    } else {
      console.warn(`Unknown harness target skipped: ${t}`);
    }
  }

  if (args.dryRun) {
    console.log('\nDry-run installation complete.');
  } else {
    printNextSteps(installedTargets);
  }
}

main();
