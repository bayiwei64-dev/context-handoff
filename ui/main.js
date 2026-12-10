import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Context Handoff', version: '1.3.0' }, {});

const state = {
  dashboard: null,
  activeTab: 'none', // 'none' | 'settings' | 'history'
  busy: false,
  handoffSent: false,
  toast: '',
  canMessage: false,
  editingCustomModel: false,
  // '' means auto-follow currently focused / freshest live window; non-empty means user explicitly pinned a window
  pinnedConversationId: '',
  lastSilentRefreshAt: 0,
  silentRefreshing: false,
  connected: false,
  hasFreshServerFetch: false,
};

let toastTimer = null;
let livePollTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncateText(text, maxLen = 26) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '未命名对话';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function formatK(n) {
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

function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function showToast(msg) {
  state.toast = msg;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  render();
  if (msg) {
    toastTimer = setTimeout(() => {
      state.toast = '';
      // Avoid interrupting the user while typing in an input or selecting a dropdown
      const activeTag = document.activeElement?.tagName;
      if (activeTag !== 'INPUT' && activeTag !== 'SELECT') {
        render();
      }
    }, 5500);
  }
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function dashboardSignature(d) {
  if (!d) return '';
  const sessionsSig = (d.recentSessions || [])
    .slice(0, 6)
    .map(
      (s) =>
        `${s.conversationId}:${s.currentTokens}:${s.isLatest ? 1 : 0}:${s.cwdMatched ? 1 : 0}:${s.title || ''}`,
    )
    .join('|');
  const scSig = d.silentCompaction
    ? `${d.silentCompaction.detectedAt || ''}:${d.silentCompaction.fromTokens}:${d.silentCompaction.toTokens}:${d.silentCompaction.suggestedThreshold}:${d.silentCompaction.dismissed ? 1 : 0}`
    : 'none';
  return [
    d.conversationId,
    d.latestConversationId,
    d.focusSource,
    d.sessionTitle,
    d.health,
    scSig,
    d.metrics?.currentTokens,
    d.metrics?.effectiveThreshold,
    d.metrics?.model,
    d.metrics?.totalSteps,
    d.conversationState?.muted ? 1 : 0,
    d.conversationState?.snoozedUntilTokens,
    d.config?.thresholdTokens,
    d.config?.defaultModel,
    d.config?.defaultReasoningEffort,
    d.config?.alertOnSilentCompaction !== false ? 1 : 0,
    (d.recentHandoffs || []).length,
    sessionsSig,
  ].join('#');
}

function getEffectiveQueryConversationId() {
  return state.pinnedConversationId || '';
}

async function callServer(name, args = {}) {
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.structuredContent) {
      state.dashboard = res.structuredContent;
      state.hasFreshServerFetch = true;
    }
    return res;
  } catch (err) {
    showToast(`操作失败：${err?.message || String(err)}`);
    return null;
  } finally {
    state.busy = false;
    render();
  }
}

async function silentRefresh(force = false) {
  if (!state.connected || state.busy || state.silentRefreshing) return;
  const now = Date.now();
  if (!force && now - state.lastSilentRefreshAt < 1800) return;

  // Don't disrupt active form input in settings
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'SELECT') return;

  state.silentRefreshing = true;
  state.lastSilentRefreshAt = now;
  try {
    const queryConvId = getEffectiveQueryConversationId();
    const args = queryConvId ? { conversationId: queryConvId } : {};
    const res = await app.callServerTool({ name: 'app_get_dashboard', arguments: args });
    if (res?.structuredContent) {
      const prevSig = dashboardSignature(state.dashboard);
      const nextSig = dashboardSignature(res.structuredContent);
      state.dashboard = res.structuredContent;
      state.hasFreshServerFetch = true;
      if (prevSig !== nextSig) {
        render();
      }
    }
  } catch {
    // Silent background refresh fails quietly to avoid annoying popups
  } finally {
    state.silentRefreshing = false;
  }
}

async function triggerHandoff() {
  if (!state.canMessage) {
    showToast('当前视图不支持直接向对话发送消息，请在具体对话窗口中触发交接。');
    return;
  }
  const d = state.dashboard;
  state.busy = true;
  render();
  try {
    const convId = d?.conversationId ? `（来源对话 ID: ${d.conversationId}）` : '';
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `【确认上下文交接】请立即执行 context-handoff 插件的 handoff 技能${convId}：将当前任务的完整进度、修改过的文件、关键决策与明确下一步整理成结构化交接文档，保存到本地并自动开启一个新的干净对话窗口继续推进原任务，最后把新窗口链接发给我。`,
        },
      ],
    });
    state.handoffSent = true;
    showToast('已发送交接指令！AI 正在生成结构化交接文档并自动开启新窗口…');
  } catch (err) {
    showToast(`触发交接失败：${err?.message || String(err)}`);
  } finally {
    state.busy = false;
    render();
  }
}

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

