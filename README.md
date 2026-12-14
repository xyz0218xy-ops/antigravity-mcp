# gemini-pool-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-Stdio-purple.svg)](https://modelcontextprotocol.io/)

**[English Documentation (README.en.md)](./README.en.md)** | **[架构与设计详解 (docs/ARCHITECTURE.md)](./docs/ARCHITECTURE.md)**

`gemini-pool-mcp` 是一个开箱即用的 **多池接力思考路由器（Model Context Protocol Server）**。它将三个彼此独立的额度池串联成一条自动化“外脑思考 + 本地动手”流水线：

1. **池 1：Google AI Studio 网页端**（`aistudio.google.com` —— 独立免费/开发者额度池）
2. **池 2：Gemini 桌面应用端 / Gemini 网页端**（`gemini.google.com` / Chrome 侧边栏 / 桌面端 —— 共用同一份基础配额池）
3. **池 3：本地 Coding Agent 兜底执行**（Antigravity / Cursor / Windsurf / Claude Code —— 独立工程额度池，具备直接读写代码、执行终端命令与测试的能力）

---

## 核心特性

- **外脑规划 + 本地执行分工**：接收到开发任务时，先把复杂推理与方案规划路由给外部池子思考，拿到结构化执行方案后再交给本地 Agent 写代码、跑测试，大幅节省本地 Agent 宝贵额度。
- **`>= 10` 安全阈值与无损接力（Relay Handoff）**：
  - 每次派发前检查本地配额账本，仅当剩余估算额度 `>= 10`（可配置）时派发新思考任务；
  - 多轮推理中若某池额度跌破 `10` 或网页端实时触发限流提示，自动生成结构化交接棒 `HandoffPacket`（已完成结论、待解决点、下一步推导），**双向无缝接力**（AI Studio ⇄ Gemini）；
  - 当两个外部池子都不足或不可用时，携带已完成的阶段性思考摘要平滑降级回本地 Agent（`fallback_to_antigravity`），绝不丢失半路思考成果。
- **跨平台 & 零 API Key 开箱即用**：
  - 支持 **Windows / macOS / Linux**，复用本机已安装的 Chrome / Edge / Brave / Chromium（基于 `playwright-core`，无需额外下载几百 MB 浏览器内核）。
  - 自动检测本机 **Gemini 桌面应用端**（如桌面快捷方式 `Gemini.lnk` 或应用目录），若开启调试端口则直连桌面端（绝不在请求结束时误关你的桌面窗口），否则自动无感回退到持久化浏览器标签页。
- **多窗口共享与防误判加固**：
  - **多 IDE 窗口安全**：内置跨进程文件锁（死锁 PID 自动回收）与持久化浏览器 CDP 共享、配额账本外部变更实时热同步。
  - **防“自毒化”限流误判**：仅扫描真实 UI 弹窗/告警横幅，显式排除对话气泡与代码块——即使你的代码或提问里包含 `429`、`rate limit`、`quota exceeded` 等字样，也绝不会误判为账号限流。
  - **Cookie 防泄漏双保险**：运行时目录 `data/` 自动写入二级 `.gitignore`（`*`），防止误将浏览器登录态提交到 Git。

---

## 工作流架构图

```mermaid
flowchart TD
    A["用户向本地 Agent (Antigravity 等) 提需求"] --> B["Agent 提取精简本地上下文并调用 MCP: pool_think"]
    B --> C{"检查池1: AI Studio 剩余 >= 10?"}
    C -- "是" --> D["AI Studio 网页版深度思考"]
    C -- "否" --> E{"检查池2: Gemini App/Web 剩余 >= 10?"}
    D --> F{"思考未完且跌破 10 / 触发限流?"}
    F -- "否 (STATUS: DONE)" --> K["返回可执行方案给本地 Agent"]
    F -- "是, 触发交接" --> G["生成压缩交接包 HandoffPacket"]
    G --> E
    E -- "是" --> H["Gemini 桌面端/网页端续接思考"]
    H --> I{"思考未完且跌破 10 / 触发限流?"}
    I -- "否 (STATUS: DONE)" --> K
    I -- "是, 反向接力" --> J{"池1 AI Studio 可用?"}
    J -- "是" --> D
    J -- "否" --> M["返回 fallback_to_antigravity + 已有摘要"]
    E -- "否" --> M
    M --> N["本地 Agent 基于已有摘要补完思考并执行"]
    K --> O["本地 Agent 修改代码、运行测试与验证"]
```

---

## 新手小白极简安装（全程不用记命令！）

