import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  HARNESS_META,
  detectActiveHarness,
  detectInstalledHarnesses,
} from '../lib/harnesses.mjs';
import {
  discoverAvailableModels,
  resolveModelAndEffort,
} from '../lib/models.mjs';
import {
  analyzeTranscript,
  cleanWindowsExtendedPath,
  discoverLiveSessions,
  formatTokens,
  inspectTranscriptHead,
  normalizeCwdForCompare,
  readConfig,
  readHandoffs,
  readSessions,
  readState,
  recordHandoff,
  resolveAntigravityConversationFromDisk,
  resolveCodexConversationFromDisk,
  resolveDataDir,
  updateConfig,
  updateConversationState,
} from '../lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      result.dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      result.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--plugin-root' && argv[i + 1]) {
      result.pluginRoot = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--plugin-root=')) {
      result.pluginRoot = arg.slice('--plugin-root='.length);
    } else if (arg === '--harness' && argv[i + 1]) {
      result.harness = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--harness=')) {
      result.harness = arg.slice('--harness='.length);
    }
  }
  return result;
}

const cli = parseCliArgs(process.argv.slice(2));
const PLUGIN_ROOT = cli.pluginRoot || path.resolve(__dirname, '..');
const DATA_DIR = resolveDataDir(cli.dataDir);
const APP_URI = 'ui://context-handoff/app.html';
const APP_HTML_PATH =
  process.env.CONTEXT_HANDOFF_APP_HTML || path.join(PLUGIN_ROOT, 'ui', 'dist', 'index.html');

function loadAppHtml() {
  if (fs.existsSync(APP_HTML_PATH)) {
    return fs.readFileSync(APP_HTML_PATH, 'utf8');
  }
  return `<!doctype html>
<html lang="zh-CN">
  <body style="font-family:system-ui,sans-serif;padding:16px;">
    <h3>Context Handoff UI 尚未构建</h3>
    <p>请在插件目录运行 <code>npm run build</code> 生成 <code>ui/dist/index.html</code>。</p>
  </body>
</html>`;
}

const META_CONV_KEYS = [
  'conversationId',
  'conversation_id',
  'sessionId',
  'session_id',
  'threadId',
  'thread_id',
];

function findConvIdInObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 2) return '';
  for (const key of META_CONV_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nested = findConvIdInObject(val, depth + 1);
      if (nested) return nested;
    }
  }
  return '';
}

const META_CWD_KEYS = [
  'cwd',
  'workspacePath',
  'workspace_path',
  'projectDir',
  'project_dir',
  'workingDirectory',
  'working_directory',
  'rootPath',
  'root_path',
];

function findCwdInObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 2) return '';
  for (const key of META_CWD_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  for (const arrKey of ['workspacePaths', 'workspace_paths']) {
    const arr = obj[arrKey];
    if (Array.isArray(arr)) {
      const first = arr.find((item) => typeof item === 'string' && item.trim());
      if (first) return first.trim();
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nested = findCwdInObject(val, depth + 1);
      if (nested) return nested;
    }
  }
  return '';
}

function extractCwdFromExtra(extra) {
  if (!extra || typeof extra !== 'object') return '';
  return findCwdInObject(extra._meta, 0);
}

function isSameOrInsideDir(candidateNorm, baseNorm) {
  if (!candidateNorm || !baseNorm) return false;
  return candidateNorm === baseNorm || candidateNorm.startsWith(`${baseNorm}/`);
}

