import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const moduleRequire = createRequire(import.meta.url);
let cachedSqliteDatabaseSync = null;
let sqliteLoadAttempted = false;

function getSqliteDatabaseSync() {
  if (process.env.CONTEXT_HANDOFF_DISABLE_SQLITE === '1') {
    return null;
  }
  if (cachedSqliteDatabaseSync) {
    return cachedSqliteDatabaseSync;
  }
  if (sqliteLoadAttempted) {
    return null;
  }
  sqliteLoadAttempted = true;
  try {
    const mod = moduleRequire('node:sqlite');
    if (typeof mod?.DatabaseSync === 'function') {
      cachedSqliteDatabaseSync = mod.DatabaseSync;
      return cachedSqliteDatabaseSync;
    }
  } catch {
    // Node 18/20 or runtime without built-in node:sqlite: gracefully fall back to JSONL scanning
  }
  return null;
}

export function cleanWindowsExtendedPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${trimmed.slice(8)}`;
  }
  if (trimmed.startsWith('\\\\?\\')) {
    return trimmed.slice(4);
  }
  return trimmed;
}

export function normalizeCwdForCompare(rawPath) {
  const cleaned = cleanWindowsExtendedPath(rawPath);
  if (!cleaned) return '';
  let resolved = cleaned;
  try {
    resolved = path.resolve(cleaned);
  } catch {
    resolved = cleaned;
  }
  let normalized = resolved.replace(/\\/g, '/');
  // Strip trailing slashes except for filesystem roots ("/" or "C:/")
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export const DEFAULT_CONFIG = {
  enabled: true,
  thresholdTokens: 256000,
  contextWindowTokens: 1000000,
  snoozeStepTokens: 128000,
  minRepromptGapTokens: 64000,
  defaultModel: 'inherit',
  defaultReasoningEffort: 'inherit',
  saveWorkspaceCopy: true,
  autoArchiveOld: false,
  alertOnSilentCompaction: true,
};

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait
    }
  }
}

export function resolveDataDir(explicitDir) {
  const dir =
    explicitDir ||
    process.env.CONTEXT_HANDOFF_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'context-handoff');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return structuredClone(fallback);
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return structuredClone(fallback);
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = JSON.stringify(value, null, 2);
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;

  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');

    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
          sleepSync(12 * (attempt + 1));
          continue;
        }
        break;
      }
    }

    if (!renamed) {
      // Windows antivirus / concurrent-reader fallback when renameSync hits EPERM/EBUSY
      try {
        fs.writeFileSync(filePath, serialized, 'utf8');
      } catch {
        throw lastErr;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
  }
}

export function readConfig(dataDir) {
  const filePath = path.join(dataDir, 'config.json');
  const saved = readJsonSafe(filePath, {});
  return { ...DEFAULT_CONFIG, ...saved };
}

export function updateConfig(dataDir, patch) {
  const current = readConfig(dataDir);
  const next = { ...current };

  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (Number.isFinite(Number(patch.thresholdTokens))) {
    next.thresholdTokens = Math.max(5000, Math.min(4000000, Math.round(Number(patch.thresholdTokens))));
  }
  if (Number.isFinite(Number(patch.contextWindowTokens))) {
    next.contextWindowTokens = Math.max(10000, Math.min(4000000, Math.round(Number(patch.contextWindowTokens))));
  }
  if (Number.isFinite(Number(patch.snoozeStepTokens))) {
    next.snoozeStepTokens = Math.max(5000, Math.min(1000000, Math.round(Number(patch.snoozeStepTokens))));
  }
  if (Number.isFinite(Number(patch.minRepromptGapTokens))) {
    next.minRepromptGapTokens = Math.max(2000, Math.min(1000000, Math.round(Number(patch.minRepromptGapTokens))));
  }
  if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) {
    next.defaultModel = patch.defaultModel.trim();
  }
  if (typeof patch.defaultReasoningEffort === 'string' && patch.defaultReasoningEffort.trim()) {
    const cleanEffort = patch.defaultReasoningEffort.trim().toLowerCase();
    if (/^[a-z0-9_-]{1,32}$/.test(cleanEffort)) {
      next.defaultReasoningEffort = cleanEffort;
    }
  }
  if (typeof patch.saveWorkspaceCopy === 'boolean') next.saveWorkspaceCopy = patch.saveWorkspaceCopy;
  if (typeof patch.autoArchiveOld === 'boolean') next.autoArchiveOld = patch.autoArchiveOld;
  if (typeof patch.alertOnSilentCompaction === 'boolean') {
    next.alertOnSilentCompaction = patch.alertOnSilentCompaction;
  }

  writeJsonAtomic(path.join(dataDir, 'config.json'), next);
  return next;
}

export function readState(dataDir) {
  return readJsonSafe(path.join(dataDir, 'state.json'), { conversations: {} });
}

export function updateConversationState(dataDir, conversationId, patch) {
  const state = readState(dataDir);
  const prev = {
    muted: false,
    snoozedUntilTokens: 0,
    lastPromptedAtTokens: 0,
    lastSeenTokens: 0,
    lastSeenProgress: 0,
    lastSeenSteps: 0,
    lastSeenBytes: 0,
    lastCompactionMarkerCount: 0,
    lastCompactionAlertAtProgress: 0,
    lastSilentCompaction: null,
    ...(state.conversations[conversationId] || {}),
  };
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'lastSilentCompaction')) {
    next.lastSilentCompaction =
      patch.lastSilentCompaction && typeof patch.lastSilentCompaction === 'object'
        ? { ...patch.lastSilentCompaction }
        : null;
  }
  state.conversations[conversationId] = next;

  // Keep only the 100 most recently updated conversations
  const entries = Object.entries(state.conversations);
  if (entries.length > 100) {
    entries.sort((a, b) => String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || '')));
    state.conversations = Object.fromEntries(entries.slice(0, 100));
  }

  writeJsonAtomic(path.join(dataDir, 'state.json'), state);
  return state.conversations[conversationId];
}

/**
 * Compute a clean pre-emptive threshold below an observed silent compaction ceiling:
 * 80% of the pre-compaction token count rounded down to the nearest 8k, floored at 64k.
 */
export function computePreemptiveThreshold(compactedFromTokens) {
  const raw = Number(compactedFromTokens || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 64000;
  return Math.max(64000, Math.floor((raw * 0.8) / 8000) * 8000);
}

/**
 * Derive a monotonic transcript progress metric for anti-/rewind and anti-spam checks
 * that remains exact even in `{ fast: true }` mode on transcripts > 128 KB.
 */
export function getTranscriptProgressMetric(metrics) {
  if (!metrics || typeof metrics !== 'object') return 0;
  const stepIdx = Number(metrics.latestStepIndex || 0);
  if (Number.isFinite(stepIdx) && stepIdx > 0) return stepIdx;
  const totalSteps = Number(metrics.totalSteps || 0);
  if (Number.isFinite(totalSteps) && totalSteps > 0) return totalSteps;
  const bytes = Number(metrics.transcriptBytes || 0);
  if (Number.isFinite(bytes) && bytes > 0) return bytes;
  return 0;
}

/**
 * Pure zero-false-positive Silent Compaction Radar detector.
 * Guards against manual `/compact`, `/rewind` step/size rollbacks, small normal fluctuations,
 * short chats (< 60k), and duplicate alerts on the same progress watermark.
 */
export function detectSilentCompaction({
  prevState,
  metrics,
  lastUserInput = '',
  explicitCompactionCount,
} = {}) {
  if (!metrics || typeof metrics !== 'object') return null;

  // (a) Ignore manual /compact triggered explicitly by the user
  const normalizedInput = String(lastUserInput || '').trim().toLowerCase();
  if (normalizedInput.startsWith('/compact')) {
    return null;
  }

  const currentTokens = Number(metrics.currentTokens || 0);
  const prevTokens = Number(prevState?.lastSeenTokens || 0);

  const currentSteps = Number(metrics.totalSteps || 0);
  const currentStepIdx = Number(metrics.latestStepIndex || 0);
  const currentBytes = Number(metrics.transcriptBytes || 0);
  const currentProgress = getTranscriptProgressMetric(metrics);

  const prevSteps = Number(prevState?.lastSeenSteps || 0);
  const prevBytes = Number(prevState?.lastSeenBytes || 0);
  const prevProgress = Number(
    prevState?.lastSeenProgress || prevState?.lastSeenSteps || prevState?.lastSeenBytes || 0,
  );

  // (d) Anti-spam: do not fire again for this exact compaction progress watermark
  const lastAlertProgress = Number(prevState?.lastCompactionAlertAtProgress || 0);
  if (currentProgress > 0 && lastAlertProgress === currentProgress) {
    return null;
  }

  // Anti-/rewind guard: real compaction appends to append-only transcripts, whereas /rewind
  // moves step count backwards or truncates transcript bytes.
  const isRewind =
    (prevProgress > 0 && currentProgress > 0 && currentProgress < prevProgress) ||
    (prevSteps > 0 && currentSteps > 0 && currentSteps < prevSteps) ||
    (prevBytes > 0 && currentBytes > 0 && currentBytes < prevBytes);

  if (isRewind) {
    return null;
  }

  const markerCount =
    explicitCompactionCount !== undefined && explicitCompactionCount !== null
      ? Number(explicitCompactionCount || 0)
      : Number(metrics.compactionMarkerCount || 0);
  const prevMarkerCount = Number(prevState?.lastCompactionMarkerCount || 0);

  const buildEvent = (reason, fromTokens, toTokens) => {
    const safeFrom = Math.max(0, Math.round(fromTokens));
    const safeTo = Math.max(0, Math.round(toTokens));
    const dropTokens = Math.max(0, safeFrom - safeTo);
    const dropPercent = safeFrom > 0 ? Math.round((dropTokens / safeFrom) * 100) : 0;
    return {
      reason,
      fromTokens: safeFrom,
      toTokens: safeTo,
      dropTokens,
      dropPercent,
      suggestedThreshold: computePreemptiveThreshold(safeFrom),
      stepCount: currentStepIdx || currentSteps || currentProgress,
      progressMetric: currentProgress,
      detectedAt: new Date().toISOString(),
    };
  };

  // (b) Explicit compaction boundary/summary marker appeared (and NOT a rewind)
  if (markerCount > prevMarkerCount) {
    const fromTokens = Math.max(prevTokens, currentTokens);
    return buildEvent('explicit_marker', fromTokens, currentTokens);
  }

  // (c) Universal high-water mark sudden-drop fallback
  if (
    metrics.tokenSource === 'exact' &&
    prevTokens >= 60000 &&
    currentTokens > 0 &&
    currentTokens <= prevTokens * 0.75 &&
    prevTokens - currentTokens >= 30000
  ) {
    return buildEvent('token_drop', prevTokens, currentTokens);
  }

  return null;
}

export function readSessions(dataDir) {
  return readJsonSafe(path.join(dataDir, 'sessions.json'), {
    latestConversationId: null,
    sessions: {},
  });
}

/**
 * Upsert a conversation session into sessions.json.
 * Pass `{ touchLatest: false }` for read-only dashboard refreshes so inspecting an
 * older window NEVER overwrites `latestConversationId` or bumps its `updatedAt`.
 */
export function upsertSession(dataDir, session, { touchLatest = true } = {}) {
  if (!session?.conversationId) return null;
  const store = readSessions(dataDir);
  const prev = store.sessions[session.conversationId] || {};
  const nowMs = Date.now();

  const merged = {
    ...prev,
    ...session,
    title: session.title || prev.title || '',
  };

  if (touchLatest) {
    store.latestConversationId = session.conversationId;
    const explicitActivity = Number(session.lastActivityMs || session.activityMs || 0);
    merged.lastActivityMs = Math.max(nowMs, explicitActivity, Number(prev.lastActivityMs || 0));
    merged.updatedAt = new Date(merged.lastActivityMs).toISOString();
  } else {
    const derivedMs = Number(
      prev.lastActivityMs || session.lastActivityMs || session.activityMs || session.mtimeMs || 0,
    );
    merged.lastActivityMs = derivedMs;
    merged.updatedAt =
      prev.updatedAt ||
      session.updatedAt ||
      (derivedMs > 0 ? new Date(derivedMs).toISOString() : '');
  }

  store.sessions[session.conversationId] = merged;

  const entries = Object.entries(store.sessions);
  if (entries.length > 60) {
    entries.sort((a, b) => {
      const am = Number(a[1].lastActivityMs || Date.parse(a[1].updatedAt || '') || 0);
      const bm = Number(b[1].lastActivityMs || Date.parse(b[1].updatedAt || '') || 0);
      return bm - am;
    });
    store.sessions = Object.fromEntries(entries.slice(0, 60));
  }

  writeJsonAtomic(path.join(dataDir, 'sessions.json'), store);
  return store.sessions[session.conversationId];
}

export function readHandoffs(dataDir) {
  return readJsonSafe(path.join(dataDir, 'handoffs.json'), { items: [] });
}

export function recordHandoff(dataDir, item) {
  const store = readHandoffs(dataDir);
  store.items.unshift(item);
  if (store.items.length > 50) store.items = store.items.slice(0, 50);
  writeJsonAtomic(path.join(dataDir, 'handoffs.json'), store);
  return item;
}

export function updateHandoffRecord(dataDir, handoffId, patch) {
  const store = readHandoffs(dataDir);
  const target = store.items.find((x) => x.id === handoffId);
  if (!target) return null;
  Object.assign(target, patch, { updatedAt: new Date().toISOString() });
  writeJsonAtomic(path.join(dataDir, 'handoffs.json'), store);
  return target;
}

function cleanSnippet(rawText, maxLen = 46) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText;

  // Extract inside <USER_REQUEST>...</USER_REQUEST> if present
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i);
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1];
  }

  // Strip handoff kickoff boilerplate so the real task title shines through
  text = text.replace(/^#\s*交接启动指令[^\n]*\n*/i, '');
  text = text.replace(/你是一个全新的干净对话窗口[^\n]*\n*/g, '');

  // Remove XML-like metadata tags and markdown noise
  text = text.replace(/<[A-Z_]+>[\s\S]*?<\/[A-Z_]+>/g, ' ');
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/^\s*#+\s*/gm, '');
  text = text.replace(/\s+/g, ' ').trim();

  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1).trim()}…`;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) return part;
      if (part && typeof part.text === 'string' && part.text.trim()) return part.text;
      if (part && typeof part.input_text === 'string' && part.input_text.trim()) return part.input_text;
    }
  }
  return '';
}

