import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AGY_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const AGY_CLI_TIMEOUT_MS = 20000;

const EFFORT_RANK = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  // Orchestrator tier ordering (matches Antigravity picker: Carbon / Argon / Neon)
  carbon: 11,
  argon: 12,
  neon: 13,
};

const EFFORT_LABELS = {
  inherit: '跟随当前',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
  carbon: 'Carbon',
  argon: 'Argon',
  neon: 'Neon',
};

const KNOWN_SUFFIX_EFFORTS = ['xhigh', 'minimal', 'medium', 'ultra', 'high', 'low', 'max'];

const memoryAgyCache = new Map();
const bgRefreshInFlight = new Set();

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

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

function writeJsonAtomic(filePath, value) {
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = JSON.stringify(value, null, 2);
    fs.writeFileSync(tmpPath, serialized, 'utf8');

    let renamed = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
          sleepSync(12 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      fs.writeFileSync(filePath, serialized, 'utf8');
    }
  } catch {
    // non-fatal cache write error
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

export function formatEffortLabel(effortId) {
  const key = String(effortId || '').trim().toLowerCase();
  if (!key) return '';
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function sortEfforts(efforts) {
  return [...efforts].sort((a, b) => {
    const ra = EFFORT_RANK[a.id] ?? 100;
    const rb = EFFORT_RANK[b.id] ?? 100;
    if (ra !== rb) return ra - rb;
    return a.id.localeCompare(b.id);
  });
}

function prettifySlug(slug) {
  const clean = String(slug || '').trim();
  if (!clean) return '';
  if (clean === 'gemini-pro-orchestrator') return 'Orchestrator';
  if (clean === 'pro') return 'pro（自动匹配当前 Pro 档位）';
  if (clean === 'flash') return 'flash（自动匹配当前 Flash 档位）';
  if (clean === 'flash_lite') return 'flash_lite（轻量快速档位）';

  // Join version pairs like "claude-opus-5-5" -> "Claude Opus 5.5"
  const normalized = clean.replace(/(?<=-)(\d+)-(\d+)(?=$|-)/g, '$1.$2');
  return normalized
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^\d+(\.\d+)*$/.test(part)) return part;
      if (part.toLowerCase() === 'gpt') return 'GPT';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function resolveDefaultCacheFilePath() {
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'context-handoff',
    'antigravity-models-cache.json',
  );
}

function resolveCacheFilePath(dataDir) {
  const baseDir =
    dataDir ||
    process.env.CONTEXT_HANDOFF_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'context-handoff');
  return path.join(baseDir, 'antigravity-models-cache.json');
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

function resolveWindowsInPath(cmd) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of WIN_EXEC_EXTS) {
      const candidate = path.join(dir, `${cmd}${ext}`);
      if (isFileSync(candidate)) return candidate;
    }
  }
  return null;
}

function buildAgySpawnSpec(agyBin, args) {
  if (process.platform === 'win32' && WIN_BATCH_EXT_RE.test(agyBin)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [
      escapeWinCmdCommand(agyBin),
      ...args.map(quoteWinCmdArg),
    ].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      extraOpts: { windowsVerbatimArguments: true },
    };
  }
  return {
    command: agyBin,
    args,
    extraOpts: {},
  };
}

function findAgyBinary() {
  if (
    process.env.CONTEXT_HANDOFF_DISABLE_AGY_CLI === '1' ||
    process.env.ANTIGRAVITY_CLI_BIN === 'none'
  ) {
    return null;
  }

  if (process.env.ANTIGRAVITY_CLI_BIN) {
    return fs.existsSync(process.env.ANTIGRAVITY_CLI_BIN) ? process.env.ANTIGRAVITY_CLI_BIN : null;
  }

  const home = os.homedir();
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(home, '.gemini', 'bin', 'agy.exe'),
          path.join(home, '.gemini', 'bin', 'agy.cmd'),
          path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
          path.join(home, '.gemini', 'antigravity', 'bin', 'agy.cmd'),
        ]
      : [
          path.join(home, '.gemini', 'bin', 'agy'),
          path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
        ];

  for (const candidate of candidates) {
    if (isFileSync(candidate)) return candidate;
  }

  if (process.platform === 'win32') {
    return resolveWindowsInPath('agy');
  }

  const res = spawnSync('which', ['agy'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s && isFileSync(s));
    if (first) return first;
  }

  return null;
}

/**
 * Parse official `agy models` stdout lines (`<modelId>\t<Display Name>`).
 */
function parseAgyModelsOutput(stdout) {
  const entries = [];
  const seen = new Set();

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;

    let modelId = '';
    let displayName = '';
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      modelId = line.slice(0, tabIdx).trim();
      displayName = line.slice(tabIdx + 1).trim();
    } else {
      const m = line.match(/^([a-z0-9._-]+)\s{2,}(.+)$/i);
      if (!m) continue;
      modelId = m[1].trim();
      displayName = m[2].trim();
    }

    if (!modelId || !/^[a-z0-9._-]+$/i.test(modelId) || seen.has(modelId)) continue;
    seen.add(modelId);
    entries.push({ modelId, displayName: displayName || prettifySlug(modelId) });
  }

  return entries;
}

