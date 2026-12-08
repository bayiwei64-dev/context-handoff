---
name: handoff
description: >-
  Generate a structured, high-signal handoff document for the current task,
  persist it via context-handoff MCP tools, and automatically launch a fresh
  conversation window (Antigravity, Codex, or Claude Code) that picks up
  seamlessly where this session left off.
---

# Context Handoff Workflow (Multi-Harness)

Follow this exact procedure when handing off the current conversation to a fresh window on **Antigravity**, **OpenAI Codex**, or **Claude Code**.

## Step 1: Synthesize a High-Signal Handoff Document

Do **not** dump raw logs or repeat irrelevant chatter. Write a crisp, self-contained Markdown document covering every section below so a brand-new agent with zero prior history can immediately resume at full speed:

```markdown
# 任务交接文档：<简明任务标题>

## 1. 最终目标与背景
- 用户核心目标是什么（1-3 句话）
- 关键约束与偏好（语言、技术栈、不可触碰的文件/规则）

## 2. 当前已完成进度
- [x] 已完成事项 1（附关键结果）
- [x] 已完成事项 2

## 3. 涉及的关键文件与改动
- `绝对路径或相对路径`：改了什么、当前状态（已保存 / 已编译 / 已测试）

## 4. 已验证的结论与避坑记录
- 已经踩过并解决的坑（避免新窗口重复试错）
- 已经确认的环境事实（运行环境、版本、端口、依赖等）

## 5. 未完成事项与明确下一步
- [ ] **立即执行的第一步**：具体到文件、命令或决策
- [ ] 后续待办事项
```

## Step 2: Save the Handoff Document

Call the MCP tool `save_handoff_doc` (from the `context-handoff` server) with:
- `title`: e.g. `"[续] <简明任务标题>"`
- `handoffMarkdown`: the complete Markdown from Step 1
- `workspacePath`: current active workspace path (if any)
- `nextStepSummary`: one-line summary of the immediate next action

Read the JSON result returned by `save_handoff_doc`, which contains:
- `handoffId`
- `harness` (`antigravity` | `codex` | `claude-code` | `generic`)
- `handoffPath`
- `spawnerScript`
- `dataDir`
- `recommendedModel`
- `recommendedEffort`
- `autoArchiveOld`

## Step 3: Spawn the Fresh Window

Run `spawnerScript` via your shell tool:

```bash
node "<spawnerScript>" --harness "<harness>" --handoff "<handoffPath>" --title "<title>" --model "<recommendedModel>" --effort "<recommendedEffort>" --handoff-id "<handoffId>" --data-dir "<dataDir>"
```

*(Append `--archive-old` only on Antigravity when `autoArchiveOld` is `true` or the user asked to archive the old conversation.)*

## Step 4: Report Back Cleanly

Parse the JSON output from `spawn-window.mjs`:
- **On Antigravity**: present the clickable link `[🚀 点击进入新窗口继续任务](conversation://<newConversationId>)` and link to `handoffPath`.
- **On Codex / Claude Code**: report whether the new terminal window was launched automatically (`launched: true`), show the exact `command` fallback just in case, and link to `handoffPath`.
- Briefly confirm (1-2 lines) what the fresh window is picking up next.