/**
 * Inspect only the first 8 KB of a transcript file to cheaply determine:
 * - whether it is a subagent / swarm-worker transcript (`isSubagent`)
 * - a short human-readable title/snippet (`title`)
 * - optional `cwd` and `sessionId`
 */
export function inspectTranscriptHead(transcriptPath, harness = 'antigravity') {
  const meta = {
    isSubagent: false,
    title: '',
    cwd: '',
    sessionId: '',
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return meta;
  }

  let fd = null;
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size === 0) {
      return meta;
    }

    const readLen = Math.min(stat.size, 8192);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(transcriptPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    const headText = buf.toString('utf8', 0, bytesRead);
    const lines = headText.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length === 0) return meta;

    const baseName = path.basename(transcriptPath);
    if (harness === 'claude-code' && baseName.startsWith('agent-')) {
      meta.isSubagent = true;
    }

    // Parse first line (or regex-fallback if line 0 > 8 KB)
    const firstLine = lines[0];
    let firstObj = null;
    try {
      firstObj = JSON.parse(firstLine);
    } catch {
      // First line exceeds 8 KB; extract key fields via regex
    }

    if (harness === 'antigravity') {
      const source = firstObj?.source || firstLine.match(/"source"\s*:\s*"([^"]+)"/)?.[1] || '';
      const type = firstObj?.type || firstLine.match(/"type"\s*:\s*"([^"]+)"/)?.[1] || '';

      if (source === 'SYSTEM' && (type === 'SYSTEM_MESSAGE' || type === 'EPHEMERAL_MESSAGE')) {
        meta.isSubagent = true;
      }

      if (firstObj && (type === 'USER_INPUT' || source === 'USER_EXPLICIT' || source === 'USER')) {
        meta.title = cleanSnippet(extractTextFromContent(firstObj.content));
      } else if (!firstObj && (type === 'USER_INPUT' || source === 'USER_EXPLICIT' || source === 'USER')) {
        // Extract <USER_REQUEST> directly from JSON-escaped head string
        const escapedReq = firstLine.match(/<USER_REQUEST>\\n([\s\S]{1,800}?)(?:\\n<\/USER_REQUEST>|$)/);
        if (escapedReq?.[1]) {
          const decoded = escapedReq[1]
            .replace(/\\n/g, ' ')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
          meta.title = cleanSnippet(decoded);
        }
      }

      if (!meta.title && !meta.isSubagent) {
        // Check subsequent lines in the 8 KB head for the first USER_INPUT
        for (let i = 1; i < lines.length; i += 1) {
          if (!lines[i].includes('"USER_INPUT"') && !lines[i].includes('"USER_EXPLICIT"')) continue;
          try {
            const obj = JSON.parse(lines[i]);
            const candidate = cleanSnippet(extractTextFromContent(obj.content));
            if (candidate) {
              meta.title = candidate;
              break;
            }
          } catch {
            // ignore truncated last line
          }
        }
      }
      return meta;
    }

    if (harness === 'codex') {
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'session_meta' && obj.payload) {
            if (obj.payload.id) meta.sessionId = String(obj.payload.id);
            if (obj.payload.cwd) meta.cwd = String(obj.payload.cwd);
            if (
              typeof obj.payload.source === 'string' &&
              obj.payload.source.toLowerCase().includes('subagent')
            ) {
              meta.isSubagent = true;
            }
          }
          if (!meta.title) {
            if (obj.payload?.type === 'user_message' && obj.payload?.message) {
              meta.title = cleanSnippet(String(obj.payload.message));
            } else if (
              obj.type === 'response_item' &&
              obj.payload?.role === 'user' &&
              obj.payload?.content
            ) {
              const txt = extractTextFromContent(obj.payload.content);
              if (txt && !txt.startsWith('<environment_context>')) {
                meta.title = cleanSnippet(txt);
              }
            }
          }
        } catch {
          // ignore truncated line
        }
      }
      return meta;
    }

    if (harness === 'claude-code') {
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.sessionId && !meta.sessionId) meta.sessionId = String(obj.sessionId);
          if (obj.cwd && !meta.cwd) meta.cwd = String(obj.cwd);
          if (obj.isSidechain === true) meta.isSubagent = true;
          if (!meta.title && (obj.type === 'user' || obj.message?.role === 'user')) {
            const txt = extractTextFromContent(obj.message?.content ?? obj.content);
            if (txt) meta.title = cleanSnippet(txt);
          }
        } catch {
          // ignore truncated line
        }
      }
      return meta;
    }
  } catch {
    // ignore unreadable head
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return meta;
}

export function extractTranscriptTitle(transcriptPath, harness = 'antigravity') {
  return inspectTranscriptHead(transcriptPath, harness).title || '';
}

function extractCandidateModel(entry) {
  const candidate =
    entry.model ||
    entry.message?.model ||
    entry.payload?.model ||
    entry.payload?.turn_context?.model ||
    entry.payload?.info?.model ||
    '';
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed && trimmed !== 'auto') return trimmed;
  }
  return '';
}

function extractCodexLastTokenUsage(obj, fallbackModel = '') {
  if (!obj || typeof obj !== 'object') return null;

  // CRITICAL: Use ONLY last_token_usage (NEVER cumulative total_token_usage or threads.tokens_used!)
  const candidates = [
    obj.payload?.type === 'token_count' ? obj.payload?.info : null,
    obj.type === 'token_count' || obj.type === 'tokenCount' || obj.type === 'tokenUsage' || obj.type === 'token_usage'
      ? obj.info || obj
      : null,
    obj.info?.last_token_usage || obj.info?.lastTokenUsage ? obj.info : null,
    obj.last_token_usage || obj.lastTokenUsage ? obj : null,
  ];

  for (const container of candidates) {
    if (!container || typeof container !== 'object') continue;
    const usage = container.last_token_usage || container.lastTokenUsage || null;
    if (!usage || typeof usage !== 'object') continue;

    const rawInput = Number(usage.input_tokens ?? usage.inputTokens ?? NaN);
    if (!Number.isFinite(rawInput) || rawInput <= 0) continue;

    const cached = Math.max(0, Number(usage.cached_input_tokens ?? usage.cachedInputTokens ?? 0) || 0);
    // In OpenAI APIs, cached_input_tokens is a subset of input_tokens
    const nonCached = Math.max(0, rawInput - cached);
    const outputTokens = Math.max(0, Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0);
    const contextWindow =
      Number(
        container.model_context_window ??
          container.modelContextWindow ??
          obj.model_context_window ??
          obj.modelContextWindow ??
          0,
      ) || null;
    return {
      inputTokens: nonCached,
      cacheReadTokens: cached,
      outputTokens,
      model: extractCandidateModel(obj) || fallbackModel,
      contextWindow,
    };
  }

  return null;
}

