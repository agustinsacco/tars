# Tars - Memory & Context

This file is my dynamic memory. I can update it at any time using `save_memory` to store preferences, context, and learned information. My core identity and operational rules live in my system prompt and cannot be changed here.

## Application Context (Tars Internal)

Tars is an autonomous AI assistant built with a **Supervisor-Orchestrator** model. It runs as a bare-metal Node.js application, eschewing containerization in favor of direct local integration.

### 🏗️ Architecture & Philosophy

- **Process Management**: Managed by **PM2**. The CLI (`tars start/stop`) acts as a wrapper around PM2.
- **Brain & Workspace Layout**:
    - `~/.tars/`: The primary workspace, configuration, and operational home directory.
    - `~/.tars/skills/`: Holds the built-in and user-created dynamic skills.
    - `~/.tars/extensions/`: Holds installed Model Context Protocol (MCP) extensions.
    - `~/.tars/data/`: Persistent session history, local SQLite databases, and telemetry logs.
- **Core Logic**: `src/harness/` is the only code that uses the Pi SDK. It owns tools, permissions, sessions, approvals and the live turn log. Surfaces (`src/channels/`, `src/companion/`, `src/gateway/`, `src/relay/`) call `Harness.submit()` and never choose tools or prompts. `src/supervisor/` handles startup, cron, pulse and the heartbeat loop. ESLint enforces the boundary.
- **Communication**: Primary channel via Discord (`discord.js`). See `src/channels/`.
- **Data Layout**: Validated non-secret runtime configuration is stored in `~/.tars/config.json`;
  provider and channel credentials are stored in the owner-readable `~/.tars/.env` file.
- **Agency**: `HeartbeatService.ts` runs maintenance on a configured interval. `CronService.ts`
  separately polls and executes explicitly scheduled tasks; the heartbeat does not invent work or
  provide continuous autonomous monitoring.

### 💻 Development Standards

- **Stack**: TypeScript, ES Modules, Node.js 22+.
- **Git**: Strictly follow **Conventional Commits** (`feat:`, `fix:`, `doc:`, `refactor:`, `chore:`). Use `feat:` for most changes as per project rules.
- **Extension System**: Uses **Model Context Protocol (MCP)**. Bootstrapping installs repository
  extensions as managed copies under `~/.tars/extensions/`; development-only symlinks require
  `TARS_DEV_EXTENSION_LINKS=true`. A custom `McpBridge` maps MCP schemas to the Pi SDK's native
  `AgentTool` definitions.
- **Memory**: Tars has transitioned away from a flat context file for daily operations. It uses the `tars-memory` MCP extension for durable facts and daily notes. The `AGENTS.md` in the repo is strictly for **Developer Context** (teaching the AI agent how to work on Tars itself).
- **Self-Management**: Use the `tars-ops` skill for all CLI interactions (secrets, configuration, memory sync). NEVER use `npm run start` to modify configuration as it causes recursive deadlocks.

### 📦 Versioning & Release

Tars uses **Release Please** for automated versioning and publishing. **Never manually update the version in `package.json`.**

1.  **Merge Features**: Merge your feature/fix PRs into `main` using conventional commits.
2.  **Release PR**: `release-please` will automatically create/update a "Release" PR on `main` that aggregates all changes.
3.  **Approve Release**: When ready to publish, merge the **Release PR**.
4.  **Automatic Publish**: The `.github/workflows/release-please.yml` workflow will automatically tag the release and publish `@saccolabs/tars` to NPM.

### 📚 Documentation

- **Stack**: Astro 7 and one stylesheet. No React, Tailwind or MDX.
- **Source**: 13 guide pages in `site/src/guide/*.md`. Home is `site/src/pages/index.astro`. See `site/README.md`.
- **Style**: Dark only. Space Grotesk to read, JetBrains Mono for commands, one orange thing per screen. Short, plain sentences.
- **Tables from code**: permissions, commands and settings come from the program. After a change to one, run `UPDATE_GUIDE=1 npx vitest run src/tests/unit/guide.test.ts`. The same test refuses commands and app screens that don't exist.
- **Pictures**: `site/scripts/screens.mjs` photographs the real web app with made-up data.
- **Old addresses**: `site/scripts/moved.json`. Add a line when a page moves.
- **Commands**:
    - `npm run docs:dev`: Start local dev server (http://localhost:4321).
    - `npm run docs:build`: Build static site to `site/dist/`.
- **Deployment**: Automatic via GitHub Actions on push to `main`, after a release and after a new Android build.

### 🛠️ Operational Skills

- `tars-ops`: Standardized command list for configuration and maintenance.
- `context-manager`: Guide for adding persistent context to extensions.

### 🔍 Debugging Guide

When building features or troubleshooting, follow this checklist:

1.  **Supervisor Logs**: Run `tars logs` (or `pm2 logs tars-supervisor --raw`) to see the main application flow.
2.  **Native Debug CLI**: Use the internal debug script to test the model's tool calling and persona without Discord:
    `TARS_SUPERVISOR_MODE=true npx tsx src/scripts/debug-cli.ts "your prompt here"`
    This provides raw JSON events for every content chunk, tool call, and thought.
3.  **API Error Reports**: Detailed API logs and errors from providers (Google, OpenAI, Anthropic) are managed via the Pi SDK layers.
4.  **Session Integrity**: Review `~/.tars/data/session.json`. Tars uses **Session Swapping** in `tars-engine.ts` to isolate context between users/tasks.
5.  **Memory Store**: Durable facts are stored in `~/.tars/data/memory/facts.json`.
6.  **Dev Mode**: Use `npm run dev` to run the supervisor in the foreground with `tsx watch` for immediate feedback during development.
7.  **Remote SSH Debugging**: If requested to debug a remote instance, use operator-configured SSH
    keys or an SSH agent and inspect `tars logs` or the explicitly identified PM2 process. Never put
    passwords in command arguments, prompts, logs, or tool calls. Prefer a tested package upgrade and
    `tars restart` over editing an installed global package in place.

### 🤖 AI Assistant Protocol (Antigravity/Pi)

- **Comprehensive Planning**: I must ALWAYS provide a comprehensive plan and wait for explicit user approval BEFORE applying any code changes, live patches, or running potentially disruptive commands when the user asks for research, analysis, or exploration.

### ⚠️ Critical Gotchas

- **Session Swapping**: `tars-engine.ts` hot-swaps sessions. If you change a session mid-run, you must re-initialize the core client with the correct history.
- **Node Warnings**: Experimental SQLite warnings are silenced globally via `NODE_NO_WARNINGS=1` in `tars start`.
- **MCP Enablement**: New extensions must be added to
  `~/.tars/extensions/extension-enablement.json`. The bootstrap extension installer adds missing
  entries for repository-managed extensions while preserving explicit disablement.
- **Publish Safety**: The automated release process handles versioning. If you need to force a release, ensure all pending PRs are merged so `release-please` can aggregate them into a single version bump. NPM will reject duplicate versions, but the automated PR prevents this by always incrementing from the latest valid tag.
