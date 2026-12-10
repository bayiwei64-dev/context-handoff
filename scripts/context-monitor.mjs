import { detectActiveHarness } from '../lib/harnesses.mjs';
import {
  analyzeTranscript,
  cleanWindowsExtendedPath,
  detectSilentCompaction,
  formatTokens,
  getTranscriptProgressMetric,
  inspectTranscriptHead,
  readConfig,
  readState,
  resolveDataDir,
  updateConversationState,
  upsertSession,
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

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function buildSilentCompactionAlertMessage({ harness, conversationId, compaction }) {
  const fromLabel = `${formatTokens(compaction.fromTokens)}（${compaction.fromTokens.toLocaleString()} tokens）`;
  const toLabel = `${formatTokens(compaction.toTokens)}（${compaction.toTokens.toLocaleString()} tokens）`;
  const suggestedLabel = `${formatTokens(compaction.suggestedThreshold)}（${compaction.suggestedThreshold.toLocaleString()} tokens）`;
  const dropSummary =
    compaction.dropTokens > 0
      ? `上下文从 ${fromLabel} 骤降至 ${toLabel}，降幅 ${compaction.dropPercent}%`
      : `检测到压缩边界标记，当前上下文为 ${toLabel}`;

  if (harness === 'antigravity') {
    return `[Context Handoff Monitor] ⚠️ 检测到后台可能刚刚发生了静默压缩（${dropSummary}）。请在本轮合适时机立即调用 context-handoff 插件提供的 MCP 工具 \`show_handoff_prompt\`（参数传入 \`conversationId: "${conversationId}"\`，\`triggerReason: "silent_compaction_detected"\`），向用户展示静默压缩预警、\`/rewind\` 救回建议与一键下调预警阈值（建议 ${suggestedLabel}）按钮。不要在用户确认前擅自开启新窗口。`;
  }

  return [
    `[Context Handoff Monitor] ⚠️ 检测到后台可能刚刚发生了静默压缩（${dropSummary}，triggerReason: "silent_compaction_detected"）。`,
    `请在本轮回复中明确提醒用户：上下文可能已被后台静默压缩；如果担心丢失早期约定或关键细节，建议先输入 \`/rewind\` 回退到压缩前，再执行交接流程（调用 \`save_handoff_doc\` 保存结构化交接文档并运行 \`spawn-window.mjs --harness ${harness}\` 开启新窗口）。`,
    `同时建议将上下文预警阈值下调至 ${suggestedLabel}，以便下次在后台压缩前提前抢跑交接。不要在用户确认前擅自开启新窗口。`,
  ].join('\n');
}

function buildAlertMessage({ harness, conversationId, currentTokens, effectiveThreshold, pct }) {
  const base = [
    `[Context Handoff Monitor] 当前对话上下文已达到 ${currentTokens.toLocaleString()} tokens（${formatTokens(currentTokens)}，约占参考窗口 ${pct}%），已超过设定阈值 ${effectiveThreshold.toLocaleString()} tokens。`,
    `继续在超长上下文中运行可能导致模型能力下降、遗忘早期约定或引入错误。`,
  ];

  if (harness === 'antigravity') {
    base.push(
      `请在完成当前紧要步骤后（或在本轮回复结束前），立即调用 context-handoff 插件提供的 MCP 工具 \`show_handoff_prompt\`（参数传入 \`conversationId: "${conversationId}"\`，\`triggerReason: "threshold_reached"\`），向用户展示上下文预警与「是否生成交接文档并开启新窗口」交互确认按钮。`,
      `注意：不要在用户点击确认前擅自开启新窗口；如果用户已经在指示交接，则直接执行交接流程。`,
    );
  } else {
    base.push(
      `请在完成当前紧要步骤后，向用户明确提醒上下文已超过阈值（${formatTokens(currentTokens)} / ${formatTokens(effectiveThreshold)}），并询问用户：是否需要生成结构化交接文档并自动开启一个新的 ${harness} 窗口继续任务？（用户同意后，调用 \`save_handoff_doc\` 保存交接文档并运行 \`spawn-window.mjs --harness ${harness}\` 开启新会话。）`,
      `注意：不要在用户确认前擅自开启新窗口。`,
    );
  }

  return base.join('\n');
}

function formatHookOutput(harness, hookEventName, systemPrompt) {
  if (harness === 'claude-code') {
    const event = hookEventName || 'UserPromptSubmit';
    if (event === 'Stop') {
      return {
        decision: 'block',
        reason: systemPrompt,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: systemPrompt,
      },
    };
  }

  if (harness === 'codex') {
    return {
      additionalContext: systemPrompt,
      systemMessage: systemPrompt,
    };
  }

  // Antigravity native PreInvocation / SessionStart contract
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemPrompt,
        },
      },
    ],
  };
}