**前置条件**：电脑上有 [Node.js (>=20)](https://nodejs.org/) 和 Chrome / Edge 浏览器。

### 方式 A：Windows 小白零命令行（双击搞定）
1. 下载本项目压缩包并解压（或 `git clone` 下来）。
2. 直接双击文件夹里的 **`一键安装配置.bat`**。
   - 它会自动帮你装依赖 → 编译 → 检查环境 → 自动备份并把 MCP 和全局规则写进 Antigravity → **自动弹出浏览器窗口**。
3. 在弹出的浏览器里登录你的 Google 账号，**登完直接点右上角 `X` 关掉该浏览器窗口**（或按回车）。
4. **重启一次 Antigravity** —— 彻底搞定！以后就像平时一样直接聊天即可！

### 方式 B：命令行一条指令搞定（Windows / macOS / Linux 通用）
```bash
git clone https://github.com/xyz0218xy-ops/antigravity-mcp.git
cd antigravity-mcp
npm install && npm run quickstart
```
*(或者在 macOS / Linux 下直接运行 `bash quickstart.sh`。)*

### 其他 AI 编辑器一键接入（Cursor / Windsurf / Claude Desktop）
```bash
npm run quickstart -- --client cursor
npm run quickstart -- --client windsurf
npm run quickstart -- --client claude
npm run setup -- --client print   # 仅打印当前电脑的 JSON 配置片段供手动粘贴
```

---

## MCP 工具一览

| 工具名 | 功能说明 |
| :--- | :--- |
| `pool_think` | **核心思考入口**：支持 `task`、`context`、`session_id`（多轮会话记忆与续接）、`preferred_pool`、`force_handoff` |
| `pool_pull_latest` | **拉取最新对话并执行**：从 Gemini 网页/桌面端同步记录抓取最新一条回复（不耗额外思考配额），交给本地 Agent 落盘执行 |
| `pool_quota_status` | 查看 AI Studio 与 Gemini 各池当前估算剩余额度、冷却状态、交接阈值与桌面端/网页端通道 |
| `pool_quota_calibrate` | 手动校准某池的剩余额度（`remaining`）、每日上限（`daily_limit`）、阈值（`threshold`）、一键满血重置（`reset_usage`）或清除冷却 |
| `pool_handoff_inspect` | 查看指定 `session_id` 的完整多轮思考历史与 `HandoffPacket`，或列出最近会话 |
| `pool_browser_login` | 在 IDE 内直接唤起持久化浏览器窗口进行手动登录 |
| `pool_detect_env` | 检测本机操作系统、Node 版本、浏览器路径、Gemini 桌面端快捷方式及 CDP 状态 |

---

## 命令行运维工具（CLI）

除了作为 MCP Server 被客户端通过 `stdio` 调用外，你也可以随时在终端管理它：

```bash
npm run doctor                 # 环境、浏览器、桌面端、账本健康度自检
npm run status                 # 查看各池当前剩余额度与最近 5 次接力会话
npm run login                  # 打开持久化浏览器登录 AI Studio + Gemini
npm run login -- aistudio      # 仅打开 AI Studio 登录页
npm run setup -- --dry-run     # 预览将写入的 MCP 配置而不修改磁盘
```

---

## 可选：直连 Windows Gemini 桌面应用端

默认情况下：
- 若未安装 Gemini 桌面端，自动走持久化浏览器中的 **Gemini 网页端**；
- 若检测到本机安装了 Gemini 桌面端（如桌面 `Gemini.lnk` 或 `%LOCALAPPDATA%\Google\Gemini\Gemini.exe`），只要以调试端口启动桌面端，`gemini-pool-mcp` 就会优先通过 CDP 直连桌面端：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\launch-gemini-app-debug.ps1
```
*(如果桌面端已在无调试端口状态下运行，MCP 不会强杀或重启你的窗口，而是无感回退到 Gemini 网页端，两者共用同一份配额池。)*

---

## 可选进阶：按需开启“免费 API 池”与“赠金 API 池”（默认关闭）

为了兼顾**纯白嫖网页版用户**与**手里有 API Key / 云赠金的开发者**，系统内置了 **4+1 多池可插拔架构**，且**两个 API 池默认均为 `enabled: false`（严格显式开关，绝不会偷偷读取你电脑上的其他环境变量或产生意外账单）**：

| 池子 ID | 默认状态 | 适用额度类型 | 核心能力 |
| :--- | :--- | :--- | :--- |
| `aistudio_api` | **`false`（默认关）** | AI Studio 免费层 API Key | 免开浏览器、极速响应；支持填多把免费 Key 自动轮询，单 Key `429` 秒切下一把 |
| `bonus_api` | **`false`（默认关）** | Google Cloud \$300 赠金 / 活动体验金 / 第三方赠送 API | 支持 `"gemini"` 与 `"openai"`（兼容任意 OpenAI 格式接口）双协议；支持 `totalQuotaLimit` 总次数硬熔断防扣费 |
| `aistudio` | **`false`（按需开启）** | AI Studio 网页版独立池 | 零 API Key，复用本地持久化登录态 |
| `gemini` | **`true`（默认优先）** | Gemini 桌面端 / 网页版池 | 默认开启**任务模式 + Gemini 4 Neon (High)**；自动检测桌面端 CDP，不可用无感回退网页端 |
| `antigravity` | **始终兜底** | 本地 Coding Agent 独立池 | 所有已启用的外部池子耗尽后接管剩余推理并直接改代码执行 |

### 如果别人想启用 API 池，只需改 `config.json`：

```json
{
  "priority": ["aistudio_api", "bonus_api", "aistudio", "gemini"],
  "pools": {
    "aistudio_api": {
      "enabled": true,
      "apiKeys": ["AIzaSy_FREE_KEY_1", "AIzaSy_FREE_KEY_2"],
      "model": "gemini-2.5-pro",
      "dailyLimit": 100
    },
    "bonus_api": {
      "enabled": true,
      "protocol": "gemini",
      "apiKeys": ["AIzaSy_TRIAL_CREDIT_KEY"],
      "model": "gemini-2.5-pro",
      "dailyLimit": 200,
      "totalQuotaLimit": 500
    }
  }
}
```
- **不想用 API 或 AI Studio**：保持默认即可，调度链为纯 Gemini 任务模式 `gemini (任务模式) -> antigravity`。
- **想开启双网页接力**：在 `config.json` 将 `pools.aistudio.enabled` 设为 `true`，即可形成 `gemini <-> aistudio -> antigravity` 双向接力。
- **别人想全开四级接力**：按上面开启后，调度链自动变为 `免费 API -> 赠金 API (到 500 次自动熔断锁死) -> AI Studio 网页版 -> Gemini 桌面/网页版 -> Antigravity`！
- **别人甚至不想开浏览器**：可以把 `aistudio.enabled` 和 `gemini.enabled` 设为 `false`，变成纯无头 API 接力路由器。

---

## 自定义配置与网页改版热修复

首次运行会自动从 [`config.example.json`](./config.example.json) 生成本地 `config.json`（已被 `.gitignore` 忽略，互不污染）：

- **`priority`**：默认 `["aistudio_api", "bonus_api", "gemini", "aistudio"]`（按需启用哪个池就走哪个，默认仅启用 `gemini`）。
- **`handoffThreshold`**：默认 `10`（剩余额度 `< 10` 时停止接新任务并触发交接总结）。
- **`pools.aistudio.dailyLimit` / `pools.gemini.dailyLimit`**：本地账本每日估算上限（默认 `100` / `50`），可根据你账号层级自由调整。
- **`selectors`（零编译热修复）**：如果未来 Google 更新了 AI Studio 或 Gemini 的网页 DOM Class/属性，**无需修改任何 TypeScript 代码**，直接在 `config.json` 的 `selectors.aiStudio` / `selectors.gemini` 数组最前面插入新的 CSS 选择器即可立即恢复。
- **环境变量覆盖**：支持 `GEMINI_POOL_CONFIG`（自定义配置文件路径）、`GEMINI_POOL_DATA_DIR`（自定义数据与浏览器配置目录）、`GEMINI_POOL_BROWSER_PATH`（指定浏览器路径）、`GEMINI_POOL_HEADLESS=1`。

---

## 常见问题（FAQ）

1. **为什么默认 `headless: false`（有界面浏览器）？**
   Google 的 AI Studio 与 Gemini 网页端对无头浏览器（Headless Chromium）有较严格的风控拦截。使用有界面的独立持久化窗口稳定性最高，你只需把它最小化放在后台即可。
2. **如果某天网页端提前提示限额，账本还显示剩 30 次怎么办？**
   `web-runner` 会实时监测网页上的限流提示横幅，一旦捕获会**立即自动将该池剩余额度归零并进入冷却期**，同时无缝切换到另一池子继续完成你当前的思考任务。你也可以随时通过 `pool_quota_calibrate` 手动调整数字。
3. **把项目上传/Fork 到 GitHub 会泄漏我的 Google 登录状态吗？**
   不会。根 `.gitignore` 已排除 `data/`、`browser-profile/` 和 `config.json`，且程序初始化时会自动在 `data/.gitignore` 中写入二次拦截规则 `*`。上传前仍建议执行一次 `git status` 确认。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。欢迎提交 Issue 与 PR！
