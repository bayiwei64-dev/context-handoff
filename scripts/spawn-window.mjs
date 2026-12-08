import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectActiveHarness } from '../lib/harnesses.mjs';
import { discoverAvailableModels, resolveModelAndEffort } from '../lib/models.mjs';
import {
  discoverLiveSessions,
  readConfig,
  readSessions,
  resolveDataDir,
  updateHandoffRecord,
} from '../lib/store.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

async function callConversationService(method, body) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;

  if (!address || !csrfToken) {
    throw new Error(
      'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in environment. Run this script from an Antigravity agent shell.',
    );
  }

  const res = await fetch(`http://${address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // keep raw text
  }

  if (!res.ok) {
    const detail = json?.message || text || `HTTP ${res.status}`;
    const err = new Error(`ConversationService/${method} failed (${res.status}): ${detail}`);
    err.status = res.status;
    err.body = json || text;
    throw err;
  }

  return json;
}

function buildKickoffPrompt(handoffMarkdown, handoffPath, sourceConversationId) {
  const headerLines = [
    '# 交接启动指令（Context Handoff）',
    '',
    '你是一个全新的干净对话窗口，正在无缝接力上一个上下文接近阈值的任务会话。',
    sourceConversationId ? `- 来源对话 ID：\`${sourceConversationId}\`` : null,
    handoffPath ? `- 交接文档路径：\`${handoffPath}\`` : null,
    '',
    '## 执行要求',
    '1. 请先快速通读下方交接文档，充分吸收已完成进度、关键决策与避坑信息。',
    '2. **不要**重复已经做完的工作，也不要让用户重新复述背景。',
    '3. 直接按照「下一步行动」继续推进任务；如果交接文档中明确指出需要用户决策的点，再简洁提问。',
    '',
    '---',
    '',
    handoffMarkdown.trim(),
  ].filter((line) => line !== null);

  return headerLines.join('\n');
}

function buildCliShortKickoff(handoffPath, title) {
  return `请立即读取交接文档 ${handoffPath}（任务：${title}），吸收已完成进度与避坑结论，不要重复已完成的工作，直接按照文档里的「未完成事项与明确下一步」无缝继续推进任务。`;
}

function commandExists(cmd) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  return spawnSync(probe, [cmd], { stdio: 'ignore', windowsHide: true }).status === 0;
}

function shellEscapePosix(str) {
  return `'${String(str).replaceAll("'", `'\\''`)}'`;
}

function psSingleQuote(str) {
  return `'${String(str).replaceAll("'", "''")}'`;
}

/**
 * Build a UTF-16LE Base64 encoded PowerShell script that invokes `<bin> @cmdArgs`
 * cleanly on Windows. Immune to spaces, Chinese characters, quotes, `;`, `&`, `|`, `$`.
 */
function buildWindowsEncodedCommand({ bin, cliArgs, cwd, title, interactive = true }) {
  const lines = [
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    interactive && title ? `$Host.UI.RawUI.WindowTitle = ${psSingleQuote(title)}` : null,
    cwd ? `Set-Location -LiteralPath ${psSingleQuote(cwd)}` : null,
    `$cmdArgs = @(${cliArgs.map(psSingleQuote).join(', ')})`,
    `& ${psSingleQuote(bin)} @cmdArgs`,
  ].filter(Boolean);

  const script = lines.join('\r\n');
  return Buffer.from(script, 'utf16le').toString('base64');
}

function formatDisplayCommand(bin, cliArgs) {
  const formatArg = (arg) => {
    const str = String(arg);
    if (/^[a-zA-Z0-9._:/\\=@-]+$/.test(str)) return str;
    if (/^model_reasoning_effort="[a-z0-9_-]+"$/i.test(str)) return str;
    return process.platform === 'win32'
      ? `"${str.replaceAll('"', '\\"')}"`
      : shellEscapePosix(str);
  };
  return [bin, ...cliArgs.map(formatArg)].join(' ');
}