function isValidProjectCwd(candidatePath) {
  const cleaned = cleanWindowsExtendedPath(candidatePath);
  if (!cleaned) return false;
  try {
    if (!fs.existsSync(cleaned) || !fs.statSync(cleaned).isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }

  const norm = normalizeCwdForCompare(cleaned);
  if (!norm) return false;

  // Reject filesystem roots (e.g. "/" or "c:/")
  let fsRootNorm = '';
  try {
    fsRootNorm = normalizeCwdForCompare(path.parse(path.resolve(cleaned)).root);
  } catch {
    fsRootNorm = '';
  }
  if (fsRootNorm && norm === fsRootNorm) return false;

  // Reject exact user home or system tmp root
  const homeDir = os.homedir();
  const homeNorm = normalizeCwdForCompare(homeDir);
  const tmpNorm = normalizeCwdForCompare(os.tmpdir());
  if (norm === homeNorm || norm === tmpNorm) return false;

  // Reject plugin install dir, plugin data dir, and harness config directories
  const blockedSubtrees = [
    PLUGIN_ROOT,
    DATA_DIR,
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.codex'),
  ];
  if (process.platform === 'win32' && process.env.SystemRoot) {
    blockedSubtrees.push(process.env.SystemRoot);
  }

  for (const blocked of blockedSubtrees) {
    if (isSameOrInsideDir(norm, normalizeCwdForCompare(blocked))) {
      return false;
    }
  }

  return true;
}

function resolvePreferredCwd(harness, extra) {
  if (harness !== 'claude-code' && harness !== 'codex') return '';
  const candidates = [extractCwdFromExtra(extra)];
  if (harness === 'claude-code' && process.env.CLAUDE_PROJECT_DIR) {
    candidates.push(process.env.CLAUDE_PROJECT_DIR);
  }
  try {
    candidates.push(process.cwd());
  } catch {
    // ignore unavailable cwd
  }
  for (const candidate of candidates) {
    if (isValidProjectCwd(candidate)) {
      return cleanWindowsExtendedPath(candidate);
    }
  }
  return '';
}

function resolveRuntimeEnvConvId(harness) {
  if (harness === 'codex') {
    return normalizeRequestedConvId(process.env.CODEX_THREAD_ID);
  }
  if (harness === 'claude-code') {
    return normalizeRequestedConvId(process.env.CLAUDE_SESSION_ID);
  }
  return '';
}

function extractConversationIdFromExtra(extra) {
  if (!extra || typeof extra !== 'object') return '';
  return findConvIdInObject(extra._meta, 0);
}

function normalizeRequestedConvId(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean === '__latest__' || clean === 'auto' || clean === 'latest') {
    return '';
  }
  return clean;
}

function enrichSingleSession(session, fallbackHarness, { fromLive = false } = {}) {
  if (!session) return null;
  const transcriptPath = session.transcriptPath || '';
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return session;
  }

  let size = 0;
  try {
    size = fs.statSync(transcriptPath).size;
  } catch {
    return session;
  }

  // If already freshly analyzed by discoverLiveSessions and > 1 MB, avoid re-parsing
  if (fromLive && size > 1024 * 1024) {
    return session;
  }

  // Count exact turns if transcript is <= 1 MB (takes < 3 ms); keep fast tail-read for huge files
  const fast = size > 1024 * 1024;
  const liveMetrics = analyzeTranscript(transcriptPath, { fast });
  const head = session.title
    ? null
    : inspectTranscriptHead(transcriptPath, session.harness || fallbackHarness);

  // Pure in-memory enrichment: read-only dashboard inspection NEVER writes sessions.json
  // so inspecting an older window can never mutate updatedAt or hijack latestConversationId.
  return {
    ...session,
    ...liveMetrics,
    title:
      session.title ||
      head?.title ||
      (liveMetrics.currentTokens === 0 ? '新对话窗口' : '未命名对话'),
    model: liveMetrics.model || session.model || '',
    totalSteps: liveMetrics.totalSteps || session.totalSteps || 0,
    userTurns: liveMetrics.userTurns || session.userTurns || 0,
    modelTurns: liveMetrics.modelTurns || session.modelTurns || 0,
    activityMs: Number(session.activityMs || session.lastActivityMs || liveMetrics.mtimeMs || 0),
    updatedAt:
      session.updatedAt ||
      (liveMetrics.mtimeMs ? new Date(liveMetrics.mtimeMs).toISOString() : ''),
  };
}