function runAgyModelsSync(agyBin) {
  if (!agyBin) return null;
  try {
    const spec = buildAgySpawnSpec(agyBin, ['models']);
    const res = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      timeout: AGY_CLI_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...spec.extraOpts,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const entries = parseAgyModelsOutput(res.stdout);
    return entries.length > 0 ? entries : null;
  } catch {
    return null;
  }
}

function triggerBackgroundAgyRefresh(agyBin, cachePath) {
  if (!agyBin || bgRefreshInFlight.has(cachePath)) return;
  bgRefreshInFlight.add(cachePath);
  try {
    const spec = buildAgySpawnSpec(agyBin, ['models']);
    const child = spawn(spec.command, spec.args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      ...spec.extraOpts,
    });
    let stdout = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, AGY_CLI_TIMEOUT_MS);
    timer.unref?.();

    child.on('close', (code) => {
      clearTimeout(timer);
      bgRefreshInFlight.delete(cachePath);
      if (code === 0 && stdout) {
        const entries = parseAgyModelsOutput(stdout);
        if (entries.length > 0) {
          const record = {
            fetchedAt: new Date().toISOString(),
            source: 'agy-models',
            entries,
          };
          memoryAgyCache.set(cachePath, record);
          writeJsonAtomic(cachePath, record);
        }
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      bgRefreshInFlight.delete(cachePath);
    });
    child.unref?.();
  } catch {
    bgRefreshInFlight.delete(cachePath);
  }
}

function loadAntigravityCatalog({ dataDir = '', forceRefresh = false } = {}) {
  const cachePath = resolveCacheFilePath(dataDir);
  const sharedCachePath = resolveDefaultCacheFilePath();
  const cliDisabled =
    process.env.CONTEXT_HANDOFF_DISABLE_AGY_CLI === '1' ||
    process.env.ANTIGRAVITY_CLI_BIN === 'none';
  const agyBin = findAgyBinary();

  let cached = memoryAgyCache.get(cachePath) || (!cliDisabled ? memoryAgyCache.get(sharedCachePath) : null) || null;
  if (!cached) {
    const disk =
      readJsonSafe(cachePath) ||
      (!cliDisabled && cachePath !== sharedCachePath ? readJsonSafe(sharedCachePath) : null);
    if (disk && Array.isArray(disk.entries) && disk.entries.length > 0) {
      cached = disk;
      memoryAgyCache.set(cachePath, disk);
      if (!cliDisabled) memoryAgyCache.set(sharedCachePath, disk);
    }
  }

  const cacheAgeMs = cached?.fetchedAt ? Date.now() - Date.parse(cached.fetchedAt) : Infinity;
  const cacheFresh = cached && Number.isFinite(cacheAgeMs) && cacheAgeMs >= 0 && cacheAgeMs < AGY_CACHE_TTL_MS;

  if (!forceRefresh && cacheFresh) {
    return { entries: cached.entries, source: 'live-cache', fetchedAt: cached.fetchedAt, fromLiveCli: true };
  }

  if (!forceRefresh && cached && !cacheFresh) {
    // Instant return with non-blocking background refresh so UI/hooks never stall
    triggerBackgroundAgyRefresh(agyBin, sharedCachePath);
    return { entries: cached.entries, source: 'live-cache', fetchedAt: cached.fetchedAt, fromLiveCli: true };
  }

  // Cold start or explicit forceRefresh: query official `agy models`
  const liveEntries = runAgyModelsSync(agyBin);
  if (liveEntries && liveEntries.length > 0) {
    const record = {
      fetchedAt: new Date().toISOString(),
      source: 'agy-models',
      entries: liveEntries,
    };
    memoryAgyCache.set(cachePath, record);
    memoryAgyCache.set(sharedCachePath, record);
    writeJsonAtomic(cachePath, record);
    if (cachePath !== sharedCachePath) {
      writeJsonAtomic(sharedCachePath, record);
    }
    return { entries: liveEntries, source: 'live-cache', fetchedAt: record.fetchedAt, fromLiveCli: true };
  }

  // Fallback to stale cache if live query failed
  if (cached && cached.entries.length > 0) {
    return { entries: cached.entries, source: 'live-cache', fetchedAt: cached.fetchedAt, fromLiveCli: true };
  }

  return { entries: [], source: 'transcript', fetchedAt: null, fromLiveCli: false };
}

