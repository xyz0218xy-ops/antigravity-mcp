# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.1.x` | Yes |
| `< 1.1.0` | No |

## Local Credential & Browser Session Safety

`gemini-pool-mcp` stores persistent Google browser session data locally inside `./data/browser-profile` (or `GEMINI_POOL_DATA_DIR`).

To protect users from accidental credential exposure:
1. Both root `.gitignore` and an auto-generated `./data/.gitignore` block `data/`, `browser-profile/`, and `config.json` from Git tracking.
2. The CDP debugging port opened for multi-window persistent browser sharing binds strictly to `127.0.0.1` (`--remote-debugging-address=127.0.0.1`), never `0.0.0.0`.
3. Windows `.lnk` resolution passes file paths via environment variables (`$env:GEMINI_LNK_PATH`) rather than interpolated shell strings to prevent command injection.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as command injection, cross-origin CDP exposure, or credential leakage).

Instead, please use GitHub's **[Private Vulnerability Reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)** feature on this repository (under the **Security -> Advisories** tab) so we can coordinate a fix before public disclosure.