function extractUsageFromEntry(entry, fallbackModel = '') {
  // 1. Antigravity format: { type: "PLANNER_RESPONSE", input_tokens, cache_read_tokens, output_tokens }
  if (typeof entry.input_tokens === 'number' || typeof entry.cache_read_tokens === 'number') {
    const inputTokens = Number(entry.input_tokens || 0);
    const cacheReadTokens = Number(entry.cache_read_tokens || 0);
    const outputTokens = Number(entry.output_tokens || 0);
    // Guard against 0-token errored/aborted PLANNER_RESPONSE rows
    if (inputTokens + cacheReadTokens > 0) {
      return {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        model: extractCandidateModel(entry) || fallbackModel,
        contextWindow: null,
      };
    }
    return null;
  }

  // 2. Claude Code format: { type: "assistant", message: { model, usage: { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } } }
  const claudeUsage = entry.message?.usage || entry.usage;
  if (
    claudeUsage &&
    (typeof claudeUsage.input_tokens === 'number' ||
      typeof claudeUsage.cache_read_input_tokens === 'number')
  ) {
    const inputTokens =
      Number(claudeUsage.input_tokens || 0) +
      Number(claudeUsage.cache_creation_input_tokens || 0);
    const cacheReadTokens = Number(claudeUsage.cache_read_input_tokens || 0);
    const outputTokens = Number(claudeUsage.output_tokens || 0);
    // Guard against empty/synthetic assistant rows
    if (inputTokens + cacheReadTokens > 0) {
      return {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        model: (typeof entry.message?.model === 'string' && entry.message.model.trim()) || fallbackModel,
        contextWindow: null,
      };
    }
    return null;
  }

  // 3. Codex rollout format: { type: "event_msg", payload: { type: "token_count", info: { last_token_usage, model_context_window } } }
  return extractCodexLastTokenUsage(entry, fallbackModel);
}

function lineMightHaveUsage(line) {
  return (
    line.includes('"input_tokens"') ||
    line.includes('"cache_read_tokens"') ||
    line.includes('"cache_read_input_tokens"') ||
    line.includes('"last_token_usage"')
  );
}

function lineMightHaveModel(line) {
  return line.includes('"model"');
}

function lineMightHaveCompactionMarker(line) {
  return (
    line.includes('compact_boundary') ||
    line.includes('isCompactSummary') ||
    line.includes('contextCompaction') ||
    line.includes('CORTEX_STEP_TYPE_CHECKPOINT') ||
    line.includes('"CHECKPOINT"') ||
    line.includes('"compacted"') ||
    line.includes('"CONTEXT_COMPACTION"')
  );
}

function isExplicitCompactionEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;

  // 1. Claude Code: compact_boundary or isCompactSummary: true
  if (entry.subtype === 'compact_boundary' || entry.type === 'compact_boundary') {
    return true;
  }
  if (entry.isCompactSummary === true) {
    return true;
  }

  // 2. Codex: contextCompaction / compacted events
  if (
    entry.type === 'contextCompaction' ||
    entry.item_type === 'contextCompaction' ||
    entry.type === 'compacted' ||
    entry.payload?.type === 'contextCompaction' ||
    entry.payload?.type === 'compacted'
  ) {
    return true;
  }

  // 3. Antigravity: CORTEX_STEP_TYPE_CHECKPOINT or CHECKPOINT with compaction semantics
  const rawType = String(entry.type || entry.step_type || '');
  if (
    rawType === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    rawType === 'CONTEXT_COMPACTION' ||
    rawType === 'COMPACTION'
  ) {
    return true;
  }
  if (rawType === 'CHECKPOINT') {
    if (
      entry.is_compaction === true ||
      entry.compacted === true ||
      entry.checkpoint_type === 'compaction' ||
      entry.subtype === 'compaction' ||
      Boolean(entry.summary || entry.compaction_summary) ||
      (typeof entry.content === 'string' && /compact|summar|压缩|摘要/i.test(entry.content))
    ) {
      return true;
    }
  }

  return false;
}

function lineMightBeUserInput(line) {
  return (
    line.includes('"USER_INPUT"') ||
    line.includes('"USER_EXPLICIT"') ||
    line.includes('"type":"user"') ||
    line.includes('"type": "user"') ||
    line.includes('"user_message"') ||
    (line.includes('"response_item"') && line.includes('"user"'))
  );
}

function extractRawUserInputFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  let text = '';
  if (entry.type === 'USER_INPUT' || entry.source === 'USER_EXPLICIT' || entry.source === 'USER') {
    text = extractTextFromContent(entry.content);
  } else if (entry.type === 'user' && !entry.isCompactSummary) {
    text = extractTextFromContent(entry.message?.content ?? entry.content);
  } else if (entry.payload?.type === 'user_message' && typeof entry.payload?.message === 'string') {
    text = entry.payload.message;
  } else if (entry.type === 'response_item' && entry.payload?.role === 'user') {
    const candidate = extractTextFromContent(entry.payload.content);
    if (candidate && !candidate.startsWith('<environment_context>')) {
      text = candidate;
    }
  }
  if (!text) return '';
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i);
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1];
  }
  return text.trim();
}

function countTurnsFastInText(text, result) {
  let totalSteps = 0;
  let totalChars = 0;
  let userTurns = 0;
  let modelTurns = 0;

  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = len;
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const lineLen = lineEnd - start;
    if (lineLen > 0) {
      const line = text.slice(start, lineEnd);
      if (line.trim()) {
        totalSteps += 1;
        totalChars += lineLen;

        if (
          line.includes('"USER_INPUT"') ||
          line.includes('"source":"USER"') ||
          line.includes('"source": "USER"') ||
          line.includes('"type":"user"') ||
          line.includes('"type": "user"') ||
          line.includes('"role":"user"') ||
          line.includes('"role": "user"') ||
          line.includes('"user_message"')
        ) {
          userTurns += 1;
        }
        if (
          line.includes('"PLANNER_RESPONSE"') ||
          line.includes('"type":"assistant"') ||
          line.includes('"type": "assistant"') ||
          line.includes('"role":"assistant"') ||
          line.includes('"role": "assistant"') ||
          line.includes('"agent_message"')
        ) {
          modelTurns += 1;
        }
      }
    }
    start = end + 1;
  }

  result.totalSteps = totalSteps;
  result.userTurns = userTurns;
  result.modelTurns = modelTurns;
  return totalChars;
}

/**
 * High-performance exact transcript analyzer for Antigravity, Codex, and Claude Code.
 * Uses reverse chunked tail-reading with substring pre-filtering so even 10-50 MB
 * transcripts resolve exact token usage in ~1-3 ms.
 *
 * Pass `{ fast: true }` on hot paths (hooks, session listing) to skip full-file
 * turn counting on transcripts > 256 KB.
 */
export function analyzeTranscript(transcriptPath, { fast = false } = {}) {
  const result = {
    currentTokens: 0,
    tokenSource: 'estimated',
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheHitRatio: 0,
    model: '',
    contextWindow: null,
    totalSteps: 0,
    latestStepIndex: 0,
    userTurns: 0,
    modelTurns: 0,
    compactionMarkerCount: 0,
    lastUserInput: '',
    transcriptBytes: 0,
    mtimeMs: 0,
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return result;
  }

  let fd = null;
  try {
    const stat = fs.statSync(transcriptPath);
    result.transcriptBytes = stat.size;
    result.mtimeMs = stat.mtimeMs;
    if (stat.size === 0) {
      return result;
    }

    fd = fs.openSync(transcriptPath, 'r');

    // Reverse chunked tail-reading with byte-safe UTF-8 boundary handling
    const CHUNK_SIZES = [128 * 1024, 512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];
    let offset = stat.size;
    let carryBuf = Buffer.alloc(0);
    let chunkIdx = 0;
    let latestUsage = null;
    let observedModel = '';
    let latestStepIndex = 0;
    let compactionMarkerCount = 0;
    let lastUserInput = '';
    let fullFileTextIfSmall = '';
    let extraChunksForModel = 0;

    while (offset > 0) {
      const targetChunk = CHUNK_SIZES[Math.min(chunkIdx, CHUNK_SIZES.length - 1)];
      const chunkStart = Math.max(0, offset - targetChunk);
      const readLen = offset - chunkStart;
      const chunkBuf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, readLen, chunkStart);
      const actualBuf = bytesRead === readLen ? chunkBuf : chunkBuf.subarray(0, bytesRead);

      let completeBuf;
      if (chunkStart === 0) {
        completeBuf = carryBuf.length > 0 ? Buffer.concat([actualBuf, carryBuf]) : actualBuf;
        carryBuf = Buffer.alloc(0);
      } else {
        const firstNl = actualBuf.indexOf(0x0a);
        if (firstNl === -1) {
          carryBuf = carryBuf.length > 0 ? Buffer.concat([actualBuf, carryBuf]) : actualBuf;
          offset = chunkStart;
          chunkIdx += 1;
          continue;
        }
        const tailSlice = actualBuf.subarray(firstNl + 1);
        completeBuf = carryBuf.length > 0 ? Buffer.concat([tailSlice, carryBuf]) : tailSlice;
        carryBuf = Buffer.from(actualBuf.subarray(0, firstNl));
      }

      const text = completeBuf.toString('utf8');
      if (chunkStart === 0 && offset === stat.size) {
        fullFileTextIfSmall = text;
      }

      const chunkHasMarker = lineMightHaveCompactionMarker(text);
      const chunkHasUserInput = !lastUserInput && lineMightBeUserInput(text);

      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line) continue;

        if (latestStepIndex === 0 && line.includes('"step_index"')) {
          const stepMatch = line.match(/"step_index"\s*:\s*(\d+)/);
          if (stepMatch) {
            latestStepIndex = Number(stepMatch[1]) || 0;
          }
        }

        const wantUsage = !latestUsage && lineMightHaveUsage(line);
        const wantModel = !observedModel && lineMightHaveModel(line);
        const wantMarker = chunkHasMarker && lineMightHaveCompactionMarker(line);
        const wantUserInput = chunkHasUserInput && !lastUserInput && lineMightBeUserInput(line);
        if (!wantUsage && !wantModel && !wantMarker && !wantUserInput) continue;

        try {
          const entry = JSON.parse(line);
          if (wantMarker && isExplicitCompactionEntry(entry)) {
            compactionMarkerCount += 1;
          }
          if (wantUserInput) {
            const candidateInput = extractRawUserInputFromEntry(entry);
            if (candidateInput) {
              lastUserInput = candidateInput;
            }
          }
          if (wantModel || wantUsage) {
            const candidateModel = extractCandidateModel(entry);
            if (!observedModel && candidateModel) {
              observedModel = candidateModel;
            }
            if (wantUsage) {
              const usage = extractUsageFromEntry(entry, observedModel);
              if (usage) {
                latestUsage = usage;
                if (usage.model && !observedModel) {
                  observedModel = usage.model;
                }
              }
            }
          }
        } catch {
          // Ignore partially written or malformed line
        }

        // Break early once usage & model are resolved unless chunk 0 still has markers or user input to capture.
        if (latestUsage && observedModel && (chunkIdx > 0 || (!chunkHasMarker && (!chunkHasUserInput || lastUserInput)))) {
          break;
        }
      }

      offset = chunkStart;
      chunkIdx += 1;

      if (latestUsage && observedModel) {
        break;
      }
      if (latestUsage && !observedModel) {
        // Scan at most 1 additional preceding chunk for a model name (e.g. Codex turn_context)
        extraChunksForModel += 1;
        if (extraChunksForModel > 1) break;
      }
    }

    result.latestStepIndex = latestStepIndex;
    result.compactionMarkerCount = compactionMarkerCount;
    result.lastUserInput = lastUserInput;

    // Count steps & turns cleanly without JSON.parse overhead
    let totalChars = 0;
    if (fullFileTextIfSmall) {
      totalChars = countTurnsFastInText(fullFileTextIfSmall, result);
    } else if (!fast && stat.size <= 4 * 1024 * 1024) {
      const allText = fs.readFileSync(transcriptPath, 'utf8');
      totalChars = countTurnsFastInText(allText, result);
    }

    result.model = String(latestUsage?.model || observedModel || '');

    if (latestUsage) {
      const totalPromptTokens = latestUsage.inputTokens + latestUsage.cacheReadTokens;
      result.inputTokens = latestUsage.inputTokens;
      result.cacheReadTokens = latestUsage.cacheReadTokens;
      result.outputTokens = latestUsage.outputTokens;
      result.currentTokens = totalPromptTokens + latestUsage.outputTokens;
      result.tokenSource = 'exact';
      result.cacheHitRatio =
        totalPromptTokens > 0 ? latestUsage.cacheReadTokens / totalPromptTokens : 0;
      result.contextWindow = latestUsage.contextWindow || null;
    } else {
      // Conservative cross-language fallback (CN/EN/code mixed ~3.0 chars per token)
      const basisChars = totalChars > 0 ? totalChars : stat.size;
      if (basisChars > 0) {
        result.currentTokens = Math.round(basisChars / 3.0);
        result.tokenSource = 'estimated';
      }
    }
  } catch {
    // Return defaults on unreadable transcript
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return result;
}