function splitModelIdSuffix(modelId) {
  const clean = String(modelId || '').trim();
  const lower = clean.toLowerCase();

  if (lower === 'gemini-pro-orchestrator') {
    return { familyId: 'gemini-pro-orchestrator', familyLabel: 'Orchestrator', effortId: 'carbon', effortLabel: 'Carbon' };
  }
  if (lower.startsWith('gemini-pro-orchestrator-')) {
    const tier = lower.slice('gemini-pro-orchestrator-'.length);
    return {
      familyId: 'gemini-pro-orchestrator',
      familyLabel: 'Orchestrator',
      effortId: tier,
      effortLabel: formatEffortLabel(tier),
    };
  }

  for (const suffix of KNOWN_SUFFIX_EFFORTS) {
    if (lower.endsWith(`-${suffix}`) && lower.length > suffix.length + 1) {
      const base = clean.slice(0, -(suffix.length + 1));
      return {
        familyId: base,
        familyLabel: prettifySlug(base),
        effortId: suffix,
        effortLabel: formatEffortLabel(suffix),
      };
    }
  }

  return { familyId: clean, familyLabel: prettifySlug(clean), effortId: '', effortLabel: '' };
}

function groupAntigravityEntriesIntoFamilies(entries, source = 'live-cache') {
  const familyMap = new Map();

  for (const item of entries) {
    const modelId = String(item.modelId || '').trim();
    if (!modelId || modelId === 'auto') continue;

    const displayName = String(item.displayName || '').trim();
    const parenMatch = displayName.match(/^(.+?)\s*\(([^()]+)\)$/);

    let familyLabel = '';
    let effortLabel = '';
    let effortId = '';
    let candidateFamilyId = modelId;

    if (parenMatch) {
      familyLabel = parenMatch[1].trim();
      effortLabel = parenMatch[2].trim();
      effortId = effortLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (effortId && modelId.toLowerCase().endsWith(`-${effortId}`) && modelId.length > effortId.length + 1) {
        candidateFamilyId = modelId.slice(0, -(effortId.length + 1));
      }
    } else {
      const split = splitModelIdSuffix(modelId);
      familyLabel = displayName || split.familyLabel;
      effortId = split.effortId;
      effortLabel = split.effortLabel;
      candidateFamilyId = split.familyId;
    }

    const groupKey = familyLabel.toLowerCase();
    if (!familyMap.has(groupKey)) {
      familyMap.set(groupKey, {
        id: candidateFamilyId,
        label: familyLabel,
        harness: 'antigravity',
        source,
        contextWindow: null,
        efforts: [],
        firstSeenEffort: effortId || null,
        _seenEfforts: new Set(),
      });
    }

    const fam = familyMap.get(groupKey);
    // Keep the cleanest/shortest base slug (e.g. 'gemini-pro-orchestrator' across Carbon/Argon/Neon)
    if (candidateFamilyId.length < fam.id.length) {
      fam.id = candidateFamilyId;
    }

    if (effortId && !fam._seenEfforts.has(effortId)) {
      fam._seenEfforts.add(effortId);
      fam.efforts.push({
        id: effortId,
        label: effortLabel || formatEffortLabel(effortId),
        modelId,
      });
    }
  }

  const families = [];
  for (const fam of familyMap.values()) {
    const sorted = sortEfforts(fam.efforts);
    let defaultEffort = null;
    if (sorted.length > 0) {
      const effortIds = new Set(sorted.map((e) => e.id));
      if (fam.firstSeenEffort && (fam.firstSeenEffort === 'high' || fam.firstSeenEffort === 'medium') && effortIds.has(fam.firstSeenEffort)) {
        defaultEffort = fam.firstSeenEffort;
      } else if (effortIds.has('high')) {
        defaultEffort = 'high';
      } else if (effortIds.has('medium')) {
        defaultEffort = 'medium';
      } else if (effortIds.has('carbon')) {
        defaultEffort = 'carbon';
      } else {
        defaultEffort = sorted[0].id;
      }
    }

    families.push({
      id: fam.id,
      label: fam.label,
      harness: 'antigravity',
      source: fam.source,
      contextWindow: fam.contextWindow,
      efforts: sorted,
      defaultEffort,
    });
  }

  return families;
}