function buildDashboardData(
  requestedConversationId,
  triggerReason = 'manual',
  explicitHarness = '',
  { forceRefreshModels = false, extra = null } = {},
) {
  const config = readConfig(DATA_DIR);
  const sessionsStore = readSessions(DATA_DIR);
  const stateStore = readState(DATA_DIR);
  const handoffsStore = readHandoffs(DATA_DIR);

  const explicitConvId = normalizeRequestedConvId(requestedConversationId);
  const hostMetaConvId = explicitConvId ? '' : normalizeRequestedConvId(extractConversationIdFromExtra(extra));

  const storedInitial = (explicitConvId || hostMetaConvId)
    ? sessionsStore.sessions[explicitConvId || hostMetaConvId] || null
    : null;
  const preliminaryHarness = detectActiveHarness({
    explicitHarness: explicitHarness || cli.harness || storedInitial?.harness,
  });

  const envConvId =
    explicitConvId || hostMetaConvId ? '' : resolveRuntimeEnvConvId(preliminaryHarness);
  const targetRequestedId = explicitConvId || hostMetaConvId || envConvId;
  const preferredCwd = resolvePreferredCwd(preliminaryHarness, extra);

  // Discover freshest live interactive sessions directly from disk + SQLite + sessions.json
  const liveSessions = discoverLiveSessions({
    harness: preliminaryHarness,
    dataDir: DATA_DIR,
    limit: 12,
    includeSubagents: false,
    preferredCwd,
  });

  const latestLive = liveSessions[0] || null;
  const latestId = latestLive?.conversationId || sessionsStore.latestConversationId || '';

  let conversationId = targetRequestedId || latestId;
  let session = null;

  if (conversationId) {
    const fromLive = liveSessions.find((s) => s.conversationId === conversationId) || null;
    if (fromLive) {
      session = fromLive;
      // Enrich turn counts cheaply if transcript is modest and fast scan skipped them
      if (session.transcriptPath && !session.totalSteps && fs.existsSync(session.transcriptPath)) {
        session = enrichSingleSession(session, preliminaryHarness, { fromLive: true });
      }
    } else if (sessionsStore.sessions[conversationId]) {
      session = enrichSingleSession(sessionsStore.sessions[conversationId], preliminaryHarness, {
        fromLive: false,
      });
    } else {
      // Try direct disk lookup (e.g. older window beyond top-12, Codex SQLite thread, or annotated empty window)
      const directDisk =
        preliminaryHarness === 'antigravity'
          ? resolveAntigravityConversationFromDisk(conversationId)
          : preliminaryHarness === 'codex'
            ? resolveCodexConversationFromDisk(conversationId)
            : null;
      if (directDisk) {
        session = directDisk;
      } else {
        // Known requested/focused conversation has no transcript yet -> strictly 0 exact tokens.
        // NEVER fall back to an older window's token count!
        session = {
          conversationId,
          harness: preliminaryHarness,
          title: '新对话窗口',
          transcriptPath: '',
          workspacePaths: preferredCwd ? [preferredCwd] : [],
          cwd: preferredCwd || '',
          model: '',
          currentTokens: 0,
          formattedTokens: '0',
          tokenSource: 'exact',
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          cacheHitRatio: 0,
          totalSteps: 0,
          userTurns: 0,
          modelTurns: 0,
          updatedAt: new Date().toISOString(),
          activityMs: Date.now(),
          lastUserViewMs: 0,
          cwdMatched: false,
          source: 'empty-window',
        };
      }
    }
  }

  const activeHarness = detectActiveHarness({
    explicitHarness: explicitHarness || cli.harness || session?.harness,
  });
  const harnessMeta = HARNESS_META[activeHarness] || HARNESS_META.generic;
  const installedHarnesses = detectInstalledHarnesses();

  // Only pass currentSessionModel if the tracked session belongs to activeHarness
  const sessionModelForHarness =
    session?.model && (!session.harness || session.harness === activeHarness)
      ? session.model
      : '';

  const availableModels = discoverAvailableModels({
    activeHarness,
    currentSessionModel: sessionModelForHarness,
    configuredModel: config.defaultModel,
    configuredEffort: config.defaultReasoningEffort,
    dataDir: DATA_DIR,
    forceRefresh: forceRefreshModels,
  });

  const resolvedModelTarget = resolveModelAndEffort({
    model: config.defaultModel,
    effort: config.defaultReasoningEffort,
    currentSessionModel: sessionModelForHarness,
    activeHarness,
    families: availableModels.families,
  });

  const convState = conversationId
    ? stateStore.conversations[conversationId] || {
        muted: false,
        snoozedUntilTokens: 0,
        lastPromptedAtTokens: 0,
      }
    : { muted: false, snoozedUntilTokens: 0, lastPromptedAtTokens: 0 };

  const currentTokens = Number(session?.currentTokens || 0);
  const effectiveThreshold = Math.max(
    config.thresholdTokens,
    Number(convState.snoozedUntilTokens || 0),
  );
  const thresholdRatio = effectiveThreshold > 0 ? currentTokens / effectiveThreshold : 0;
  const effectiveWindowTokens = Number(config.contextWindowTokens || 1000000);
  const windowPct = Math.min(
    100,
    Math.round((currentTokens / Math.max(1, effectiveWindowTokens)) * 100),
  );

  let health = 'healthy';
  if (currentTokens >= effectiveThreshold) {
    health = 'critical';
  } else if (thresholdRatio >= 0.75) {
    health = 'warning';
  }

  // Build rich recentSessions list for the UI conversation switcher
  const recentSessionsList = liveSessions.map((s) => ({
    conversationId: s.conversationId,
    harness: s.harness || activeHarness,
    title: s.title || (Number(s.currentTokens || 0) === 0 ? '新对话窗口' : '未命名对话'),
    currentTokens: Number(s.currentTokens || 0),
    formattedTokens: s.formattedTokens || formatTokens(s.currentTokens || 0),
    model: s.model || '',
    userTurns: Number(s.userTurns || 0),
    updatedAt: s.updatedAt || '',
    isLatest: s.conversationId === latestId,
    isCurrent: s.conversationId === conversationId,
    cwdMatched: Boolean(s.cwdMatched),
    source: s.source || 'live',
  }));

  if (
    conversationId &&
    session &&
    !recentSessionsList.some((s) => s.conversationId === conversationId)
  ) {
    recentSessionsList.unshift({
      conversationId,
      harness: session.harness || activeHarness,
      title: session.title || (currentTokens === 0 ? '新对话窗口' : '未命名对话'),
      currentTokens,
      formattedTokens: formatTokens(currentTokens),
      model: session.model || '',
      userTurns: Number(session.userTurns || 0),
      updatedAt: session.updatedAt || '',
      isLatest: conversationId === latestId,
      isCurrent: true,
      cwdMatched: Boolean(session.cwdMatched),
      source: session.source || 'session-store',
    });
  }

  const sessionTitle =
    session?.title ||
    (conversationId ? (currentTokens === 0 ? '新对话窗口' : '未命名对话') : '等待对话活动');

  const focusSource = explicitConvId
    ? 'pinned'
    : hostMetaConvId
      ? 'host-meta'
      : envConvId
        ? 'env'
        : session?.cwdMatched
          ? 'cwd-match'
          : Number(session?.lastUserViewMs || 0) > 0
            ? 'user-view'
            : 'activity';

  const rawSc = convState.lastSilentCompaction;
  const silentCompaction =
    rawSc && typeof rawSc === 'object' && !rawSc.dismissed
      ? {
          reason: rawSc.reason || 'token_drop',
          fromTokens: Number(rawSc.fromTokens || 0),
          toTokens: Number(rawSc.toTokens || 0),
          dropTokens: Number(
            rawSc.dropTokens ??
              Math.max(0, Number(rawSc.fromTokens || 0) - Number(rawSc.toTokens || 0)),
          ),
          dropPercent: Number(rawSc.dropPercent || 0),
          suggestedThreshold: Number(rawSc.suggestedThreshold || 0),
          fromFormatted: formatTokens(Number(rawSc.fromTokens || 0)),
          toFormatted: formatTokens(Number(rawSc.toTokens || 0)),
          suggestedFormatted: formatTokens(Number(rawSc.suggestedThreshold || 0)),
          stepCount: Number(rawSc.stepCount || 0),
          detectedAt: rawSc.detectedAt || '',
          dismissed: false,
        }
      : null;

  return {
    generatedAt: Date.now(),
    focusSource,
    triggerReason,
    activeHarness,
    harnessMeta,
    installedHarnesses,
    availableModels,
    resolvedModelTarget,
    conversationId,
    latestConversationId: latestId,
    isLatestSession: Boolean(conversationId && conversationId === latestId),
    sessionTitle,
    lastUserViewAt:
      Number(session?.lastUserViewMs || 0) > 0
        ? new Date(Number(session.lastUserViewMs)).toISOString()
        : '',
    pluginRoot: PLUGIN_ROOT,
    dataDir: DATA_DIR,
    health,
    silentCompaction,
    metrics: {
      currentTokens,
      formattedTokens: formatTokens(currentTokens),
      tokenSource: session?.tokenSource || (currentTokens === 0 ? 'exact' : 'estimated'),
      inputTokens: Number(session?.inputTokens || 0),
      cacheReadTokens: Number(session?.cacheReadTokens || 0),
      outputTokens: Number(session?.outputTokens || 0),
      cacheHitRatio: Number((session?.cacheHitRatio || 0).toFixed(3)),
      model: session?.model || '',
      totalSteps: Number(session?.totalSteps || 0),
      userTurns: Number(session?.userTurns || 0),
      modelTurns: Number(session?.modelTurns || 0),
      effectiveThreshold,
      formattedThreshold: formatTokens(effectiveThreshold),
      thresholdPercent: Math.min(100, Math.round(thresholdRatio * 100)),
      windowPercent: windowPct,
      workspacePath: Array.isArray(session?.workspacePaths)
        ? session.workspacePaths[0] || session?.cwd || ''
        : session?.cwd || '',
    },
    conversationState: {
      muted: Boolean(convState.muted),
      snoozedUntilTokens: Number(convState.snoozedUntilTokens || 0),
      lastPromptedAtTokens: Number(convState.lastPromptedAtTokens || 0),
    },
    config,
    recentHandoffs: (handoffsStore.items || []).slice(0, 12),
    recentSessions: recentSessionsList,
  };
}