function sanitizeWtTitle(title) {
  // Windows Terminal treats `;` as a subcommand delimiter; replace it in --title
  return String(title || 'Context Handoff')
    .replaceAll(';', ' - ')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

function launchTerminalCommand({ bin, cliArgs, commandString, cwd, title }) {
  const targetCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();

  if (process.platform === 'win32') {
    const encoded = buildWindowsEncodedCommand({
      bin,
      cliArgs,
      cwd: targetCwd,
      title,
      interactive: true,
    });
    const psArgs = ['-NoLogo', '-NoExit', '-EncodedCommand', encoded];

    if (commandExists('wt.exe')) {
      const child = spawn(
        'wt.exe',
        ['-w', 'new', '--title', sanitizeWtTitle(title), '-d', targetCwd, 'powershell.exe', ...psArgs],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      return { launched: true, launcher: 'Windows Terminal (wt.exe + PowerShell UTF-8)' };
    }

    const child = spawn(
      'cmd.exe',
      ['/c', 'start', '""', '/D', targetCwd, 'powershell.exe', ...psArgs],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
    return { launched: true, launcher: 'PowerShell (UTF-8 EncodedCommand)' };
  }

  if (process.platform === 'darwin') {
    // Escape backslashes BEFORE double quotes for AppleScript string literal
    const appleScriptCmd = `cd ${shellEscapePosix(targetCwd)} && ${commandString}`
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"');
    const script = `tell application "Terminal" to do script "${appleScriptCmd}"`;
    const child = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
    child.unref();
    return { launched: true, launcher: 'macOS Terminal.app' };
  }

  for (const term of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'alacritty', 'kitty']) {
    if (!commandExists(term)) continue;
    const termArgs =
      term === 'gnome-terminal'
        ? ['--', 'bash', '-lc', `cd ${shellEscapePosix(targetCwd)} && ${commandString}; exec bash`]
        : ['-e', 'bash', '-lc', `cd ${shellEscapePosix(targetCwd)} && ${commandString}; exec bash`];
    const child = spawn(term, termArgs, { detached: true, stdio: 'ignore' });
    child.unref();
    return { launched: true, launcher: term };
  }

  return { launched: false, launcher: 'manual' };
}

async function spawnAntigravity({ handoffPath, handoffMarkdown, title, resolved, config, dataDir, args }) {
  const sourceConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const projectId = args['project-id'] || process.env.ANTIGRAVITY_PROJECT_ID || '';
  const kickoffText = buildKickoffPrompt(handoffMarkdown, handoffPath, sourceConversationId);

  const resolvedModelId = resolved?.modelId && resolved.modelId !== 'inherit' ? resolved.modelId : '';
  const resolvedEffort = resolved?.effort || 'inherit';

  if (args['dry-run']) {
    return {
      ok: true,
      harness: 'antigravity',
      dryRun: true,
      title,
      model: resolvedModelId || 'pro',
      effort: resolvedEffort,
      displayLabel: resolved?.displayLabel || resolvedModelId || 'pro',
      handoffPath,
      launched: false,
      launcher: 'dry-run',
    };
  }

  const baseBody = {
    title,
    tags: ['context-handoff'],
    prompt: [{ text: kickoffText }],
  };
  if (projectId) baseBody.projectId = projectId;

  const candidateModels = [];
  if (resolvedModelId) {
    candidateModels.push(resolvedModelId);
  }
  if (!candidateModels.includes('pro')) candidateModels.push('pro');
  candidateModels.push(undefined);

  let created = null;
  let usedModel = null;
  let lastError = null;

  for (const modelCandidate of candidateModels) {
    const reqBody = { ...baseBody };
    if (modelCandidate) reqBody.model = modelCandidate;
    try {
      created = await callConversationService('CreateConversation', reqBody);
      usedModel = modelCandidate || 'default';
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!created?.conversation?.id) {
    throw lastError || new Error('Failed to create new Antigravity conversation');
  }

  const newConversationId = created.conversation.id;

  if (args['handoff-id']) {
    updateHandoffRecord(dataDir, args['handoff-id'], {
      newConversationId,
      spawnedModel: usedModel,
      spawnedEffort: resolvedEffort,
      harness: 'antigravity',
      status: 'spawned',
    });
  }

  let archivedOld = false;
  const shouldArchive = Boolean(args['archive-old']) || Boolean(config.autoArchiveOld);
  if (shouldArchive && sourceConversationId) {
    try {
      await callConversationService('UpdateConversation', {
        conversationId: sourceConversationId,
        annotations: { archived: true },
      });
      archivedOld = true;
    } catch {
      // best-effort
    }
  }

  return {
    ok: true,
    harness: 'antigravity',
    newConversationId,
    title,
    model: usedModel,
    effort: resolvedEffort,
    displayLabel: resolved?.displayLabel || usedModel,
    link: `conversation://${newConversationId}`,
    handoffPath,
    archivedOld,
  };
}

function spawnCliHarness({ harness, handoffPath, title, resolved, cwd, dataDir, args }) {
  const bin = harness === 'codex' ? 'codex' : 'claude';
  const shortKickoff = buildCliShortKickoff(handoffPath, title);
  const modelFlag = resolved?.modelId && resolved.modelId !== 'inherit' ? resolved.modelId : '';
  const effortFlag = resolved?.effort && resolved.effort !== 'inherit' ? resolved.effort : '';

  const cliArgs = [];
  if (args.headless) {
    if (harness === 'codex') cliArgs.push('exec');
    else cliArgs.push('-p');
  }
  if (modelFlag) {
    cliArgs.push('--model', modelFlag);
  }
  if (effortFlag) {
    if (harness === 'codex') {
      cliArgs.push('-c', `model_reasoning_effort="${effortFlag}"`);
    } else if (harness === 'claude-code') {
      cliArgs.push('--effort', effortFlag);
    }
  }
  cliArgs.push(shortKickoff);

  const commandString = formatDisplayCommand(bin, cliArgs);
  const targetCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();

  let launchResult = { launched: false, launcher: 'dry-run' };
  if (!args['dry-run']) {
    if (args.headless) {
      if (process.platform === 'win32') {
        // Use PowerShell EncodedCommand so .cmd/.ps1 shims & UTF-8 Chinese args never fail on Windows
        const encoded = buildWindowsEncodedCommand({
          bin,
          cliArgs,
          cwd: targetCwd,
          interactive: false,
        });
        const child = spawn(
          'powershell.exe',
          ['-NoLogo', '-NonInteractive', '-EncodedCommand', encoded],
          {
            cwd: targetCwd,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        child.unref();
      } else {
        const child = spawn(bin, cliArgs, {
          cwd: targetCwd,
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
      }
      launchResult = { launched: true, launcher: `${bin} (headless)` };
    } else {
      launchResult = launchTerminalCommand({
        bin,
        cliArgs,
        commandString,
        cwd: targetCwd,
        title: `${title} (${harness})`,
      });
    }
  }

  if (args['handoff-id']) {
    updateHandoffRecord(dataDir, args['handoff-id'], {
      spawnedModel: modelFlag || 'inherit',
      spawnedEffort: effortFlag || 'inherit',
      harness,
      status: launchResult.launched ? 'spawned' : 'ready',
      launchCommand: commandString,
    });
  }

  const encodedPreview =
    process.platform === 'win32'
      ? buildWindowsEncodedCommand({
          bin,
          cliArgs,
          cwd: targetCwd,
          title: `${title} (${harness})`,
          interactive: !args.headless,
        })
      : undefined;

  return {
    ok: true,
    harness,
    title,
    model: modelFlag || 'inherit',
    effort: effortFlag || 'inherit',
    displayLabel: resolved?.displayLabel || modelFlag || 'inherit',
    handoffPath,
    launched: launchResult.launched,
    launcher: launchResult.launcher,
    command: commandString,
    cliArgs,
    ...(encodedPreview ? { windowsEncodedCommand: encodedPreview } : {}),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(args['data-dir']);
  const config = readConfig(dataDir);

  const handoffPath = args.handoff ? path.resolve(args.handoff) : '';
  if (!handoffPath || !fs.existsSync(handoffPath)) {
    throw new Error(`Handoff file not found: ${handoffPath || '(missing --handoff)'}`);
  }

  const handoffMarkdown = fs.readFileSync(handoffPath, 'utf8');
  const title =
    typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '[续] 上下文交接任务';
  const harness = detectActiveHarness({ explicitHarness: args.harness });
  const requestedModel =
    typeof args.model === 'string' && args.model.trim()
      ? args.model.trim()
      : config.defaultModel || 'inherit';
  const requestedEffort =
    typeof args.effort === 'string' && args.effort.trim()
      ? args.effort.trim().toLowerCase()
      : config.defaultReasoningEffort || 'inherit';

  // Determine current session model (explicit CLI arg > tracked session > live transcript discovery)
  let currentSessionModel =
    typeof args['current-model'] === 'string' && args['current-model'].trim()
      ? args['current-model'].trim()
      : '';
  if (!currentSessionModel) {
    const sessionsStore = readSessions(dataDir);
    const activeConvId =
      process.env.ANTIGRAVITY_CONVERSATION_ID || sessionsStore.latestConversationId || '';
    const session = activeConvId ? sessionsStore.sessions?.[activeConvId] : null;
    if (session?.model && (!session.harness || session.harness === harness)) {
      currentSessionModel = session.model;
    } else {
      const live = discoverLiveSessions({ harness, dataDir, limit: 1 });
      if (live[0]?.model) {
        currentSessionModel = live[0].model;
      }
    }
  }

  const discovered = discoverAvailableModels({
    activeHarness: harness,
    currentSessionModel,
    configuredModel: requestedModel,
    configuredEffort: requestedEffort,
    dataDir,
  });

  const resolved = resolveModelAndEffort({
    model: requestedModel,
    effort: requestedEffort,
    currentSessionModel,
    activeHarness: harness,
    families: discovered.families,
  });

  const cwd = args.cwd || process.cwd();

  let result;
  if (harness === 'antigravity') {
    result = await spawnAntigravity({
      handoffPath,
      handoffMarkdown,
      title,
      resolved,
      config,
      dataDir,
      args,
    });
  } else if (harness === 'codex' || harness === 'claude-code') {
    result = spawnCliHarness({
      harness,
      handoffPath,
      title,
      resolved,
      cwd,
      dataDir,
      args,
    });
  } else {
    result = {
      ok: true,
      harness,
      title,
      model: resolved.modelId,
      effort: resolved.effort,
      displayLabel: resolved.displayLabel,
      handoffPath,
      launched: false,
      note: 'Generic harness detected: open a new session and point it to handoffPath.',
    };
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