function scanAntigravityTranscriptModels(currentSessionModel = '') {
  const home = os.homedir();
  const seen = new Set();
  const entries = [];

  const pushModel = (id) => {
    const clean = String(id || '').trim();
    if (!clean || clean === 'auto' || seen.has(clean)) return;
    seen.add(clean);
    entries.push({ modelId: clean, displayName: '' });
  };

  if (currentSessionModel) pushModel(currentSessionModel);

  const brainRoots = process.env.CONTEXT_HANDOFF_BRAIN_DIR
    ? [process.env.CONTEXT_HANDOFF_BRAIN_DIR]
    : [
        path.join(home, '.gemini', 'antigravity', 'brain'),
        path.join(home, '.gemini', 'antigravity-ide', 'brain'),
        path.join(home, '.gemini', 'antigravity-cli', 'brain'),
      ];

  for (const brainRoot of brainRoots) {
    if (!fs.existsSync(brainRoot)) continue;
    try {
      const dirs = fs
        .readdirSync(brainRoot)
        .map((name) => {
          const full = path.join(brainRoot, name);
          try {
            const st = fs.statSync(full);
            return st.isDirectory() ? { full, mtime: st.mtimeMs } : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 20);

      for (const { full } of dirs) {
        const tp = path.join(full, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) continue;
        let fd = null;
        try {
          const st = fs.statSync(tp);
          const readLen = Math.min(st.size, 65536);
          if (readLen <= 0) continue;
          const buf = Buffer.allocUnsafe(readLen);
          fd = fs.openSync(tp, 'r');
          const n = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
          const text = buf.toString('utf8', 0, n);
          for (const m of text.matchAll(/"model"\s*:\s*"([^"]+)"/g)) {
            pushModel(m[1]);
          }
        } catch {
          // ignore
        } finally {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return entries;
}

function discoverAntigravityFamilies({ currentSessionModel = '', dataDir = '', forceRefresh = false } = {}) {
  const catalog = loadAntigravityCatalog({ dataDir, forceRefresh });
  let families = [];
  let sourceSummary = '';

  if (catalog.entries.length > 0) {
    families = groupAntigravityEntriesIntoFamilies(catalog.entries, catalog.source);
    sourceSummary = `已从 Antigravity 官方目录 (agy models) 动态读取 · ${families.length} 个模型系列`;
  } else {
    const transcriptEntries = scanAntigravityTranscriptModels(currentSessionModel);
    families = groupAntigravityEntriesIntoFamilies(transcriptEntries, 'transcript');
    sourceSummary =
      families.length > 0
        ? `已从 Antigravity 最近会话记录动态扫描 · ${families.length} 个模型系列`
        : '未检测到本地 agy CLI，已提供 Antigravity 官方档位别名';
  }

  // Ensure currentSessionModel is represented if it's a valid Antigravity model not already listed
  const cleanCurrent = String(currentSessionModel || '').trim();
  if (cleanCurrent && cleanCurrent !== 'auto' && cleanCurrent !== 'inherit') {
    const matched = findFamilyAndEffort(cleanCurrent, families);
    if (!matched.family) {
      const extra = groupAntigravityEntriesIntoFamilies([{ modelId: cleanCurrent, displayName: '' }], 'transcript');
      for (const fam of extra) {
        families.push(fam);
      }
    }
  }

  // Only expose tier aliases (pro / flash / flash_lite) as an emergency fallback
  // when neither live `agy models` discovery nor recent transcript scanning returned any models.
  if (families.length === 0) {
    const tierAliases = [
      { id: 'pro', label: 'pro（自动匹配当前 Pro 档位）' },
      { id: 'flash', label: 'flash（自动匹配当前 Flash 档位）' },
      { id: 'flash_lite', label: 'flash_lite（轻量快速档位）' },
    ];
    for (const alias of tierAliases) {
      families.push({
        id: alias.id,
        label: alias.label,
        harness: 'antigravity',
        source: 'alias',
        contextWindow: null,
        efforts: [],
        defaultEffort: null,
      });
    }
  }

  return { families, sourceSummary };
}

function buildCodexEfforts(slug, rawLevels) {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) {
    return ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({
      id,
      label: formatEffortLabel(id),
      modelId: slug,
    }));
  }
  const seen = new Set();
  const list = [];
  for (const item of rawLevels) {
    const id = String(typeof item === 'string' ? item : item?.effort || item?.id || '').trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({
      id,
      label: formatEffortLabel(id),
      ...(item?.description ? { description: String(item.description) } : {}),
      modelId: slug,
    });
  }
  return sortEfforts(list);
}

function discoverCodexFamilies({ currentSessionModel = '' } = {}) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const families = [];
  const seen = new Set();
  let sourceSummary = '';

  const addCodexModel = (m, source) => {
    const slug = String(m?.slug || m?.id || m?.name || '').trim();
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    const efforts = buildCodexEfforts(slug, m?.supported_reasoning_levels || m?.supportedReasoningLevels);
    const defaultRaw = String(m?.default_reasoning_level || m?.defaultReasoningLevel || '').trim().toLowerCase();
    const defaultEffort = efforts.some((e) => e.id === defaultRaw) ? defaultRaw : efforts[0]?.id || 'medium';

    families.push({
      id: slug,
      label: String(m?.display_name || m?.displayName || slug).trim(),
      harness: 'codex',
      source,
      contextWindow: Number(m?.context_window || m?.contextWindow || 0) || null,
      efforts,
      defaultEffort,
    });
  };

  // 1. Primary live Codex cache (~/.codex/models_cache.json), filtered to visibility === 'list'
  const cache = readJsonSafe(path.join(codexHome, 'models_cache.json'));
  const cacheModels = Array.isArray(cache) ? cache : Array.isArray(cache?.models) ? cache.models : [];
  for (const m of cacheModels) {
    if (m?.visibility && m.visibility !== 'list') continue;
    addCodexModel(m, 'codex-cache');
  }
  const fromCacheCount = families.length;

  // 2. Fallback: ~/.codex/models.json
  if (families.length === 0) {
    const fallback = readJsonSafe(path.join(codexHome, 'models.json'));
    const list = Array.isArray(fallback) ? fallback : Array.isArray(fallback?.models) ? fallback.models : [];
    for (const m of list) {
      if (m?.visibility && m.visibility !== 'list') continue;
      addCodexModel(m, 'codex-cache');
    }
    if (families.length > 0) {
      sourceSummary = `已从 Codex 模型配置 (~/.codex/models.json) 读取 · ${families.length} 个模型`;
    }
  }

  // 3. Configured default model in ~/.codex/config.toml
  const tomlPath = path.join(codexHome, 'config.toml');
  if (fs.existsSync(tomlPath)) {
    try {
      const raw = fs.readFileSync(tomlPath, 'utf8');
      const modelMatch = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const effortMatch = raw.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
      if (modelMatch?.[1] && !seen.has(modelMatch[1].trim())) {
        addCodexModel(
          {
            slug: modelMatch[1].trim(),
            display_name: modelMatch[1].trim(),
            default_reasoning_level: effortMatch?.[1]?.trim() || 'medium',
          },
          'state-file',
        );
        if (!sourceSummary) {
          sourceSummary = '已从 Codex 配置文件 (~/.codex/config.toml) 读取';
        }
      }
    } catch {
      // ignore
    }
  }

  const cleanCurrent = String(currentSessionModel || '').trim();
  if (cleanCurrent && cleanCurrent !== 'inherit' && !seen.has(cleanCurrent)) {
    addCodexModel({ slug: cleanCurrent, display_name: cleanCurrent }, 'transcript');
  }

  if (fromCacheCount > 0) {
    sourceSummary =
      families.length > fromCacheCount
        ? `已从 Codex 本地缓存 (~/.codex/models_cache.json) 与 config.toml 读取 · ${families.length} 个模型`
        : `已从 Codex 本地缓存 (~/.codex/models_cache.json) 读取 · ${families.length} 个可见模型`;
  }

  if (!sourceSummary) {
    sourceSummary = '未检测到本地 Codex 模型缓存，请运行一次 codex CLI 或手动输入模型 ID';
  }

  return { families, sourceSummary };
}

function buildClaudeEfforts(modelId) {
  return ['low', 'medium', 'high', 'max'].map((id) => ({
    id,
    label: formatEffortLabel(id),
    modelId,
  }));
}

function discoverClaudeCodeFamilies({ currentSessionModel = '' } = {}) {
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const families = [];
  const seen = new Set();
  const sourcesUsed = new Set();

  const settings = readJsonSafe(path.join(claudeHome, 'settings.json'));
  const configuredDefaultEffort =
    typeof settings?.effortLevel === 'string' && ['low', 'medium', 'high', 'max'].includes(settings.effortLevel.toLowerCase())
      ? settings.effortLevel.toLowerCase()
      : 'high';

  const addClaudeModel = (id, { label = '', source = 'transcript' } = {}) => {
    const clean = String(id || '').trim();
    if (!clean || clean === 'inherit' || seen.has(clean)) return;
    seen.add(clean);
    sourcesUsed.add(source);
    families.push({
      id: clean,
      label: label || prettifySlug(clean),
      harness: 'claude-code',
      source,
      contextWindow: null,
      efforts: buildClaudeEfforts(clean),
      defaultEffort: configuredDefaultEffort,
    });
  };

  if (currentSessionModel) {
    addClaudeModel(currentSessionModel, { source: 'transcript' });
  }

  if (typeof settings?.model === 'string' && settings.model.trim()) {
    addClaudeModel(settings.model, { source: 'state-file' });
  }

  // Scan up to 15 most recent Claude Code project transcripts
  const projectsDir = path.join(claudeHome, 'projects');
  if (fs.existsSync(projectsDir)) {
    try {
      const jsonlFiles = [];
      for (const proj of fs.readdirSync(projectsDir).slice(0, 20)) {
        const pDir = path.join(projectsDir, proj);
        try {
          if (!fs.statSync(pDir).isDirectory()) continue;
          for (const f of fs.readdirSync(pDir)) {
            if (!f.endsWith('.jsonl')) continue;
            const full = path.join(pDir, f);
            jsonlFiles.push({ full, mtime: fs.statSync(full).mtimeMs });
          }
        } catch {
          // ignore
        }
      }
      jsonlFiles.sort((a, b) => b.mtime - a.mtime);
      for (const { full } of jsonlFiles.slice(0, 15)) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          for (const m of text.matchAll(/"model"\s*:\s*"([^"]+)"/g)) {
            addClaudeModel(m[1], { source: 'transcript' });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  // Version-agnostic Claude Code aliases (always track latest release)
  const aliases = [
    { id: 'opus', label: 'Opus（Claude Code 最新别名）' },
    { id: 'sonnet', label: 'Sonnet（Claude Code 最新别名）' },
    { id: 'haiku', label: 'Haiku（Claude Code 最新别名）' },
  ];
  for (const a of aliases) {
    addClaudeModel(a.id, { label: a.label, source: 'alias' });
  }

  const sourceSummary =
    sourcesUsed.has('state-file') || sourcesUsed.has('transcript')
      ? `已从 Claude Code 本地配置与最近会话读取 · ${families.length} 个可用模型`
      : '已加载 Claude Code 官方动态别名 (opus / sonnet / haiku)';

  return { families, sourceSummary };
}

/**
 * Find the matching family and effort for a given modelId (either a family ID or a full variant modelId).
 */
export function findFamilyAndEffort(modelId, families = []) {
  const clean = String(modelId || '').trim();
  if (!clean || clean === 'inherit') {
    return { family: null, effortObj: null };
  }
  const lower = clean.toLowerCase();

  // 1. Exact effort variant match (e.g. 'gemini-4-neon-high' -> family 'gemini-4-neon', effort 'high')
  // Check exact variant match BEFORE family.id match when modelId differs from family.id,
  // and handle Orchestrator base 'gemini-pro-orchestrator' (which is BOTH family.id and Carbon's modelId).
  for (const fam of families) {
    if (fam.id.toLowerCase() === lower) {
      const exactEffort = (fam.efforts || []).find((e) => e.modelId.toLowerCase() === lower) || null;
      return { family: fam, effortObj: exactEffort };
    }
    for (const eff of fam.efforts || []) {
      if (eff.modelId.toLowerCase() === lower) {
        return { family: fam, effortObj: eff };
      }
    }
  }

  return { family: null, effortObj: null };
}

/**
 * Pure helper resolving (model, effort, currentSessionModel, activeHarness, families)
 * into the exact { modelId, familyId, effort, displayLabel } to execute/display.
 */
export function resolveModelAndEffort({
  model = 'inherit',
  effort = 'inherit',
  currentSessionModel = '',
  activeHarness = 'antigravity',
  families = [],
} = {}) {
  const cleanModel = String(model || 'inherit').trim() || 'inherit';
  const cleanEffort = String(effort || 'inherit').trim().toLowerCase() || 'inherit';
  const cleanCurrent = String(currentSessionModel || '').trim();

  const currentMatch = findFamilyAndEffort(cleanCurrent, families);
  const currentSplit = cleanCurrent ? splitModelIdSuffix(cleanCurrent) : null;

  const pickAntigravityEffort = (fam, requestedEffort) => {
    const exact = (fam.efforts || []).find((e) => e.id === requestedEffort);
    if (exact) return exact;
    // Only clamp unsupported efforts when `fam.efforts` comes from the authoritative live catalog.
    // For partial transcript-derived families (e.g. offline/CI without `agy`), construct the variant cleanly.
    if (fam.source !== 'live-cache') {
      const modelId =
        fam.id === 'gemini-pro-orchestrator'
          ? requestedEffort === 'carbon'
            ? 'gemini-pro-orchestrator'
            : `gemini-pro-orchestrator-${requestedEffort}`
          : `${fam.id}-${requestedEffort}`;
      return {
        id: requestedEffort,
        label: formatEffortLabel(requestedEffort),
        modelId,
      };
    }
    return (
      (fam.efforts || []).find((e) => e.id === fam.defaultEffort) ||
      (fam.efforts || [])[0]
    );
  };

  // --- Antigravity: effort is encoded into the variant modelId ---
  if (activeHarness === 'antigravity') {
    // Case A: inherit model family from current session
    if (cleanModel === 'inherit') {
      if (!cleanCurrent) {
        return {
          modelId: 'inherit',
          familyId: '',
          effort: cleanEffort,
          displayLabel:
            cleanEffort !== 'inherit'
              ? `跟随当前对话模型 (${formatEffortLabel(cleanEffort)})`
              : '跟随当前对话模型',
        };
      }

      if (cleanEffort === 'inherit') {
        const fam = currentMatch.family;
        const eff = currentMatch.effortObj;
        const label =
          fam && eff
            ? `${fam.label} (${eff.label})`
            : fam
              ? fam.label
              : cleanCurrent;
        return {
          modelId: cleanCurrent,
          familyId: fam?.id || currentSplit?.familyId || '',
          effort: eff?.id || currentSplit?.effortId || 'inherit',
          displayLabel: label,
        };
      }

      // Inherit model family, override effort!
      if (currentMatch.family) {
        const fam = currentMatch.family;
        if (!fam.efforts || fam.efforts.length === 0) {
          return {
            modelId: fam.id,
            familyId: fam.id,
            effort: 'inherit',
            displayLabel: fam.label,
          };
        }
        const picked = pickAntigravityEffort(fam, cleanEffort);
        return {
          modelId: picked.modelId,
          familyId: fam.id,
          effort: picked.id,
          displayLabel: `${fam.label} (${picked.label})`,
        };
      }

      // Pure fallback when families list wasn't supplied
      if (currentSplit?.familyId === 'gemini-pro-orchestrator') {
        const resolvedId =
          cleanEffort === 'carbon'
            ? 'gemini-pro-orchestrator'
            : `gemini-pro-orchestrator-${cleanEffort}`;
        return {
          modelId: resolvedId,
          familyId: 'gemini-pro-orchestrator',
          effort: cleanEffort,
          displayLabel: `Orchestrator (${formatEffortLabel(cleanEffort)})`,
        };
      }
      if (currentSplit?.familyId && currentSplit.effortId) {
        const resolvedId = `${currentSplit.familyId}-${cleanEffort}`;
        return {
          modelId: resolvedId,
          familyId: currentSplit.familyId,
          effort: cleanEffort,
          displayLabel: `${currentSplit.familyLabel} (${formatEffortLabel(cleanEffort)})`,
        };
      }

      return {
        modelId: cleanCurrent,
        familyId: currentSplit?.familyId || '',
        effort: cleanEffort,
        displayLabel: `${cleanCurrent} (${formatEffortLabel(cleanEffort)})`,
      };
    }

    // Case B: explicit model (family ID, variant modelId, tier alias, or custom model)
    const targetMatch = findFamilyAndEffort(cleanModel, families);
    if (targetMatch.family) {
      const fam = targetMatch.family;
      if (!fam.efforts || fam.efforts.length === 0) {
        return {
          modelId: fam.id,
          familyId: fam.id,
          effort: 'inherit',
          displayLabel: fam.label,
        };
      }

      // Explicit effort requested
      if (cleanEffort !== 'inherit') {
        const picked = pickAntigravityEffort(fam, cleanEffort);
        return {
          modelId: picked.modelId,
          familyId: fam.id,
          effort: picked.id,
          displayLabel: `${fam.label} (${picked.label})`,
        };
      }

      // Effort is 'inherit':
      // 1) If user passed an explicit variant ID (like 'gemini-4-neon-low'), honor its variant effort
      if (targetMatch.effortObj && cleanModel.toLowerCase() !== fam.id.toLowerCase()) {
        return {
          modelId: targetMatch.effortObj.modelId,
          familyId: fam.id,
          effort: targetMatch.effortObj.id,
          displayLabel: `${fam.label} (${targetMatch.effortObj.label})`,
        };
      }
      // 2) If current session is on the same family, inherit current session's effort
      if (currentMatch.family?.id === fam.id && currentMatch.effortObj) {
        return {
          modelId: currentMatch.effortObj.modelId,
          familyId: fam.id,
          effort: currentMatch.effortObj.id,
          displayLabel: `${fam.label} (${currentMatch.effortObj.label})`,
        };
      }
      // 3) Otherwise use family's defaultEffort
      const picked =
        fam.efforts.find((e) => e.id === fam.defaultEffort) || fam.efforts[0];
      return {
        modelId: picked.modelId,
        familyId: fam.id,
        effort: picked.id,
        displayLabel: `${fam.label} (${picked.label})`,
      };
    }

    // Pure fallback when families list wasn't supplied or custom model ID was given
    if (cleanModel === 'pro' || cleanModel === 'flash' || cleanModel === 'flash_lite') {
      return {
        modelId: cleanModel,
        familyId: cleanModel,
        effort: 'inherit',
        displayLabel: prettifySlug(cleanModel),
      };
    }

    const split = splitModelIdSuffix(cleanModel);
    if (cleanEffort !== 'inherit') {
      if (split.familyId === 'gemini-pro-orchestrator') {
        const resolvedId =
          cleanEffort === 'carbon'
            ? 'gemini-pro-orchestrator'
            : `gemini-pro-orchestrator-${cleanEffort}`;
        return {
          modelId: resolvedId,
          familyId: 'gemini-pro-orchestrator',
          effort: cleanEffort,
          displayLabel: `Orchestrator (${formatEffortLabel(cleanEffort)})`,
        };
      }
      if (KNOWN_SUFFIX_EFFORTS.includes(cleanEffort)) {
        const resolvedId = `${split.familyId}-${cleanEffort}`;
        return {
          modelId: resolvedId,
          familyId: split.familyId,
          effort: cleanEffort,
          displayLabel: `${split.familyLabel} (${formatEffortLabel(cleanEffort)})`,
        };
      }
    }

    return {
      modelId: cleanModel,
      familyId: split.familyId,
      effort: split.effortId || cleanEffort,
      displayLabel: split.effortId
        ? `${split.familyLabel} (${split.effortLabel})`
        : cleanModel,
    };
  }

  // --- Codex / Claude Code / Generic: model slug and reasoning effort are separate CLI flags ---
  const effectiveModelId =
    cleanModel === 'inherit' ? cleanCurrent || 'inherit' : cleanModel;
  const targetMatch = findFamilyAndEffort(
    effectiveModelId === 'inherit' ? '' : effectiveModelId,
    families,
  );
  const fam = targetMatch.family;

  let resolvedEffort = cleanEffort;
  if (
    resolvedEffort !== 'inherit' &&
    fam?.efforts?.length > 0 &&
    !fam.efforts.some((e) => e.id === resolvedEffort)
  ) {
    resolvedEffort = fam.defaultEffort || 'inherit';
  }

  const baseLabel =
    effectiveModelId === 'inherit'
      ? '跟随当前对话模型'
      : fam?.label || effectiveModelId;

  const displayLabel =
    resolvedEffort !== 'inherit'
      ? `${baseLabel} (${formatEffortLabel(resolvedEffort)})`
      : baseLabel;

  return {
    modelId: effectiveModelId,
    familyId: fam?.id || (effectiveModelId === 'inherit' ? '' : effectiveModelId),
    effort: resolvedEffort,
    displayLabel,
  };
}

/**
 * Dynamically discover available models strictly for the active harness (never mixing harnesses).
 * Synchronous and fast (uses on-disk + in-memory cache for Antigravity `agy models`).
 */
export function discoverAvailableModels({
  activeHarness = 'antigravity',
  currentSessionModel = '',
  configuredModel = 'inherit',
  configuredEffort = 'inherit',
  dataDir = '',
  forceRefresh = false,
} = {}) {
  const harness = activeHarness || 'antigravity';
  let families = [];
  let sourceSummary = '';

  if (harness === 'antigravity') {
    ({ families, sourceSummary } = discoverAntigravityFamilies({
      currentSessionModel,
      dataDir,
      forceRefresh,
    }));
  } else if (harness === 'codex') {
    ({ families, sourceSummary } = discoverCodexFamilies({
      currentSessionModel,
    }));
  } else if (harness === 'claude-code') {
    ({ families, sourceSummary } = discoverClaudeCodeFamilies({
      currentSessionModel,
    }));
  } else {
    sourceSummary = '通用 MCP 环境：请使用「跟随当前」或手动输入模型 ID';
  }

  const cleanCurrent = String(currentSessionModel || '').trim();
  const currentMatch = findFamilyAndEffort(cleanCurrent, families);
  const currentSplit = cleanCurrent ? splitModelIdSuffix(cleanCurrent) : null;

  // Build active-harness-only groups & flat list for backward compatibility with existing callers
  const mainFamilies = families.filter((f) => f.source !== 'alias');
  const aliasFamilies = families.filter((f) => f.source === 'alias');

  const currentDisplayLabel =
    currentMatch.family && currentMatch.effortObj
      ? `${currentMatch.family.label} (${currentMatch.effortObj.label})`
      : currentMatch.family
        ? currentMatch.family.label
        : cleanCurrent;

  const groups = [
    {
      groupId: 'default',
      groupLabel: '智能默认',
      models: [
        {
          id: 'inherit',
          label: currentDisplayLabel
            ? `跟随当前对话模型（${currentDisplayLabel}）`
            : '跟随当前对话模型（推荐）',
          harness,
          source: 'auto',
          contextWindow: null,
        },
      ],
    },
  ];

  if (mainFamilies.length > 0) {
    groups.push({
      groupId: harness,
      groupLabel: `当前环境可用模型 (${harness})`,
      models: mainFamilies.map((f) => ({
        id: f.id,
        label: f.label,
        harness: f.harness,
        source: f.source,
        contextWindow: f.contextWindow,
        efforts: f.efforts,
        defaultEffort: f.defaultEffort,
      })),
    });
  }

  if (aliasFamilies.length > 0) {
    groups.push({
      groupId: 'aliases',
      groupLabel: '官方档位别名',
      models: aliasFamilies.map((f) => ({
        id: f.id,
        label: f.label,
        harness: f.harness,
        source: f.source,
        contextWindow: f.contextWindow,
        efforts: f.efforts,
        defaultEffort: f.defaultEffort,
      })),
    });
  }

  return {
    activeHarness: harness,
    scannedAt: new Date().toISOString(),
    sourceSummary,
    currentSessionModel: cleanCurrent,
    currentSessionFamilyId: currentMatch.family?.id || currentSplit?.familyId || '',
    currentSessionEffort: currentMatch.effortObj?.id || currentSplit?.effortId || '',
    configuredModel: configuredModel || 'inherit',
    configuredEffort: configuredEffort || 'inherit',
    families,
    groups,
    flat: groups.flatMap((g) => g.models),
  };
}