function slugify(text) {
  return (
    String(text || 'handoff')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'handoff'
  );
}

const server = new McpServer({
  name: 'context-handoff',
  version: '1.3.1',
});

// 1. Register the MCP App HTML resource (Antigravity renders this interactively)
server.registerResource(
  'context-handoff-app',
  APP_URI,
  {
    title: 'Context Handoff Interactive Card',
    description:
      'Interactive context monitor, live window switcher, dynamic model picker, threshold settings, and one-click handoff UI',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: loadAppHtml(),
      },
    ],
  }),
);

// 2. Main UI Tool: inline popup card + side pane & global dashboard entrypoints
server.registerTool(
  'show_handoff_prompt',
  {
    title: 'Context Handoff Card',
    description:
      'Display an interactive Context Handoff card (or text summary on CLI harnesses) showing live context token usage, active conversation switcher, dynamically discovered available models, threshold settings, and one-click buttons to generate a handoff document and launch a fresh conversation window.',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Current conversation/session ID (optional; defaults to freshest active window).'),
      triggerReason: z
        .enum(['threshold_reached', 'silent_compaction_detected', 'manual', 'dashboard'])
        .optional()
        .describe('Why the handoff card is being shown.'),
      harness: z
        .enum(['auto', 'antigravity', 'claude-code', 'codex', 'generic'])
        .optional()
        .describe('Optional harness override (defaults to automatic detection).'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Context Handoff' },
          { type: 'global', title: 'Context Handoff' },
        ],
      },
    },
  },
  async ({ conversationId, triggerReason, harness } = {}, extra) => {
    const dashboard = buildDashboardData(conversationId, triggerReason || 'manual', harness || '', {
      extra,
    });
    const { metrics, health, harnessMeta, silentCompaction } = dashboard;
    let summaryText;
    if (triggerReason === 'silent_compaction_detected' && silentCompaction) {
      summaryText = `[${harnessMeta.shortLabel}] ⚠️ 检测到后台疑似发生静默压缩：上下文从 ${silentCompaction.fromFormatted} 骤降至 ${silentCompaction.toFormatted}（-${silentCompaction.dropPercent}%）。已展示预警卡片，建议先确认是否需要 /rewind 回退或点击一键将预警阈值下调至 ${silentCompaction.suggestedFormatted} 抢跑后续压缩线。`;
    } else if (health === 'critical') {
      summaryText = `[${harnessMeta.shortLabel}] 已展示上下文预警与交接卡片：当前上下文约 ${metrics.currentTokens.toLocaleString()} tokens（阈值 ${metrics.effectiveThreshold.toLocaleString()} tokens）。请等待用户确认是否生成交接文档并开启新窗口。`;
    } else {
      summaryText = `[${harnessMeta.shortLabel}] 已展示 Context Handoff 控制面板：当前上下文约 ${metrics.currentTokens.toLocaleString()} tokens（阈值 ${metrics.effectiveThreshold.toLocaleString()} tokens）。`;
    }

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: dashboard,
    };
  },
);