async function main() {
  try {
    const cli = parseArgs(process.argv.slice(2));
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const payload = JSON.parse(raw);
    const harness = detectActiveHarness({
      explicitHarness: cli.harness,
      hookPayload: payload,
    });
    const dataDir = resolveDataDir(cli['data-dir']);

    // Normalize camelCase (Antigravity) and snake_case (Claude Code / Codex) fields
    const conversationId =
      payload.conversationId ||
      payload.session_id ||
      payload.thread_id ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      process.env.CLAUDE_SESSION_ID ||
      process.env.CODEX_THREAD_ID ||
      'unknown';

    const transcriptPath = cleanWindowsExtendedPath(payload.transcriptPath || payload.transcript_path || '');
    const cwd = cleanWindowsExtendedPath(payload.cwd || payload.workspacePaths?.[0] || process.env.CLAUDE_PROJECT_DIR || '');
    const workspacePaths = Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths.map((p) => cleanWindowsExtendedPath(p)).filter(Boolean)
      : cwd
        ? [cwd]
        : [];
    const hookEventName =
      payload.hookEventName || payload.hook_event_name || (typeof cli.event === 'string' ? cli.event : '') || '';

    const head = inspectTranscriptHead(transcriptPath, harness);

    // SessionStart: immediately register the fresh window (0 tokens) without triggering any alert
    if (hookEventName === 'SessionStart') {
      const startMetrics = transcriptPath
        ? analyzeTranscript(transcriptPath, { fast: true })
        : {
            currentTokens: 0,
            tokenSource: 'exact',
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

      upsertSession(
        dataDir,
        {
          conversationId,
          harness,
          transcriptPath,
          workspacePaths,
          cwd: cwd || head.cwd || '',
          title: head.title || (startMetrics.currentTokens === 0 ? '新对话窗口' : ''),
          isSubagent: head.isSubagent,
          model: startMetrics.model || payload.modelName || payload.model || '',
          invocationNum: payload.invocationNum || 0,
          initialNumSteps: payload.initialNumSteps || 0,
          lastEvent: 'SessionStart',
          ...startMetrics,
          ...(startMetrics.currentTokens === 0 ? { tokenSource: 'exact' } : {}),
        },
        { touchLatest: !head.isSubagent },
      );

      process.stdout.write('{}');
      return;
    }

    // Hot path: use fast tail-read analysis (< 2ms even on 50MB transcripts)
    const metrics = analyzeTranscript(transcriptPath, { fast: true });
    const config = readConfig(dataDir);

    upsertSession(
      dataDir,
      {
        conversationId,
        harness,
        transcriptPath,
        workspacePaths,
        cwd: cwd || head.cwd || '',
        title: head.title || '',
        isSubagent: head.isSubagent,
        model: metrics.model || payload.modelName || payload.model || '',
        invocationNum: payload.invocationNum || 0,
        initialNumSteps: payload.initialNumSteps || 0,
        lastEvent: hookEventName || 'PreInvocation',
        ...metrics,
      },
      { touchLatest: !head.isSubagent },
    );

    if (!config.enabled) {
      process.stdout.write('{}');
      return;
    }

    const state = readState(dataDir);
    const convState = {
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

    const payloadUserInput =
      payload.lastUserInput ??
      payload.last_user_input ??
      payload.prompt ??
      payload.userPrompt ??
      payload.user_prompt ??
      payload.userInput ??
      payload.user_input;
    const lastUserInput = String(
      payloadUserInput !== undefined && payloadUserInput !== null
        ? payloadUserInput
        : metrics.lastUserInput || '',
    ).trim();

    const currentProgress = getTranscriptProgressMetric(metrics);
    const trackingPatch = {};
    if (metrics.currentTokens > 0 && metrics.tokenSource === 'exact') {
      trackingPatch.lastSeenTokens = metrics.currentTokens;
      trackingPatch.lastSeenProgress = currentProgress;
      trackingPatch.lastSeenSteps = Number(metrics.totalSteps || 0);
      trackingPatch.lastSeenBytes = Number(metrics.transcriptBytes || 0);
      trackingPatch.lastCompactionMarkerCount = Number(metrics.compactionMarkerCount || 0);
    } else if (
      Number(metrics.compactionMarkerCount || 0) > Number(convState.lastCompactionMarkerCount || 0)
    ) {
      trackingPatch.lastCompactionMarkerCount = Number(metrics.compactionMarkerCount || 0);
      if (currentProgress > 0) trackingPatch.lastSeenProgress = currentProgress;
    }

    // Run Silent Compaction Radar BEFORE the normal threshold check
    const compactionEvent = detectSilentCompaction({
      prevState: convState,
      metrics,
      lastUserInput,
      explicitCompactionCount: metrics.compactionMarkerCount,
    });

    if (compactionEvent && config.alertOnSilentCompaction !== false && !convState.muted) {
      const persistedCompaction = {
        ...compactionEvent,
        dismissed: false,
      };
      updateConversationState(dataDir, conversationId, {
        ...trackingPatch,
        lastCompactionMarkerCount: Math.max(
          Number(trackingPatch.lastCompactionMarkerCount || 0),
          Number(metrics.compactionMarkerCount || 0),
        ),
        lastCompactionAlertAtProgress: compactionEvent.progressMetric || currentProgress,
        lastSilentCompaction: persistedCompaction,
        lastPromptedAtTokens: 0,
      });

      const systemPrompt = buildSilentCompactionAlertMessage({
        harness,
        conversationId,
        compaction: persistedCompaction,
      });

      process.stdout.write(JSON.stringify(formatHookOutput(harness, hookEventName, systemPrompt)));
      return;
    }

    if (convState.muted) {
      if (Object.keys(trackingPatch).length > 0) {
        updateConversationState(dataDir, conversationId, trackingPatch);
      }
      process.stdout.write('{}');
      return;
    }

    const effectiveThreshold = Math.max(
      config.thresholdTokens,
      Number(convState.snoozedUntilTokens || 0),
    );

    let lastPrompted = Number(convState.lastPromptedAtTokens || 0);
    const pendingStatePatch = { ...trackingPatch };

    // Post-compaction reset: if context shrank dramatically (< 70% of lastPromptedAtTokens),
    // clear lastPromptedAtTokens so future alerts aren't permanently suppressed after compaction.
    if (lastPrompted > 0 && metrics.currentTokens > 0 && metrics.currentTokens < lastPrompted * 0.7) {
      pendingStatePatch.lastPromptedAtTokens = 0;
      lastPrompted = 0;
    }

    const crossedThreshold = metrics.currentTokens >= effectiveThreshold;
    const passedRepromptGap =
      lastPrompted === 0 ||
      metrics.currentTokens - lastPrompted >= config.minRepromptGapTokens;

    if (!crossedThreshold || !passedRepromptGap) {
      if (Object.keys(pendingStatePatch).length > 0) {
        updateConversationState(dataDir, conversationId, pendingStatePatch);
      }
      process.stdout.write('{}');
      return;
    }

    pendingStatePatch.lastPromptedAtTokens = metrics.currentTokens;
    updateConversationState(dataDir, conversationId, pendingStatePatch);

    const contextWindow = Number(metrics.contextWindow || config.contextWindowTokens || 1000000);
    const pct = Math.min(
      100,
      Math.round((metrics.currentTokens / Math.max(1, contextWindow)) * 100),
    );

    const systemPrompt = buildAlertMessage({
      harness,
      conversationId,
      currentTokens: metrics.currentTokens,
      effectiveThreshold,
      pct,
    });

    process.stdout.write(JSON.stringify(formatHookOutput(harness, hookEventName, systemPrompt)));
  } catch {
    // Fail open: never block any harness loop on monitor errors
    process.stdout.write('{}');
  }
}

main();
