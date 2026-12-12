<div align="center">

# Context Handoff

[English](./README.md) | **简体中文**

**在 Context Rot（上下文退化）与后台静默压缩打断节奏之前，一键无损交接。** 实时精确监测 Token、内置**静默压缩雷达**，一键沉淀结构化 `HANDOFF.md` 并携带目标模型与推理强度开启全新干净窗口 — 原生支持 **Antigravity（反重力）**、**OpenAI Codex** 与 **Claude Code**。

[![CI](https://github.com/bayiwei64-dev/context-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/bayiwei64-dev/context-handoff/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-v1.3.1-indigo)](https://github.com/bayiwei64-dev/context-handoff/releases/tag/v1.3.1)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](#快速安装)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

<br />

![Context Handoff Interactive Card](./assets/preview-card.svg)

</div>

---

## 为什么需要 Context Handoff？

当一次 AI 编程对话持续数十轮、上下文膨胀到 **256k–500k+ tokens** 时，**Context Rot（上下文退化）** 往往随之而来：模型遗忘早期约束、重复无效试错、响应变慢、成本飙升。

**Context Handoff** 在不打断你工作流的前提下：

1. **实时精确监测**当前窗口的真实 Token 占用（~9 MB JSONL 反向尾部读取 **~1.4 ms**；467 MB Codex SQLite 索引只读查询热态 **~45–53 ms**）。
2. **到达阈值或突发静默压缩时优雅提醒**（默认 `256k`，Antigravity 内联弹出交互卡片 / Claude Code 输出确认提示；内置**静默压缩雷达**在后台突然压缩上下文时即时预警并推荐抢跑阈值），绝不擅自打断或自动开窗。
3. **一键沉淀高信噪比结构化交接文档**，仅保留核心目标、已完成进度、关键文件改动、避坑结论与明确下一步。
4. **自动拉起全新干净窗口**无缝接力，并按你的偏好精确传递目标**模型**与**推理强度（Reasoning Effort）**。

---

## 多 Harness 兼容矩阵（如实说明）

| 能力 | Antigravity（反重力） | Claude Code | OpenAI Codex |
| --- | --- | --- | --- |
| **自动上下文监测 Hook** | ✅ `SessionStart` + `PreInvocation` 原生 Hook | ✅ `UserPromptSubmit` Hook（安全合并写入 `~/.claude/settings.json`，自动保留 `.bak` 备份） | ⚙️ MCP + Skill + 实时只读 SQLite/JSONL 检查（Codex CLI Hook 需持久信任且无稳定独立配置 CLI，安装器**刻意不写入** `~/.codex/hooks.json`） |
| **精确 Token 解析** | ✅ `input_tokens + cache_read_tokens + output_tokens`（忽略 0-token 异常中断行，支持压缩后自动重置提醒） | ✅ `input_tokens + cache_creation + cache_read + output_tokens` | ✅ 优先取 `.jsonl` / SQLite 精确 `last_token_usage` + `model_context_window`（**绝不误用**累计 `total_token_usage` 或 `threads.tokens_used`）；已迁移且无精确计数时基于 `contextCompaction` 后的 `thread_items` 估算并明确标为 `estimated` |
| **会话存储读取** | ✅ `~/.gemini/antigravity*/brain/*` + `annotations/*.pbtxt` | ✅ `~/.claude/projects/**/*.jsonl`（自动识别 `CLAUDE_CONFIG_DIR`） | ✅ **零依赖只读 SQLite**（`~/.codex/state_5.sqlite` + `thread_history_1.sqlite`，Node 22+ 内置 `node:sqlite`，`{ readOnly: true }`）+ `sessions/*.jsonl` / `archived_sessions/*.jsonl`（Node 20 自动回退 JSONL；自动识别 `CODEX_HOME`） |
| **多窗口聚焦与切窗** | ✅ 读取 `annotations/*.pbtxt` `last_user_view_time` 实现**被动点击切窗即时同步** + 防止侧边栏缓存回放覆盖 + 新建空白窗口严格显示 `0 tokens` + 顶部下拉切换器 | ✅ 优先识别 `CLAUDE_SESSION_ID`，否则按 `cwd` 优先匹配当前项目终端，同时保留其他目录活跃会话在切换列表 | ✅ 优先识别 `CODEX_THREAD_ID`，否则按 `cwd`（兼容 Windows `\\?\` 扩展路径）优先匹配当前项目线程，并自动过滤后台 Subagent |
| **交互界面** | ✅ 原生 **MCP App 交互卡片**（内联卡片 + 侧边栏面板 + 全局面板） | ✅ MCP 工具 + `/handoff` 斜杠命令 | ✅ MCP 工具 + `~/.codex/skills/context-handoff/SKILL.md` |
| **自动开启新窗口** | ✅ 原生调用 `ConversationService/CreateConversation` | ✅ 新开终端运行 `claude --model ... --effort ...`（支持 `--headless`） | ✅ 新开终端运行 `codex --model ... -c model_reasoning_effort=...`（支持 `--headless`） |
| **动态可用模型与推理强度** | ✅ 实时调用 `agy models`（本地缓存，隐藏冗余别名；严格隔离仅展示 Antigravity 模型） | ✅ 读取 `~/.claude/settings.json`、最近记录与官方别名（`opus` / `sonnet` / `haiku`） | ✅ 读取 `~/.codex/models_cache.json` 可见模型与 `supported_reasoning_levels` |

---

## 核心亮点

- **静默压缩雷达与一键自适应抢跑阈值（`v1.3.0`）**：
  - **捕捉看不见的后台静默压缩**：同时结合高水位骤降监测（`>= 60k` 上下文突降 `>= 25%` 且降幅 `>= 30k`）与结构化压缩标记识别（`compact_boundary`、`isCompactSummary`、`contextCompaction`、`CORTEX_STEP_TYPE_CHECKPOINT`），一旦宿主在后台静默压缩上下文立即预警。
  - **零误报 `/rewind` 与手动 `/compact` 防护**：追踪单调递增的会话进度水位（`latestStepIndex` / 步数 / 字节数），用户使用 `/rewind` 回退对话绝不误报；手动输入 `/compact` 也会自动放行，同一进度不重复刷屏。
  - **救回引导 + 一键下调抢跑阈值**：高对比预警横幅清晰展示压缩幅度（`from → to`，`-pct%`），提示可先输 `/rewind` 回退再用「一键交接开新窗」保住完整约束，并提供 **「⚡ 阈值下调至 `<建议值>`（抢跑本次压缩线）」** 按钮（按压缩前 Token 的 80% 向下取整至 8k，保底 64k），让下次对话抢在静默压缩前交接。
  - > **实用建议（Antigravity）**：Antigravity 后台往往会在 **~150k–256k tokens** 区间触发自动静默压缩。如果想彻底抢跑后台压缩、避免关键约束被偷偷摘除，推荐在 **⚙️ 阈值设置** 中将预警阈值设为 **`128k`** —— 或在首次触发静默压缩雷达时直接点一下 **一键自适应下调按钮**！
- **零延迟被动切窗与多终端精准识别（`v1.2.0`）**：
  - **Antigravity**：直接读取 `annotations/*.pbtxt` 的 `last_user_view_time`，即使只是点击切到另一个已有窗口（尚未发新消息），侧边栏也会自动同步到当前查看的窗口；内置缓存回放防护，避免宿主回放旧的 `aux-pane` 结果覆盖实时数据；切到刚新建的空白窗口时严格展示 `0 tokens`。
  - **OpenAI Codex**：原生零依赖只读支持现代 Codex SQLite 存储（`state_5.sqlite` + `thread_history_1.sqlite`），并与 `sessions/*.jsonl` / `archived_sessions/*.jsonl` 融合去重；在 Node 20 无 `node:sqlite` 时自动优雅降级到 JSONL 扫描。
  - **Claude Code & Codex 多终端 `cwd` 匹配**：优先绑定 `CLAUDE_SESSION_ID` / `CODEX_THREAD_ID`；并发打开多个项目终端时按当前工作目录自动置顶匹配窗口（界面直观标识 `当前会话` / `同目录窗口` / `当前窗口` / `最新窗口`），同时保留其他目录会话供一键切换。
- **零硬编码的动态模型选择器 + 联动推理强度**：
  - 严格隔离当前活跃 Harness 的模型列表，绝不把 Codex 模型混入 Antigravity（反之亦然）。
  - Antigravity 正常拉取到实时模型后仅展示 `跟随当前对话模型` + 真实模型系列 + `自定义输入`。
  - **推理强度（Reasoning Effort）** 按钮组根据所选模型系列动态切换可用档位（如 `Low / Medium / High / XHigh`、`Low / Medium / High` 或 `Carbon / Argon / Neon`），支持「保持当前模型、仅调整推理强度」。
- **面向 1M+ 上下文时代的默认分档**：
  - 预警阈值默认 `256k`（内置 `128k / 256k / 512k / 768k / 1M` + 自定义）。
  - 参考上下文上限默认 `1M`（内置 `200k / 512k / 1M / 2M` + 自定义，最高 `4M`）。
- **跨平台安全启动与无损安装**：
  - Windows 新开终端通过 PowerShell UTF-16LE `-EncodedCommand` 传递参数，彻底免疫中文标题、路径空格、引号与 `;` / `&` 元字符截断；macOS AppleScript 与 Linux 终端均做了转义加固。

---

## 快速安装

环境要求：**Node.js >= 20.0.0**（推荐 **Node.js 22+** 以启用内置零依赖 `node:sqlite` 只读支持现代 Codex 数据库；Node 20 自动无损降级到 JSONL 扫描），以及 **Git**（方式二 `npx github:...` 与方式三 `git clone` 均需要本机已安装 Git）。自动支持自定义的 **`CODEX_HOME`** 与 **`CLAUDE_CONFIG_DIR`** 配置目录。

### 方式一 — 直接让 AI 帮你装（零终端命令，最适合新手）

直接复制下面这一句话，发送给 **Antigravity（反重力）**、**Claude Code** 或 **OpenAI Codex**：

```text
帮我安装这个插件：https://github.com/bayiwei64-dev/context-handoff
```

AI 会自动为你拉取、构建并安装到当前环境，无需自己折腾命令行。

### 方式二 — 一行终端命令安装（需本机已装 Git）

```bash
# 自动检测本机已安装的 Harness（Antigravity / Claude Code / Codex）并一键安装
npx --yes github:bayiwei64-dev/context-handoff

# 随时查看安装、Hook、MCP 与 Codex SQLite 状态
npx --yes github:bayiwei64-dev/context-handoff --status

# 无损卸载（保留历史交接文档、配置以及 Claude settings.json 中的其他 Hook）
npx --yes github:bayiwei64-dev/context-handoff --uninstall
```

> **注意**：首次冷启动 `npx` 需下载依赖并现场打包交互 UI，大约耗时 **1–2 分钟** —— 若终端输出短暂停顿属正常构建过程，请勿中断。如果你的 `.npmrc` 或企业策略启用了 `ignore-scripts=true`，请加上 `--ignore-scripts=false`（例如 `npx --yes --ignore-scripts=false github:bayiwei64-dev/context-handoff`）或使用下方方式三安装。
>
> **提示**：可附加 `--target antigravity`、`--target codex,claude-code` 或 `--target all` 指定安装目标；附加 `--dry-run` 可安全预览变更；卸载时加上 `--purge-data` 可同时清理本地历史交接记录与配置。自定义 `CODEX_HOME` 与 `CLAUDE_CONFIG_DIR` 路径会自动识别生效。

### 方式三 — 手动克隆 / 开发者安装

```bash
git clone https://github.com/bayiwei64-dev/context-handoff.git
cd context-handoff
npm install
npm run build

# 自动检测本机已安装的 Harness 并安装
node install.mjs --target auto
```

<details>
<summary><strong>更多本地 CLI 命令（状态检查、干跑预览、指定目标、卸载）</strong></summary>

```bash
# 查看 Antigravity / Codex / Claude Code 的安装、Hook、MCP 与 Codex SQLite 状态
node install.mjs --status
# 等价于: npm run status

# 仅安装到指定 Harness（支持逗号分隔与 --dry-run 预览）
node install.mjs --target antigravity
node install.mjs --target codex,claude-code --dry-run
node install.mjs --target all

# 无损卸载（保留用户历史交接文档与配置；保留 Claude settings.json 中的其他 Hook）
node install.mjs --uninstall --target auto
# 等价于: npm run uninstall:local

# 如需同时清除本地历史交接记录与配置
node install.mjs --uninstall --target all --purge-data
```

</details>

---

## 装完怎么用（30 秒上手）

安装完成后，按你使用的工具即可立即开始：

- **Antigravity（反重力）**：
  1. 重新打开或切换任意对话窗口（插件会自动被发现，无需额外配置）。
  2. 点击侧边栏 **`+`** 按钮 → 选择 **Context Handoff**，即可随时查看实时 Token 占用、切换跟踪窗口，或在 **⚙️ 阈值设置** 中调整预警阈值、目标模型与推理强度。
  3. 平时正常对话即可 —— 一旦上下文超过 `256k` tokens（可自定义），系统会自动弹出交互卡片，点击 **🚀 是，生成交接文档并开启新窗口**（或选择 **稍后提醒** / **静音**）。
- **Claude Code**：
  1. 平时正常对话即可 —— `UserPromptSubmit` Hook 会在上下文超过 `256k` tokens 时自动给出预警提示。
  2. 想随时主动交接？直接输入 **`/handoff`**，即可生成高信噪比交接文档并新开干净的 Claude Code 终端继续。
- **OpenAI Codex**：
  1. 打开或继续任意 Codex 对话 —— MCP 服务与 `context-handoff` 技能已自动就绪。
  2. 直接在对话中对 Codex 说（例如：*「帮我查一下当前上下文用量」* 或 *「把当前任务交接到新窗口」*），即可查看实时 Token 并一键开启新窗口接力。

---

## 架构与工作流

```text
用户持续对话（Antigravity / Claude Code / OpenAI Codex）
   │
   ├── Antigravity: SessionStart Hook + annotations/*.pbtxt (last_user_view_time) 被动切窗追踪
   ├── Claude Code: UserPromptSubmit Hook + CLAUDE_SESSION_ID / cwd 优先匹配
   └── OpenAI Codex: 只读 SQLite (state_5 + thread_history_1) + JSONL + CODEX_THREAD_ID / cwd 匹配
   │
   ▼ PreInvocation / UserPromptSubmit Hook (scripts/context-monitor.mjs)
反向分块尾部读取 Transcript（~9 MB 日志 ~1.4 ms），解析精确 Token 数
   │
   ├─ 未达阈值 / 已延后 / 已静音 ──► 静默放行（零干扰）
   │
   └─ 达到阈值（默认 256k tokens）
         │
         ▼ Antigravity 弹出 MCP App 交互卡片 / CLI Harness 输出确认提示
   ┌───────────────────────────────────────────────────────────┐
   │  Context Handoff · 上下文接力         [已达阈值 · 建议交接] │
   │  当前窗口: [⚡ 自动跟随当前窗口 · 实现登录接口 (268.9k)  ▾] │
   │  268.9k tokens (精确值)         阈值 256k · 占进度 100%    │
   │  [🚀 是，生成交接文档并开启新窗口] [稍后提醒 +128k] [静音]  │
   └───────────────────────────────────────────────────────────┘
         │ 用户确认
         ▼ handoff Skill
   1. 沉淀高信噪比结构化交接文档 -> 调用 save_handoff_doc 落盘
   2. 运行 scripts/spawn-window.mjs（携带解析后的模型与推理强度）
   3. 全新干净窗口立即接力继续原任务
```

---

## 配置项参考

在 Antigravity 插件卡片的 **⚙️ 阈值设置** 中修改会实时生效，并原子写入各 Harness 数据目录的 `config.json`：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用自动上下文阈值监测 |
| `alertOnSilentCompaction` | `true` | 是否启用**静默压缩雷达提醒**（后台骤降预警、`/rewind` 救回提示与一键抢跑阈值） |
| `thresholdTokens` | `256000` | 触发预警的 Token 阈值（`128k / 256k / 512k / 768k / 1M` 或自定义；设为 `128k` 可提前抢跑 Antigravity 约 150k–256k 的后台静默压缩） |
| `contextWindowTokens` | `1000000` | 参考上下文上限（`200k / 512k / 1M / 2M` 或自定义，最高 `4M`） |
| `snoozeStepTokens` | `128000` | 点击「稍后提醒」后顺延的 Token 数 |
| `minRepromptGapTokens` | `64000` | 同一会话再次提醒的最小 Token 增长间隔 |
| `defaultModel` | `inherit` | 新窗口默认模型系列（默认跟随当前对话模型） |
| `defaultReasoningEffort` | `inherit` | 新窗口推理强度（按所选模型动态匹配，默认跟随当前/模型默认） |
| `saveWorkspaceCopy` | `true` | 同时在当前工作区写入 `.context-handoff/HANDOFF.md` |
| `autoArchiveOld` | `false` | 开启新窗口后自动归档旧窗口（Antigravity） |

---

## 性能实测

Context Handoff 的监测热路径与多窗口发现均经过专门优化：

| 场景 | 实测耗时 | 优化机制 |
| --- | --- | --- |
| **Transcript 尾部精确解析**（~9 MB JSONL） | **~1.4 ms**（提速 **40×+**） | `analyzeTranscript()` 按 `128 KB → 512 KB → 2 MB → 8 MB` 反向分块读取 + 子串预过滤 |
| **Codex `state_5.sqlite` 索引查询**（13.7 MB 真实库） | **~2.4 ms** | 利用 `idx_threads_updated_at_ms` 索引有序扫描，零临时 B-Tree、零锁表 |
| **Codex `thread_history_1.sqlite` 聚合**（467 MB 真实库） | **~26.8 ms** | 利用 `idx_thread_items_page(thread_id, rollout_ordinal)` 单趟索引聚合，不扫全表 |
| **Codex 端到端 12 线程发现**（13.7 MB + 467 MB 双库） | **~45–53 ms**（热）/ **~61 ms**（冷） | 严格 `{ readOnly: true }` + `PRAGMA busy_timeout = 150` + `finally` 立即关闭连接 |
| **模型列表与 Harness 探测** | 缓存命中 **< 1 ms** | 本地模型缓存（点击 `↻ 扫描` 按需刷新）+ 60s 内存缓存 + Windows `windowsHide: true` |

---

## 目录结构

```text
context-handoff/
├── plugin.json                 # Antigravity 插件清单 (v1.3.1)
├── hooks.json                  # SessionStart + PreInvocation Hook 配置
├── mcp_config.json             # MCP Server 启动配置
├── assets/
│   ├── logo.svg                # 插件图标
│   ├── preview-card.svg        # README 交互卡片预览图
│   └── social-preview.svg      # GitHub 社交分享预览横幅
├── lib/
│   ├── harnesses.mjs           # 多 Harness 自动识别与缓存探测
│   ├── models.mjs              # 按 Harness 严格隔离的动态模型与推理强度发现
│   └── store.mjs               # 配置、状态、Antigravity 切窗追踪、Codex 只读 SQLite 与高速 JSONL 解析
├── scripts/
│   ├── context-monitor.mjs     # 跨 Harness 通用上下文监测 Hook
│   ├── spawn-window.mjs        # 跨 Harness 通用新窗口启动器（UTF-16LE 安全转义）
│   └── test-hook.mjs           # 自动化测试与性能基准套件（18 项断言）
├── server/mcp-server.mjs       # MCP Server + MCP App 资源与工具注册
├── skills/handoff/SKILL.md     # 通用交接文档生成与接力执行技能
├── rules/AGENTS.md             # 预警触发联动规则
├── ui/                         # 交互卡片前端源码（Vite 单文件打包）
├── install.mjs                 # 跨 Harness 安装 / 状态检查 / 无损卸载 CLI
└── .github/workflows/ci.yml    # Ubuntu & Windows (Node 20 & 22) CI
```

---

## 本地测试与 CI

```bash
npm run build
npm test

# 可选：模拟 Node 20 无 node:sqlite 与无 agy CLI 环境测试优雅降级
# Linux / macOS:
CONTEXT_HANDOFF_DISABLE_AGY_CLI=1 CONTEXT_HANDOFF_DISABLE_SQLITE=1 npm test
```

GitHub Actions 会在 **Ubuntu** 与 **Windows** 上对 **Node 20**（验证无 `node:sqlite` 时的 JSONL 优雅降级）与 **Node 22**（验证内置 `node:sqlite` 全量测试 + 显式禁用降级测试）自动执行构建、测试、安装器状态及干跑安装/卸载检查。

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 同时打开多个对话窗口或终端时，插件如何准确追踪我当前所在的窗口？</strong></summary>

- **Antigravity**：结合 `SessionStart` Hook 与实时读取 `annotations/*.pbtxt` 中的 `last_user_view_time`（自动排除后台 Subagent），哪怕你只是点击切换到另一个历史窗口、没有发消息，侧边栏也会在聚焦刷新时自动跟随当前窗口；切到刚新建的空白窗口时严格展示 `0 tokens`，不会误显示上一个窗口的数值。
- **Claude Code & OpenAI Codex**：优先识别运行时环境变量 `CLAUDE_SESSION_ID` / `CODEX_THREAD_ID`；若未设置，则按当前项目工作目录（`cwd`）自动优先置顶同目录会话，同时在下拉列表中保留其他目录的并发活跃窗口，随时可一键切换。
</details>

<details>
<summary><strong>2. 如果本机是 Node.js 20（没有内置 <code>node:sqlite</code>），Codex 支持会报错吗？</strong></summary>

完全不会。`node:sqlite` 采用零依赖按需延迟加载；在 Node 20 环境中会自动且静默地回退到扫描 `~/.codex/sessions/*.jsonl` 与 `archived_sessions/*.jsonl`，绝不会崩溃或要求编译原生模块。升级到 **Node.js 22+** 即可自动开启对 `state_5.sqlite` / `thread_history_1.sqlite` 的只读索引加速。
</details>

<details>
<summary><strong>3. 为什么新上线的模型没有立刻出现在下拉框里？</strong></summary>

为保证侧边栏毫秒级打开，插件会缓存模型目录。点击 **⚙️ 阈值设置** 中模型下拉框右侧的 **↻ 扫描** 按钮即可强制重新扫描当前环境的实时模型；即使某些预览模型尚未进入列表，也可以选择 `✎ 手动输入自定义模型 ID…` 直接使用。
</details>

<details>
<summary><strong>4. 交接文档和配置文件保存在哪里？卸载会删除它们吗？</strong></summary>

- **Antigravity**：`~/.gemini/antigravity/plugin_data/context-handoff/`
- **OpenAI Codex**：`${CODEX_HOME:-~/.codex}/plugin-data/context-handoff/`（自动支持 `CODEX_HOME`）
- **Claude Code**：`${CLAUDE_CONFIG_DIR:-~/.claude}/plugin-data/context-handoff/`（自动支持 `CLAUDE_CONFIG_DIR`）
- 如开启 `saveWorkspaceCopy`，还会在工作区写入 `.context-handoff/HANDOFF.md`。

运行 `node install.mjs --uninstall` 默认**保留**你的历史交接文档与配置；只有显式加上 `--purge-data` 时才会一并清理。
</details>

<details>
<summary><strong>5. 对话被后台静默压缩（Silent Compaction）后，插件会怎么处理？</strong></summary>

插件会自动完成两件事：
1. **静默压缩雷达**（`alertOnSilentCompaction: true`）会立刻捕获异常骤降（自动过滤 `/rewind` 回退与手动 `/compact`），弹出醒目横幅展示 `from → to（-pct%）` 与 `/rewind` 救回建议，并给出 **一键下调预警阈值** 按钮（例如 `172k → 136k` 或手动设为 `128k`），帮助你在后续对话中抢在静默压缩之前主动无损交接。
2. 监测脚本会自动重置 `lastPromptedAtTokens`，确保后续上下文再次增长逼近阈值时正常触发预警。
</details>

---

## 更新日志

完整版本记录请查看 [CHANGELOG.md](./CHANGELOG.md)。

## 参与贡献 & 许可

欢迎提交 Issue 与 Pull Request，请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

本项目基于 [MIT License](./LICENSE) 开源。
