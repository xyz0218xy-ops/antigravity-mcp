# Contributing to gemini-pool-mcp

Thank you for helping improve `gemini-pool-mcp`!

## Local Development Setup

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/<your-username>/gemini-pool-mcp.git
   cd gemini-pool-mcp
   npm install
   ```
2. Build and run the full test suite:
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

## Important Engineering Rules

1. **Never Write to `stdout` in MCP Server Code**:
   - MCP uses `stdout` exclusively for JSON-RPC framing. Every log statement inside `src/` (except human CLI subcommands in `src/cli.ts`) **must** use `logger` (`console.error` / `stderr`).
2. **Zero Personal Paths or Secrets**:
   - Never hardcode machine-specific paths (e.g., `C:\Users\<name>\...` or `/Users/<name>/...`) in code, `config.example.json`, scripts, or docs. Our automated `repo-hygiene.test.ts` enforces this in CI.
   - Never commit `config.json` or anything under `data/`.
3. **Compliance & Respect for Platform Boundaries**:
   - Do not add code that automates password entry, scrapes encrypted cookies from a user's primary system browser profile, or attempts to solve/bypass CAPTCHAs or anti-bot challenges.
4. **Updating Web Selectors**:
   - When Google updates AI Studio or Gemini Web DOM structures, update the default selector priority list in both `config.example.json` and `src/config.ts` while keeping previous selectors as fallbacks where safe.

## Pull Request Workflow

1. Create a feature branch (`git checkout -b feat/your-feature` or `fix/your-fix`).
2. Add or update unit tests in `tests/` covering your change.
3. Run `npm test` and `npm run doctor` locally.
4. Open a Pull Request filling out the PR template checklist.
