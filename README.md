# antigravity-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Stdio-purple.svg)](https://modelcontextprotocol.io/)

**[English](./README.en.md)** | **[架构细节](./docs/ARCHITECTURE.md)**

一个轻量级 **MCP Server**，把外部 **Gemini（任务模式）** 的深度思考、架构与代码生成能力接入 **Antigravity / Cursor / Windsurf / Claude**，由外部池负责思考与出码，本地 Agent 负责落盘、构建与测试，大幅节省本地 Coding Agent 额度。

## 核心能力

- **外脑思考 + 本地执行**：默认调用 Gemini 网页端 **任务模式（Gemini 4 Neon / High）** 输出完整代码与命令，本地 Agent 直接写文件并验证。
- **多池接力与本地兜底**：单池剩余估算额度 `< 10` 或触发限流时，自动打包 `HandoffPacket` 无损接力至下一可用池（支持按需开启 AI Studio 网页版、免费 API、赠金 API），全部耗尽后平滑回退本地 Agent。
- **拉取网页对话即执行**：支持 `pool_pull_latest`，你在 Gemini 网页/桌面端手动聊完代码后，可直接让本地 Agent 抓取最新回复并执行（零额外配额消耗）。
- **零 API Key 开箱即用**：基于 `playwright-core` 复用本机 Chrome / Edge，持久化保存 Google 登录态；内置跨进程文件锁、防自毒化限流识别与 `data/.gitignore` 防泄漏保护。

---

## 快速开始

前置条件：**Node.js >= 20** + **Chrome / Edge**

### Windows 零命令行
1. 下载或克隆本仓库后，双击 **`一键安装配置.bat`**。
2. 在弹出的浏览器中登录 Google 账号，登录后直接关闭该浏览器窗口（或按回车）。
3. 重启一次 Antigravity 即可开始使用。

### 命令行（Windows / macOS / Linux）
```bash
git clone https://github.com/xyz0218xy-ops/antigravity-mcp.git
cd antigravity-mcp
npm install && npm run quickstart
```
支持其他客户端：`npm run quickstart -- --client cursor`（可选 `windsurf` / `claude` / `print`）。

### 手动配置示例（`mcp_config.json`）
```json
{
  "mcpServers": {
    "gemini-pool": {
      "command": "node",
      "args": ["/path/to/antigravity-mcp/dist/index.js"]
    }
  }
}
```

---

## MCP 工具列表

| 工具 | 说明 |
| :--- | :--- |
| `pool_think` | 派发深度思考/架构/代码生成任务（支持 `session_id` 多轮记忆与自动接力） |
| `pool_pull_latest` | 拉取 Gemini / AI Studio 网页端最新一条回复（不耗额外配额）供本地执行 |
| `pool_quota_status` | 查看各额度池剩余次数、冷却状态与当前通道 |
| `pool_quota_calibrate` | 手动校准剩余额度、每日上限、阈值或清除冷却 |
| `pool_handoff_inspect` | 查看指定 `session_id` 的历史轮次与交接包 `HandoffPacket` |
| `pool_browser_login` | 唤起持久化浏览器窗口进行 Google 登录 |
| `pool_detect_env` | 检测浏览器、Gemini 桌面端、Node 环境与当前启用池 |

---

## 可选配置与常用命令

首次运行会自动生成 `config.json`（已忽略，不会提交到 Git）：
- **默认策略**：仅开启 `gemini` 网页池（任务模式），`aistudio` 与 API 池（`aistudio_api` / `bonus_api`）默认 `enabled: false`，可按需开启组成最多 4 级外部池接力。
- **常用 CLI**：`npm run doctor`（环境自检）、`npm run status`（额度与会话状态）、`npm run login`（重新登录）。

## License

[MIT](./LICENSE)
