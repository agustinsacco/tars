---
layout: ../../layouts/DocLayout.astro
title: Configuration
description: Validated sources, precedence, common settings, and local paths.
section: Architecture
---

## Precedence

Tars resolves configuration in this order:

1. values already exported in the process environment;
2. secrets from `~/.tars/.env`;
3. non-secret values in `~/.tars/config.json`;
4. built-in defaults.

Loading `.env` never replaces an already exported value. Configuration files are parsed through a
schema, and numeric intervals, context sizes, thresholds, and rate limits are bounded.

## Common settings

| JSON                                | Environment                         | Purpose                              |
| ----------------------------------- | ----------------------------------- | ------------------------------------ |
| `assistantName`                     | `ASSISTANT_NAME`                    | Display identity                     |
| `piProvider`                        | `PI_PROVIDER`                       | Model provider                       |
| `piModel`                           | `PI_MODEL`                          | Provider model ID                    |
| `piThinkingLevel`                   | `PI_THINKING_LEVEL`                 | Reasoning effort (`off`…)            |
| `piBaseUrl`                         | `PI_BASE_URL`                       | Compatible custom endpoint           |
| `heartbeatIntervalSec`              | `HEARTBEAT_INTERVAL_SEC`            | Maintenance cadence                  |
| `initiative.mode`                   | `TARS_INITIATIVE_MODE`              | Initiative authority mode            |
| `initiative.intervalSec`            | `TARS_INITIATIVE_INTERVAL_SEC`      | Initiative cadence                   |
| `initiative.maxNotificationsPerDay` | `TARS_INITIATIVE_MAX_NOTIFICATIONS` | Attention budget                     |
| `contextWindowTokens`               | `CONTEXT_WINDOW_TOKENS`             | Actual model context limit           |
| `compressionThreshold`              | `COMPRESSION_THRESHOLD`             | Normal compression trigger           |
| `preflightCompressionThreshold`     | `PREFLIGHT_COMPRESSION_THRESHOLD`   | Before-request trigger               |
| `maxRPM`, `maxTPM`                  | `TARS_MAX_RPM`, `TARS_MAX_TPM`      | Model requests and tokens per minute |
| `channels.discord.enabled`          | —                                   | Explicit channel toggle              |
| `channels.discord.ownerId`          | `DISCORD_OWNER_ID`                  | Authorized Discord owner             |
| `channels.laneRelay.enabled`        | —                                   | Lane relay (on with Discord)         |

A remote provider defaults to 14 requests and 900,000 tokens per minute. A model on this machine or your
private network has no limit unless you set one.

Provider credentials belong in `~/.tars/auth.json` through `tars model` or `tars auth login`
(OAuth tokens and API keys), or in `.env` through `tars secret set` for legacy environment
variables and `DISCORD_TOKEN`. Never place them in `config.json`. An explicit
`channels.discord.enabled: false` takes precedence over a configured token.

## Filesystem layout

`TARS_HOME` defaults to `~/.tars/` and contains `config.json`, `.env`, `settings.json`, `system.md`,
`skills/`, `extensions/`, `chats/`, `tmp/`, `logs/`, and `data/`. Task, session, knowledge, facts, and
notes state are under `data/`.

Use `tars companion setup` to configure `companion/listener.json` (private origin, loopback port
and enablement). Companion display preferences live separately in `companion/profile.json`.
`data/gateway/` holds gateway records, `data/memory-ledger.db` holds companion memory and
`voice/sidecar.sock` connects the optional local [voice service](/getting-started/voice). Keep the
home private. A [portable export](/cli/portability) intentionally omits machine-local trust state.

Changing `TARS_HOME` changes the entire installation boundary. Never point it at `/`, the OS home,
a repository, or a directory shared with another running instance.