function formatEffortLabel(effortId) {
  const key = String(effortId || '').trim().toLowerCase();
  if (!key) return '';
  if (EFFORT_LABELS[key]) return EFFORT_LABELS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function getStandardFallbackEfforts(activeHarness) {
  const ids =
    activeHarness === 'claude-code'
      ? ['low', 'medium', 'high', 'max']
      : ['low', 'medium', 'high', 'xhigh'];
  return ids.map((id) => ({ id, label: formatEffortLabel(id) }));
}

function findMatchingFamily(modelId, families = []) {
  const clean = String(modelId || '').trim();
  if (!clean || clean === 'inherit') return { family: null, effortObj: null };
  const lower = clean.toLowerCase();
  for (const fam of families) {
    if (String(fam.id || '').toLowerCase() === lower) {
      const exactEffort =
        (fam.efforts || []).find((e) => String(e.modelId || '').toLowerCase() === lower) || null;
      return { family: fam, effortObj: exactEffort };
    }
    for (const eff of fam.efforts || []) {
      if (String(eff.modelId || '').toLowerCase() === lower) {
        return { family: fam, effortObj: eff };
      }
    }
  }
  return { family: null, effortObj: null };
}

function getCurrentSessionFamily(d) {
  const families = d.availableModels?.families || [];
  const sessionFamId = d.availableModels?.currentSessionFamilyId || '';
  if (sessionFamId) {
    const byId = families.find((f) => f.id === sessionFamId);
    if (byId) return byId;
  }
  const sessionModel = d.availableModels?.currentSessionModel || d.metrics?.model || '';
  return findMatchingFamily(sessionModel, families).family;
}

function getInheritModelLabel(d) {
  const sessionModel = d.availableModels?.currentSessionModel || d.metrics?.model || '';
  const sessionFam = getCurrentSessionFamily(d);
  const sessionEffId = d.availableModels?.currentSessionEffort || '';
  const sessionEffObj = sessionFam?.efforts?.find((e) => e.id === sessionEffId) || null;

  if (sessionFam && sessionEffObj) {
    return `跟随当前对话模型（${sessionFam.label} · ${sessionEffObj.label}）`;
  }
  if (sessionFam) {
    return `跟随当前对话模型（${sessionFam.label}）`;
  }
  if (sessionModel) {
    return `跟随当前对话模型（${sessionModel}）`;
  }
  return '跟随当前对话模型（推荐）';
}

function getSupportedEffortsForSelection(d, modelValue) {
  const families = d.availableModels?.families || [];
  const harness = d.activeHarness || 'antigravity';

  if (!modelValue || modelValue === 'inherit') {
    const curFam = getCurrentSessionFamily(d);
    if (curFam && Array.isArray(curFam.efforts) && curFam.efforts.length > 0) {
      return {
        efforts: curFam.efforts,
        family: curFam,
        isAliasWithoutEfforts: false,
      };
    }
    return {
      efforts: getStandardFallbackEfforts(harness),
      family: null,
      isAliasWithoutEfforts: false,
    };
  }

  const matched = findMatchingFamily(modelValue, families);
  if (matched.family) {
    const hasEfforts = Array.isArray(matched.family.efforts) && matched.family.efforts.length > 0;
    return {
      efforts: hasEfforts ? matched.family.efforts : [],
      family: matched.family,
      isAliasWithoutEfforts: !hasEfforts,
    };
  }

  return {
    efforts: getStandardFallbackEfforts(harness),
    family: null,
    isAliasWithoutEfforts: false,
  };
}

function getFocusLabels(focusSource, isAutoFollow) {
  if (!isAutoFollow) {
    return {
      barLabel: '指定窗口',
      autoPrefix: '⚡ 自动跟随当前窗口',
      latestTag: '最新',
    };
  }
  switch (focusSource) {
    case 'env':
      return {
        barLabel: '当前会话',
        autoPrefix: '⚡ 自动跟随当前会话',
        latestTag: '当前',
      };
    case 'cwd-match':
      return {
        barLabel: '同目录窗口',
        autoPrefix: '⚡ 自动匹配当前目录',
        latestTag: '同目录',
      };
    case 'user-view':
    case 'host-meta':
      return {
        barLabel: '当前窗口',
        autoPrefix: '⚡ 自动跟随当前窗口',
        latestTag: '当前',
      };
    default:
      return {
        barLabel: '最新窗口',
        autoPrefix: '⚡ 自动跟随最新窗口',
        latestTag: '最新',
      };
  }
}

function renderSessionSwitcher(d) {
  const sessions = Array.isArray(d.recentSessions) ? d.recentSessions : [];
  if (sessions.length === 0) {
    return '';
  }

  const latest = sessions.find((s) => s.isLatest) || sessions[0];
  const isAutoFollow = !state.pinnedConversationId;
  const viewingNonLatest = Boolean(state.pinnedConversationId && !d.isLatestSession);
  const focus = getFocusLabels(d.focusSource, isAutoFollow);

  const autoLabel = latest
    ? `${focus.autoPrefix} · ${truncateText(latest.title, 20)} (${latest.formattedTokens || formatK(latest.currentTokens)})`
    : focus.autoPrefix;

  const optionsHtml = sessions
    .map((s) => {
      const tags = [];
      if (s.isLatest) {
        tags.push(focus.latestTag);
      } else if (s.cwdMatched) {
        tags.push('同目录');
      }
      if (s.conversationId === d.conversationId && !s.isLatest) tags.push('已选');
      const tagPrefix = tags.length ? `[${tags.join('/')}] ` : '';
      const tok = s.formattedTokens || formatK(s.currentTokens);
      const idShort = s.conversationId ? s.conversationId.slice(0, 6) : '';
      const label = `${tagPrefix}${truncateText(s.title, 22)} · ${tok}${idShort ? ` · #${idShort}` : ''}`;
      const selected = !isAutoFollow && state.pinnedConversationId === s.conversationId ? 'selected' : '';
      return `<option value="${escapeHtml(s.conversationId)}" ${selected}>${escapeHtml(label)}</option>`;
    })
    .join('');

  return `
    <div class="session-bar">
      <span class="session-bar-label">${focus.barLabel}</span>
      <select
        id="session-selector"
        class="session-select"
        aria-label="切换监控的对话窗口"
        ${state.busy ? 'disabled' : ''}
      >
        <option value="__latest__" ${isAutoFollow ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>
        <optgroup label="最近查看 / 活跃窗口（切换窗口自动同步）">
          ${optionsHtml}
        </optgroup>
      </select>
      ${
        viewingNonLatest
          ? `<button id="btn-follow-latest" type="button" class="btn-mini" title="切回自动跟随当前查看的窗口" ${state.busy ? 'disabled' : ''}>回当前</button>`
          : ''
      }
    </div>
  `;
}

function renderModelOptions(d) {
  const cfgModel = d.config?.defaultModel || 'inherit';
  const families = d.availableModels?.families || [];
  const harnessLabel = d.harnessMeta?.shortLabel || d.activeHarness || '当前环境';

  const mainFamilies = families.filter((f) => f.source !== 'alias');
  const aliasFamilies = families.filter((f) => f.source === 'alias');

  const matched = findMatchingFamily(cfgModel, families);
  const selectedId = cfgModel === 'inherit' ? 'inherit' : matched.family ? matched.family.id : cfgModel;
  const isCustomSaved = cfgModel !== 'inherit' && !matched.family;

  let html = '';

  // Group 1: Inherit current conversation model
  html += `<optgroup label="智能默认">`;
  html += `<option value="inherit" ${!state.editingCustomModel && selectedId === 'inherit' ? 'selected' : ''}>${escapeHtml(getInheritModelLabel(d))}</option>`;
  html += `</optgroup>`;

  // Group 2: Current active harness's real available model families (strictly active-harness-only)
  if (mainFamilies.length > 0) {
    html += `<optgroup label="${escapeHtml(harnessLabel)} 可用模型">`;
    for (const fam of mainFamilies) {
      const ctxTag = fam.contextWindow ? ` · ${formatK(fam.contextWindow)}` : '';
      const label = `${fam.label}${ctxTag}`;
      const selected = !state.editingCustomModel && selectedId === fam.id ? 'selected' : '';
      html += `<option value="${escapeHtml(fam.id)}" ${selected}>${escapeHtml(label)}</option>`;
    }
    html += `</optgroup>`;
  }

  // Group 3: Only shown if active harness explicitly returns aliases (e.g. Claude Code aliases or emergency fallback)
  if (aliasFamilies.length > 0 && mainFamilies.length === 0) {
    html += `<optgroup label="备选模型别名">`;
    for (const fam of aliasFamilies) {
      const selected = !state.editingCustomModel && selectedId === fam.id ? 'selected' : '';
      html += `<option value="${escapeHtml(fam.id)}" ${selected}>${escapeHtml(fam.label)}</option>`;
    }
    html += `</optgroup>`;
  } else if (aliasFamilies.length > 0 && d.activeHarness === 'claude-code') {
    html += `<optgroup label="Claude 官方别名">`;
    for (const fam of aliasFamilies) {
      const selected = !state.editingCustomModel && selectedId === fam.id ? 'selected' : '';
      html += `<option value="${escapeHtml(fam.id)}" ${selected}>${escapeHtml(fam.label)}</option>`;
    }
    html += `</optgroup>`;
  }

  // Group 4: Custom model ID
  html += `<optgroup label="其他">`;
  if (isCustomSaved && !state.editingCustomModel) {
    html += `<option value="${escapeHtml(cfgModel)}" selected>自定义：${escapeHtml(cfgModel)}</option>`;
  }
  html += `<option value="__custom__" ${state.editingCustomModel ? 'selected' : ''}>✎ 手动输入自定义模型 ID…</option>`;
  html += `</optgroup>`;

  return html;
}

function renderReasoningEffort(d) {
  const cfgModel = d.config?.defaultModel || 'inherit';
  const cfgEffort =
    String(d.config?.defaultReasoningEffort || 'inherit')
      .trim()
      .toLowerCase() || 'inherit';
  const { efforts, family, isAliasWithoutEfforts } = getSupportedEffortsForSelection(d, cfgModel);

  const curSessionEffort = d.availableModels?.currentSessionEffort || '';
  const inheritPillLabel =
    cfgModel === 'inherit' && curSessionEffort
      ? `跟随当前 (${formatEffortLabel(curSessionEffort)})`
      : cfgModel !== 'inherit' && family?.defaultEffort
        ? `跟随默认 (${formatEffortLabel(family.defaultEffort)})`
        : '跟随当前';

  const activeEffort =
    cfgEffort === 'inherit' || efforts.some((e) => e.id === cfgEffort) ? cfgEffort : 'inherit';

  const resolvedPreview = d.resolvedModelTarget?.displayLabel || '';

  let hintText = '';
  if (isAliasWithoutEfforts) {
    hintText = '该别名由当前环境自动匹配推理强度，无需单独指定';
  } else if (cfgModel === 'inherit') {
    hintText = family
      ? `当前模型 ${family.label} 支持的推理档位（可保持模型不变，仅调整推理强度）`
      : '保持当前对话模型系列，可单独指定新窗口的推理强度';
  } else if (family) {
    hintText = `已按 ${family.label} 动态匹配可用推理档位`;
  } else {
    hintText = '自定义模型 ID：可按需指定推理强度';
  }

  return `
    <div class="effort-section">
      <div class="setting-row" style="margin-bottom:6px;">
        <div>
          <div class="setting-label">推理强度（Reasoning Effort）</div>
          <div class="setting-hint">${escapeHtml(hintText)}</div>
        </div>
        ${resolvedPreview ? `<span class="resolved-preview" title="新窗口实际将使用的模型与推理强度">生效：${escapeHtml(resolvedPreview)}</span>` : ''}
      </div>
      <div class="effort-pills" role="group" aria-label="推理强度选择">
        <button
          type="button"
          class="effort-pill ${activeEffort === 'inherit' ? 'active' : ''}"
          data-effort="inherit"
          ${state.busy ? 'disabled' : ''}
        >${escapeHtml(inheritPillLabel)}</button>
        ${efforts
          .map(
            (e) => `
          <button
            type="button"
            class="effort-pill ${activeEffort === e.id ? 'active' : ''}"
            data-effort="${escapeHtml(e.id)}"
            ${e.description ? `title="${escapeHtml(e.description)}"` : ''}
            ${state.busy ? 'disabled' : ''}
          >${escapeHtml(e.label || formatEffortLabel(e.id))}</button>`,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderSettings(d) {
  const cfg = d.config;
  const thresholdPresets = [
    { value: 128000, label: '128k' },
    { value: 256000, label: '256k' },
    { value: 512000, label: '512k' },
    { value: 768000, label: '768k' },
    { value: 1000000, label: '1M' },
  ];
  const windowPresets = [
    { value: 200000, label: '200k' },
    { value: 512000, label: '512k' },
    { value: 1000000, label: '1M' },
    { value: 2000000, label: '2M' },
  ];
  const harnessLabel = d.harnessMeta?.shortLabel || d.activeHarness || 'Antigravity';
  const sourceSummary = d.availableModels?.sourceSummary || '';

  return `
    <div class="panel">
      <div class="setting-row harness-bar">
        <div class="setting-label">当前适配环境</div>
        <span class="harness-pill active">${escapeHtml(harnessLabel)}</span>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">自动上下文监测</div>
          <div class="setting-hint">达到阈值时在对话中自动弹出本交接卡片</div>
        </div>
        <label class="toggle-label">
          <input id="cfg-enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} />
          <span>${cfg.enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">静默压缩雷达提醒</div>
          <div class="setting-hint">后台上下文异常骤降时自动弹窗预警，并推荐提前抢跑阈值</div>
        </div>
        <label class="toggle-label">
          <input id="cfg-silent-compaction" type="checkbox" ${cfg.alertOnSilentCompaction !== false ? 'checked' : ''} />
          <span>${cfg.alertOnSilentCompaction !== false ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div>
        <div class="setting-row" style="margin-bottom:6px;">
          <div>
            <div class="setting-label">预警阈值（Tokens）</div>
            <div class="setting-hint">支持快捷分档或输入任意自定义值</div>
          </div>
          <input id="cfg-threshold" type="number" min="5000" max="4000000" step="16000" value="${cfg.thresholdTokens}" style="width:120px;" aria-label="预警阈值" />
        </div>
        <div class="preset-row">
          ${thresholdPresets
            .map(
              (p) =>
                `<button type="button" class="preset-btn ${cfg.thresholdTokens === p.value ? 'active' : ''}" data-preset="${p.value}">${p.label}</button>`,
            )
            .join('')}
        </div>
      </div>

      <div>
        <div class="setting-row" style="margin-bottom:6px;">
          <div>
            <div class="setting-label">参考上下文上限（Context Window）</div>
            <div class="setting-hint">用于计算窗口占比，默认适配 1M 模型</div>
          </div>
          <input id="cfg-window" type="number" min="10000" max="4000000" step="64000" value="${cfg.contextWindowTokens}" style="width:120px;" aria-label="参考上下文上限" />
        </div>
        <div class="preset-row">
          ${windowPresets
            .map(
              (p) =>
                `<button type="button" class="preset-btn ${cfg.contextWindowTokens === p.value ? 'active' : ''}" data-window-preset="${p.value}">${p.label}</button>`,
            )
            .join('')}
        </div>
      </div>

      <div class="setting-row">
        <div>
          <div class="setting-label">「稍后提醒」步进</div>
          <div class="setting-hint">点击稍后提醒后顺延的 Token 数</div>
        </div>
        <input id="cfg-snooze" type="number" min="5000" max="1000000" step="16000" value="${cfg.snoozeStepTokens}" style="width:120px;" aria-label="稍后提醒步进" />
      </div>

      <div>
        <div class="setting-row" style="margin-bottom:6px;">
          <div>
            <div class="setting-label">新窗口默认模型</div>
            <div class="setting-hint">仅展示当前环境（${escapeHtml(harnessLabel)}）实时可用模型</div>
          </div>
        </div>
        <div class="model-picker-row">
          <select id="cfg-model" aria-label="新窗口默认模型">
            ${renderModelOptions(d)}
          </select>
          <button id="btn-scan-models" type="button" class="btn-secondary" style="padding:5px 9px;font-size:11.5px;" ${state.busy ? 'disabled' : ''}>↻ 扫描</button>
        </div>
        ${sourceSummary ? `<div class="source-hint">${escapeHtml(sourceSummary)}</div>` : ''}
        ${
          state.editingCustomModel
            ? `<div class="custom-model-row">
                <input id="cfg-custom-model" type="text" placeholder="输入自定义模型 ID，如 gemini-4-neon" value="${cfg.defaultModel === 'inherit' ? '' : escapeHtml(cfg.defaultModel)}" />
                <button id="btn-apply-custom-model" type="button" class="btn-secondary" style="padding:5px 10px;">应用</button>
              </div>`
            : ''
        }
      </div>

      ${renderReasoningEffort(d)}

      <div class="setting-row">
        <div>
          <div class="setting-label">交接后自动归档旧窗口</div>
          <div class="setting-hint">保持侧边栏清爽，仍保留完整历史</div>
        </div>
        <input id="cfg-archive" type="checkbox" ${cfg.autoArchiveOld ? 'checked' : ''} aria-label="交接后自动归档旧窗口" />
      </div>
    </div>
  `;
}

function renderHistory(d) {
  const items = d.recentHandoffs || [];
  if (!items.length) {
    return `<div class="panel"><div class="empty-state">还没有交接记录。点击上方「是，生成交接并开启新窗口」即可自动沉淀并无缝续跑。</div></div>`;
  }
  return `
    <div class="panel">
      <div class="history-list">
        ${items
          .map(
            (item) => `
          <div class="history-item">
            <div class="history-top">
              <span class="history-title">${escapeHtml(item.title)}</span>
              <span class="badge ${item.status === 'spawned' ? 'healthy' : 'warning'}">
                ${item.status === 'spawned' ? '已开新窗' : '已保存'}
              </span>
            </div>
            <div class="history-meta">
              ${formatTime(item.createdAt)} · 交接时 ${formatK(item.tokensAtHandoff)} tokens
              ${item.newConversationId ? ` · 新对话: ${escapeHtml(item.newConversationId.slice(0, 8))}…` : ''}
            </div>
            <div class="history-meta">${escapeHtml(item.handoffPath || '')}</div>
          </div>
        `,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderSilentCompactionBanner(d) {
  const sc = d.silentCompaction;
  if (!sc || sc.dismissed) return '';

  const fromLabel = sc.fromFormatted || formatK(sc.fromTokens);
  const toLabel = sc.toFormatted || formatK(sc.toTokens);
  const dropPct = Number(sc.dropPercent || 0);
  const suggestedTokens = Number(sc.suggestedThreshold || 0);
  const suggestedLabel = sc.suggestedFormatted || formatK(suggestedTokens);
  const currentConfigThreshold = Number(d.config?.thresholdTokens || 256000);
  const showAdaptiveBtn = suggestedTokens > 0 && currentConfigThreshold > suggestedTokens;

  return `
    <div class="compaction-alert" role="alert">
      <div class="compaction-alert-title">
        ⚠️ 检测到后台疑似发生静默压缩：${escapeHtml(fromLabel)} → ${escapeHtml(toLabel)}（-${escapeHtml(dropPct)}%）
      </div>
      <div class="compaction-alert-desc">
        如担心丢失关键约束，建议先输 <code>/rewind</code> 回退到压缩前，再点下方「一键交接开新窗」保住完整记忆。
      </div>
      <div class="compaction-alert-actions">
        ${
          showAdaptiveBtn
            ? `<button id="btn-compaction-adapt" type="button" class="btn-compaction-adapt" data-suggested-threshold="${suggestedTokens}" ${state.busy ? 'disabled' : ''}>
                ⚡ 阈值下调至 ${escapeHtml(suggestedLabel)}（抢跑本次压缩线）
              </button>`
            : ''
        }
        <button id="btn-compaction-dismiss" type="button" class="btn-compaction-dismiss" ${state.busy ? 'disabled' : ''}>
          知道了
        </button>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  const d = state.dashboard;
  if (!d) {
    root.innerHTML = `<div class="loading-card">正在读取上下文健康状态…</div>`;
    return;
  }

  const m = d.metrics || {};
  const healthLabel =
    d.health === 'critical'
      ? '已达阈值 · 建议交接'
      : d.health === 'warning'
        ? '接近阈值'
        : '上下文健康';

  const currentTokens = Number(m.currentTokens || 0);
  const effectiveThreshold = Number(m.effectiveThreshold || d.config?.thresholdTokens || 256000);

  const promptText =
    d.health === 'critical'
      ? `当前上下文已达 <strong>${currentTokens.toLocaleString()} tokens</strong>（超过阈值 ${effectiveThreshold.toLocaleString()}），模型推理质量可能开始下降。是否立即生成结构化交接文档，并自动开启新窗口无缝继续原任务？`
      : currentTokens === 0
        ? `当前是一个全新对话窗口（<strong>0 tokens</strong>，预警阈值 ${effectiveThreshold.toLocaleString()}）。随着对话推进，这里会实时追踪精确上下文占用并在达标时提醒交接。`
        : `当前上下文为 <strong>${currentTokens.toLocaleString()} tokens</strong>（预警阈值 ${effectiveThreshold.toLocaleString()}）。你也可以随时手动触发交接，带着精炼上下文在新窗口继续。`;

  const snoozeLabel = formatK(d.config?.snoozeStepTokens || 128000);
  const muted = Boolean(d.conversationState?.muted);
  const progressWidth = currentTokens === 0 ? 0 : Math.max(4, Math.min(100, Number(m.thresholdPercent || 0)));

  root.innerHTML = `
    <div class="card health-${escapeHtml(d.health)}">
      <div class="header">
        <div class="brand">
          <span class="brand-dot" aria-hidden="true"></span>
          <div class="title-wrap">
            <div class="title">Context Handoff · 上下文接力</div>
            <div class="subtitle">${escapeHtml(d.harnessMeta?.shortLabel || d.activeHarness || 'Antigravity')} · ${escapeHtml(m.model || '当前对话')}${d.conversationId ? ` · ${escapeHtml(d.conversationId.slice(0, 8))}` : ''}</div>
          </div>
        </div>
        <span class="badge ${escapeHtml(d.health)}">${healthLabel}</span>
      </div>

      ${renderSessionSwitcher(d)}

      <div class="body">
        <div>
          <div class="meter-row">
            <div>
              <span class="meter-big">${escapeHtml(m.formattedTokens ?? formatK(currentTokens))}</span>
              <span class="meter-unit">tokens (${m.tokenSource === 'exact' ? '精确值' : '估算'})</span>
            </div>
            <div class="meter-target">阈值 ${escapeHtml(m.formattedThreshold ?? formatK(effectiveThreshold))} · 占进度 ${Number(m.thresholdPercent || 0)}%</div>
          </div>
          <div class="bar-track" style="margin-top:6px;" role="progressbar" aria-valuenow="${Number(m.thresholdPercent || 0)}" aria-valuemin="0" aria-valuemax="100">
            <div class="bar-fill ${escapeHtml(d.health)}" style="width:${progressWidth}%"></div>
          </div>
        </div>

        <div class="chips">
          ${m.totalSteps ? `<span class="chip">对话轮次：${m.userTurns} 轮 / ${m.totalSteps} 步</span>` : '<span class="chip">实时监控中</span>'}
          <span class="chip">缓存命中：${Math.round((m.cacheHitRatio || 0) * 100)}%</span>
          <span class="chip">参考窗口：${Number(m.windowPercent || 0)}%</span>
          ${muted ? '<span class="chip">🔕 当前会话已静音</span>' : ''}
        </div>

        ${renderSilentCompactionBanner(d)}

        <div class="prompt-banner">${promptText}</div>

        ${state.toast ? `<div class="status-toast" role="status">${escapeHtml(state.toast)}</div>` : ''}

        <div class="actions">
          ${
            state.canMessage
              ? `<button id="btn-handoff" type="button" class="btn-primary" ${state.busy || state.handoffSent ? 'disabled' : ''}>
                  ${state.handoffSent ? '✓ 已触发交接，请查看下方进度…' : '🚀 是，生成交接文档并开启新窗口'}
                </button>`
              : `<button type="button" class="btn-primary" disabled>请在对话内触发一键交接</button>`
          }
          <button id="btn-snooze" type="button" class="btn-secondary" ${state.busy ? 'disabled' : ''}>
            稍后提醒 (+${escapeHtml(snoozeLabel)})
          </button>
          <button id="btn-mute" type="button" class="btn-ghost" ${state.busy ? 'disabled' : ''}>
            ${muted ? '🔔 恢复提醒' : '🔕 本次不再提醒'}
          </button>
        </div>
      </div>

      <div class="tabs">
        <div class="tab-group">
          <button id="tab-settings" type="button" class="tab-btn ${state.activeTab === 'settings' ? 'active' : ''}">⚙️ 阈值设置</button>
          <button id="tab-history" type="button" class="tab-btn ${state.activeTab === 'history' ? 'active' : ''}">🗂️ 交接记录 (${(d.recentHandoffs || []).length})</button>
        </div>
        <button id="btn-refresh" type="button" class="btn-ghost" ${state.busy ? 'disabled' : ''}>↻ 刷新</button>
      </div>

      ${state.activeTab === 'settings' ? renderSettings(d) : ''}
      ${state.activeTab === 'history' ? renderHistory(d) : ''}
    </div>
  `;

  bindEvents(d);
}

function bindEvents(d) {
  document.getElementById('session-selector')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    state.handoffSent = false;
    if (val === '__latest__') {
      state.pinnedConversationId = '';
      await callServer('app_get_dashboard', {});
      showToast(`已切换为自动跟随最新窗口：${truncateText(state.dashboard?.sessionTitle, 18)}`);
    } else {
      state.pinnedConversationId = val;
      await callServer('app_get_dashboard', { conversationId: val });
      showToast(`已切换到窗口：${truncateText(state.dashboard?.sessionTitle, 18)}`);
    }
  });

  document.getElementById('btn-follow-latest')?.addEventListener('click', async () => {
    state.pinnedConversationId = '';
    state.handoffSent = false;
    await callServer('app_get_dashboard', {});
    showToast(`已切回最新窗口：${truncateText(state.dashboard?.sessionTitle, 18)}`);
  });

  document.getElementById('btn-handoff')?.addEventListener('click', triggerHandoff);

  document.getElementById('btn-compaction-adapt')?.addEventListener('click', async (e) => {
    const suggested = Number(
      e.currentTarget?.getAttribute('data-suggested-threshold') ||
        d.silentCompaction?.suggestedThreshold ||
        0,
    );
    if (!Number.isFinite(suggested) || suggested < 5000) return;
    const convArgs = d.conversationId ? { conversationId: d.conversationId } : {};
    await callServer('app_update_config', {
      ...convArgs,
      thresholdTokens: suggested,
    });
    await callServer('app_dismiss_compaction_alert', convArgs);
    showToast(`预警阈值已下调至 ${formatK(suggested)} tokens（抢跑本次压缩线），下次将提前提醒交接！`);
  });

  document.getElementById('btn-compaction-dismiss')?.addEventListener('click', async () => {
    const convArgs = d.conversationId ? { conversationId: d.conversationId } : {};
    await callServer('app_dismiss_compaction_alert', convArgs);
    showToast('已关闭本次静默压缩提醒。');
  });

  document.getElementById('btn-snooze')?.addEventListener('click', async () => {
    await callServer('app_snooze', { conversationId: d.conversationId });
    showToast(`已延后提醒，下次将在上下文达到 ${state.dashboard?.metrics?.formattedThreshold || ''} 时提醒。`);
  });

  document.getElementById('btn-mute')?.addEventListener('click', async () => {
    const nextMuted = !d.conversationState?.muted;
    await callServer('app_mute', { conversationId: d.conversationId, muted: nextMuted });
    showToast(nextMuted ? '已静音当前对话的上下文预警。' : '已恢复当前对话的上下文预警。');
  });

  document.getElementById('btn-refresh')?.addEventListener('click', async () => {
    const queryConvId = getEffectiveQueryConversationId();
    await callServer('app_get_dashboard', queryConvId ? { conversationId: queryConvId } : {});
    showToast(
      queryConvId
        ? '已刷新所选窗口的上下文数据。'
        : `已同步最新窗口：${truncateText(state.dashboard?.sessionTitle, 18)} (${state.dashboard?.metrics?.formattedTokens || '0'})`,
    );
  });

  document.getElementById('tab-settings')?.addEventListener('click', () => {
    state.activeTab = state.activeTab === 'settings' ? 'none' : 'settings';
    render();
  });

  document.getElementById('tab-history')?.addEventListener('click', () => {
    state.activeTab = state.activeTab === 'history' ? 'none' : 'history';
    render();
  });

  // Settings handlers
  const saveCfg = async (patch, msg = '设置已保存') => {
    const queryConvId = getEffectiveQueryConversationId();
    await callServer(
      'app_update_config',
      queryConvId ? { conversationId: queryConvId, ...patch } : patch,
    );
    showToast(msg);
  };

  document.getElementById('cfg-enabled')?.addEventListener('change', (e) => {
    saveCfg(
      { enabled: e.target.checked },
      e.target.checked ? '已开启自动上下文监测' : '已暂停自动上下文监测',
    );
  });

  document.getElementById('cfg-silent-compaction')?.addEventListener('change', (e) => {
    saveCfg(
      { alertOnSilentCompaction: e.target.checked },
      e.target.checked ? '已开启静默压缩雷达提醒' : '已关闭静默压缩雷达提醒',
    );
  });

  document.getElementById('cfg-threshold')?.addEventListener('change', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 5000) {
      saveCfg({ thresholdTokens: val }, `阈值已更新为 ${formatK(val)} tokens`);
    }
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.getAttribute('data-preset'));
      saveCfg({ thresholdTokens: val }, `阈值已设为 ${formatK(val)} tokens`);
    });
  });

  document.getElementById('cfg-window')?.addEventListener('change', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 10000) {
      saveCfg({ contextWindowTokens: val }, `参考上下文上限已更新为 ${formatK(val)}`);
    }
  });

  document.querySelectorAll('[data-window-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.getAttribute('data-window-preset'));
      saveCfg({ contextWindowTokens: val }, `参考上下文上限已设为 ${formatK(val)}`);
    });
  });

  document.getElementById('cfg-snooze')?.addEventListener('change', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val >= 5000) {
      saveCfg({ snoozeStepTokens: val }, `延后步进已更新为 +${formatK(val)}`);
    }
  });

  document.getElementById('cfg-model')?.addEventListener('change', (e) => {
    const val = e.target.value;
    if (val === '__custom__') {
      state.editingCustomModel = true;
      render();
      document.getElementById('cfg-custom-model')?.focus();
      return;
    }
    state.editingCustomModel = false;

    const prevEffort =
      String(d.config?.defaultReasoningEffort || 'inherit')
        .trim()
        .toLowerCase() || 'inherit';
    const { efforts: nextEfforts, family: nextFam } = getSupportedEffortsForSelection(d, val);
    const effortStillSupported =
      prevEffort === 'inherit' || nextEfforts.some((item) => item.id === prevEffort);

    const patch = { defaultModel: val };
    if (!effortStillSupported) {
      patch.defaultReasoningEffort = 'inherit';
    }

    const displayName = val === 'inherit' ? '跟随当前对话模型' : nextFam?.label || val;
    const msg = !effortStillSupported
      ? `新窗口默认模型已设为 ${displayName}，推理强度已自动重置为跟随默认`
      : `新窗口默认模型已设为 ${displayName}`;
    saveCfg(patch, msg);
  });

  const applyCustomModel = () => {
    const input = document.getElementById('cfg-custom-model');
    const val = input?.value?.trim();
    if (!val) return;
    state.editingCustomModel = false;

    const prevEffort =
      String(d.config?.defaultReasoningEffort || 'inherit')
        .trim()
        .toLowerCase() || 'inherit';
    const { efforts: nextEfforts } = getSupportedEffortsForSelection(d, val);
    const effortStillSupported =
      prevEffort === 'inherit' || nextEfforts.some((item) => item.id === prevEffort);

    const patch = { defaultModel: val };
    if (!effortStillSupported) {
      patch.defaultReasoningEffort = 'inherit';
    }
    saveCfg(patch, `已设置自定义模型：${val}`);
  };

  document.getElementById('btn-apply-custom-model')?.addEventListener('click', applyCustomModel);
  document.getElementById('cfg-custom-model')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyCustomModel();
  });

  document.querySelectorAll('[data-effort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const effortId = btn.getAttribute('data-effort');
      if (!effortId) return;
      const msg =
        effortId === 'inherit'
          ? '推理强度已设为跟随当前/默认'
          : `推理强度已设为 ${formatEffortLabel(effortId)}`;
      saveCfg({ defaultReasoningEffort: effortId }, msg);
    });
  });

  document.getElementById('btn-scan-models')?.addEventListener('click', async () => {
    const queryConvId = getEffectiveQueryConversationId();
    await callServer('app_get_dashboard', {
      ...(queryConvId ? { conversationId: queryConvId } : {}),
      forceRefresh: true,
    });
    const families = state.dashboard?.availableModels?.families || [];
    const mainCount = families.filter((f) => f.source !== 'alias').length;
    const label =
      state.dashboard?.harnessMeta?.shortLabel || state.dashboard?.activeHarness || '当前环境';
    showToast(`已重新扫描 ${label} 可用模型，共发现 ${mainCount || families.length} 个模型系列。`);
  });

  document.getElementById('cfg-archive')?.addEventListener('change', (e) => {
    saveCfg(
      { autoArchiveOld: e.target.checked },
      e.target.checked ? '已开启交接后自动归档旧窗口' : '已关闭自动归档旧窗口',
    );
  });
}

// Register handlers BEFORE connecting so no initial tool result is missed
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  const incoming = result?.structuredContent;
  if (!incoming) return;

  const isAlertTrigger =
    incoming.triggerReason === 'threshold_reached' ||
    incoming.triggerReason === 'silent_compaction_detected';
  const incomingTs = Number(incoming.generatedAt || 0);
  const currentTs = Number(state.dashboard?.generatedAt || 0);

  // Guard against Antigravity replaying a stale cached callToolResultJson from aux-pane-v2-session
  // after we already fetched newer live data via app_get_dashboard.
  if (!isAlertTrigger && state.hasFreshServerFetch && incomingTs <= currentTs) {
    silentRefresh(true);
    return;
  }

  state.dashboard = incoming;
  if (isAlertTrigger && incoming.conversationId) {
    state.pinnedConversationId = incoming.conversationId;
  }
  if (incoming.triggerReason === 'dashboard') {
    state.activeTab = 'settings';
  }
  render();

  // If the delivered result is a cached snapshot (older than 2s or missing generatedAt),
  // immediately pull live metrics for the currently focused window.
  const isStaleReplay = !incomingTs || Date.now() - incomingTs > 2000;
  if (!isAlertTrigger && state.connected && isStaleReplay) {
    silentRefresh(true);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

// Auto-refresh metrics when user switches windows and glances back at an open side pane
window.addEventListener('focus', () => {
  silentRefresh(true);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    silentRefresh(true);
  }
});

function startLivePolling() {
  if (livePollTimer) return;
  livePollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      silentRefresh(false);
    }
  }, 2500);
}

async function init() {
  await app.connect();
  state.connected = true;
  applyTheme(app.getHostContext());
  const caps = app.getHostCapabilities();
  state.canMessage = Boolean(caps?.message);

  if (!state.dashboard) {
    await callServer('app_get_dashboard', {});
  } else {
    render();
    // Always sync live state on mount unless frozen on a specific alert card,
    // because Antigravity replays cached callToolResultJson when restoring aux-pane tabs.
    const isAlertCard =
      state.dashboard.triggerReason === 'threshold_reached' ||
      state.dashboard.triggerReason === 'silent_compaction_detected';
    if (!isAlertCard) {
      silentRefresh(true);
    }
  }

  startLivePolling();
}

init().catch((err) => {
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = `<div class="loading-card">初始化失败：${escapeHtml(err?.message || String(err))}</div>`;
  }
});