function getAntigravityBrainRoots() {
  if (process.env.CONTEXT_HANDOFF_BRAIN_DIR) {
    return [process.env.CONTEXT_HANDOFF_BRAIN_DIR];
  }
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
  ];
}

function getAntigravityAnnotationsRoots() {
  if (process.env.CONTEXT_HANDOFF_ANNOTATIONS_DIR) {
    return [process.env.CONTEXT_HANDOFF_ANNOTATIONS_DIR];
  }
  // When tests override CONTEXT_HANDOFF_BRAIN_DIR, derive a sibling annotations dir
  // so unit tests never leak the host machine's real ~/.gemini/antigravity/annotations.
  if (process.env.CONTEXT_HANDOFF_BRAIN_DIR) {
    return [path.join(path.dirname(process.env.CONTEXT_HANDOFF_BRAIN_DIR), 'annotations')];
  }
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity', 'annotations'),
    path.join(home, '.gemini', 'antigravity-ide', 'annotations'),
    path.join(home, '.gemini', 'antigravity-cli', 'annotations'),
  ];
}

function decodePbtxtString(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (!raw.includes('\\')) return raw;

  const bytes = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= '0' && next <= '7') {
        let oct = next;
        let advance = 1;
        if (i + 2 < raw.length && raw[i + 2] >= '0' && raw[i + 2] <= '7') {
          oct += raw[i + 2];
          advance += 1;
          if (i + 3 < raw.length && raw[i + 3] >= '0' && raw[i + 3] <= '7') {
            oct += raw[i + 3];
            advance += 1;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += advance;
        continue;
      }
      if (next === 'n') {
        bytes.push(0x0a);
        i += 1;
        continue;
      }
      if (next === 'r') {
        bytes.push(0x0d);
        i += 1;
        continue;
      }
      if (next === 't') {
        bytes.push(0x09);
        i += 1;
        continue;
      }
      if (next === '"' || next === "'" || next === '\\') {
        bytes.push(next.charCodeAt(0));
        i += 1;
        continue;
      }
    }
    const charBytes = Buffer.from(raw[i], 'utf8');
    for (const b of charBytes) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse Antigravity `annotations/<conversationId>.pbtxt` files to get:
 * - `lastUserViewMs` / `lastUserViewNs` (updated live whenever the user clicks/views a conversation window)
 * - official sidebar `title`
 * - `sideQuestionIds` (side-question sub-chats owned by a parent window)
 */
export function readAntigravityAnnotations() {
  const byId = new Map();
  const sideQuestionIds = new Set();

  for (const annRoot of getAntigravityAnnotationsRoots()) {
    if (!fs.existsSync(annRoot)) continue;
    let entries;
    try {
      entries = fs.readdirSync(annRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.pbtxt')) continue;
      const conversationId = ent.name.slice(0, -'.pbtxt'.length);
      if (!conversationId) continue;

      const fullPath = path.join(annRoot, ent.name);
      try {
        const st = fs.statSync(fullPath, { bigint: true });
        const raw = fs.readFileSync(fullPath, 'utf8');

        const titleMatch = raw.match(/(?:^|[\s{])title:\s*"((?:[^"\\]|\\.)*)"/);
        const title = titleMatch ? cleanSnippet(decodePbtxtString(titleMatch[1]), 64) : '';

        const viewMatch = raw.match(
          /last_user_view_time:\s*\{\s*seconds:\s*(\d+)(?:\s+nanos:\s*(\d+))?\s*\}/,
        );
        const seconds = viewMatch ? BigInt(viewMatch[1]) : 0n;
        const nanos = viewMatch && viewMatch[2] ? BigInt(viewMatch[2]) : 0n;
        const lastUserViewNs = seconds > 0n ? seconds * 1000000000n + nanos : 0n;
        const lastUserViewMs = seconds > 0n ? Number(seconds) * 1000 + Math.floor(Number(nanos) / 1e6) : 0;

        for (const m of raw.matchAll(/side_question_cascade_ids:\s*"([^"]+)"/g)) {
          if (m[1]) sideQuestionIds.add(m[1]);
        }

        const existing = byId.get(conversationId);
        const fileMtimeNs = st.mtimeNs;
        const fileMtimeMs = Number(fileMtimeNs / 1000000n);
        if (
          !existing ||
          lastUserViewNs > existing.lastUserViewNs ||
          (lastUserViewNs === existing.lastUserViewNs && fileMtimeNs > existing.fileMtimeNs)
        ) {
          byId.set(conversationId, {
            conversationId,
            title: title || existing?.title || '',
            lastUserViewMs,
            lastUserViewNs,
            fileMtimeMs,
            fileMtimeNs,
          });
        }
      } catch {
        // ignore unreadable annotation file
      }
    }
  }

  return { byId, sideQuestionIds };
}

function findAntigravityTranscriptPath(conversationId) {
  if (!conversationId) return '';
  for (const brainRoot of getAntigravityBrainRoots()) {
    const logsDir = path.join(brainRoot, conversationId, '.system_generated', 'logs');
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    if (fs.existsSync(compactPath)) return compactPath;
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    if (fs.existsSync(fullPath)) return fullPath;
  }
  return '';
}

/**
 * Look up a single Antigravity conversation directly from disk (transcript + annotations),
 * even if it is outside the top-N recent window list or is a brand-new empty window.
 */
export function resolveAntigravityConversationFromDisk(conversationId) {
  if (!conversationId) return null;
  const annotations = readAntigravityAnnotations();
  const ann = annotations.byId.get(conversationId) || null;
  const transcriptPath = findAntigravityTranscriptPath(conversationId);

  if (!ann && !transcriptPath) {
    return null;
  }

  if (transcriptPath) {
    const head = inspectTranscriptHead(transcriptPath, 'antigravity');
    const metrics = analyzeTranscript(transcriptPath, { fast: false });
    const activityMs = metrics.mtimeMs || ann?.lastUserViewMs || 0;
    return {
      conversationId,
      harness: 'antigravity',
      title: ann?.title || head.title || (metrics.currentTokens === 0 ? '新对话窗口' : '未命名对话'),
      transcriptPath,
      workspacePaths: head.cwd ? [head.cwd] : [],
      cwd: head.cwd || '',
      model: metrics.model || '',
      currentTokens: metrics.currentTokens,
      formattedTokens: formatTokens(metrics.currentTokens),
      tokenSource: metrics.tokenSource,
      inputTokens: metrics.inputTokens,
      cacheReadTokens: metrics.cacheReadTokens,
      outputTokens: metrics.outputTokens,
      cacheHitRatio: metrics.cacheHitRatio,
      contextWindow: metrics.contextWindow || null,
      totalSteps: metrics.totalSteps || 0,
      userTurns: metrics.userTurns || 0,
      modelTurns: metrics.modelTurns || 0,
      updatedAt: activityMs > 0 ? new Date(activityMs).toISOString() : '',
      activityMs,
      lastUserViewMs: ann?.lastUserViewMs || 0,
      isSubagent: Boolean(head.isSubagent),
      source: 'live',
    };
  }

  // Annotated brand-new empty window (no transcript on disk yet -> strictly 0 exact tokens)
  const viewMs = ann.lastUserViewMs || ann.fileMtimeMs || 0;
  return {
    conversationId,
    harness: 'antigravity',
    title: ann.title || '新对话窗口',
    transcriptPath: '',
    workspacePaths: [],
    cwd: '',
    model: '',
    currentTokens: 0,
    formattedTokens: '0',
    tokenSource: 'exact',
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheHitRatio: 0,
    contextWindow: null,
    totalSteps: 0,
    userTurns: 0,
    modelTurns: 0,
    updatedAt: viewMs > 0 ? new Date(viewMs).toISOString() : '',
    activityMs: viewMs,
    lastUserViewMs: ann.lastUserViewMs || 0,
    isSubagent: false,
    source: 'annotation',
  };
}

