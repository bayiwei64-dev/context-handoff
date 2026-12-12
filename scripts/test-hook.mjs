import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { detectInstalledHarnesses } from '../lib/harnesses.mjs';
import { discoverAvailableModels, resolveModelAndEffort } from '../lib/models.mjs';
import {
  DEFAULT_CONFIG,
  analyzeTranscript,
  computePreemptiveThreshold,
  detectSilentCompaction,
  discoverLiveSessions,
  inspectTranscriptHead,
  readConfig,
  readSessions,
  readState,
  updateConfig,
  upsertSession,
} from '../lib/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function assert(cond, msg) {
  if (!cond) {
    console.error('[FAIL]', msg);
    process.exit(1);
  }
}

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-test-'));

try {
  // =========================================================================
  // 1. Exact Token Math & Hook Contracts: Antigravity, Claude Code, Codex
  // =========================================================================
  {
    // 1a. Antigravity: exact usage + 0-token aborted row guard + anti-spam + post-compaction reset
    const agyTranscript = path.join(tmpDir, 'agy-transcript.jsonl');
    const agyData = path.join(tmpDir, 'agy-data');
    fs.writeFileSync(
      agyTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n实现分布式锁与上下文监控\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 28500,
          cache_read_tokens: 239200,
          output_tokens: 1200,
        }),
        // Trailing 0-token aborted/errored response MUST be ignored!
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
        }),
      ].join('\n'),
      'utf8',
    );

    const exactAgy = analyzeTranscript(agyTranscript);
    assert(exactAgy.tokenSource === 'exact', `Expected exact tokenSource, got ${exactAgy.tokenSource}`);
    assert(exactAgy.inputTokens === 28500, `Bad agy inputTokens: ${exactAgy.inputTokens}`);
    assert(exactAgy.cacheReadTokens === 239200, `Bad agy cacheReadTokens: ${exactAgy.cacheReadTokens}`);
    assert(exactAgy.outputTokens === 1200, `Bad agy outputTokens: ${exactAgy.outputTokens}`);
    assert(exactAgy.currentTokens === 268900, `Expected 268900, got ${exactAgy.currentTokens}`);
    assert(exactAgy.model === 'gemini-4-neon-high', `Expected gemini-4-neon-high, got ${exactAgy.model}`);

    const payload = {
      conversationId: 'agy-conv-1',
      workspacePaths: [rootDir],
      transcriptPath: agyTranscript,
      modelName: 'gemini-4-neon-high',
      invocationNum: 12,
      hookEventName: 'PreInvocation',
    };

    const run1 = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: agyData, PLUGIN_ROOT: rootDir },
    });
    assert(run1.status === 0, `Antigravity hook failed: ${run1.stderr}`);
    const out1 = JSON.parse(run1.stdout);
    assert(out1.injectSteps?.length === 1, 'Antigravity hook should return injectSteps');
    assert(
      out1.injectSteps[0].systemMessage?.systemMessage?.includes('268,900'),
      `Expected 268,900 in Antigravity alert: ${run1.stdout}`,
    );
    console.log('[PASS] Antigravity exact token math (268,900), 0-token guard & PreInvocation alert verified.');

    // Immediate re-invocation suppressed (anti-spam)
    const run2 = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: agyData, PLUGIN_ROOT: rootDir },
    });
    assert(!JSON.parse(run2.stdout).injectSteps?.length, 'Antigravity hook should suppress duplicate alert');

    // Post-compaction reset: tokens drop below 70% of lastPromptedAtTokens (268,900 * 0.7 = 188,230)
    // -> resets lastPromptedAtTokens = 0, so rising back to 260,000 triggers a fresh alert!
    fs.appendFileSync(
      agyTranscript,
      `\n${JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 15000,
        cache_read_tokens: 110000,
        output_tokens: 800,
      })}`,
      'utf8',
    );
    const runCompact = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: agyData, PLUGIN_ROOT: rootDir },
    });
    const outCompact = JSON.parse(runCompact.stdout);
    assert(
      runCompact.status === 0 &&
        outCompact.injectSteps?.length === 1 &&
        outCompact.injectSteps[0].systemMessage?.systemMessage?.includes('silent_compaction_detected'),
      `Unprompted 268.9k -> 125.8k drop at step 3 should trigger Silent Compaction Radar and reset lastPromptedAtTokens: ${runCompact.stdout}`,
    );

    fs.appendFileSync(
      agyTranscript,
      `\n${JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 30000,
        cache_read_tokens: 230000,
        output_tokens: 1000,
      })}`,
      'utf8',
    );
    const runPostCompactAlert = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: agyData, PLUGIN_ROOT: rootDir },
    });
    assert(
      JSON.parse(runPostCompactAlert.stdout).injectSteps?.length === 1,
      'After compaction reset, crossing threshold again at 261k should alert (not stay suppressed by old 268.9k mark)',
    );
    console.log('[PASS] Antigravity anti-spam suppression & post-compaction alert reset verified.');
  }

  // 1b. Claude Code exact math + empty synthetic row guard + hookSpecificOutput
  {
    const ccTranscript = path.join(tmpDir, 'cc-transcript.jsonl');
    const ccData = path.join(tmpDir, 'cc-data');
    fs.writeFileSync(
      ccTranscript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Refactor auth middleware' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            model: 'claude-opus-next',
            usage: {
              input_tokens: 22000,
              cache_creation_input_tokens: 8000,
              cache_read_input_tokens: 240000,
              output_tokens: 3500,
            },
          },
        }),
        // Trailing synthetic 0-token row must be ignored
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            model: 'claude-opus-next',
            usage: {
              input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 0,
            },
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const exactCc = analyzeTranscript(ccTranscript);
    assert(exactCc.tokenSource === 'exact', `Expected exact Claude tokenSource, got ${exactCc.tokenSource}`);
    assert(exactCc.inputTokens === 30000, `Expected inputTokens=30000 (22k+8k), got ${exactCc.inputTokens}`);
    assert(exactCc.cacheReadTokens === 240000, `Expected cacheReadTokens=240000, got ${exactCc.cacheReadTokens}`);
    assert(exactCc.outputTokens === 3500, `Expected outputTokens=3500, got ${exactCc.outputTokens}`);
    assert(exactCc.currentTokens === 273500, `Expected 273500, got ${exactCc.currentTokens}`);

    const payload = {
      session_id: 'cc-sess-1',
      transcript_path: ccTranscript,
      cwd: rootDir,
      hook_event_name: 'UserPromptSubmit',
    };

    const run = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: ccData, PLUGIN_ROOT: rootDir },
    });
    assert(run.status === 0, `Claude Code hook failed: ${run.stderr}`);
    const out = JSON.parse(run.stdout);
    assert(
      out.hookSpecificOutput?.hookEventName === 'UserPromptSubmit' &&
        out.hookSpecificOutput?.additionalContext?.includes('273,500'),
      `Unexpected Claude Code hook output: ${run.stdout}`,
    );
    console.log('[PASS] Claude Code exact usage (273,500), 0-token guard & native hookSpecificOutput verified.');
  }

  // 1c. Codex exact math: ONLY last_token_usage (ignores cumulative total_token_usage), captures model_context_window
  {
    const codexTranscript = path.join(tmpDir, 'codex-rollout.jsonl');
    const codexData = path.join(tmpDir, 'codex-data');
    fs.writeFileSync(
      codexTranscript,
      [
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-luna' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 272000,
              total_token_usage: {
                input_tokens: 990000,
                cached_input_tokens: 800000,
                output_tokens: 18000,
              },
              last_token_usage: {
                input_tokens: 258000,
                cached_input_tokens: 210000,
                output_tokens: 2400,
                reasoning_output_tokens: 1100,
              },
            },
          },
        }),
        // Trailing token_count with ONLY total_token_usage (null last_token_usage) MUST NOT inflate tokens!
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 272000,
              total_token_usage: {
                input_tokens: 1500000,
                cached_input_tokens: 1200000,
                output_tokens: 25000,
              },
              last_token_usage: null,
            },
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const exactCodex = analyzeTranscript(codexTranscript);
    assert(exactCodex.tokenSource === 'exact', `Expected exact Codex tokenSource, got ${exactCodex.tokenSource}`);
    assert(exactCodex.inputTokens === 48000, `Expected nonCached inputTokens=48000 (258k-210k), got ${exactCodex.inputTokens}`);
    assert(exactCodex.cacheReadTokens === 210000, `Expected cacheReadTokens=210000, got ${exactCodex.cacheReadTokens}`);
    assert(exactCodex.outputTokens === 2400, `Expected outputTokens=2400 (no reasoning double-add), got ${exactCodex.outputTokens}`);
    assert(exactCodex.currentTokens === 260400, `Expected 260400 (NOT cumulative total_token_usage!), got ${exactCodex.currentTokens}`);
    assert(exactCodex.contextWindow === 272000, `Expected contextWindow=272000, got ${exactCodex.contextWindow}`);
    assert(exactCodex.model === 'gpt-6-luna', `Expected model gpt-6-luna, got ${exactCodex.model}`);

    // Pure total_token_usage-only rollout must NOT treat cumulative total as exact current context
    const codexTotalOnly = path.join(tmpDir, 'codex-total-only.jsonl');
    fs.writeFileSync(
      codexTotalOnly,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 999999, cached_input_tokens: 500000, output_tokens: 10000 },
          },
        },
      }),
      'utf8',
    );
    const totalOnlyRes = analyzeTranscript(codexTotalOnly);
    assert(
      totalOnlyRes.tokenSource !== 'exact' && totalOnlyRes.currentTokens < 5000,
      `Codex must never fall back to cumulative total_token_usage: ${JSON.stringify(totalOnlyRes)}`,
    );

    const payload = {
      session_id: 'codex-thread-1',
      transcript_path: codexTranscript,
      cwd: rootDir,
      hook_event_name: 'PreInvocation',
    };

    const run = spawnSync(
      process.execPath,
      [path.join(rootDir, 'scripts', 'context-monitor.mjs'), '--harness', 'codex'],
      {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: codexData, PLUGIN_ROOT: rootDir },
      },
    );
    assert(run.status === 0, `Codex hook failed: ${run.stderr}`);
    const out = JSON.parse(run.stdout);
    assert(out.additionalContext?.includes('260,400'), `Unexpected Codex output: ${run.stdout}`);
    console.log('[PASS] Codex exact usage (260,400), model_context_window (272k) & cumulative total_token_usage exclusion verified.');
  }

  // =========================================================================
  // 2. Window Switching, SessionStart (0 tokens) & Live Transcript Discovery
  // =========================================================================
  {
    const wsData = path.join(tmpDir, 'ws-data');
    const fakeBrain = path.join(tmpDir, 'fake-brain');
    fs.mkdirSync(fakeBrain, { recursive: true });

    const makeBrainConv = (convId, lines, mtimeMs) => {
      const logsDir = path.join(fakeBrain, convId, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const tp = path.join(logsDir, 'transcript.jsonl');
      fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8');
      const sec = mtimeMs / 1000;
      fs.utimesSync(tp, sec, sec);
      return tp;
    };

    const now = Date.now();
    // Window A (older, 180,500 tokens)
    const tpA = makeBrainConv(
      'conv-window-a',
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n窗口A：重构支付网关\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20000, cache_read_tokens: 160000, output_tokens: 500 },
      ],
      now - 60_000,
    );
    // Window B (newer, 42,300 tokens)
    const tpB = makeBrainConv(
      'conv-window-b',
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n窗口B：修复侧边栏刷新\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high', input_tokens: 12000, cache_read_tokens: 30000, output_tokens: 300 },
      ],
      now - 10_000,
    );
    // Subagent transcript (even NEWER mtime, MUST be excluded by default!)
    const tpSub = makeBrainConv(
      'conv-subagent-worker',
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[swarm] internal worker assignment' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 90000, cache_read_tokens: 400000, output_tokens: 5000 },
      ],
      now - 2_000,
    );

    assert(inspectTranscriptHead(tpSub, 'antigravity').isSubagent === true, 'Subagent transcript should be flagged isSubagent=true');
    assert(inspectTranscriptHead(tpA, 'antigravity').title.includes('窗口A'), 'Should extract clean title from <USER_REQUEST>');

    // 2a. Live discovery orders newest active interactive window first (B before A) and excludes subagent
    withEnv({ CONTEXT_HANDOFF_BRAIN_DIR: fakeBrain }, () => {
      const live = discoverLiveSessions({ harness: 'antigravity', dataDir: wsData, limit: 10, includeSubagents: false });
      assert(live.length === 2, `Expected 2 interactive sessions (subagent excluded), got ${live.length}`);
      assert(live[0].conversationId === 'conv-window-b' && live[0].isLatest === true, `Expected Window B first, got ${live[0]?.conversationId}`);
      assert(live[0].currentTokens === 42300, `Expected Window B tokens=42300, got ${live[0].currentTokens}`);
      assert(live[1].conversationId === 'conv-window-a' && live[1].isLatest === false, `Expected Window A second, got ${live[1]?.conversationId}`);
      assert(live[1].currentTokens === 180500, `Expected Window A tokens=180500, got ${live[1].currentTokens}`);

      const withSub = discoverLiveSessions({ harness: 'antigravity', dataDir: wsData, limit: 10, includeSubagents: true });
      assert(withSub.length === 3 && withSub[0].conversationId === 'conv-subagent-worker', 'includeSubagents=true should include subagent');
    });

    // 2b. SessionStart hook registers a brand-new 0-token window C as the newest session
    const sessionStartPayload = {
      conversationId: 'conv-window-c-fresh',
      workspacePaths: [rootDir],
      modelName: 'gemini-4-neon-high',
      hookEventName: 'SessionStart',
    };
    const ssRun = spawnSync(
      process.execPath,
      [path.join(rootDir, 'scripts', 'context-monitor.mjs'), '--event', 'SessionStart'],
      {
        input: JSON.stringify(sessionStartPayload),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: wsData, PLUGIN_ROOT: rootDir },
      },
    );
    assert(ssRun.status === 0 && ssRun.stdout.trim() === '{}', `SessionStart failed: ${ssRun.stdout} ${ssRun.stderr}`);

    const sessionsAfterStart = readSessions(wsData);
    assert(
      sessionsAfterStart.latestConversationId === 'conv-window-c-fresh',
      `SessionStart should set latestConversationId to conv-window-c-fresh, got ${sessionsAfterStart.latestConversationId}`,
    );
    assert(
      sessionsAfterStart.sessions['conv-window-c-fresh']?.currentTokens === 0 &&
        sessionsAfterStart.sessions['conv-window-c-fresh']?.tokenSource === 'exact',
      `SessionStart should record 0 exact tokens: ${JSON.stringify(sessionsAfterStart.sessions['conv-window-c-fresh'])}`,
    );

    // 2c. Inspecting older Window A with { touchLatest: false } (even WITHOUT lastActivityMs/updatedAt!)
    // MUST NOT hijack latestConversationId or synthesize updatedAt=now!
    upsertSession(
      wsData,
      {
        conversationId: 'conv-window-a',
        harness: 'antigravity',
        transcriptPath: tpA,
        currentTokens: 180500,
      },
      { touchLatest: false },
    );
    const sessionsAfterInspect = readSessions(wsData);
    assert(
      sessionsAfterInspect.latestConversationId === 'conv-window-c-fresh',
      `touchLatest:false must NOT overwrite latestConversationId! Got ${sessionsAfterInspect.latestConversationId}`,
    );
    assert(
      sessionsAfterInspect.sessions['conv-window-a']?.updatedAt === '' &&
        sessionsAfterInspect.sessions['conv-window-a']?.lastActivityMs === 0,
      `touchLatest:false must NOT synthesize updatedAt=now: ${JSON.stringify(sessionsAfterInspect.sessions['conv-window-a'])}`,
    );

    withEnv({ CONTEXT_HANDOFF_BRAIN_DIR: fakeBrain }, () => {
      const liveAfterFresh = discoverLiveSessions({ harness: 'antigravity', dataDir: wsData, limit: 10 });
      assert(
        liveAfterFresh[0].conversationId === 'conv-window-c-fresh' &&
          liveAfterFresh[0].currentTokens === 0 &&
          liveAfterFresh[0].isLatest === true,
        `Fresh SessionStart window C should appear first with 0 tokens: ${JSON.stringify(liveAfterFresh[0])}`,
      );
      assert(liveAfterFresh[1].conversationId === 'conv-window-b' && liveAfterFresh[1].currentTokens === 42300, 'Window B should be #2');
      assert(liveAfterFresh[2].conversationId === 'conv-window-a' && liveAfterFresh[2].currentTokens === 180500, 'Window A should be #3');
    });

    // 2d. Updating Window A's transcript mtime makes Window A jump ahead as active window
    fs.appendFileSync(
      tpA,
      `\n${JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 25000,
        cache_read_tokens: 200000,
        output_tokens: 900,
      })}`,
      'utf8',
    );
    const futureSec = (Date.now() + 5000) / 1000;
    fs.utimesSync(tpA, futureSec, futureSec);
    withEnv({ CONTEXT_HANDOFF_BRAIN_DIR: fakeBrain }, () => {
      const switched = discoverLiveSessions({ harness: 'antigravity', dataDir: wsData, limit: 10 });
      assert(
        switched[0].conversationId === 'conv-window-a' && switched[0].currentTokens === 225900,
        `Switching activity back to Window A should surface 225,900 tokens first: ${JSON.stringify(switched[0])}`,
      );
      assert(
        switched.find((s) => s.conversationId === 'conv-window-b')?.currentTokens === 42300,
        'Window B should retain its exact 42,300 tokens',
      );
    });
    console.log('[PASS] Window switching, SessionStart 0-token registration, touchLatest:false protection & subagent filtering verified.');

    // 2e. Antigravity passive window switching via annotations/*.pbtxt (last_user_view_time)
    //     - Idle Window B clicked while Window A is running in the background -> Window B MUST win!
    //     - Subagent & side-question pbtxt MUST NOT hijack the active window!
    //     - Brand-new empty window (no transcript yet) MUST show 0 exact tokens, NEVER fall back to old window!
    //     - MCP stdio server show_handoff_prompt({}) & app_get_dashboard({}) reflect each switch live!
    {
      const annData = path.join(tmpDir, 'ann-data');
      const annBrain = path.join(tmpDir, 'ann-agy', 'brain');
      const annDir = path.join(tmpDir, 'ann-agy', 'annotations');
      fs.mkdirSync(annBrain, { recursive: true });
      fs.mkdirSync(annDir, { recursive: true });

      const makeAnnConv = (convId, lines, mtimeMs) => {
        const logsDir = path.join(annBrain, convId, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const tp = path.join(logsDir, 'transcript.jsonl');
        fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8');
        const sec = mtimeMs / 1000;
        fs.utimesSync(tp, sec, sec);
        return tp;
      };

      const writePbtxt = (convId, { title, viewSec, viewNanos = 0, sideQuestionIds = [] }) => {
        const parts = [];
        if (title !== undefined) parts.push(`title:"${title}"`);
        if (viewSec) parts.push(`last_user_view_time:{seconds:${viewSec}  nanos:${viewNanos}}`);
        for (const sq of sideQuestionIds) {
          parts.push(`side_question_cascade_ids:"${sq}"`);
        }
        fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), parts.join('  '), 'utf8');
      };

      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);

      // Window A: actively running in background (transcript mtime = now), 220,500 tokens, last viewed 60s ago
      makeAnnConv(
        'win-bg-running',
        [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n后台运行窗口\n</USER_REQUEST>' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20000, cache_read_tokens: 200000, output_tokens: 500 },
        ],
        nowMs,
      );
      writePbtxt('win-bg-running', {
        title: 'AI-Powered Niche Project Ideas',
        viewSec: nowSec - 60,
        sideQuestionIds: ['win-side-question'],
      });

      // Window B: idle (transcript mtime = 2 hours ago), 381,800 tokens, BUT user just clicked it 5s ago!
      makeAnnConv(
        'win-clicked-idle',
        [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n旧对话提示词\n</USER_REQUEST>' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 1800, cache_read_tokens: 380000, output_tokens: 0 },
        ],
        nowMs - 7200_000,
      );
      writePbtxt('win-clicked-idle', {
        title: 'Manim Studio \\345\\274\\200\\346\\272\\220\\351\\241\\271\\347\\233\\256',
        viewSec: nowSec - 5,
      });

      // Side-question child of Window A (very recent transcript, MUST NOT hijack top-level switcher)
      makeAnnConv(
        'win-side-question',
        [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n侧边提问进度\n</USER_REQUEST>' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 50000, output_tokens: 100 },
        ],
        nowMs + 2000,
      );

      // Subagent with an even newer annotation view time (MUST be excluded!)
      makeAnnConv(
        'win-subagent-ann',
        [
          { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[swarm] internal subagent' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 9000, cache_read_tokens: 90000, output_tokens: 200 },
        ],
        nowMs + 3000,
      );
      writePbtxt('win-subagent-ann', { title: '', viewSec: nowSec + 10 });

      withEnv(
        { CONTEXT_HANDOFF_BRAIN_DIR: annBrain, CONTEXT_HANDOFF_ANNOTATIONS_DIR: annDir },
        () => {
          const live = discoverLiveSessions({ harness: 'antigravity', dataDir: annData, limit: 10 });
          assert(live.length === 2, `Expected 2 top-level windows (subagent & side-question excluded), got ${live.length}`);
          assert(
            live[0].conversationId === 'win-clicked-idle' && live[0].currentTokens === 381800,
            `Clicked idle window B MUST win over background-running window A: ${JSON.stringify(live[0])}`,
          );
          assert(
            live[0].title === 'Manim Studio 开源项目',
            `Expected decoded UTF-8 pbtxt title "Manim Studio 开源项目", got "${live[0].title}"`,
          );
          assert(
            live[1].conversationId === 'win-bg-running' && live[1].currentTokens === 220500,
            `Background-running window A should be #2 with 220,500 tokens: ${JSON.stringify(live[1])}`,
          );
        },
      );

      // Brand-new empty window (annotated, NO transcript yet) -> MUST surface first with 0 exact tokens!
      writePbtxt('win-empty-new', { title: 'New Empty Chat', viewSec: nowSec + 20 });
      withEnv(
        { CONTEXT_HANDOFF_BRAIN_DIR: annBrain, CONTEXT_HANDOFF_ANNOTATIONS_DIR: annDir },
        () => {
          const liveEmpty = discoverLiveSessions({ harness: 'antigravity', dataDir: annData, limit: 10 });
          assert(
            liveEmpty[0].conversationId === 'win-empty-new' &&
              liveEmpty[0].currentTokens === 0 &&
              liveEmpty[0].tokenSource === 'exact',
            `Brand-new empty annotated window MUST show 0 exact tokens (never fallback!): ${JSON.stringify(liveEmpty[0])}`,
          );
        },
      );

      // Live MCP stdio verification across window switches (show_handoff_prompt({}) & app_get_dashboard({}))
      const mcpChild = spawn(
        process.execPath,
        [
          path.join(rootDir, 'server', 'mcp-server.mjs'),
          '--harness',
          'antigravity',
          '--data-dir',
          annData,
          '--plugin-root',
          rootDir,
        ],
        {
          env: {
            ...process.env,
            CONTEXT_HANDOFF_BRAIN_DIR: annBrain,
            CONTEXT_HANDOFF_ANNOTATIONS_DIR: annDir,
            CONTEXT_HANDOFF_DISABLE_AGY_CLI: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );

      const pendingRpc = new Map();
      let rpcBuf = '';
      mcpChild.stdout.setEncoding('utf8');
      mcpChild.stdout.on('data', (chunk) => {
        rpcBuf += chunk;
        let nl;
        while ((nl = rpcBuf.indexOf('\n')) !== -1) {
          const line = rpcBuf.slice(0, nl).trim();
          rpcBuf = rpcBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pendingRpc.has(msg.id)) {
              const resolver = pendingRpc.get(msg.id);
              pendingRpc.delete(msg.id);
              resolver(msg);
            }
          } catch {
            // ignore non-json line
          }
        }
      });

      const rpcCall = (id, method, params) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`MCP RPC timeout for ${method}`)), 8000);
          pendingRpc.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        await rpcCall(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-hook', version: '1.0.0' },
        });
        mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        // 1) Empty new window currently focused -> show_handoff_prompt({}) MUST return 0 exact tokens!
        const r1 = await rpcCall(2, 'tools/call', { name: 'show_handoff_prompt', arguments: {} });
        const d1 = r1.result?.structuredContent;
        assert(
          d1?.conversationId === 'win-empty-new' &&
            d1?.metrics?.currentTokens === 0 &&
            d1?.metrics?.tokenSource === 'exact' &&
            d1?.focusSource === 'user-view' &&
            typeof d1?.generatedAt === 'number',
          `MCP show_handoff_prompt({}) on empty window failed: ${JSON.stringify(d1)}`,
        );

        // 2) User clicks Window B -> app_get_dashboard({}) MUST immediately switch to 381,800 tokens!
        writePbtxt('win-clicked-idle', {
          title: 'Manim Studio \\345\\274\\200\\346\\272\\220\\351\\241\\271\\347\\233\\256',
          viewSec: nowSec + 30,
        });
        const r2 = await rpcCall(3, 'tools/call', { name: 'app_get_dashboard', arguments: {} });
        const d2 = r2.result?.structuredContent;
        assert(
          d2?.conversationId === 'win-clicked-idle' &&
            d2?.metrics?.currentTokens === 381800 &&
            d2?.focusSource === 'user-view',
          `MCP app_get_dashboard({}) after clicking Window B failed: ${JSON.stringify(d2)}`,
        );

        // 3) User clicks Window A -> app_get_dashboard({}) MUST immediately switch to 220,500 tokens!
        writePbtxt('win-bg-running', {
          title: 'AI-Powered Niche Project Ideas',
          viewSec: nowSec + 40,
          sideQuestionIds: ['win-side-question'],
        });
        const r3 = await rpcCall(4, 'tools/call', { name: 'app_get_dashboard', arguments: {} });
        const d3 = r3.result?.structuredContent;
        assert(
          d3?.conversationId === 'win-bg-running' &&
            d3?.metrics?.currentTokens === 220500 &&
            d3?.focusSource === 'user-view',
          `MCP app_get_dashboard({}) after clicking Window A failed: ${JSON.stringify(d3)}`,
        );

        // 4) Requesting an unknown brand-new conversationId MUST return 0 exact tokens (never fall back to Window A!)
        const r4 = await rpcCall(5, 'tools/call', {
          name: 'app_get_dashboard',
          arguments: { conversationId: 'conv-brand-new-no-file-yet' },
        });
        const d4 = r4.result?.structuredContent;
        assert(
          d4?.conversationId === 'conv-brand-new-no-file-yet' &&
            d4?.metrics?.currentTokens === 0 &&
            d4?.metrics?.tokenSource === 'exact',
          `Unknown empty conversationId must return 0 exact tokens, never fallback: ${JSON.stringify(d4)}`,
        );
      } finally {
        mcpChild.kill();
      }
      console.log('[PASS] Antigravity annotations last_user_view_time window focus, empty-window 0-token guard & live MCP stdio switching verified.');
    }
  }

  // =========================================================================
  // 3. Large Transcript Performance Benchmark (~5 MB)
  // =========================================================================
  {
    const bigPath = path.join(tmpDir, 'bench-5mb.jsonl');
    const bigData = path.join(tmpDir, 'bench-data');
    const fillerPayload = 'x'.repeat(1800);
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n性能压测：5MB 超长上下文解析\n</USER_REQUEST>',
      }),
    ];
    // ~2,950 lines * ~1.86 KB ≈ 5.25 MiB
    for (let i = 1; i <= 2950; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          source: 'TOOL',
          type: 'TOOL_RESULT',
          output: fillerPayload,
        }),
      );
    }
    lines.push(
      JSON.stringify({
        step_index: 2801,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 34200,
        cache_read_tokens: 281500,
        output_tokens: 1850,
      }),
    );
    // Trailing 0-token aborted row to verify accuracy under tail-read
    lines.push(
      JSON.stringify({
        step_index: 2802,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
      }),
    );
    fs.writeFileSync(bigPath, lines.join('\n'), 'utf8');
    const sizeMB = fs.statSync(bigPath).size / (1024 * 1024);
    assert(sizeMB >= 5.0, `Expected synthetic transcript >= 5MB, got ${sizeMB.toFixed(2)}MB`);

    // Warm V8 JIT once, then measure
    const t0 = performance.now();
    const benchMetrics = analyzeTranscript(bigPath, { fast: true });
    const parseMs = performance.now() - t0;

    assert(benchMetrics.tokenSource === 'exact', `Expected exact on 5MB transcript, got ${benchMetrics.tokenSource}`);
    assert(benchMetrics.currentTokens === 317550, `Expected 317550 tokens on 5MB transcript, got ${benchMetrics.currentTokens}`);
    assert(parseMs < 30, `analyzeTranscript() on ${sizeMB.toFixed(2)}MB took ${parseMs.toFixed(2)}ms (must be < 30ms)`);

    // Measure full child-process hook invocation on the ~5MB transcript
    const hookPayload = {
      conversationId: 'bench-conv-5mb',
      workspacePaths: [rootDir],
      transcriptPath: bigPath,
      modelName: 'gemini-4-neon-high',
      hookEventName: 'PreInvocation',
    };
    const h0 = performance.now();
    const hookRun = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'context-monitor.mjs')], {
      input: JSON.stringify(hookPayload),
      encoding: 'utf8',
      env: { ...process.env, PLUGIN_DATA: bigData, PLUGIN_ROOT: rootDir },
    });
    const hookMs = performance.now() - h0;
    assert(hookRun.status === 0, `5MB hook invocation failed: ${hookRun.stderr}`);
    const hookOut = JSON.parse(hookRun.stdout);
    assert(
      hookOut.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('317,550'),
      `5MB hook did not report 317,550 tokens: ${hookRun.stdout}`,
    );
    assert(hookMs < 1500, `Full context-monitor.mjs child-process took ${hookMs.toFixed(1)}ms (unexpectedly slow)`);

    console.log(
      `[PASS] 5MB benchmark (${sizeMB.toFixed(2)} MB): analyzeTranscript(fast) = ${parseMs.toFixed(2)} ms (< 30ms), full hook subprocess = ${hookMs.toFixed(1)} ms, exact = 317,550 tokens.`,
    );
  }

  // =========================================================================
  // 4. Config Persistence & Validation for defaultReasoningEffort
  // =========================================================================
  {
    const cfgDir = path.join(tmpDir, 'cfg-test');
    assert(DEFAULT_CONFIG.defaultReasoningEffort === 'inherit', 'DEFAULT_CONFIG.defaultReasoningEffort should be inherit');
    const initial = readConfig(cfgDir);
    assert(initial.defaultReasoningEffort === 'inherit', 'Initial config should default to inherit');

    const updated = updateConfig(cfgDir, { defaultModel: 'gemini-4-neon', defaultReasoningEffort: 'xhigh' });
    assert(updated.defaultModel === 'gemini-4-neon' && updated.defaultReasoningEffort === 'xhigh', 'updateConfig should save effort');

    const reloaded = readConfig(cfgDir);
    assert(reloaded.defaultReasoningEffort === 'xhigh', 'readConfig should persist defaultReasoningEffort');

    const afterInvalid = updateConfig(cfgDir, { defaultReasoningEffort: 'invalid effort!' });
    assert(afterInvalid.defaultReasoningEffort === 'xhigh', 'Invalid effort string should be ignored');
    console.log('[PASS] Config persistence & validation for defaultReasoningEffort verified.');
  }

  // =========================================================================
  // 5. Strict Active-Harness Model Isolation & Antigravity Alias Fallback
  // =========================================================================
  {
    const installed = detectInstalledHarnesses();
    const agyData = path.join(tmpDir, 'agy-models-data');

    const expectedAgyFamilies = [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        modelIds: ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'],
      },
      {
        id: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        efforts: ['low', 'medium', 'high'],
        modelIds: ['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'],
      },
      {
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        modelIds: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'],
      },
      {
        id: 'gemini-pro-orchestrator',
        label: 'Orchestrator',
        efforts: ['carbon', 'argon', 'neon'],
        modelIds: ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon'],
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        efforts: ['low', 'medium', 'high'],
        modelIds: ['claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high'],
      },
      {
        id: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        efforts: ['low', 'medium', 'high'],
        modelIds: ['claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high'],
      },
    ];

    const verifyAgyFamiliesClean = (result, label) => {
      assert(result.activeHarness === 'antigravity', `[${label}] Expected activeHarness=antigravity`);
      for (const fam of result.families) {
        assert(fam.harness === 'antigravity', `[${label}] Leaked non-antigravity family: ${JSON.stringify(fam)}`);
        assert(!/^(gpt-|o[134]-|codex)/i.test(fam.id), `[${label}] Leaked Codex model: ${fam.id}`);
        assert(
          !['pro', 'flash', 'flash_lite'].includes(fam.id),
          `[${label}] Tier alias "${fam.id}" MUST NOT appear when live Antigravity models succeed!`,
        );
      }
      assert(!result.flat.some((m) => /^(gpt-|o[134]-|codex)/i.test(m.id)), `[${label}] Flat list leaked Codex model`);
      assert(
        !result.flat.some((m) => ['pro', 'flash', 'flash_lite'].includes(m.id)),
        `[${label}] Flat list must not include pro/flash/flash_lite clutter when live models exist`,
      );
      const byId = new Map(result.families.map((f) => [f.id, f]));
      for (const exp of expectedAgyFamilies) {
        const fam = byId.get(exp.id);
        assert(fam, `[${label}] Missing family "${exp.id}" in: ${result.families.map((f) => f.id).join(', ')}`);
        assert(fam.label === exp.label, `[${label}] Label mismatch for ${exp.id}: expected ${exp.label}, got ${fam.label}`);
        assert(
          JSON.stringify(fam.efforts.map((e) => e.id)) === JSON.stringify(exp.efforts),
          `[${label}] Effort mismatch for ${exp.id}: ${JSON.stringify(fam.efforts)}`,
        );
        assert(
          JSON.stringify(fam.efforts.map((e) => e.modelId)) === JSON.stringify(exp.modelIds),
          `[${label}] ModelId mismatch for ${exp.id}: ${JSON.stringify(fam.efforts)}`,
        );
      }
    };

    // 5a. Live Antigravity discovery (uses real `agy models` on dev machine; falls back cleanly in CI)
    const agyLive = discoverAvailableModels({
      activeHarness: 'antigravity',
      currentSessionModel: 'gemini-4-neon-high',
      dataDir: agyData,
      forceRefresh: false,
    });
    const hasLiveAgy = agyLive.families.some((f) => f.source === 'live-cache');

    let agyForResolve = agyLive;
    if (hasLiveAgy) {
      verifyAgyFamiliesClean(agyLive, 'live-agy');
      console.log(
        '[PASS] Live Antigravity discovery verified all 6 families, ZERO Codex models, ZERO pro/flash/flash_lite clutter:',
        agyLive.families.map((f) => `${f.label} [${f.efforts.map((e) => e.label).join('/')}]`).join(', '),
      );
    } else {
      // In CI (no `agy` binary), verify exact 6-family catalog parsing & zero-clutter contract via cached agy-models fixture
      const synthCacheDir = path.join(tmpDir, 'agy-synth-cache');
      fs.mkdirSync(synthCacheDir, { recursive: true });
      const synthEntries = expectedAgyFamilies.flatMap((f) =>
        f.efforts.map((effId, idx) => ({
          modelId: f.modelIds[idx],
          displayName: `${f.label} (${effId === 'xhigh' ? 'XHigh' : effId.charAt(0).toUpperCase() + effId.slice(1)})`,
        })),
      );
      fs.writeFileSync(
        path.join(synthCacheDir, 'antigravity-models-cache.json'),
        JSON.stringify({ fetchedAt: new Date().toISOString(), source: 'agy-models', entries: synthEntries }),
        'utf8',
      );
      agyForResolve = discoverAvailableModels({
        activeHarness: 'antigravity',
        currentSessionModel: 'gemini-4-neon-high',
        dataDir: synthCacheDir,
        forceRefresh: false,
      });
      verifyAgyFamiliesClean(agyForResolve, 'ci-fixture-agy');
      console.log('[PASS] Antigravity catalog grouping verified (CI fixture mode): 6 families, zero Codex, zero pro/flash/flash_lite.');
    }

    // 5b. Emergency Fallback: when `agy` CLI is unavailable AND no transcripts exist -> pro/flash/flash_lite DO appear
    {
      const emptyBrain = path.join(tmpDir, 'empty-brain');
      const fallbackData = path.join(tmpDir, 'agy-fallback-data');
      fs.mkdirSync(emptyBrain, { recursive: true });
      fs.mkdirSync(fallbackData, { recursive: true });

      const agyFallback = withEnv(
        { CONTEXT_HANDOFF_DISABLE_AGY_CLI: '1', CONTEXT_HANDOFF_BRAIN_DIR: emptyBrain },
        () =>
          discoverAvailableModels({
            activeHarness: 'antigravity',
            currentSessionModel: '',
            dataDir: fallbackData,
            forceRefresh: true,
          }),
      );
      const fallbackIds = agyFallback.families.map((f) => f.id);
      assert(
        JSON.stringify(fallbackIds) === JSON.stringify(['pro', 'flash', 'flash_lite']),
        `When agy CLI is unavailable with no transcripts, expected [pro, flash, flash_lite] fallback, got ${JSON.stringify(fallbackIds)}`,
      );
      assert(
        agyFallback.families.every((f) => f.source === 'alias'),
        'Fallback tier aliases should have source="alias"',
      );
      console.log('[PASS] Antigravity emergency fallback verified: [pro, flash, flash_lite] appear ONLY when agy is unavailable.');
    }

    // 5c. Codex: strict active-harness isolation (zero Antigravity/Claude models)
    const codex = discoverAvailableModels({ activeHarness: 'codex' });
    assert(codex.activeHarness === 'codex', `Expected activeHarness=codex, got ${codex.activeHarness}`);
    for (const fam of codex.families) {
      assert(fam.harness === 'codex', `Codex list leaked non-codex family: ${JSON.stringify(fam)}`);
      assert(!/^(gemini-|claude-|pro$|flash$|flash_lite$)/i.test(fam.id), `Codex list leaked Antigravity/Claude model: ${fam.id}`);
    }
    assert(
      !codex.flat.some((m) => /^(gemini-|claude-|pro$|flash$|flash_lite$)/i.test(m.id)),
      'Codex flat list must contain zero Antigravity/Claude models',
    );
    const codexCacheFile = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');
    if (fs.existsSync(codexCacheFile)) {
      const rawCache = JSON.parse(fs.readFileSync(codexCacheFile, 'utf8'));
      const visibleModels = (rawCache.models || []).filter((m) => !m.visibility || m.visibility === 'list');
      assert(codex.families.length >= visibleModels.length && visibleModels.length > 0, 'Codex discovery should load all visibility=list models');
      for (const vm of visibleModels) {
        const found = codex.families.find((f) => f.id === vm.slug);
        assert(found, `Missing Codex visible model "${vm.slug}"`);
        if (Array.isArray(vm.supported_reasoning_levels) && vm.supported_reasoning_levels.length > 0) {
          const actualLevels = found.efforts.map((e) => e.id);
          for (const l of vm.supported_reasoning_levels) {
            const lvl = String(l.effort || l).toLowerCase();
            assert(actualLevels.includes(lvl), `Codex model "${vm.slug}" missing reasoning level "${lvl}"`);
          }
        }
      }
      console.log(
        '[PASS] Codex dynamic discovery verified real models_cache.json & reasoning levels (zero Antigravity models):',
        codex.families.map((f) => `${f.id} [${f.efforts.map((e) => e.label).join('/')}]`).join(', '),
      );
    } else {
      console.log('[PASS] Codex discovery strictly isolated (no local models_cache.json).');
    }

    // 5d. Claude Code: strict active-harness isolation + opus/sonnet/haiku efforts
    const claude = discoverAvailableModels({ activeHarness: 'claude-code' });
    assert(claude.activeHarness === 'claude-code', `Expected activeHarness=claude-code, got ${claude.activeHarness}`);
    for (const fam of claude.families) {
      assert(fam.harness === 'claude-code', `Claude Code list leaked non-claude-code family: ${JSON.stringify(fam)}`);
      assert(!/^(gemini-|gpt-)/i.test(fam.id), `Claude Code list leaked foreign model: ${fam.id}`);
    }
    for (const alias of ['opus', 'sonnet', 'haiku']) {
      const found = claude.families.find((f) => f.id === alias);
      assert(found, `Missing Claude Code alias "${alias}"`);
      assert(
        JSON.stringify(found.efforts.map((e) => e.id)) === JSON.stringify(['low', 'medium', 'high', 'max']),
        `Unexpected Claude Code efforts for ${alias}: ${JSON.stringify(found.efforts)}`,
      );
    }
    console.log('[PASS] Claude Code discovery strictly isolated with opus/sonnet/haiku + low/medium/high/max.');

    // =======================================================================
    // 6. resolveModelAndEffort() Across All 3 Harnesses
    // =======================================================================
    {
      const r1 = resolveModelAndEffort({
        model: 'gemini-4-neon',
        effort: 'xhigh',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r1.modelId === 'gemini-4-neon-xhigh' && r1.effort === 'xhigh', `Bad r1: ${JSON.stringify(r1)}`);

      const r2 = resolveModelAndEffort({
        model: 'claude-opus-5-5',
        effort: 'medium',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r2.modelId === 'claude-opus-5-5-medium' && r2.effort === 'medium', `Bad r2: ${JSON.stringify(r2)}`);

      const r3 = resolveModelAndEffort({
        model: 'gemini-pro-orchestrator',
        effort: 'carbon',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r3.modelId === 'gemini-pro-orchestrator' && r3.effort === 'carbon', `Bad r3: ${JSON.stringify(r3)}`);

      const r4 = resolveModelAndEffort({
        model: 'gemini-pro-orchestrator',
        effort: 'neon',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r4.modelId === 'gemini-pro-orchestrator-neon' && r4.effort === 'neon', `Bad r4: ${JSON.stringify(r4)}`);

      // Unsupported effort fallback (Claude Opus 5.5 has no xhigh -> defaults to high)
      const r5 = resolveModelAndEffort({
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r5.modelId === 'claude-opus-5-5-high' && r5.effort === 'high', `Bad r5 fallback: ${JSON.stringify(r5)}`);

      // Inherit family + override effort
      const r6 = resolveModelAndEffort({
        model: 'inherit',
        effort: 'medium',
        currentSessionModel: 'gemini-4-neon-high',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r6.modelId === 'gemini-4-neon-medium' && r6.effort === 'medium', `Bad r6: ${JSON.stringify(r6)}`);

      // Inherit + inherit
      const r7 = resolveModelAndEffort({
        model: 'inherit',
        effort: 'inherit',
        currentSessionModel: 'gemini-4-neon-high',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r7.modelId === 'gemini-4-neon-high' && r7.effort === 'high', `Bad r7: ${JSON.stringify(r7)}`);

      // Orchestrator inherit + tier override
      const r8 = resolveModelAndEffort({
        model: 'inherit',
        effort: 'argon',
        currentSessionModel: 'gemini-pro-orchestrator',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r8.modelId === 'gemini-pro-orchestrator-argon' && r8.effort === 'argon', `Bad r8: ${JSON.stringify(r8)}`);

      // Legacy configured tier alias still resolves cleanly
      const r9 = resolveModelAndEffort({
        model: 'pro',
        effort: 'inherit',
        activeHarness: 'antigravity',
        families: agyForResolve.families,
      });
      assert(r9.modelId === 'pro' && r9.effort === 'inherit', `Bad r9 legacy alias: ${JSON.stringify(r9)}`);

      // Partial transcript-only family (offline / CI without `agy`) must honor explicit effort override
      const rTranscriptOverride = resolveModelAndEffort({
        model: 'inherit',
        effort: 'medium',
        currentSessionModel: 'gemini-4-neon-high',
        activeHarness: 'antigravity',
        families: [
          {
            id: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            harness: 'antigravity',
            source: 'transcript',
            efforts: [{ id: 'high', label: 'High', modelId: 'gemini-4-neon-high' }],
            defaultEffort: 'high',
          },
        ],
      });
      assert(
        rTranscriptOverride.modelId === 'gemini-4-neon-medium' && rTranscriptOverride.effort === 'medium',
        `Transcript-only family must allow explicit effort override: ${JSON.stringify(rTranscriptOverride)}`,
      );

      // Codex & Claude Code
      const rc1 = resolveModelAndEffort({
        model: 'gpt-6-luna',
        effort: 'xhigh',
        activeHarness: 'codex',
        families: codex.families,
      });
      assert(rc1.modelId === 'gpt-6-luna' && rc1.effort === 'xhigh', `Bad codex resolve: ${JSON.stringify(rc1)}`);

      const rcc1 = resolveModelAndEffort({
        model: 'opus',
        effort: 'max',
        activeHarness: 'claude-code',
        families: claude.families,
      });
      assert(rcc1.modelId === 'opus' && rcc1.effort === 'max', `Bad claude-code resolve: ${JSON.stringify(rcc1)}`);

      console.log(
        '[PASS] resolveModelAndEffort() verified across Antigravity, Codex & Claude Code (installed:',
        installed.map((h) => h.id).join(', ') || 'none',
        ').',
      );
    }
  }

  // =========================================================================
  // 7. spawn-window.mjs --dry-run (Chinese, Spaces, Quotes, ;, &, $)
  // =========================================================================
  {
    const unicodeDir = path.join(tmpDir, '中文 路径 & $test');
    fs.mkdirSync(unicodeDir, { recursive: true });
    const sampleHandoff = path.join(unicodeDir, 'HANDOFF 交接 文档.md');
    fs.writeFileSync(sampleHandoff, '# Handoff\n继续完成任务。', 'utf8');
    const spawnDataDir = path.join(tmpDir, 'spawn-data');
    const trickyTitle = `[续] "测试" 标题; 空格 & $env 'quote'`;

    // 7a. Antigravity: explicit family + effort
    {
      const sp = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'antigravity',
          '--handoff',
          sampleHandoff,
          '--title',
          trickyTitle,
          '--model',
          'gemini-4-neon',
          '--effort',
          'xhigh',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(sp.status === 0, `Antigravity spawner dry-run failed: ${sp.stderr}`);
      const res = JSON.parse(sp.stdout);
      assert(
        res.ok &&
          res.harness === 'antigravity' &&
          res.model === 'gemini-4-neon-xhigh' &&
          res.effort === 'xhigh' &&
          res.title === trickyTitle &&
          res.handoffPath === sampleHandoff,
        `Bad Antigravity spawner output: ${sp.stdout}`,
      );
    }

    // 7b. Antigravity: inherit + effort override
    {
      const sp = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'antigravity',
          '--handoff',
          sampleHandoff,
          '--title',
          '[续] 继承模型+切换强度',
          '--model',
          'inherit',
          '--effort',
          'medium',
          '--current-model',
          'gemini-4-neon-high',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(sp.status === 0, `Antigravity inherit spawner dry-run failed: ${sp.stderr}`);
      const res = JSON.parse(sp.stdout);
      assert(
        res.ok && res.model === 'gemini-4-neon-medium' && res.effort === 'medium',
        `Bad Antigravity inherit+effort output: ${sp.stdout}`,
      );
    }

    // 7c. Codex: explicit model + effort + tricky Chinese/space/symbol path & title
    {
      const sp = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'codex',
          '--handoff',
          sampleHandoff,
          '--title',
          trickyTitle,
          '--cwd',
          unicodeDir,
          '--model',
          'gpt-6-luna',
          '--effort',
          'xhigh',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(sp.status === 0, `Codex spawner dry-run failed: ${sp.stderr}`);
      const res = JSON.parse(sp.stdout);
      assert(
        res.ok &&
          res.harness === 'codex' &&
          res.command.includes('--model gpt-6-luna') &&
          res.command.includes('-c model_reasoning_effort="xhigh"') &&
          Array.isArray(res.cliArgs) &&
          res.cliArgs.at(-1).includes(sampleHandoff) &&
          res.cliArgs.at(-1).includes(trickyTitle),
        `Bad Codex spawner output: ${sp.stdout}`,
      );
      if (process.platform === 'win32') {
        assert(typeof res.windowsEncodedCommand === 'string' && res.windowsEncodedCommand.length > 0, 'Missing windowsEncodedCommand on win32');
        const decoded = Buffer.from(res.windowsEncodedCommand, 'base64').toString('utf16le');
        assert(decoded.includes('UTF8Encoding'), 'PowerShell script must set UTF-8 console encoding');
        assert(decoded.includes(sampleHandoff), 'PowerShell EncodedCommand must preserve Unicode/space handoffPath');
        assert(decoded.includes("''quote''"), 'PowerShell EncodedCommand must double single-quotes cleanly');
      }

      // inherit effort omits model_reasoning_effort
      const spInherit = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'codex',
          '--handoff',
          sampleHandoff,
          '--title',
          '[续] Codex 默认强度',
          '--model',
          'gpt-6-luna',
          '--effort',
          'inherit',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(spInherit.status === 0, `Codex inherit dry-run failed: ${spInherit.stderr}`);
      assert(!JSON.parse(spInherit.stdout).command.includes('model_reasoning_effort'), 'Codex inherit must omit model_reasoning_effort');
    }

    // 7d. Claude Code: explicit model + effort + Unicode/spaces + inherit omission
    {
      const sp = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'claude-code',
          '--handoff',
          sampleHandoff,
          '--title',
          trickyTitle,
          '--cwd',
          unicodeDir,
          '--model',
          'opus',
          '--effort',
          'max',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(sp.status === 0, `Claude Code spawner dry-run failed: ${sp.stderr}`);
      const res = JSON.parse(sp.stdout);
      assert(
        res.ok &&
          res.harness === 'claude-code' &&
          res.command.includes('--model opus') &&
          res.command.includes('--effort max') &&
          res.cliArgs.at(-1).includes(sampleHandoff),
        `Bad Claude Code spawner output: ${sp.stdout}`,
      );

      const spInherit = spawnSync(
        process.execPath,
        [
          path.join(rootDir, 'scripts', 'spawn-window.mjs'),
          '--harness',
          'claude-code',
          '--handoff',
          sampleHandoff,
          '--title',
          '[续] Claude 默认强度',
          '--model',
          'opus',
          '--effort',
          'inherit',
          '--data-dir',
          spawnDataDir,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      assert(spInherit.status === 0, `Claude inherit dry-run failed: ${spInherit.stderr}`);
      assert(!JSON.parse(spInherit.stdout).command.includes('--effort'), 'Claude Code inherit must omit --effort');
    }

    console.log('[PASS] spawn-window.mjs --dry-run verified across Antigravity, Codex & Claude Code (including Chinese, spaces & special chars).');
  }

  // =========================================================================
  // 8. install.mjs --status & --dry-run Smoke Checks
  // =========================================================================
  {
    const statusRun = spawnSync(process.execPath, [path.join(rootDir, 'install.mjs'), '--status'], {
      encoding: 'utf8',
    });
    assert(statusRun.status === 0, `install.mjs --status failed: ${statusRun.stderr}`);
    assert(
      statusRun.stdout.includes('[Antigravity]') &&
        statusRun.stdout.includes('[OpenAI Codex]') &&
        statusRun.stdout.includes('[Claude Code]'),
      `Unexpected install.mjs --status output: ${statusRun.stdout}`,
    );

    const dryInstall = spawnSync(
      process.execPath,
      [path.join(rootDir, 'install.mjs'), '--target', 'codex,claude-code', '--dry-run'],
      { encoding: 'utf8' },
    );
    assert(dryInstall.status === 0, `install.mjs --target codex,claude-code --dry-run failed: ${dryInstall.stderr}`);
    assert(
      dryInstall.stdout.includes('[dry-run]') &&
        dryInstall.stdout.includes('[Codex]') &&
        dryInstall.stdout.includes('[Claude Code]'),
      `Unexpected install.mjs --dry-run output: ${dryInstall.stdout}`,
    );

    const dryUninstall = spawnSync(
      process.execPath,
      [path.join(rootDir, 'install.mjs'), '--uninstall', '--target', 'all', '--dry-run'],
      { encoding: 'utf8' },
    );
    assert(dryUninstall.status === 0, `install.mjs --uninstall --target all --dry-run failed: ${dryUninstall.stderr}`);
    console.log('[PASS] install.mjs --status, --target codex,claude-code --dry-run & --uninstall --dry-run exited 0 cleanly.');
  }

  // =========================================================================
  // 9. Codex SQLite Read-Only Reader & Node 18/20 Graceful Fallback
  // =========================================================================
  {
    const codexSqlHome = path.join(tmpDir, 'codex-sqlite-home');
    const codexSqlData = path.join(tmpDir, 'codex-sqlite-data');
    const codexSessionsDir = path.join(codexSqlHome, 'sessions', '2026', '12', '08');
    const dirMain = path.join(tmpDir, 'proj-codex-main');
    fs.mkdirSync(codexSessionsDir, { recursive: true });
    fs.mkdirSync(dirMain, { recursive: true });

    const nowMs = Date.now();

    // Companion legacy JSONL rollout (used to verify SQLite+JSONL merge AND Node 18/20 fallback!)
    const jsonlFallbackId = '11111111-1111-4111-8111-111111111111';
    const jsonlFallbackPath = path.join(codexSessionsDir, `rollout-2026-12-08T10-00-00-${jsonlFallbackId}.jsonl`);
    fs.writeFileSync(
      jsonlFallbackPath,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: jsonlFallbackId, cwd: dirMain, originator: 'codex_cli_rs' },
        }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Codex JSONL fallback thread' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 272000,
              total_token_usage: { input_tokens: 900000, cached_input_tokens: 700000, output_tokens: 15000 },
              last_token_usage: { input_tokens: 72000, cached_input_tokens: 50000, output_tokens: 1200 },
            },
          },
        }),
      ].join('\n'),
      'utf8',
    );
    const jsonlSec = (nowMs - 30_000) / 1000;
    fs.utimesSync(jsonlFallbackPath, jsonlSec, jsonlSec);

    // Dynamically load node:sqlite so Node 18/20 test environments never crash
    let DatabaseSync = null;
    try {
      const req = createRequire(import.meta.url);
      const mod = req('node:sqlite');
      DatabaseSync = mod?.DatabaseSync || null;
    } catch {
      DatabaseSync = null;
    }

    if (DatabaseSync) {
      const stateDbPath = path.join(codexSqlHome, 'state_5.sqlite');
      const historyDbPath = path.join(codexSqlHome, 'thread_history_1.sqlite');
      const rawCwdForDb = process.platform === 'win32' ? `\\\\?\\${dirMain}` : dirMain;

      const stateDb = new DatabaseSync(stateDbPath);
      try {
        stateDb.exec(`
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT,
            created_at_ms INTEGER,
            updated_at_ms INTEGER,
            recency_at_ms INTEGER,
            source TEXT,
            cwd TEXT,
            title TEXT,
            name TEXT,
            preview TEXT,
            first_user_message TEXT,
            model TEXT,
            reasoning_effort TEXT,
            tokens_used INTEGER,
            archived INTEGER DEFAULT 0,
            attached_thread_parent_id TEXT,
            agent_role TEXT,
            agent_path TEXT
          );
          CREATE INDEX idx_threads_updated_at_ms ON threads(updated_at_ms DESC, id DESC);
        `);

        const insertThread = stateDb.prepare(`
          INSERT INTO threads (
            id, rollout_path, created_at_ms, updated_at_ms, recency_at_ms,
            source, cwd, title, name, preview, first_user_message,
            model, reasoning_effort, tokens_used, archived,
            attached_thread_parent_id, agent_role, agent_path
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        // 1) Main interactive Codex thread (migrated rollout_path does NOT exist -> reads thread_history_1.sqlite)
        //    tokens_used = 18,500,000 (cumulative, MUST BE IGNORED!)
        insertThread.run(
          'codex-sql-main',
          path.join(codexSqlHome, 'migrated-missing.jsonl'),
          nowMs - 120_000,
          nowMs - 5_000,
          nowMs - 5_000,
          'cli',
          rawCwdForDb,
          'Codex SQLite 主窗口',
          '',
          'Codex SQLite preview',
          'Initial prompt',
          'gpt-5.4',
          'high',
          18_500_000,
          0,
          null,
          null,
          null,
        );

        // 2) Subagent via JSON source (even NEWER mtime -> MUST be excluded by default)
        insertThread.run(
          'codex-sql-subagent-src',
          '',
          nowMs - 2_000,
          nowMs - 1_000,
          nowMs - 1_000,
          '{"subagent":{"other":"guardian"}}',
          rawCwdForDb,
          'Subagent Guardian',
          '',
          '',
          '',
          'gpt-5.4',
          'medium',
          500_000,
          0,
          null,
          'guardian',
          '/root/guardian',
        );

        // 3) Subagent via attached_thread_parent_id (even NEWER mtime -> MUST be excluded by default)
        insertThread.run(
          'codex-sql-subagent-parent',
          '',
          nowMs - 2_000,
          nowMs - 500,
          nowMs - 500,
          'cli',
          rawCwdForDb,
          'Attached Child Worker',
          '',
          '',
          '',
          'gpt-5.4',
          'medium',
          300_000,
          0,
          'codex-sql-main',
          null,
          null,
        );

        // 4) Archived thread (even NEWER mtime -> MUST be excluded)
        insertThread.run(
          'codex-sql-archived',
          '',
          nowMs - 1_000,
          nowMs,
          nowMs,
          'cli',
          rawCwdForDb,
          'Archived Thread',
          '',
          '',
          '',
          'gpt-5.4',
          'low',
          200_000,
          1,
          null,
          null,
          null,
        );
      } finally {
        stateDb.close();
      }

      const historyDb = new DatabaseSync(historyDbPath);
      try {
        historyDb.exec(`
          CREATE TABLE thread_items (
            thread_id TEXT NOT NULL,
            turn_id TEXT,
            item_id TEXT,
            rollout_ordinal INTEGER NOT NULL,
            created_at_ms INTEGER,
            item_json TEXT,
            item_type TEXT
          );
          CREATE UNIQUE INDEX idx_thread_items_page ON thread_items(thread_id, rollout_ordinal);
        `);

        const insertItem = historyDb.prepare(`
          INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        insertItem.run(
          'codex-sql-main',
          'turn-1',
          'item-1',
          1,
          nowMs - 10_000,
          JSON.stringify({ type: 'userMessage', text: 'Audit SQLite token usage' }),
          'userMessage',
        );
        insertItem.run(
          'codex-sql-main',
          'turn-1',
          'item-2',
          2,
          nowMs - 8_000,
          JSON.stringify({ type: 'agentMessage', text: 'Inspecting tables read-only.' }),
          'agentMessage',
        );
        // Exact token_count with BOTH huge cumulative total_token_usage and real last_token_usage
        insertItem.run(
          'codex-sql-main',
          'turn-1',
          'item-3',
          3,
          nowMs - 6_000,
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 272000,
                total_token_usage: { input_tokens: 9_999_999, cached_input_tokens: 8_000_000, output_tokens: 50_000 },
                last_token_usage: { input_tokens: 184_000, cached_input_tokens: 150_000, output_tokens: 2_200 },
              },
            },
          }),
          'event_msg',
        );
        // Trailing token_count with null last_token_usage & huge cumulative total_token_usage MUST be ignored!
        insertItem.run(
          'codex-sql-main',
          'turn-1',
          'item-4',
          4,
          nowMs - 5_000,
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 272000,
                total_token_usage: { input_tokens: 15_000_000, cached_input_tokens: 12_000_000, output_tokens: 80_000 },
                last_token_usage: null,
              },
            },
          }),
          'event_msg',
        );
      } finally {
        historyDb.close();
      }

      if (process.env.CONTEXT_HANDOFF_DISABLE_SQLITE !== '1') {
        withEnv({ CODEX_HOME: codexSqlHome, CONTEXT_HANDOFF_DISABLE_SQLITE: undefined }, () => {
          const live = discoverLiveSessions({
            harness: 'codex',
            dataDir: codexSqlData,
            limit: 10,
            includeSubagents: false,
          });
          assert(
            live.length === 2,
            `Expected 2 interactive Codex sessions (1 SQLite + 1 JSONL, subagents & archived excluded), got ${live.length}: ${JSON.stringify(live.map((s) => s.conversationId))}`,
          );
          const sqlSess = live[0];
          assert(sqlSess.conversationId === 'codex-sql-main', `Expected codex-sql-main first, got ${sqlSess.conversationId}`);
          assert(sqlSess.title === 'Codex SQLite 主窗口', `Expected exact title, got "${sqlSess.title}"`);
          assert(sqlSess.cwd === dirMain, `Expected stripped cwd "${dirMain}", got "${sqlSess.cwd}"`);
          assert(sqlSess.model === 'gpt-5.4', `Expected model gpt-5.4, got "${sqlSess.model}"`);
          assert(sqlSess.tokenSource === 'exact', `Expected exact tokenSource from SQLite thread_items, got ${sqlSess.tokenSource}`);
          assert(sqlSess.inputTokens === 34_000, `Expected nonCached inputTokens=34000, got ${sqlSess.inputTokens}`);
          assert(sqlSess.cacheReadTokens === 150_000, `Expected cacheReadTokens=150000, got ${sqlSess.cacheReadTokens}`);
          assert(sqlSess.outputTokens === 2_200, `Expected outputTokens=2200, got ${sqlSess.outputTokens}`);
          assert(
            sqlSess.currentTokens === 186_200,
            `Expected exact last_token_usage=186200 (ignoring cumulative total_token_usage & tokens_used), got ${sqlSess.currentTokens}`,
          );
          assert(sqlSess.contextWindow === 272_000, `Expected contextWindow=272000, got ${sqlSess.contextWindow}`);
          assert(
            !live.some((s) => ['codex-sql-subagent-src', 'codex-sql-subagent-parent', 'codex-sql-archived'].includes(s.conversationId)),
            'Subagents and archived Codex SQLite threads must be filtered out by default',
          );
          assert(
            live[1].conversationId === jsonlFallbackId && live[1].currentTokens === 73_200,
            `Expected merged JSONL thread second with 73,200 tokens: ${JSON.stringify(live[1])}`,
          );

          const withSubs = discoverLiveSessions({
            harness: 'codex',
            dataDir: codexSqlData,
            limit: 10,
            includeSubagents: true,
          });
          assert(
            withSubs.some((s) => s.conversationId === 'codex-sql-subagent-src') &&
              withSubs.some((s) => s.conversationId === 'codex-sql-subagent-parent'),
            'includeSubagents=true should surface SQLite subagent threads',
          );
        });
        console.log('[PASS] Codex SQLite read-only reader verified (title, \\\\?\\ cwd strip, model, exact last_token_usage=186,200, subagent/archived filtering & JSONL merge).');
      } else {
        console.log('[PASS] Codex SQLite live check skipped because CONTEXT_HANDOFF_DISABLE_SQLITE=1 is active in CI fallback run.');
      }
    } else {
      console.log('[PASS] node:sqlite unavailable on this Node version — verifying JSONL fallback only.');
    }

    // ALWAYS verify graceful Node 18/20 fallback with CONTEXT_HANDOFF_DISABLE_SQLITE=1
    withEnv({ CODEX_HOME: codexSqlHome, CONTEXT_HANDOFF_DISABLE_SQLITE: '1' }, () => {
      const fallbackLive = discoverLiveSessions({
        harness: 'codex',
        dataDir: codexSqlData,
        limit: 10,
        includeSubagents: false,
      });
      assert(
        fallbackLive.length === 1 &&
          fallbackLive[0].conversationId === jsonlFallbackId &&
          fallbackLive[0].currentTokens === 73_200 &&
          fallbackLive[0].tokenSource === 'exact',
        `CONTEXT_HANDOFF_DISABLE_SQLITE=1 must gracefully fall back to JSONL without crashing: ${JSON.stringify(fallbackLive)}`,
      );
    });
    console.log('[PASS] Codex CONTEXT_HANDOFF_DISABLE_SQLITE=1 graceful Node 18/20 JSONL fallback verified (73,200 exact tokens).');
  }

  // =========================================================================
  // 10. Claude Code & Codex cwd-Aware Window Matching + MCP focusSource
  // =========================================================================
  {
    const dirA = path.join(tmpDir, 'workspace-alpha');
    const dirB = path.join(tmpDir, 'workspace-beta');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const nowMs = Date.now();

    // 10a. Claude Code: dirA is 10s newer, dirB matches preferredCwd -> dirB MUST rank #1 while dirA stays visible!
    {
      const claudeCfg = path.join(tmpDir, 'claude-cwd-home');
      const claudeData = path.join(tmpDir, 'claude-cwd-data');
      const projA = path.join(claudeCfg, 'projects', 'workspace-alpha');
      const projB = path.join(claudeCfg, 'projects', 'workspace-beta');
      fs.mkdirSync(projA, { recursive: true });
      fs.mkdirSync(projB, { recursive: true });

      const ccFileA = path.join(projA, 'cc-sess-alpha.jsonl');
      const ccFileB = path.join(projB, 'cc-sess-beta.jsonl');

      fs.writeFileSync(
        ccFileA,
        [
          JSON.stringify({ sessionId: 'cc-sess-alpha', cwd: dirA, type: 'user', message: { role: 'user', content: 'Alpha terminal task' } }),
          JSON.stringify({
            sessionId: 'cc-sess-alpha',
            cwd: dirA,
            type: 'assistant',
            message: {
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              usage: { input_tokens: 15000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 75000, output_tokens: 500 },
            },
          }),
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        ccFileB,
        [
          JSON.stringify({ sessionId: 'cc-sess-beta', cwd: dirB, type: 'user', message: { role: 'user', content: 'Beta terminal task' } }),
          JSON.stringify({
            sessionId: 'cc-sess-beta',
            cwd: dirB,
            type: 'assistant',
            message: {
              role: 'assistant',
              model: 'claude-opus-4-6',
              usage: { input_tokens: 20000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 120000, output_tokens: 800 },
            },
          }),
        ].join('\n'),
        'utf8',
      );

      // dirA is 10 seconds NEWER than dirB
      fs.utimesSync(ccFileA, nowMs / 1000, nowMs / 1000);
      fs.utimesSync(ccFileB, (nowMs - 10_000) / 1000, (nowMs - 10_000) / 1000);

      withEnv({ CLAUDE_CONFIG_DIR: claudeCfg }, () => {
        const noPref = discoverLiveSessions({ harness: 'claude-code', dataDir: claudeData, limit: 10 });
        assert(noPref[0]?.conversationId === 'cc-sess-alpha', `Without preferredCwd, newer dirA should be #1, got ${noPref[0]?.conversationId}`);

        const withPref = discoverLiveSessions({
          harness: 'claude-code',
          dataDir: claudeData,
          limit: 10,
          preferredCwd: dirB,
        });
        assert(withPref.length === 2, `Expected both Claude sessions returned, got ${withPref.length}`);
        assert(
          withPref[0].conversationId === 'cc-sess-beta' &&
            withPref[0].cwdMatched === true &&
            withPref[0].isLatest === true &&
            withPref[0].currentTokens === 142_800,
          `Claude preferredCwd=dirB must pick dirB first: ${JSON.stringify(withPref[0])}`,
        );
        assert(
          withPref[1].conversationId === 'cc-sess-alpha' &&
            withPref[1].cwdMatched === false &&
            withPref[1].isLatest === false &&
            withPref[1].currentTokens === 95_500,
          `Claude preferredCwd=dirB must still list newer dirA in recent sessions: ${JSON.stringify(withPref[1])}`,
        );
      });
    }

    // 10b. Codex: dirA is 10s newer, dirB matches preferredCwd -> dirB MUST rank #1 while dirA stays visible!
    {
      const codexCwdHome = path.join(tmpDir, 'codex-cwd-home');
      const codexCwdData = path.join(tmpDir, 'codex-cwd-data');
      const sessDir = path.join(codexCwdHome, 'sessions', '2026', '12', '08');
      fs.mkdirSync(sessDir, { recursive: true });

      const idA = '22222222-2222-4222-8222-222222222222';
      const idB = '33333333-3333-4333-8333-333333333333';
      const fileA = path.join(sessDir, `rollout-2026-12-08T11-00-00-${idA}.jsonl`);
      const fileB = path.join(sessDir, `rollout-2026-12-08T10-59-50-${idB}.jsonl`);

      fs.writeFileSync(
        fileA,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: idA, cwd: dirA, originator: 'codex_cli_rs' } }),
          JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex Alpha task' } }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 272000,
                last_token_usage: { input_tokens: 88000, cached_input_tokens: 60000, output_tokens: 400 },
              },
            },
          }),
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        fileB,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: idB, cwd: dirB, originator: 'codex_cli_rs' } }),
          JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4' } }),
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex Beta task' } }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 272000,
                last_token_usage: { input_tokens: 163000, cached_input_tokens: 120000, output_tokens: 900 },
              },
            },
          }),
        ].join('\n'),
        'utf8',
      );

      // dirA is 10 seconds NEWER than dirB
      fs.utimesSync(fileA, nowMs / 1000, nowMs / 1000);
      fs.utimesSync(fileB, (nowMs - 10_000) / 1000, (nowMs - 10_000) / 1000);

      withEnv({ CODEX_HOME: codexCwdHome }, () => {
        const noPref = discoverLiveSessions({ harness: 'codex', dataDir: codexCwdData, limit: 10 });
        assert(noPref[0]?.conversationId === idA, `Without preferredCwd, newer Codex dirA should be #1, got ${noPref[0]?.conversationId}`);

        const withPref = discoverLiveSessions({
          harness: 'codex',
          dataDir: codexCwdData,
          limit: 10,
          preferredCwd: dirB,
        });
        assert(withPref.length === 2, `Expected both Codex sessions returned, got ${withPref.length}`);
        assert(
          withPref[0].conversationId === idB &&
            withPref[0].cwdMatched === true &&
            withPref[0].isLatest === true &&
            withPref[0].currentTokens === 163_900,
          `Codex preferredCwd=dirB must pick dirB first: ${JSON.stringify(withPref[0])}`,
        );
        assert(
          withPref[1].conversationId === idA &&
            withPref[1].cwdMatched === false &&
            withPref[1].isLatest === false &&
            withPref[1].currentTokens === 88_400,
          `Codex preferredCwd=dirB must still list newer dirA in recent sessions: ${JSON.stringify(withPref[1])}`,
        );
      });

      // 10c. MCP stdio check: cwd-match focusSource (spawning in dirB) & env focusSource (CODEX_THREAD_ID=idA)
      const runMcpProbe = async (cwdForProc, extraEnv) => {
        const child = spawn(
          process.execPath,
          [
            path.join(rootDir, 'server', 'mcp-server.mjs'),
            '--harness',
            'codex',
            '--data-dir',
            codexCwdData,
            '--plugin-root',
            rootDir,
          ],
          {
            cwd: cwdForProc,
            env: {
              ...process.env,
              CODEX_HOME: codexCwdHome,
              CONTEXT_HANDOFF_DISABLE_AGY_CLI: '1',
              ...extraEnv,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        const pending = new Map();
        let buf = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.id !== undefined && pending.has(msg.id)) {
                const res = pending.get(msg.id);
                pending.delete(msg.id);
                res(msg);
              }
            } catch {
              // ignore
            }
          }
        });
        const call = (id, method, params) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`Codex MCP probe timeout: ${method}`)), 8000);
            pending.set(id, (msg) => {
              clearTimeout(t);
              resolve(msg);
            });
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          });
        try {
          const init = await call(1, 'initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'test-hook', version: '1.3.1' },
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          const res = await call(2, 'tools/call', { name: 'show_handoff_prompt', arguments: {} });
          return { serverInfo: init.result?.serverInfo, dashboard: res.result?.structuredContent };
        } finally {
          child.kill();
        }
      };

      const cwdProbe = await runMcpProbe(dirB, { CODEX_THREAD_ID: '' });
      assert(cwdProbe.serverInfo?.version === '1.3.1', `Expected MCP server v1.3.1, got ${cwdProbe.serverInfo?.version}`);
      assert(
        cwdProbe.dashboard?.conversationId === idB &&
          cwdProbe.dashboard?.focusSource === 'cwd-match' &&
          cwdProbe.dashboard?.metrics?.currentTokens === 163_900 &&
          cwdProbe.dashboard?.recentSessions?.some((s) => s.conversationId === idA),
        `MCP Codex cwd-match probe failed: ${JSON.stringify(cwdProbe.dashboard)}`,
      );

      const envProbe = await runMcpProbe(dirB, { CODEX_THREAD_ID: idA });
      assert(
        envProbe.dashboard?.conversationId === idA &&
          envProbe.dashboard?.focusSource === 'env' &&
          envProbe.dashboard?.metrics?.currentTokens === 88_400,
        `MCP Codex CODEX_THREAD_ID env probe failed: ${JSON.stringify(envProbe.dashboard)}`,
      );
    }

    console.log('[PASS] Claude Code & Codex cwd-aware window matching (dirB beats 10s-newer dirA, both listed) & MCP focusSource (cwd-match/env, v1.3.1) verified.');
  }

  // =========================================================================
  // 11. Silent Compaction Radar (v1.3.0): Detection, Anti-False-Positives & MCP
  // =========================================================================
  {
    // 11a. Pure helper unit checks: computePreemptiveThreshold & detectSilentCompaction guards
    assert(DEFAULT_CONFIG.alertOnSilentCompaction === true, 'DEFAULT_CONFIG.alertOnSilentCompaction must default to true');
    assert(computePreemptiveThreshold(172000) === 136000, `Expected 172000 -> 136000, got ${computePreemptiveThreshold(172000)}`);
    assert(computePreemptiveThreshold(200000) === 160000, `Expected 200000 -> 160000, got ${computePreemptiveThreshold(200000)}`);
    assert(computePreemptiveThreshold(160000) === 128000, `Expected 160000 -> 128000, got ${computePreemptiveThreshold(160000)}`);
    assert(computePreemptiveThreshold(60000) === 64000, `Expected 60000 -> 64000 floor, got ${computePreemptiveThreshold(60000)}`);

    // Short chat (< 60k): 50k -> 30k MUST NOT trigger
    assert(
      detectSilentCompaction({
        prevState: { lastSeenTokens: 50000, lastSeenSteps: 10, lastSeenProgress: 10, lastSeenBytes: 20000 },
        metrics: { currentTokens: 30000, tokenSource: 'exact', totalSteps: 12, latestStepIndex: 12, transcriptBytes: 24000 },
      }) === null,
      'Short chat drop (50k -> 30k) must NOT trigger silent compaction',
    );

    // Small drop (< 25% / < 30k): 170k -> 145k MUST NOT trigger
    assert(
      detectSilentCompaction({
        prevState: { lastSeenTokens: 170000, lastSeenSteps: 20, lastSeenProgress: 20, lastSeenBytes: 50000 },
        metrics: { currentTokens: 145000, tokenSource: 'exact', totalSteps: 22, latestStepIndex: 22, transcriptBytes: 55000 },
      }) === null,
      'Small drop (170k -> 145k) must NOT trigger silent compaction',
    );

    // 11b. End-to-end Antigravity hook: High-water mark drop (172,000 -> 114,000) + anti-spam + MCP stdio
    const radarData = path.join(tmpDir, 'radar-data');
    const radarBrain = path.join(tmpDir, 'radar-agy', 'brain');
    const radarAnn = path.join(tmpDir, 'radar-agy', 'annotations');
    const radarConvId = 'radar-conv-1';
    const radarLogsDir = path.join(radarBrain, radarConvId, '.system_generated', 'logs');
    fs.mkdirSync(radarLogsDir, { recursive: true });
    fs.mkdirSync(radarAnn, { recursive: true });
    const radarTranscript = path.join(radarLogsDir, 'transcript.jsonl');

    fs.writeFileSync(
      radarTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n重构认证模块与权限体系\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 22000,
          cache_read_tokens: 149000,
          output_tokens: 1000,
        }),
      ].join('\n'),
      'utf8',
    );

    const radarPayload = {
      conversationId: radarConvId,
      workspacePaths: [rootDir],
      transcriptPath: radarTranscript,
      modelName: 'gemini-4-neon-high',
      invocationNum: 10,
      hookEventName: 'PreInvocation',
    };

    const runHook = (dataDir, payload, extraArgs = []) => {
      const res = spawnSync(
        process.execPath,
        [path.join(rootDir, 'scripts', 'context-monitor.mjs'), ...extraArgs],
        {
          input: JSON.stringify(payload),
          encoding: 'utf8',
          env: { ...process.env, PLUGIN_DATA: dataDir, PLUGIN_ROOT: rootDir },
        },
      );
      assert(res.status === 0, `context-monitor hook exited ${res.status}: ${res.stderr}`);
      return JSON.parse(res.stdout);
    };

    // Baseline turn at 172,000 tokens (below 256k threshold -> silent, records watermark)
    const baseOut = runHook(radarData, radarPayload);
    assert(!baseOut.injectSteps?.length, `Baseline 172k turn should not alert: ${JSON.stringify(baseOut)}`);

    // Silent compaction happens: step advances 10 -> 12, tokens drop 172,000 -> 114,000
    fs.appendFileSync(
      radarTranscript,
      `\n${JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 14000,
        cache_read_tokens: 99000,
        output_tokens: 1000,
      })}`,
      'utf8',
    );

    const dropOut = runHook(radarData, { ...radarPayload, invocationNum: 12 });
    const dropMsg = dropOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert(
      dropOut.injectSteps?.length === 1 &&
        dropMsg.includes('silent_compaction_detected') &&
        dropMsg.includes('show_handoff_prompt') &&
        dropMsg.includes('136k'),
      `Expected silent_compaction_detected alert with 136k suggestion, got: ${JSON.stringify(dropOut)}`,
    );

    const stateAfterDrop = readState(radarData).conversations[radarConvId];
    assert(
      stateAfterDrop?.lastSilentCompaction?.reason === 'token_drop' &&
        stateAfterDrop.lastSilentCompaction.fromTokens === 172000 &&
        stateAfterDrop.lastSilentCompaction.toTokens === 114000 &&
        stateAfterDrop.lastSilentCompaction.dropTokens === 58000 &&
        stateAfterDrop.lastSilentCompaction.dropPercent === 34 &&
        stateAfterDrop.lastSilentCompaction.suggestedThreshold === 136000 &&
        stateAfterDrop.lastSilentCompaction.dismissed === false,
      `Unexpected persisted lastSilentCompaction: ${JSON.stringify(stateAfterDrop?.lastSilentCompaction)}`,
    );

    // Anti-spam: re-running at the exact same step MUST NOT emit a duplicate alert
    const dupOut = runHook(radarData, { ...radarPayload, invocationNum: 12 });
    assert(!dupOut.injectSteps?.length, `Same-step re-invocation must suppress duplicate compaction alert: ${JSON.stringify(dupOut)}`);

    // 11c. Anti-false-positive /rewind: drop 172,000 -> 114,000 where steps & size DECREASE
    {
      const rewindData = path.join(tmpDir, 'radar-rewind-data');
      const rewindTranscript = path.join(tmpDir, 'radar-rewind.jsonl');
      const rewindLines = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n实现支付回调\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 14000, cache_read_tokens: 99000, output_tokens: 1000 }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n继续扩展单元测试\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 22000, cache_read_tokens: 149000, output_tokens: 1000 }),
      ];
      fs.writeFileSync(rewindTranscript, rewindLines.join('\n'), 'utf8');
      const rewindPayload = {
        conversationId: 'radar-rewind-conv',
        workspacePaths: [rootDir],
        transcriptPath: rewindTranscript,
        modelName: 'gemini-4-neon-high',
        invocationNum: 4,
        hookEventName: 'PreInvocation',
      };
      // Record 172k watermark at step 3
      assert(!runHook(rewindData, rewindPayload).injectSteps?.length, 'Rewind baseline should not alert');

      // Simulate /rewind back to step 1 (114,000 tokens, fewer steps & smaller file)
      fs.writeFileSync(rewindTranscript, rewindLines.slice(0, 2).join('\n'), 'utf8');
      const afterRewind = runHook(rewindData, { ...rewindPayload, invocationNum: 5 });
      assert(
        !afterRewind.injectSteps?.length && !readState(rewindData).conversations['radar-rewind-conv']?.lastSilentCompaction,
        `/rewind rollback (172k -> 114k with decreasing steps) MUST NOT trigger silent compaction: ${JSON.stringify(afterRewind)}`,
      );
    }

    // 11d. Anti-false-positive manual /compact: drop 172,000 -> 114,000 with lastUserInput: "/compact focus on auth"
    {
      const manualData = path.join(tmpDir, 'radar-manual-compact-data');
      const manualTranscript = path.join(tmpDir, 'radar-manual-compact.jsonl');
      fs.writeFileSync(
        manualTranscript,
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n实现 OAuth\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 22000, cache_read_tokens: 149000, output_tokens: 1000 }),
        ].join('\n'),
        'utf8',
      );
      const manualPayload = {
        conversationId: 'radar-manual-conv',
        workspacePaths: [rootDir],
        transcriptPath: manualTranscript,
        modelName: 'gemini-4-neon-high',
        invocationNum: 5,
        hookEventName: 'PreInvocation',
      };
      assert(!runHook(manualData, manualPayload).injectSteps?.length, 'Manual /compact baseline should not alert');

      fs.appendFileSync(
        manualTranscript,
        `\n${JSON.stringify({
          step_index: 6,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '/compact focus on auth',
        })}\n${JSON.stringify({
          step_index: 7,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          input_tokens: 14000,
          cache_read_tokens: 99000,
          output_tokens: 1000,
        })}`,
        'utf8',
      );
      const afterManual = runHook(manualData, {
        ...manualPayload,
        invocationNum: 7,
        lastUserInput: '/compact focus on auth',
      });
      assert(
        !afterManual.injectSteps?.length && !readState(manualData).conversations['radar-manual-conv']?.lastSilentCompaction,
        `Manual "/compact focus on auth" MUST NOT trigger silent compaction: ${JSON.stringify(afterManual)}`,
      );
    }

    // 11e. Anti-false-positive small drop (170k -> 145k) & short chat (50k -> 30k) via real hook
    {
      const smallData = path.join(tmpDir, 'radar-small-data');
      const smallTranscript = path.join(tmpDir, 'radar-small.jsonl');
      fs.writeFileSync(
        smallTranscript,
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n短对话测试\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 10000, cache_read_tokens: 39000, output_tokens: 1000 }),
        ].join('\n'),
        'utf8',
      );
      const smallPayload = {
        conversationId: 'radar-small-conv',
        workspacePaths: [rootDir],
        transcriptPath: smallTranscript,
        modelName: 'gemini-4-neon-high',
        invocationNum: 1,
        hookEventName: 'PreInvocation',
      };
      assert(!runHook(smallData, smallPayload).injectSteps?.length, '50k baseline should not alert');

      // 50k -> 30k (< 60k)
      fs.appendFileSync(
        smallTranscript,
        `\n${JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 24500, output_tokens: 500 })}`,
        'utf8',
      );
      assert(!runHook(smallData, smallPayload).injectSteps?.length, 'Short chat 50k -> 30k must NOT trigger alert');

      // Rise to 170k, then small drop to 145k (< 25% and < 30k)
      fs.appendFileSync(
        smallTranscript,
        `\n${JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 20000, cache_read_tokens: 149000, output_tokens: 1000 })}`,
        'utf8',
      );
      assert(!runHook(smallData, smallPayload).injectSteps?.length, '170k baseline should not alert');

      fs.appendFileSync(
        smallTranscript,
        `\n${JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 15000, cache_read_tokens: 129000, output_tokens: 1000 })}`,
        'utf8',
      );
      assert(!runHook(smallData, smallPayload).injectSteps?.length, 'Small drop 170k -> 145k must NOT trigger alert');
    }

    // 11f. Explicit Claude Code compact_boundary marker triggers cleanly
    {
      const ccMarkerData = path.join(tmpDir, 'radar-cc-marker-data');
      const ccMarkerTranscript = path.join(tmpDir, 'radar-cc-marker.jsonl');
      fs.writeFileSync(
        ccMarkerTranscript,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Audit DB schema' } }),
          JSON.stringify({
            type: 'assistant',
            message: {
              role: 'assistant',
              model: 'claude-opus-4-6',
              usage: { input_tokens: 18000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 140000, output_tokens: 1000 },
            },
          }),
        ].join('\n'),
        'utf8',
      );
      const ccMarkerPayload = {
        session_id: 'cc-radar-marker-1',
        transcript_path: ccMarkerTranscript,
        cwd: rootDir,
        hook_event_name: 'UserPromptSubmit',
      };
      assert(!runHook(ccMarkerData, ccMarkerPayload).hookSpecificOutput, 'Claude marker baseline (161k) should not alert');

      // Append explicit Claude Code compact_boundary system entry
      fs.appendFileSync(
        ccMarkerTranscript,
        `\n${JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' })}\n${JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 12000, cache_creation_input_tokens: 0, cache_read_input_tokens: 118000, output_tokens: 1000 },
          },
        })}`,
        'utf8',
      );
      const ccMarkerOut = runHook(ccMarkerData, ccMarkerPayload);
      assert(
        ccMarkerOut.hookSpecificOutput?.hookEventName === 'UserPromptSubmit' &&
          ccMarkerOut.hookSpecificOutput?.additionalContext?.includes('silent_compaction_detected'),
        `Claude compact_boundary marker should trigger silent compaction alert: ${JSON.stringify(ccMarkerOut)}`,
      );
      const ccState = readState(ccMarkerData).conversations['cc-radar-marker-1'];
      assert(
        ccState?.lastSilentCompaction?.reason === 'explicit_marker' &&
          ccState.lastSilentCompaction.fromTokens === 161000 &&
          ccState.lastSilentCompaction.suggestedThreshold === 128000,
        `Unexpected Claude explicit_marker persisted state: ${JSON.stringify(ccState?.lastSilentCompaction)}`,
      );
    }

    // 11g. Toggle off: alertOnSilentCompaction: false suppresses alert cleanly
    {
      const offData = path.join(tmpDir, 'radar-off-data');
      updateConfig(offData, { alertOnSilentCompaction: false });
      assert(readConfig(offData).alertOnSilentCompaction === false, 'updateConfig must persist alertOnSilentCompaction: false');

      const offTranscript = path.join(tmpDir, 'radar-off.jsonl');
      fs.writeFileSync(
        offTranscript,
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n关闭雷达测试\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 22000, cache_read_tokens: 149000, output_tokens: 1000 }),
        ].join('\n'),
        'utf8',
      );
      const offPayload = {
        conversationId: 'radar-off-conv',
        workspacePaths: [rootDir],
        transcriptPath: offTranscript,
        modelName: 'gemini-4-neon-high',
        invocationNum: 5,
        hookEventName: 'PreInvocation',
      };
      assert(!runHook(offData, offPayload).injectSteps?.length, 'Toggle-off baseline should not alert');

      fs.appendFileSync(
        offTranscript,
        `\n${JSON.stringify({ step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 14000, cache_read_tokens: 99000, output_tokens: 1000 })}`,
        'utf8',
      );
      const offOut = runHook(offData, { ...offPayload, invocationNum: 7 });
      assert(
        !offOut.injectSteps?.length && !readState(offData).conversations['radar-off-conv']?.lastSilentCompaction,
        `alertOnSilentCompaction: false must suppress alert cleanly: ${JSON.stringify(offOut)}`,
      );
    }

    // 11h. MCP stdio test: show_handoff_prompt returns silentCompaction & app_dismiss_compaction_alert clears it
    {
      const mcpChild = spawn(
        process.execPath,
        [
          path.join(rootDir, 'server', 'mcp-server.mjs'),
          '--harness',
          'antigravity',
          '--data-dir',
          radarData,
          '--plugin-root',
          rootDir,
        ],
        {
          env: {
            ...process.env,
            CONTEXT_HANDOFF_BRAIN_DIR: radarBrain,
            CONTEXT_HANDOFF_ANNOTATIONS_DIR: radarAnn,
            CONTEXT_HANDOFF_DISABLE_AGY_CLI: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );

      const pending = new Map();
      let buf = '';
      mcpChild.stdout.setEncoding('utf8');
      mcpChild.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const resolver = pending.get(msg.id);
              pending.delete(msg.id);
              resolver(msg);
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      const callRpc = (id, method, params) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`Radar MCP RPC timeout: ${method}`)), 8000);
          pending.set(id, (msg) => {
            clearTimeout(t);
            resolve(msg);
          });
          mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        const init = await callRpc(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-hook', version: '1.3.1' },
        });
        assert(init.result?.serverInfo?.version === '1.3.1', `Expected MCP server v1.3.1, got ${init.result?.serverInfo?.version}`);
        mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        // 1) show_handoff_prompt with triggerReason: silent_compaction_detected returns formatted silentCompaction payload
        const showRes = await callRpc(2, 'tools/call', {
          name: 'show_handoff_prompt',
          arguments: { conversationId: radarConvId, triggerReason: 'silent_compaction_detected' },
        });
        const showDash = showRes.result?.structuredContent;
        const showText = showRes.result?.content?.[0]?.text || '';
        assert(
          showDash?.silentCompaction?.fromTokens === 172000 &&
            showDash.silentCompaction.toTokens === 114000 &&
            showDash.silentCompaction.dropPercent === 34 &&
            showDash.silentCompaction.suggestedThreshold === 136000 &&
            showDash.silentCompaction.fromFormatted === '172k' &&
            showDash.silentCompaction.toFormatted === '114k' &&
            showDash.silentCompaction.suggestedFormatted === '136k' &&
            showDash.silentCompaction.dismissed === false,
          `MCP show_handoff_prompt missing/bad silentCompaction payload: ${JSON.stringify(showDash?.silentCompaction)}`,
        );
        assert(
          showText.includes('172k') && showText.includes('114k') && showText.includes('136k'),
          `MCP show_handoff_prompt summary text should describe silent compaction drop: ${showText}`,
        );

        // 2) app_update_config supports toggling alertOnSilentCompaction
        const cfgRes = await callRpc(3, 'tools/call', {
          name: 'app_update_config',
          arguments: { conversationId: radarConvId, alertOnSilentCompaction: false },
        });
        assert(
          cfgRes.result?.structuredContent?.config?.alertOnSilentCompaction === false,
          `app_update_config should persist alertOnSilentCompaction: false: ${JSON.stringify(cfgRes.result?.structuredContent?.config)}`,
        );

        // 3) app_dismiss_compaction_alert clears silentCompaction cleanly
        const dismissRes = await callRpc(4, 'tools/call', {
          name: 'app_dismiss_compaction_alert',
          arguments: { conversationId: radarConvId },
        });
        assert(
          dismissRes.result?.structuredContent?.silentCompaction === null,
          `app_dismiss_compaction_alert must clear silentCompaction to null: ${JSON.stringify(dismissRes.result?.structuredContent?.silentCompaction)}`,
        );
        assert(
          readState(radarData).conversations[radarConvId]?.lastSilentCompaction?.dismissed === true,
          'app_dismiss_compaction_alert must persist dismissed: true in state.json',
        );
      } finally {
        mcpChild.kill();
      }
    }

    console.log('[PASS] Silent Compaction Radar (172k->114k drop, 136k suggestion, /rewind & /compact & small/short guards, anti-spam, compact_boundary, toggle-off, MCP show & dismiss) verified.');
  }

  // =========================================================================
  // 12. v1.3.1 Installation Hardening, Custom Homes, LF & SVG Regression Tests
  // =========================================================================
  {
    // 12a. P0 Windows .cmd shim (and POSIX PATH shim) execution for install & --uninstall
    {
      const shimRoot = path.join(tmpDir, 'shim-test');
      const fakeBin = path.join(shimRoot, 'bin dir');
      const fakeHome = path.join(shimRoot, 'home dir');
      const fakeClaudeDir = path.join(fakeHome, 'custom claude config');
      const logHelper = path.join(shimRoot, 'log-args.mjs');
      const claudeLog = path.join(shimRoot, 'claude-calls.jsonl');
      const npmLog = path.join(shimRoot, 'npm-calls.jsonl');
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(fakeClaudeDir, { recursive: true });

      fs.writeFileSync(
        logHelper,
        [
          "import fs from 'node:fs';",
          'const logFile = process.argv[2];',
          'const args = process.argv.slice(3);',
          "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');",
        ].join('\n'),
        'utf8',
      );

      if (process.platform === 'win32') {
        fs.writeFileSync(
          path.join(fakeBin, 'claude.cmd'),
          `@echo off\r\n"${process.execPath}" "${logHelper}" "${claudeLog}" %*\r\n`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(fakeBin, 'npm.cmd'),
          `@echo off\r\n"${process.execPath}" "${logHelper}" "${npmLog}" %*\r\n`,
          'utf8',
        );
      } else {
        const claudeSh = path.join(fakeBin, 'claude');
        const npmSh = path.join(fakeBin, 'npm');
        fs.writeFileSync(
          claudeSh,
          `#!/bin/sh\nexec "${process.execPath}" "${logHelper}" "${claudeLog}" "$@"\n`,
          'utf8',
        );
        fs.writeFileSync(
          npmSh,
          `#!/bin/sh\nexec "${process.execPath}" "${logHelper}" "${npmLog}" "$@"\n`,
          'utf8',
        );
        fs.chmodSync(claudeSh, 0o755);
        fs.chmodSync(npmSh, 0o755);
      }

      const shimEnv = {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        CLAUDE_CONFIG_DIR: fakeClaudeDir,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
      };
      if (process.platform === 'win32') {
        shimEnv.Path = shimEnv.PATH;
      }

      const installRun = spawnSync(
        process.execPath,
        [path.join(rootDir, 'install.mjs'), '--target', 'claude-code'],
        { encoding: 'utf8', env: shimEnv },
      );
      assert(
        installRun.status === 0,
        `install.mjs --target claude-code with shim failed (${installRun.status}): ${installRun.stdout}\n${installRun.stderr}`,
      );
      assert(
        fs.existsSync(claudeLog),
        `Fake claude shim was never executed during install! stdout:\n${installRun.stdout}\nstderr:\n${installRun.stderr}`,
      );
      const installCalls = fs
        .readFileSync(claudeLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const addCall = installCalls.find(
        (argv) =>
          argv[0] === 'mcp' &&
          argv[1] === 'add' &&
          argv[2] === '--scope' &&
          argv[3] === 'user' &&
          argv[4] === 'context-handoff',
      );
      const expectedRuntimeDir = path.join(fakeClaudeDir, 'context-handoff');
      const expectedServerScript = path.join(expectedRuntimeDir, 'server', 'mcp-server.mjs');
      const expectedDataDir = path.join(fakeClaudeDir, 'plugin-data', 'context-handoff');
      assert(
        Boolean(addCall) &&
          addCall.includes(expectedServerScript) &&
          addCall.includes(expectedDataDir) &&
          addCall.includes(expectedRuntimeDir),
        `Expected claude shim to receive mcp add with exact paths (spaces preserved), got: ${JSON.stringify(installCalls)}`,
      );
      assert(
        installRun.stdout.includes('Registered MCP server "context-handoff" via `claude mcp add`'),
        `Expected confirmation of claude mcp add success in stdout: ${installRun.stdout}`,
      );

      // Clear log and verify --uninstall executes claude.cmd mcp remove
      fs.unlinkSync(claudeLog);
      const uninstallRun = spawnSync(
        process.execPath,
        [path.join(rootDir, 'install.mjs'), '--uninstall', '--target', 'claude-code'],
        { encoding: 'utf8', env: shimEnv },
      );
      assert(
        uninstallRun.status === 0,
        `install.mjs --uninstall --target claude-code failed (${uninstallRun.status}): ${uninstallRun.stdout}\n${uninstallRun.stderr}`,
      );
      assert(
        fs.existsSync(claudeLog),
        `Fake claude shim was never executed during --uninstall! stdout:\n${uninstallRun.stdout}\nstderr:\n${uninstallRun.stderr}`,
      );
      const uninstallCalls = fs
        .readFileSync(claudeLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const removeCall = uninstallCalls.find(
        (argv) =>
          argv[0] === 'mcp' &&
          argv[1] === 'remove' &&
          argv[2] === '--scope' &&
          argv[3] === 'user' &&
          argv[4] === 'context-handoff',
      );
      assert(
        Boolean(removeCall),
        `Expected claude shim to receive mcp remove --scope user context-handoff on uninstall, got: ${JSON.stringify(uninstallCalls)}`,
      );
    }

    // 12b. P1 CODEX_HOME & CLAUDE_CONFIG_DIR custom directory detection
    {
      const customRoot = path.join(tmpDir, 'custom-homes');
      const emptyHome = path.join(customRoot, 'empty-home');
      const customCodex = path.join(customRoot, 'my codex home');
      const customClaude = path.join(customRoot, 'my claude dir');
      fs.mkdirSync(emptyHome, { recursive: true });
      fs.mkdirSync(path.join(customCodex, 'skills', 'context-handoff'), { recursive: true });
      fs.writeFileSync(path.join(customCodex, 'skills', 'context-handoff', 'SKILL.md'), '# skill\n', 'utf8');
      fs.mkdirSync(path.join(customClaude, 'commands'), { recursive: true });
      fs.writeFileSync(path.join(customClaude, 'commands', 'handoff.md'), '# handoff\n', 'utf8');

      const envBase = {
        USERPROFILE: emptyHome,
        HOME: emptyHome,
        PATH: '',
        Path: '',
      };

      withEnv(
        {
          ...envBase,
          CODEX_HOME: customCodex,
          CLAUDE_CONFIG_DIR: customClaude,
        },
        () => {
          const detected = detectInstalledHarnesses({ force: true });
          const cx = detected.find((h) => h.id === 'codex');
          const cc = detected.find((h) => h.id === 'claude-code');
          assert(
            cx && cx.configDir === customCodex && cx.installedPlugin === true,
            `detectInstalledHarnesses must detect CODEX_HOME=${customCodex}: ${JSON.stringify(detected)}`,
          );
          assert(
            cc && cc.configDir === customClaude && cc.installedPlugin === true,
            `detectInstalledHarnesses must detect CLAUDE_CONFIG_DIR=${customClaude}: ${JSON.stringify(detected)}`,
          );
        },
      );

      withEnv(
        {
          ...envBase,
          CODEX_HOME: path.join(customRoot, 'nonexistent-codex'),
          CLAUDE_CONFIG_DIR: path.join(customRoot, 'nonexistent-claude'),
        },
        () => {
          const detectedNone = detectInstalledHarnesses({ force: true });
          assert(
            !detectedNone.some((h) => h.id === 'codex') && !detectedNone.some((h) => h.id === 'claude-code'),
            `Nonexistent CODEX_HOME/CLAUDE_CONFIG_DIR with empty PATH must not falsely detect harnesses: ${JSON.stringify(detectedNone)}`,
          );
        },
      );
      // Refresh cache back to real environment
      detectInstalledHarnesses({ force: true });
    }

    // 12c. P1 ignore-scripts=true packaged copy (no ui/dist/index.html, no vite) exits 1 with clear actionable error
    {
      const pkgDir = path.join(tmpDir, 'pkg-ignore-scripts');
      const pkgHome = path.join(tmpDir, 'pkg-home');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.mkdirSync(pkgHome, { recursive: true });
      fs.copyFileSync(path.join(rootDir, 'install.mjs'), path.join(pkgDir, 'install.mjs'));
      fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(pkgDir, 'package.json'));
      fs.copyFileSync(path.join(rootDir, 'plugin.json'), path.join(pkgDir, 'plugin.json'));
      fs.cpSync(path.join(rootDir, 'lib'), path.join(pkgDir, 'lib'), { recursive: true });

      const noUiRun = spawnSync(
        process.execPath,
        [path.join(pkgDir, 'install.mjs'), '--target', 'antigravity'],
        {
          encoding: 'utf8',
          env: { ...process.env, USERPROFILE: pkgHome, HOME: pkgHome },
        },
      );
      const combinedOut = `${noUiRun.stdout}\n${noUiRun.stderr}`;
      assert(
        noUiRun.status === 1,
        `Expected exit code 1 when ui/dist/index.html and vite are both absent, got ${noUiRun.status}: ${combinedOut}`,
      );
      assert(
        combinedOut.includes('ignore-scripts=true') &&
          combinedOut.includes('npx --yes --ignore-scripts=false') &&
          !combinedOut.includes('UNRESOLVED_ENTRY') &&
          !combinedOut.includes("'vite' is not recognized"),
        `Expected clear actionable ignore-scripts=true message without cryptic vite/Rollup error, got:\n${combinedOut}`,
      );
    }

    // 12d. P2 .gitattributes exists & install.mjs has pure LF line endings
    {
      const gitattributesPath = path.join(rootDir, '.gitattributes');
      assert(fs.existsSync(gitattributesPath), '.gitattributes must exist in repository root');
      const gaContent = fs.readFileSync(gitattributesPath, 'utf8');
      assert(
        gaContent.includes('*.mjs') && gaContent.includes('eol=lf'),
        `.gitattributes must enforce eol=lf for *.mjs: ${gaContent}`,
      );
      const installBuf = fs.readFileSync(path.join(rootDir, 'install.mjs'));
      assert(!installBuf.includes(Buffer.from('\r\n')), 'install.mjs must contain zero CRLF (\\r\\n) bytes');
      assert(
        installBuf.toString('utf8').startsWith('#!/usr/bin/env node\n'),
        'install.mjs must start with LF shebang #!/usr/bin/env node\\n',
      );
    }

    // 12e. Visual SVG assets integrity, GitHub-safe vector check & zero personal info
    {
      const svgPaths = [
        path.join(rootDir, 'assets', 'preview-card.svg'),
        path.join(rootDir, 'assets', 'social-preview.svg'),
      ];
      for (const svgPath of svgPaths) {
        assert(fs.existsSync(svgPath), `Missing SVG asset: ${svgPath}`);
        const rawBuf = fs.readFileSync(svgPath);
        assert(!rawBuf.includes(Buffer.from('\r\n')), `SVG asset must use LF line endings: ${svgPath}`);
        const content = rawBuf.toString('utf8').trim();
        assert(
          content.startsWith('<svg ') && content.includes('xmlns="http://www.w3.org/2000/svg"') && content.endsWith('</svg>'),
          `SVG asset is not a well-formed root <svg> document: ${svgPath}`,
        );
        assert(
          !/<foreignObject\b/i.test(content),
          `SVG asset must not contain <foreignObject> (stripped by GitHub sanitizer): ${svgPath}`,
        );
        const withoutComments = content.replace(/<!--[\s\S]*?-->/g, '');
        assert(
          !/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(withoutComments),
          `SVG asset contains unescaped ampersand (invalid XML): ${svgPath}`,
        );
        const externalUrls = content.match(/https?:\/\/[^\s"'<>]+/gi) || [];
        const disallowedUrls = externalUrls.filter((u) => u !== 'http://www.w3.org/2000/svg');
        assert(
          disallowedUrls.length === 0,
          `SVG asset must not reference external URLs: ${svgPath} -> ${disallowedUrls.join(', ')}`,
        );
        assert(
          !/\bASUS\b/i.test(content) && !/C:\\Users\\/i.test(content) && !/C:\/Users\//i.test(content),
          `SVG asset must not contain personal info or machine paths: ${svgPath}`,
        );
      }
    }

    console.log('[PASS] v1.3.1 installer hardening (.cmd/PATH shim install & uninstall, CODEX_HOME/CLAUDE_CONFIG_DIR, ignore-scripts=true guard, .gitattributes/LF, SVG hygiene) verified.');
  }

  console.log('\nAll Context Handoff tests & benchmarks passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