// 3. Model-callable tool: dynamically list real available models & reasoning efforts for active harness
server.registerTool(
  'list_available_models',
  {
    title: 'List Available Models',
    description:
      'Dynamically inspect the active harness (Antigravity, Codex, Claude Code) to return its real available model families and supported reasoning efforts (strictly scoped to the active harness).',
    inputSchema: {
      harness: z
        .enum(['auto', 'antigravity', 'claude-code', 'codex', 'generic'])
        .optional()
        .describe('Target harness to inspect (defaults to active harness).'),
      forceRefresh: z
        .boolean()
        .optional()
        .describe('Force a live CLI rescan instead of using cached results (default: false).'),
    },
  },
  async ({ harness, forceRefresh } = {}, extra) => {
    const dashboard = buildDashboardData('', 'manual', harness || '', {
      forceRefreshModels: Boolean(forceRefresh),
      extra,
    });
    const avail = dashboard.availableModels;
    const payload = {
      activeHarness: dashboard.activeHarness,
      scannedAt: avail.scannedAt,
      sourceSummary: avail.sourceSummary,
      currentSessionModel: avail.currentSessionModel,
      currentSessionFamilyId: avail.currentSessionFamilyId,
      currentSessionEffort: avail.currentSessionEffort,
      configuredDefaultModel: dashboard.config.defaultModel,
      configuredDefaultReasoningEffort: dashboard.config.defaultReasoningEffort,
      families: avail.families,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  },
);

// 4. Model-callable tool: persist structured handoff document & return harness-adapted spawn metadata
server.registerTool(
  'save_handoff_doc',
  {
    title: 'Save Handoff Document',
    description:
      'Save a structured Markdown handoff document to disk and record it in handoff history, returning the file path and exact command metadata to spawn a fresh window on Antigravity, Codex, or Claude Code.',
    inputSchema: {
      title: z.string().min(1).describe('Title for the new continuation conversation, e.g. "[续] 实现登录接口"'),
      handoffMarkdown: z.string().min(20).describe('Full structured Markdown handoff document.'),
      conversationId: z.string().optional().describe('Source conversation/session ID.'),
      workspacePath: z.string().optional().describe('Optional workspace directory to also write .context-handoff/HANDOFF.md.'),
      nextStepSummary: z.string().optional().describe('One-line summary of the immediate next step.'),
      harness: z
        .enum(['auto', 'antigravity', 'claude-code', 'codex', 'generic'])
        .optional()
        .describe('Target harness (defaults to auto-detection).'),
    },
  },
  async ({ title, handoffMarkdown, conversationId, workspacePath, nextStepSummary, harness }, extra) => {
    const config = readConfig(DATA_DIR);
    const sessionsStore = readSessions(DATA_DIR);
    const explicitId =
      normalizeRequestedConvId(conversationId) ||
      normalizeRequestedConvId(extractConversationIdFromExtra(extra));

    const initialHarness = detectActiveHarness({
      explicitHarness: harness || cli.harness || sessionsStore.sessions[explicitId]?.harness,
    });

    const requestedId = explicitId || resolveRuntimeEnvConvId(initialHarness);
    const preferredCwd = resolvePreferredCwd(initialHarness, extra);

    const liveSessions = discoverLiveSessions({
      harness: initialHarness,
      dataDir: DATA_DIR,
      limit: 6,
      includeSubagents: false,
      preferredCwd,
    });

    const sourceId = requestedId || liveSessions[0]?.conversationId || sessionsStore.latestConversationId || '';
    const session =
      liveSessions.find((s) => s.conversationId === sourceId) ||
      (sourceId ? sessionsStore.sessions[sourceId] : null) ||
      (sourceId && initialHarness === 'codex' ? resolveCodexConversationFromDisk(sourceId) : null) ||
      null;

    const activeHarness = detectActiveHarness({
      explicitHarness: harness || cli.harness || session?.harness,
    });

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const handoffId = `ho-${Date.now().toString(36)}`;
    const handoffsDir = path.join(DATA_DIR, 'handoffs');
    fs.mkdirSync(handoffsDir, { recursive: true });

    const fileName = `${stamp}-${slugify(title)}.md`;
    const handoffPath = path.join(handoffsDir, fileName);
    fs.writeFileSync(handoffPath, handoffMarkdown, 'utf8');

    let workspaceHandoffPath = '';
    const resolvedWorkspace =
      workspacePath ||
      (Array.isArray(session?.workspacePaths) ? session.workspacePaths[0] : '') ||
      session?.cwd ||
      '';

    if (config.saveWorkspaceCopy && resolvedWorkspace && fs.existsSync(resolvedWorkspace)) {
      try {
        const wsDir = path.join(resolvedWorkspace, '.context-handoff');
        fs.mkdirSync(wsDir, { recursive: true });
        workspaceHandoffPath = path.join(wsDir, 'HANDOFF.md');
        fs.writeFileSync(workspaceHandoffPath, handoffMarkdown, 'utf8');
      } catch {
        workspaceHandoffPath = '';
      }
    }

    const entry = recordHandoff(DATA_DIR, {
      id: handoffId,
      title,
      harness: activeHarness,
      sourceConversationId: sourceId,
      newConversationId: '',
      handoffPath,
      workspaceHandoffPath,
      nextStepSummary: nextStepSummary || '',
      tokensAtHandoff: Number(session?.currentTokens || 0),
      model: session?.model || '',
      status: 'saved',
      createdAt: now.toISOString(),
    });

    const spawnerPath = path.join(PLUGIN_ROOT, 'scripts', 'spawn-window.mjs');
    const sessionModelForHarness =
      session?.model && (!session.harness || session.harness === activeHarness)
        ? session.model
        : '';
    const discovered = discoverAvailableModels({
      activeHarness,
      currentSessionModel: sessionModelForHarness,
      configuredModel: config.defaultModel,
      configuredEffort: config.defaultReasoningEffort,
      dataDir: DATA_DIR,
      forceRefresh: false,
    });
    const resolved = resolveModelAndEffort({
      model: config.defaultModel,
      effort: config.defaultReasoningEffort,
      currentSessionModel: sessionModelForHarness,
      activeHarness,
      families: discovered.families,
    });

    const resultPayload = {
      handoffId: entry.id,
      harness: activeHarness,
      sourceConversationId: sourceId,
      handoffPath,
      workspaceHandoffPath,
      spawnerScript: spawnerPath,
      dataDir: DATA_DIR,
      recommendedModel: resolved.modelId,
      recommendedEffort: resolved.effort,
      recommendedDisplayLabel: resolved.displayLabel,
      autoArchiveOld: Boolean(config.autoArchiveOld),
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(resultPayload, null, 2) }],
      structuredContent: resultPayload,
    };
  },
);