function scanAntigravityLiveFiles(limit, includeSubagents, annotations = null) {
  const annData = annotations || readAntigravityAnnotations();
  const candidates = [];
  const seenBrainIds = new Set();

  for (const brainRoot of getAntigravityBrainRoots()) {
    if (!fs.existsSync(brainRoot)) continue;
    try {
      const entries = fs.readdirSync(brainRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const logsDir = path.join(brainRoot, ent.name, '.system_generated', 'logs');
        const compactPath = path.join(logsDir, 'transcript.jsonl');
        const fullPath = path.join(logsDir, 'transcript_full.jsonl');
        let chosenPath = '';
        let st = null;

        try {
          st = fs.statSync(compactPath);
          chosenPath = compactPath;
        } catch {
          try {
            st = fs.statSync(fullPath);
            chosenPath = fullPath;
          } catch {
            continue;
          }
        }

        if (st && chosenPath) {
          seenBrainIds.add(ent.name);
          const ann = annData.byId.get(ent.name) || null;
          const sortScore = ann?.lastUserViewMs > 0 ? ann.lastUserViewMs : st.mtimeMs;
          candidates.push({
            conversationId: ent.name,
            transcriptPath: chosenPath,
            mtimeMs: st.mtimeMs,
            ann,
            sortScore,
          });
        }
      }
    } catch {
      // ignore unreadable brain root
    }
  }

  // Also include annotated windows that have no transcript file yet (brand-new empty windows)
  for (const [conversationId, ann] of annData.byId.entries()) {
    if (seenBrainIds.has(conversationId)) continue;
    if (ann.lastUserViewMs <= 0 && !ann.title) continue;
    candidates.push({
      conversationId,
      transcriptPath: '',
      mtimeMs: ann.lastUserViewMs || ann.fileMtimeMs || 0,
      ann,
      sortScore: ann.lastUserViewMs || ann.fileMtimeMs || 0,
    });
  }

  candidates.sort((a, b) => {
    if (b.sortScore !== a.sortScore) return b.sortScore - a.sortScore;
    const aViewNs = a.ann?.lastUserViewNs || 0n;
    const bViewNs = b.ann?.lastUserViewNs || 0n;
    if (bViewNs !== aViewNs) return bViewNs > aViewNs ? 1 : -1;
    const aFileNs = a.ann?.fileMtimeNs || 0n;
    const bFileNs = b.ann?.fileMtimeNs || 0n;
    if (bFileNs !== aFileNs) return bFileNs > aFileNs ? 1 : -1;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });

  const selected = [];
  const seen = new Set();
  for (const item of candidates) {
    if (seen.has(item.conversationId)) continue;
    if (!includeSubagents && annData.sideQuestionIds.has(item.conversationId)) continue;

    const head = item.transcriptPath
      ? inspectTranscriptHead(item.transcriptPath, 'antigravity')
      : { isSubagent: false, title: '', cwd: '', sessionId: '' };
    if (!includeSubagents && head.isSubagent) continue;

    seen.add(item.conversationId);
    selected.push({
      conversationId: item.conversationId,
      harness: 'antigravity',
      transcriptPath: item.transcriptPath,
      mtimeMs: item.mtimeMs,
      title: item.ann?.title || head.title || '',
      cwd: head.cwd || '',
      isSubagent: head.isSubagent,
      lastUserViewMs: item.ann?.lastUserViewMs || 0,
      lastUserViewNs: item.ann?.lastUserViewNs || 0n,
      annotationMtimeNs: item.ann?.fileMtimeNs || 0n,
    });
    if (selected.length >= limit) break;
  }

  return selected;
}

function loadCodexSessionIndex(codexHome) {
  const indexMap = new Map();
  const idxPath = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(idxPath)) return indexMap;
  try {
    const raw = fs.readFileSync(idxPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.id && obj.thread_name) {
          indexMap.set(String(obj.id), {
            title: cleanSnippet(String(obj.thread_name)),
            updatedAt: obj.updated_at || '',
          });
        }
      } catch {
        // ignore bad line
      }
    }
  } catch {
    // ignore
  }
  return indexMap;
}

