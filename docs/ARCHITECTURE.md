# Architecture & Design Philosophy

## 1. Problem & Design Philosophy

Modern AI coding workflows involve two distinct workloads:
1. **Heavy Architectural Reasoning & Planning** (token-intensive, read-only analysis)
2. **Local Workspace Execution** (editing files, running compilers/tests, inspecting git diffs)

Google provides separate quota pools across **Google AI Studio (Free API & Web)**, **Cloud Trial / Bonus API Credits**, **Gemini App / Web**, and coding agents such as **Antigravity**. `gemini-pool-mcp` decouples reasoning from execution through MCP: by default it runs in **100% Web-Only mode** (`aistudio` web -> `gemini` app/web -> `antigravity`), while offering strictly opt-in `aistudio_api` (multi-key free API) and `bonus_api` (`gemini` or `openai` protocol with optional `totalQuotaLimit` hard budget cap) pools for users who want a 4-stage relay.

### Core Principles
- **Zero Lost Work**: Every quota threshold crossing, live rate-limit interruption, or transient UI glitch preserves partial progress inside a `HandoffPacket` and hands off cleanly.
- **Human-in-the-Loop Auth Compliance**: Authentication and human verification gates are strictly manual via `npm run login` / `pool_browser_login`. No credential scraping, cookie theft from system profiles, or anti-bot bypassing.
- **Hot-Patchable Resilience**: Web UIs evolve. All DOM selectors and quota alert phrases live in `config.json` so users can patch selector changes in seconds without recompiling TypeScript.
- **Multi-Process Safety**: Real developers open multiple IDE windows. Every stateful component (`QuotaLedger`, `SessionStore`, `BrowserManager`) coordinates safely across OS processes.

---

## 2. Directory Layout

```text
gemini-pool-mcp/
├── src/
│   ├── index.ts                      # Dual entry: MCP Stdio Server (default) & CLI dispatcher
│   ├── cli.ts                        # Cross-platform CLI: setup, login, doctor, status
│   ├── config.ts                     # Portable config loader + env expansion + browser auto-detect
│   ├── logger.ts                     # Strict stderr-only structured logger (protects stdio JSON-RPC)
│   ├── types.ts                      # Domain types, HandoffPacket, and typed pool error hierarchy
│   ├── quota/
│   │   └── ledger.ts                 # Atomic JSON quota ledger + mtime multi-process sync + auto-reset
│   ├── router/
│   │   ├── orchestrator.ts           # Bidirectional relay state machine & failover engine
│   │   ├── prompts.ts                # Initial, follow-up, handoff-summary, and resume prompt builders
│   │   └── session-store.ts          # Multi-turn session & HandoffPacket persistence
│   ├── browser/
│   │   ├── browser-manager.ts        # Shared persistent Chromium + non-destructive Desktop App CDP
│   │   └── file-lock.ts              # Cross-process atomic file lock with dead-PID recovery
│   └── providers/
│       ├── base.ts                   # ThinkingProvider interface
│       ├── web-runner.ts             # Shared Playwright runner + anti-self-poisoning quota classifier
│       ├── aistudio-web.ts           # Pool 1: AI Studio Web adapter
│       ├── gemini-web.ts             # Pool 2: Gemini Desktop App (CDP) / Gemini Web adapter
│       └── gemini-app-detector.ts    # Cross-platform Desktop App & CDP port detector
├── rules/
│   └── AGENTS.md                     # Companion rule instructing agents to call pool_think first
├── scripts/
│   ├── install-to-antigravity.ps1    # Windows PowerShell wrapper around `setup` CLI
│   └── launch-gemini-app-debug.ps1   # Helper to launch Gemini Desktop App with CDP port
└── tests/                            # Node test runner unit, adversarial, hygiene & stdio smoke tests
```

---

## 3. State Machine & Error Semantics

| Failure / Signal | Quota Impact | Orchestrator Action |
| :--- | :--- | :--- |
| `STATUS: DONE` (`remaining >= threshold`) | `-1` | Return `completed` (`latestThinking` + `thinkingOutput`) |
| `STATUS: DONE` (`remaining < threshold`) | `-1` | Return `completed` + pre-snapshot lightweight `HandoffPacket` for next turn |
| `STATUS: CONTINUE` & `remaining < threshold` | `-1` (think) `-1` (summary) | Summarize into `HandoffPacket` -> switch to next eligible pool |
| `PoolQuotaExhaustedError` (live banner) | `remaining = 0` + cooldown | Capture `partialText` into `HandoffPacket` -> switch to next eligible pool |
| `PoolAuthRequiredError` (sign-in / gate) | `0` (untouched) | Try other external pool; if none available, return `auth_required` |
| `PoolTransientError` (DOM / timeout) | `0` (untouched) | Record diagnostic signal -> fail over to other pool -> fallback to Antigravity |
| All external pools `< threshold` | `0` | Immediately return `fallback_to_antigravity` with any existing `HandoffPacket` |