// 5. App-only tools (directly callable by the interactive MCP App UI)
server.registerTool(
  'app_get_dashboard',
  {
    title: 'Refresh Dashboard',
    description: 'Fetch latest metrics, live sessions, dynamically discovered models, configuration, and handoff history.',
    inputSchema: {
      conversationId: z.string().optional(),
      forceRefresh: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId, forceRefresh } = {}, extra) => {
    const dashboard = buildDashboardData(conversationId, 'dashboard', '', {
      forceRefreshModels: Boolean(forceRefresh),
      extra,
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: dashboard,
    };
  },
);

server.registerTool(
  'app_update_config',
  {
    title: 'Update Context Handoff Config',
    description: 'Update threshold, context window, model, reasoning effort, and behavior configuration.',
    inputSchema: {
      enabled: z.boolean().optional(),
      thresholdTokens: z.number().optional(),
      contextWindowTokens: z.number().optional(),
      snoozeStepTokens: z.number().optional(),
      minRepromptGapTokens: z.number().optional(),
      defaultModel: z.string().optional(),
      defaultReasoningEffort: z.string().optional(),
      saveWorkspaceCopy: z.boolean().optional(),
      autoArchiveOld: z.boolean().optional(),
      alertOnSilentCompaction: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId, ...patch } = {}, extra) => {
    updateConfig(DATA_DIR, patch);
    const dashboard = buildDashboardData(conversationId, 'dashboard', '', { extra });
    return {
      content: [{ type: 'text', text: 'config updated' }],
      structuredContent: dashboard,
    };
  },
);

server.registerTool(
  'app_snooze',
  {
    title: 'Snooze Alert for Conversation',
    description: 'Raise the threshold for the active conversation by snoozeStepTokens.',
    inputSchema: {
      conversationId: z.string().optional(),
      extraTokens: z.number().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId, extraTokens } = {}, extra) => {
    const dashboardBefore = buildDashboardData(conversationId, 'dashboard', '', { extra });
    const targetId = dashboardBefore.conversationId;
    if (targetId) {
      const step = Number(extraTokens || dashboardBefore.config.snoozeStepTokens || 128000);
      const base = Math.max(
        dashboardBefore.metrics.currentTokens,
        dashboardBefore.metrics.effectiveThreshold,
      );
      updateConversationState(DATA_DIR, targetId, {
        muted: false,
        snoozedUntilTokens: base + step,
      });
    }
    const dashboard = buildDashboardData(targetId, 'dashboard', '', { extra });
    return {
      content: [{ type: 'text', text: 'snoozed' }],
      structuredContent: dashboard,
    };
  },
);

server.registerTool(
  'app_mute',
  {
    title: 'Toggle Mute for Conversation',
    description: 'Mute or unmute threshold prompts for the active conversation.',
    inputSchema: {
      conversationId: z.string().optional(),
      muted: z.boolean(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId, muted }, extra) => {
    const dashboardBefore = buildDashboardData(conversationId, 'dashboard', '', { extra });
    const targetId = dashboardBefore.conversationId;
    if (targetId) {
      updateConversationState(DATA_DIR, targetId, { muted: Boolean(muted) });
    }
    const dashboard = buildDashboardData(targetId, 'dashboard', '', { extra });
    return {
      content: [{ type: 'text', text: muted ? 'muted' : 'unmuted' }],
      structuredContent: dashboard,
    };
  },
);

server.registerTool(
  'app_dismiss_compaction_alert',
  {
    title: 'Dismiss Silent Compaction Alert',
    description: 'Dismiss the active silent compaction radar alert for the conversation.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId } = {}, extra) => {
    const dashboardBefore = buildDashboardData(conversationId, 'dashboard', '', { extra });
    const targetId = dashboardBefore.conversationId;
    if (targetId) {
      const stateStore = readState(DATA_DIR);
      const existing = stateStore.conversations[targetId]?.lastSilentCompaction;
      updateConversationState(DATA_DIR, targetId, {
        lastSilentCompaction:
          existing && typeof existing === 'object' ? { ...existing, dismissed: true } : null,
      });
    }
    const dashboard = buildDashboardData(targetId, 'dashboard', '', { extra });
    return {
      content: [{ type: 'text', text: 'dismissed' }],
      structuredContent: dashboard,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