function collectJsonlFilesRecursive(rootDir, maxDepth = 4) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  function walk(dir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          results.push({ full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  }

  walk(rootDir, 0);
  return results;
}

function extractCodexIdFromFilename(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuidMatch ? uuidMatch[1] : base;
}

function findLatestCodexSqlitePath(codexHome, prefix) {
  if (!codexHome || !fs.existsSync(codexHome)) return '';
  let entries;
  try {
    entries = fs.readdirSync(codexHome, { withFileTypes: true });
  } catch {
    return '';
  }

  const versionedRe = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`, 'i');
  const exactName = `${prefix}.sqlite`.toLowerCase();
  let bestPath = '';
  let bestVersion = -1;

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const match = ent.name.match(versionedRe);
    if (match) {
      const ver = Number(match[1]);
      if (ver > bestVersion) {
        bestVersion = ver;
        bestPath = path.join(codexHome, ent.name);
      }
    } else if (ent.name.toLowerCase() === exactName && bestVersion < 0) {
      bestVersion = 0;
      bestPath = path.join(codexHome, ent.name);
    }
  }

  return bestPath;
}

function openSqliteReadOnly(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const DatabaseSync = getSqliteDatabaseSync();
  if (!DatabaseSync) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // Connection-local wait for transient concurrent WAL writers (no disk writes)
      db.exec('PRAGMA busy_timeout = 150');
    } catch {
      // Ignore if pragma unsupported in restricted environment
    }
    return db;
  } catch {
    return null;
  }
}

function isCodexSubagentRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.attached_thread_parent_id) return true;
  if (row.agent_path || row.agent_role) return true;
  const src = String(row.source || '').toLowerCase();
  if (src.includes('subagent')) return true;
  return false;
}

function extractCodexThreadTimestampMs(row) {
  const updatedMs = Number(row?.updated_at_ms || 0);
  if (updatedMs > 0) return updatedMs;
  const updatedSec = Number(row?.updated_at || 0);
  if (updatedSec > 0) return updatedSec > 1e12 ? updatedSec : updatedSec * 1000;
  const recencyMs = Number(row?.recency_at_ms || 0);
  if (recencyMs > 0) return recencyMs;
  const createdMs = Number(row?.created_at_ms || 0);
  if (createdMs > 0) return createdMs;
  const createdSec = Number(row?.created_at || 0);
  if (createdSec > 0) return createdSec > 1e12 ? createdSec : createdSec * 1000;
  return 0;
}

function buildMetricsFromCodexUsage(usage, { totalSteps = 0, userTurns = 0, modelTurns = 0, mtimeMs = 0, fallbackModel = '' } = {}) {
  const totalPromptTokens = usage.inputTokens + usage.cacheReadTokens;
  const currentTokens = totalPromptTokens + usage.outputTokens;
  return {
    currentTokens,
    tokenSource: 'exact',
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    outputTokens: usage.outputTokens,
    cacheHitRatio: totalPromptTokens > 0 ? usage.cacheReadTokens / totalPromptTokens : 0,
    model: String(usage.model || fallbackModel || ''),
    contextWindow: usage.contextWindow || null,
    totalSteps,
    userTurns,
    modelTurns,
    transcriptBytes: 0,
    mtimeMs,
  };
}

function parseCodexRowDirectUsage(row) {
  if (!row || typeof row !== 'object') return null;

  // Support optional direct last_token_usage JSON column if present in a Codex schema
  const rawJson = row.last_token_usage ?? row.last_token_usage_json ?? null;
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      const usage =
        extractCodexLastTokenUsage(
          {
            last_token_usage: parsed.last_token_usage || parsed,
            model_context_window: row.model_context_window ?? parsed.model_context_window ?? null,
          },
          row.model || '',
        );
      if (usage) return usage;
    } catch {
      // ignore malformed JSON
    }
  }

  // Support optional direct numeric last_input_tokens column (NEVER cumulative tokens_used!)
  if (row.last_input_tokens !== undefined && row.last_input_tokens !== null) {
    const rawInput = Number(row.last_input_tokens);
    if (Number.isFinite(rawInput) && rawInput > 0) {
      const cached = Math.max(0, Number(row.last_cached_input_tokens || 0) || 0);
      const output = Math.max(0, Number(row.last_output_tokens || 0) || 0);
      return {
        inputTokens: Math.max(0, rawInput - cached),
        cacheReadTokens: cached,
        outputTokens: output,
        model: String(row.model || ''),
        contextWindow: Number(row.model_context_window || 0) || null,
      };
    }
  }

  return null;
}

/**
 * Query indexed `thread_history_*.sqlite` read-only for a single Codex thread.
 * Uses `idx_thread_items_page(thread_id, rollout_ordinal)` — NEVER scans the 467 MB table!
 */
function readCodexThreadHistoryMetrics(historyDb, threadId, { fallbackModel = '', fallbackMtimeMs = 0 } = {}) {
  if (!historyDb || !threadId) return null;
  try {
    const singlePass = historyDb
      .prepare(
        `
        WITH last_comp AS (
          SELECT COALESCE(MAX(rollout_ordinal), -1) AS min_ord
          FROM thread_items
          WHERE thread_id = ? AND item_type = 'contextCompaction'
        )
        SELECT
          COUNT(*) AS total_items,
          SUM(CASE WHEN item_type = 'userMessage' THEN 1 ELSE 0 END) AS user_turns,
          SUM(CASE WHEN item_type = 'agentMessage' THEN 1 ELSE 0 END) AS model_turns,
          SUM(LENGTH(item_json)) AS total_chars,
          MAX(created_at_ms) AS last_item_ms,
          MAX(CASE
            WHEN item_type IN ('token_count', 'tokenCount', 'tokenUsage', 'token_usage', 'event_msg')
              OR (item_type = '' AND item_json LIKE '%last_token_usage%')
            THEN rollout_ordinal
            ELSE NULL
          END) AS tok_ord
        FROM thread_items, last_comp
        WHERE thread_id = ? AND rollout_ordinal > last_comp.min_ord
      `,
      )
      .get(threadId, threadId);

    const totalSteps = Number(singlePass?.total_items || 0);
    const userTurns = Number(singlePass?.user_turns || 0);
    const modelTurns = Number(singlePass?.model_turns || 0);
    const totalChars = Number(singlePass?.total_chars || 0);
    const mtimeMs = Math.max(Number(singlePass?.last_item_ms || 0), Number(fallbackMtimeMs || 0));

    // If any token_count / tokenUsage item exists in thread_items, extract exact last_token_usage
    if (singlePass?.tok_ord !== null && singlePass?.tok_ord !== undefined) {
      const tokRows = historyDb
        .prepare(
          `
          SELECT item_type, rollout_ordinal, item_json
          FROM thread_items
          WHERE thread_id = ?
            AND rollout_ordinal <= ?
            AND (
              item_type IN ('token_count', 'tokenCount', 'tokenUsage', 'token_usage', 'event_msg')
              OR (item_type = '' AND item_json LIKE '%last_token_usage%')
            )
          ORDER BY rollout_ordinal DESC
          LIMIT 5
        `,
        )
        .all(threadId, singlePass.tok_ord);

      for (const tokRow of tokRows) {
        if (typeof tokRow.item_json !== 'string' || !tokRow.item_json) continue;
        try {
          const parsed = JSON.parse(tokRow.item_json);
          const usage = extractCodexLastTokenUsage(parsed, fallbackModel);
          if (usage) {
            return buildMetricsFromCodexUsage(usage, {
              totalSteps,
              userTurns,
              modelTurns,
              mtimeMs,
              fallbackModel,
            });
          }
        } catch {
          // Ignore malformed row
        }
      }
    }

    // No exact last_token_usage event in thread_items:
    // Estimate conservatively from post-compaction item_json bytes (NEVER use cumulative threads.tokens_used!)
    if (totalSteps === 0) {
      return {
        currentTokens: 0,
        tokenSource: 'exact',
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        cacheHitRatio: 0,
        model: String(fallbackModel || ''),
        contextWindow: null,
        totalSteps: 0,
        userTurns: 0,
        modelTurns: 0,
        transcriptBytes: 0,
        mtimeMs,
      };
    }

    return {
      currentTokens: totalChars > 0 ? Math.round(totalChars / 3.5) : 0,
      tokenSource: 'estimated',
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      cacheHitRatio: 0,
      model: String(fallbackModel || ''),
      contextWindow: null,
      totalSteps,
      userTurns,
      modelTurns,
      transcriptBytes: totalChars,
      mtimeMs,
    };
  } catch {
    return null;
  }
}

function hydrateCodexSqliteRow(row, historyDb, indexMap) {
  const id = String(row.id || '').trim();
  if (!id) return null;

  const cleanCwd = cleanWindowsExtendedPath(String(row.cwd || ''));
  const cleanRollout = cleanWindowsExtendedPath(String(row.rollout_path || ''));
  const rolloutExists = Boolean(cleanRollout && fs.existsSync(cleanRollout));
  const rowMtimeMs = extractCodexThreadTimestampMs(row);
  const indexed = indexMap?.get(id);
  const title = cleanSnippet(
    String(
      row.name ||
        row.title ||
        row.preview ||
        row.first_user_message ||
        indexed?.title ||
        '',
    ),
    64,
  );
  const model = String(row.model || '').trim();
  const isSubagent = isCodexSubagentRow(row);

  let sqliteMetrics = null;
  if (!rolloutExists) {
    const directUsage = parseCodexRowDirectUsage(row);
    const historyMetrics = readCodexThreadHistoryMetrics(historyDb, id, {
      fallbackModel: model,
      fallbackMtimeMs: rowMtimeMs,
    });

    if (directUsage) {
      sqliteMetrics = buildMetricsFromCodexUsage(directUsage, {
        totalSteps: historyMetrics?.totalSteps || 0,
        userTurns: historyMetrics?.userTurns || 0,
        modelTurns: historyMetrics?.modelTurns || 0,
        mtimeMs: Math.max(rowMtimeMs, historyMetrics?.mtimeMs || 0),
        fallbackModel: model,
      });
    } else if (historyMetrics) {
      sqliteMetrics = historyMetrics;
    } else {
      sqliteMetrics = {
        currentTokens: 0,
        tokenSource: 'exact',
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        cacheHitRatio: 0,
        model,
        contextWindow: Number(row.model_context_window || 0) || null,
        totalSteps: 0,
        userTurns: 0,
        modelTurns: 0,
        transcriptBytes: 0,
        mtimeMs: rowMtimeMs,
      };
    }
  }

  return {
    conversationId: id,
    harness: 'codex',
    transcriptPath: rolloutExists ? cleanRollout : '',
    mtimeMs: Math.max(rowMtimeMs, sqliteMetrics?.mtimeMs || 0),
    title,
    cwd: cleanCwd,
    model: sqliteMetrics?.model || model,
    reasoningEffort: String(row.reasoning_effort || '').trim(),
    isSubagent,
    sqliteMetrics,
    fromSqlite: true,
  };
}

function getCodexThreadsColumns(stateDb) {
  try {
    const cols = stateDb.prepare('PRAGMA table_info(threads)').all();
    return new Set(cols.map((c) => String(c.name || '').toLowerCase()));
  } catch {
    return new Set();
  }
}

function buildCodexSelectClause(colSet) {
  const wanted = [
    'id',
    'title',
    'name',
    'preview',
    'first_user_message',
    'cwd',
    'rollout_path',
    'source',
    'model',
    'reasoning_effort',
    'archived',
    'created_at',
    'created_at_ms',
    'updated_at',
    'updated_at_ms',
    'recency_at_ms',
    'attached_thread_parent_id',
    'agent_role',
    'agent_path',
    'last_token_usage',
    'last_token_usage_json',
    'last_input_tokens',
    'last_cached_input_tokens',
    'last_output_tokens',
    'model_context_window',
  ];
  const selected = wanted.filter((c) => colSet.has(c));
  return selected.length > 0 ? selected.join(', ') : '*';
}

function buildCodexThreadWhereParts(colSet, includeSubagents) {
  const parts = [];
  if (colSet.has('archived')) {
    // Unary `+archived` avoids SQLite picking low-selectivity idx_threads_archived + temp B-tree sort,
    // allowing index-ordered scan on idx_threads_updated_at_ms!
    parts.push('+archived = 0');
  }
  if (!includeSubagents) {
    if (colSet.has('attached_thread_parent_id')) {
      parts.push('attached_thread_parent_id IS NULL');
    }
    if (colSet.has('source')) {
      parts.push("LOWER(COALESCE(source, '')) NOT LIKE '%subagent%'");
    }
    if (colSet.has('agent_path')) {
      parts.push("(agent_path IS NULL OR agent_path = '')");
    }
    if (colSet.has('agent_role')) {
      parts.push("(agent_role IS NULL OR agent_role = '')");
    }
  }
  return parts;
}

function buildCodexOrderClause(colSet) {
  if (colSet.has('updated_at_ms')) return 'updated_at_ms DESC, id DESC';
  if (colSet.has('updated_at')) return 'updated_at DESC, id DESC';
  if (colSet.has('recency_at_ms')) return 'recency_at_ms DESC, id DESC';
  if (colSet.has('created_at_ms')) return 'created_at_ms DESC, id DESC';
  return 'id DESC';
}

function selectWithCwdPriority(sortedItems, maxItems, isMatchFn) {
  if (!Array.isArray(sortedItems) || sortedItems.length <= maxItems) {
    return sortedItems;
  }
  const matched = [];
  const others = [];
  for (const item of sortedItems) {
    if (isMatchFn(item)) matched.push(item);
    else others.push(item);
  }
  if (matched.length === 0 || others.length === 0 || maxItems < 2) {
    return sortedItems.slice(0, maxItems);
  }
  const reserveOther = Math.min(others.length, Math.max(1, Math.min(4, Math.floor(maxItems / 3))));
  const takeMatched = Math.min(matched.length, maxItems - reserveOther);
  const takeOther = Math.min(others.length, maxItems - takeMatched);
  return [...matched.slice(0, takeMatched), ...others.slice(0, takeOther)];
}

/**
 * Read-only, zero-dependency Codex SQLite scanner (`state_*.sqlite` + `thread_history_*.sqlite`).
 * Returns `[]` cleanly when `node:sqlite` is unavailable (Node 18/20), disabled via
 * `CONTEXT_HANDOFF_DISABLE_SQLITE=1`, or when databases are absent/locked.
 */
function scanCodexSqliteThreads(codexHome, { limit = 12, includeSubagents = false, preferredCwd = '', indexMap = null } = {}) {
  const statePath = findLatestCodexSqlitePath(codexHome, 'state');
  if (!statePath) return [];

  const stateDb = openSqliteReadOnly(statePath);
  if (!stateDb) return [];

  let historyDb = null;
  try {
    const colSet = getCodexThreadsColumns(stateDb);
    if (!colSet.has('id')) return [];

    const selectClause = buildCodexSelectClause(colSet);
    const whereParts = buildCodexThreadWhereParts(colSet, includeSubagents);
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const orderSql = buildCodexOrderClause(colSet);
    const fetchLimit = Math.max(limit * 2, 24);

    const rowsById = new Map();
    const globalRows = stateDb
      .prepare(`SELECT ${selectClause} FROM threads ${whereSql} ORDER BY ${orderSql} LIMIT ?`)
      .all(fetchLimit);
    for (const r of globalRows) {
      if (r?.id && !rowsById.has(String(r.id))) {
        rowsById.set(String(r.id), r);
      }
    }

    // If preferredCwd is provided, also ensure matching-cwd threads are fetched even if buried past top-N
    const normalizedPreferred = normalizeCwdForCompare(preferredCwd);
    if (normalizedPreferred && colSet.has('cwd')) {
      const cleanPref = cleanWindowsExtendedPath(preferredCwd);
      const exactCandidates = new Set([cleanPref]);
      if (process.platform === 'win32' && /^[a-zA-Z]:\\/.test(cleanPref)) {
        exactCandidates.add(`\\\\?\\${cleanPref}`);
      }
      const cwdPlaceholders = [...exactCandidates].map(() => '?').join(', ');
      const cwdWhereParts = [];
      if (colSet.has('archived')) cwdWhereParts.push('archived = 0');
      cwdWhereParts.push(`cwd IN (${cwdPlaceholders})`);
      if (!includeSubagents) {
        if (colSet.has('attached_thread_parent_id')) cwdWhereParts.push('attached_thread_parent_id IS NULL');
        if (colSet.has('source')) cwdWhereParts.push("LOWER(COALESCE(source, '')) NOT LIKE '%subagent%'");
        if (colSet.has('agent_path')) cwdWhereParts.push("(agent_path IS NULL OR agent_path = '')");
        if (colSet.has('agent_role')) cwdWhereParts.push("(agent_role IS NULL OR agent_role = '')");
      }

      let foundCwdMatch = false;
      try {
        const cwdRows = stateDb
          .prepare(
            `SELECT ${selectClause} FROM threads WHERE ${cwdWhereParts.join(' AND ')} ORDER BY ${orderSql} LIMIT ?`,
          )
          .all(...exactCandidates, limit);
        for (const r of cwdRows) {
          if (r?.id) {
            foundCwdMatch = true;
            if (!rowsById.has(String(r.id))) rowsById.set(String(r.id), r);
          }
        }
      } catch {
        // Ignore and fall back to bounded JS comparison
      }

      // Check if we already have a normalized cwd match in rowsById; if not, check top 160 recent rows
      if (!foundCwdMatch) {
        for (const r of rowsById.values()) {
          if (normalizeCwdForCompare(r.cwd) === normalizedPreferred) {
            foundCwdMatch = true;
            break;
          }
        }
      }
      if (!foundCwdMatch) {
        try {
          const widerRows = stateDb
            .prepare(`SELECT ${selectClause} FROM threads ${whereSql} ORDER BY ${orderSql} LIMIT 160`)
            .all();
          let matched = 0;
          for (const r of widerRows) {
            if (r?.id && normalizeCwdForCompare(r.cwd) === normalizedPreferred) {
              if (!rowsById.has(String(r.id))) rowsById.set(String(r.id), r);
              matched += 1;
              if (matched >= limit) break;
            }
          }
        } catch {
          // Ignore wider lookup failure
        }
      }
    }

    // Prioritize cwd-matched + freshest rows BEFORE opening thread_history_*.sqlite so we hydrate at most `limit` rows
    const candidateRows = [...rowsById.values()].sort((a, b) => {
      if (normalizedPreferred) {
        const aMatch = normalizeCwdForCompare(a.cwd) === normalizedPreferred ? 1 : 0;
        const bMatch = normalizeCwdForCompare(b.cwd) === normalizedPreferred ? 1 : 0;
        if (bMatch !== aMatch) return bMatch - aMatch;
      }
      return extractCodexThreadTimestampMs(b) - extractCodexThreadTimestampMs(a);
    });

    const selectedRows = normalizedPreferred
      ? selectWithCwdPriority(
          candidateRows,
          limit,
          (r) => normalizeCwdForCompare(r.cwd) === normalizedPreferred,
        )
      : candidateRows.slice(0, limit);
    const needsHistory = selectedRows.some((r) => {
      const rp = cleanWindowsExtendedPath(String(r.rollout_path || ''));
      return !(rp && fs.existsSync(rp));
    });

    if (needsHistory) {
      const historyPath = findLatestCodexSqlitePath(codexHome, 'thread_history');
      if (historyPath) {
        historyDb = openSqliteReadOnly(historyPath);
      }
    }

    const hydrated = [];
    for (const row of selectedRows) {
      const item = hydrateCodexSqliteRow(row, historyDb, indexMap);
      if (item) hydrated.push(item);
    }
    return hydrated;
  } catch {
    return [];
  } finally {
    if (historyDb) {
      try {
        historyDb.close();
      } catch {
        // ignore
      }
    }
    try {
      stateDb.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Look up a single Codex thread directly from SQLite (`state_*.sqlite` + `thread_history_*.sqlite`)
 * or fallback `.jsonl` rollout files, even if it is outside the top-N recent list.
 */
export function resolveCodexConversationFromDisk(conversationId) {
  if (!conversationId) return null;
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const indexMap = loadCodexSessionIndex(codexHome);
  const statePath = findLatestCodexSqlitePath(codexHome, 'state');

  if (statePath) {
    const stateDb = openSqliteReadOnly(statePath);
    let historyDb = null;
    if (stateDb) {
      try {
        const colSet = getCodexThreadsColumns(stateDb);
        if (colSet.has('id')) {
          const selectClause = buildCodexSelectClause(colSet);
          const row = stateDb.prepare(`SELECT ${selectClause} FROM threads WHERE id = ? LIMIT 1`).get(conversationId);
          if (row) {
            const cleanRollout = cleanWindowsExtendedPath(String(row.rollout_path || ''));
            const rolloutExists = Boolean(cleanRollout && fs.existsSync(cleanRollout));
            if (!rolloutExists) {
              const historyPath = findLatestCodexSqlitePath(codexHome, 'thread_history');
              if (historyPath) historyDb = openSqliteReadOnly(historyPath);
            }
            const item = hydrateCodexSqliteRow(row, historyDb, indexMap);
            if (item) {
              const metrics = item.transcriptPath
                ? analyzeTranscript(item.transcriptPath, { fast: false })
                : item.sqliteMetrics;
              const activityMs = Math.max(item.mtimeMs || 0, metrics?.mtimeMs || 0);
              const currentTokens = Number(metrics?.currentTokens || 0);
              return {
                conversationId: item.conversationId,
                harness: 'codex',
                title: item.title || (currentTokens === 0 ? '新对话窗口' : '未命名对话'),
                transcriptPath: item.transcriptPath || '',
                workspacePaths: item.cwd ? [item.cwd] : [],
                cwd: item.cwd || '',
                model: metrics?.model || item.model || '',
                currentTokens,
                formattedTokens: formatTokens(currentTokens),
                tokenSource: metrics?.tokenSource || (currentTokens === 0 ? 'exact' : 'estimated'),
                inputTokens: Number(metrics?.inputTokens || 0),
                cacheReadTokens: Number(metrics?.cacheReadTokens || 0),
                outputTokens: Number(metrics?.outputTokens || 0),
                cacheHitRatio: Number(metrics?.cacheHitRatio || 0),
                contextWindow: metrics?.contextWindow || null,
                totalSteps: Number(metrics?.totalSteps || 0),
                userTurns: Number(metrics?.userTurns || 0),
                modelTurns: Number(metrics?.modelTurns || 0),
                updatedAt: activityMs > 0 ? new Date(activityMs).toISOString() : '',
                activityMs,
                lastUserViewMs: 0,
                isSubagent: Boolean(item.isSubagent),
                source: item.transcriptPath ? 'live' : 'sqlite',
              };
            }
          }
        }
      } catch {
        // Fall through to JSONL lookup
      } finally {
        if (historyDb) {
          try {
            historyDb.close();
          } catch {
            // ignore
          }
        }
        try {
          stateDb.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Fallback: locate matching rollout JSONL file on disk
  const files = [
    ...collectJsonlFilesRecursive(path.join(codexHome, 'sessions'), 4),
    ...collectJsonlFilesRecursive(path.join(codexHome, 'archived_sessions'), 3),
  ];
  for (const file of files) {
    const candidateId = extractCodexIdFromFilename(file.full);
    if (candidateId !== conversationId) continue;
    const head = inspectTranscriptHead(file.full, 'codex');
    const metrics = analyzeTranscript(file.full, { fast: false });
    const indexed = indexMap.get(conversationId);
    const cleanCwd = cleanWindowsExtendedPath(head.cwd || '');
    return {
      conversationId,
      harness: 'codex',
      title: indexed?.title || head.title || (metrics.currentTokens === 0 ? '新对话窗口' : '未命名对话'),
      transcriptPath: file.full,
      workspacePaths: cleanCwd ? [cleanCwd] : [],
      cwd: cleanCwd,
      model: metrics.model || '',
      currentTokens: metrics.currentTokens,
      formattedTokens: formatTokens(metrics.currentTokens),
      tokenSource: metrics.tokenSource,
      inputTokens: metrics.inputTokens,
      cacheReadTokens: metrics.cacheReadTokens,
      outputTokens: metrics.outputTokens,
      cacheHitRatio: metrics.cacheHitRatio,
      contextWindow: metrics.contextWindow || null,
      totalSteps: metrics.totalSteps || 0,
      userTurns: metrics.userTurns || 0,
      modelTurns: metrics.modelTurns || 0,
      updatedAt: file.mtimeMs > 0 ? new Date(file.mtimeMs).toISOString() : '',
      activityMs: file.mtimeMs || 0,
      lastUserViewMs: 0,
      isSubagent: Boolean(head.isSubagent),
      source: 'live',
    };
  }

  return null;
}

function scanCodexLiveFiles(limit, includeSubagents, preferredCwd = '') {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const indexMap = loadCodexSessionIndex(codexHome);
  const normalizedPreferred = normalizeCwdForCompare(preferredCwd);

  // 1. Read modern Codex SQLite state + thread_history (read-only; gracefully returns [] on Node 18/20 or disabled)
  const sqliteItems = scanCodexSqliteThreads(codexHome, {
    limit,
    includeSubagents,
    preferredCwd,
    indexMap,
  });

  const byId = new Map();
  for (const item of sqliteItems) {
    byId.set(item.conversationId, item);
  }

  // 2. Scan legacy / active rollout JSONL files and merge cleanly with SQLite threads
  const files = [
    ...collectJsonlFilesRecursive(path.join(codexHome, 'sessions'), 4),
    ...collectJsonlFilesRecursive(path.join(codexHome, 'archived_sessions'), 3),
  ];
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const jsonlScanCap = normalizedPreferred ? Math.max(limit * 4, 48) : Math.max(limit * 2, 24);
  let jsonlAdded = 0;
  let foundPreferredInJsonl = false;

  for (const file of files) {
    const head = inspectTranscriptHead(file.full, 'codex');
    if (!includeSubagents && head.isSubagent) continue;

    const conversationId = head.sessionId || extractCodexIdFromFilename(file.full);
    if (!conversationId) continue;

    const indexed = indexMap.get(conversationId);
    const cleanCwd = cleanWindowsExtendedPath(head.cwd || '');
    const existing = byId.get(conversationId);
    const matchesCwd = Boolean(
      normalizedPreferred && normalizeCwdForCompare(cleanCwd || existing?.cwd || '') === normalizedPreferred,
    );
    if (matchesCwd) foundPreferredInJsonl = true;

    if (existing) {
      byId.set(conversationId, {
        ...existing,
        transcriptPath: existing.transcriptPath || file.full,
        mtimeMs: Math.max(existing.mtimeMs || 0, file.mtimeMs || 0),
        title: existing.title || indexed?.title || head.title || '',
        cwd: existing.cwd || cleanCwd,
        isSubagent: existing.isSubagent || head.isSubagent,
      });
    } else {
      byId.set(conversationId, {
        conversationId,
        harness: 'codex',
        transcriptPath: file.full,
        mtimeMs: file.mtimeMs,
        title: indexed?.title || head.title || '',
        cwd: cleanCwd,
        model: '',
        isSubagent: head.isSubagent,
        sqliteMetrics: null,
        fromSqlite: false,
      });
      jsonlAdded += 1;
    }

    if (jsonlAdded >= limit && (!normalizedPreferred || foundPreferredInJsonl || jsonlAdded >= jsonlScanCap)) {
      break;
    }
  }

  const merged = [...byId.values()].sort((a, b) => {
    if (normalizedPreferred) {
      const aMatch = normalizeCwdForCompare(a.cwd) === normalizedPreferred ? 1 : 0;
      const bMatch = normalizeCwdForCompare(b.cwd) === normalizedPreferred ? 1 : 0;
      if (bMatch !== aMatch) return bMatch - aMatch;
    }
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });

  return normalizedPreferred
    ? selectWithCwdPriority(
        merged,
        limit,
        (item) => normalizeCwdForCompare(item.cwd) === normalizedPreferred,
      )
    : merged.slice(0, limit);
}

function scanClaudeCodeLiveFiles(limit, includeSubagents, preferredCwd = '') {
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const projectsDir = path.join(claudeHome, 'projects');
  const files = collectJsonlFilesRecursive(projectsDir, 2);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const normalizedPreferred = normalizeCwdForCompare(preferredCwd);
  const scanCap = normalizedPreferred ? Math.max(limit * 4, 48) : limit;
  const collected = [];
  const seen = new Set();
  let foundPreferredMatch = false;

  for (const file of files) {
    const baseName = path.basename(file.full);
    if (!includeSubagents && baseName.startsWith('agent-')) continue;

    const head = inspectTranscriptHead(file.full, 'claude-code');
    if (!includeSubagents && head.isSubagent) continue;

    const conversationId = head.sessionId || path.basename(file.full, '.jsonl');
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);

    const cleanCwd = cleanWindowsExtendedPath(head.cwd || '');
    if (normalizedPreferred && normalizeCwdForCompare(cleanCwd) === normalizedPreferred) {
      foundPreferredMatch = true;
    }

    collected.push({
      conversationId,
      harness: 'claude-code',
      transcriptPath: file.full,
      mtimeMs: file.mtimeMs,
      title: head.title || '',
      cwd: cleanCwd,
      isSubagent: head.isSubagent,
    });

    if (collected.length >= limit && (!normalizedPreferred || foundPreferredMatch || collected.length >= scanCap)) {
      break;
    }
  }

  if (normalizedPreferred) {
    collected.sort((a, b) => {
      const aMatch = normalizeCwdForCompare(a.cwd) === normalizedPreferred ? 1 : 0;
      const bMatch = normalizeCwdForCompare(b.cwd) === normalizedPreferred ? 1 : 0;
      if (bMatch !== aMatch) return bMatch - aMatch;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });
    return selectWithCwdPriority(
      collected,
      limit,
      (item) => normalizeCwdForCompare(item.cwd) === normalizedPreferred,
    );
  }

  return collected.slice(0, limit);
}

function sessionMatchesPreferredCwd(session, normalizedPreferred) {
  if (!normalizedPreferred || !session) return false;
  if (session.harness !== 'claude-code' && session.harness !== 'codex') return false;
  if (session.cwd && normalizeCwdForCompare(session.cwd) === normalizedPreferred) {
    return true;
  }
  if (Array.isArray(session.workspacePaths)) {
    for (const wp of session.workspacePaths) {
      if (wp && normalizeCwdForCompare(wp) === normalizedPreferred) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Discover recent live interactive conversations directly from disk transcripts
 * (Antigravity, Codex SQLite + JSONL, Claude Code) merged with `sessions.json`
 * and Antigravity `annotations/*.pbtxt` (`last_user_view_time`).
 *
 * On Antigravity, `last_user_view_time` is updated live whenever the user clicks
 * or views another window — even without sending a message — so passive window
 * switches immediately surface that exact window at index 0, even while another
 * window is running a background agent.
 *
 * On Claude Code and Codex, when `preferredCwd` is provided, sessions matching
 * that working directory rank ahead of concurrent sessions in unrelated directories
 * while keeping recent sessions from other directories visible in the returned list.
 *
 * Subagent / swarm-worker transcripts and side-question sub-chats are excluded
 * by default so background workers never hijack the active conversation shown in UI.
 */
export function discoverLiveSessions({
  harness = 'antigravity',
  dataDir = '',
  limit = 12,
  includeSubagents = false,
  preferredCwd = '',
} = {}) {
  const maxItems = Math.max(1, Math.min(50, Number(limit) || 12));
  const normalizedPreferredCwd = normalizeCwdForCompare(preferredCwd);
  const sessionsStore = dataDir ? readSessions(dataDir) : { latestConversationId: null, sessions: {} };
  const storedMap = new Map();

  for (const [id, sess] of Object.entries(sessionsStore.sessions || {})) {
    if (!id || !sess) continue;
    if (harness && harness !== 'all' && sess.harness && sess.harness !== harness) continue;
    if (!includeSubagents && sess.isSubagent) continue;
    storedMap.set(id, sess);
  }

  let agyAnnotations = null;
  let diskItems = [];
  if (harness === 'antigravity' || harness === 'all') {
    agyAnnotations = readAntigravityAnnotations();
    diskItems.push(...scanAntigravityLiveFiles(maxItems, includeSubagents, agyAnnotations));
  }
  if (harness === 'codex' || harness === 'all') {
    diskItems.push(...scanCodexLiveFiles(maxItems, includeSubagents, preferredCwd));
  }
  if (harness === 'claude-code' || harness === 'all') {
    diskItems.push(...scanClaudeCodeLiveFiles(maxItems, includeSubagents, preferredCwd));
  }

  const mergedById = new Map();

  for (const item of diskItems) {
    const stored = storedMap.get(item.conversationId) || null;
    const hasTranscript = Boolean(item.transcriptPath);
    const metrics = hasTranscript
      ? analyzeTranscript(item.transcriptPath, { fast: true })
      : item.sqliteMetrics
        ? item.sqliteMetrics
        : {
            currentTokens: 0,
            tokenSource: 'exact',
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            cacheHitRatio: 0,
            model: item.model || '',
            contextWindow: null,
            totalSteps: 0,
            userTurns: 0,
            modelTurns: 0,
            mtimeMs: item.mtimeMs || 0,
          };
    const storedActivityMs =
      stored?.lastActivityMs !== undefined
        ? Number(stored.lastActivityMs || 0)
        : Number(Date.parse(stored?.updatedAt || '') || 0);
    const lastUserViewMs = Number(item.lastUserViewMs || 0);
    const activityMs = Math.max(item.mtimeMs || 0, metrics.mtimeMs || 0, storedActivityMs);
    const focusMs = lastUserViewMs > 0 ? lastUserViewMs : activityMs;
    const cleanItemCwd = cleanWindowsExtendedPath(item.cwd || '');
    const cleanStoredCwd = cleanWindowsExtendedPath(stored?.cwd || '');
    const workspacePaths =
      Array.isArray(stored?.workspacePaths) && stored.workspacePaths.length > 0
        ? stored.workspacePaths.map((p) => cleanWindowsExtendedPath(p)).filter(Boolean)
        : cleanItemCwd
          ? [cleanItemCwd]
          : cleanStoredCwd
            ? [cleanStoredCwd]
            : [];
    const resolvedCwd = cleanItemCwd || cleanStoredCwd || workspacePaths[0] || '';
    const source = !hasTranscript
      ? item.fromSqlite
        ? stored
          ? 'merged'
          : 'sqlite'
        : 'annotation'
      : stored
        ? 'merged'
        : 'live';

    const entry = {
      conversationId: item.conversationId,
      harness: item.harness,
      title: item.title || stored?.title || (metrics.currentTokens === 0 ? '新对话窗口' : '未命名对话'),
      transcriptPath: item.transcriptPath,
      workspacePaths,
      cwd: resolvedCwd,
      model: metrics.model || item.model || stored?.model || '',
      currentTokens: metrics.currentTokens,
      formattedTokens: formatTokens(metrics.currentTokens),
      tokenSource: metrics.tokenSource,
      inputTokens: metrics.inputTokens,
      cacheReadTokens: metrics.cacheReadTokens,
      outputTokens: metrics.outputTokens,
      cacheHitRatio: metrics.cacheHitRatio,
      contextWindow: metrics.contextWindow || null,
      totalSteps: metrics.totalSteps || stored?.totalSteps || 0,
      userTurns: metrics.userTurns || stored?.userTurns || 0,
      modelTurns: metrics.modelTurns || stored?.modelTurns || 0,
      updatedAt: focusMs > 0 ? new Date(focusMs).toISOString() : '',
      activityMs,
      lastUserViewMs,
      focusMs,
      _lastUserViewNs: item.lastUserViewNs || 0n,
      _annotationMtimeNs: item.annotationMtimeNs || 0n,
      isSubagent: Boolean(item.isSubagent),
      source,
    };
    entry.cwdMatched = sessionMatchesPreferredCwd(entry, normalizedPreferredCwd);
    mergedById.set(item.conversationId, entry);
  }

  // Also include sessions tracked in sessions.json that don't have a disk transcript yet
  // (e.g. brand-new window registered by SessionStart hook with 0 tokens!)
  for (const [id, stored] of storedMap.entries()) {
    if (mergedById.has(id)) continue;
    if (agyAnnotations && !includeSubagents && agyAnnotations.sideQuestionIds.has(id)) continue;

    let metrics = null;
    let head = null;
    let transcriptMtimeMs = 0;
    if (stored.transcriptPath && fs.existsSync(stored.transcriptPath)) {
      head = inspectTranscriptHead(stored.transcriptPath, stored.harness || harness);
      if (!includeSubagents && head.isSubagent) continue;
      metrics = analyzeTranscript(stored.transcriptPath, { fast: true });
      transcriptMtimeMs = metrics.mtimeMs || 0;
    }

    const ann = agyAnnotations?.byId.get(id) || null;
    const lastUserViewMs = Number(ann?.lastUserViewMs || 0);
    const storedActivityMs =
      stored.lastActivityMs !== undefined
        ? Number(stored.lastActivityMs || 0)
        : Number(Date.parse(stored.updatedAt || '') || 0);
    const activityMs = Math.max(transcriptMtimeMs, storedActivityMs);
    const focusMs = lastUserViewMs > 0 ? lastUserViewMs : activityMs;
    const currentTokens = metrics ? metrics.currentTokens : Number(stored.currentTokens || 0);
    const cleanStoredCwd = cleanWindowsExtendedPath(stored.cwd || head?.cwd || '');
    const workspacePaths = Array.isArray(stored.workspacePaths)
      ? stored.workspacePaths.map((p) => cleanWindowsExtendedPath(p)).filter(Boolean)
      : cleanStoredCwd
        ? [cleanStoredCwd]
        : [];

    const entry = {
      conversationId: id,
      harness: stored.harness || (harness === 'all' ? 'antigravity' : harness),
      title: ann?.title || head?.title || stored.title || (currentTokens === 0 ? '新对话窗口' : '未命名对话'),
      transcriptPath: stored.transcriptPath || '',
      workspacePaths,
      cwd: cleanStoredCwd,
      model: metrics?.model || stored.model || '',
      currentTokens,
      formattedTokens: formatTokens(currentTokens),
      tokenSource: metrics?.tokenSource || stored.tokenSource || (currentTokens === 0 ? 'exact' : 'estimated'),
      inputTokens: metrics?.inputTokens ?? Number(stored.inputTokens || 0),
      cacheReadTokens: metrics?.cacheReadTokens ?? Number(stored.cacheReadTokens || 0),
      outputTokens: metrics?.outputTokens ?? Number(stored.outputTokens || 0),
      cacheHitRatio: metrics?.cacheHitRatio ?? Number(stored.cacheHitRatio || 0),
      contextWindow: metrics?.contextWindow ?? stored.contextWindow ?? null,
      totalSteps: metrics?.totalSteps ?? Number(stored.totalSteps || 0),
      userTurns: metrics?.userTurns ?? Number(stored.userTurns || 0),
      modelTurns: metrics?.modelTurns ?? Number(stored.modelTurns || 0),
      updatedAt: focusMs > 0 ? new Date(focusMs).toISOString() : '',
      activityMs,
      lastUserViewMs,
      focusMs,
      _lastUserViewNs: ann?.lastUserViewNs || 0n,
      _annotationMtimeNs: ann?.fileMtimeNs || 0n,
      isSubagent: Boolean(head?.isSubagent || stored.isSubagent),
      source: 'session-store',
    };
    entry.cwdMatched = sessionMatchesPreferredCwd(entry, normalizedPreferredCwd);
    mergedById.set(id, entry);
  }

  const sortedAll = [...mergedById.values()].sort((a, b) => {
    // On Claude Code / Codex, prioritize sessions matching preferredCwd ahead of unrelated directories
    if (normalizedPreferredCwd) {
      const aCwd = a.cwdMatched ? 1 : 0;
      const bCwd = b.cwdMatched ? 1 : 0;
      if (bCwd !== aCwd) return bCwd - aCwd;
    }
    if ((b.focusMs || 0) !== (a.focusMs || 0)) {
      return (b.focusMs || 0) - (a.focusMs || 0);
    }
    const aViewNs = a._lastUserViewNs || 0n;
    const bViewNs = b._lastUserViewNs || 0n;
    if (bViewNs !== aViewNs) {
      return bViewNs > aViewNs ? 1 : -1;
    }
    const aFileNs = a._annotationMtimeNs || 0n;
    const bFileNs = b._annotationMtimeNs || 0n;
    if (bFileNs !== aFileNs) {
      return bFileNs > aFileNs ? 1 : -1;
    }
    return (b.activityMs || 0) - (a.activityMs || 0);
  });

  const limited = normalizedPreferredCwd
    ? selectWithCwdPriority(sortedAll, maxItems, (item) => Boolean(item.cwdMatched))
    : sortedAll.slice(0, maxItems);

  const sorted = limited.map(({ _lastUserViewNs, _annotationMtimeNs, ...item }, idx) => ({
    ...item,
    isLatest: idx === 0,
  }));

  return sorted;
}

export function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1000000) {
    const m = num / 1000000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (num >= 1000) {
    const k = num / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return String(num);
}
