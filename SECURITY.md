# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 5.x (latest minor) | ✅ |
| 4.x (security fixes) | ⚠️ |
| < 4.0 | ❌ |

## Reporting a vulnerability

Please don't open a public issue.

Report it privately on GitHub (Security tab → "Report a vulnerability"), or email ajaythorat988@gmail.com.

You'll get a reply within 5 working days. Once a fix is released, we publish an advisory and credit you, unless you'd rather stay anonymous.

## In scope

- Code execution, path traversal or command injection through a scanned project's files
- Leaking stored API keys or tokens
- DevCompass changing files beyond what a command documents

## Credential storage note

Tokens saved locally via CLI commands are stored obfuscated under `~/.devcompass/` (or `$DEVCOMPASS_HOME`), not strongly encrypted with an external secret store. Prefer environment variables (`GITHUB_TOKEN`, `NVD_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`) on shared hosts and in CI.
