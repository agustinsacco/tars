---
layout: ../../layouts/DocLayout.astro
title: Setup Wizard
description: Configure a model and identity before pairing your phone or browser.
section: Get Started
---

Run the interactive wizard after [installation](/getting-started/installation). For an existing
home, review [migration](/getting-started/migration) and stop the supervisor first:

```bash
tars setup
```

## Model provider

The first step offers providers in the pi model registry (OpenAI Codex/ChatGPT, Anthropic,
OpenAI, Google, GitHub Copilot, OpenRouter, and more) plus local and custom OpenAI-compatible
endpoints. For the selected provider the wizard shows which sign-in methods exist and whether you
are already signed in:

- **OAuth** — where supported, open a browser sign-in and store the token in `~/.tars/auth.json`.
- **API key** — registry keys entered here go in `~/.tars/auth.json`.
- **Environment** — some providers use an existing environment variable or cloud SDK profile.
- **Import from pi** — if you already signed in with the standalone `pi` CLI, the wizard offers to
  copy that credential.

The wizard discovers candidate models. A listing or sign-in is not proof of entitlement; verify
access, costs and terms with your provider. Reasoning-capable models then ask for a thinking level
(`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; `medium` is suggested). The context window is taken from
the model catalog.

Local and custom endpoints ask for the base URL and an optional key, query the endpoint's `/models`
listing, and fall back to manual model entry when the endpoint does not list models.

Change the provider or model later without repeating the rest of the wizard:

```bash
tars model
tars restart
```

Tars validates and bounds context, compression, rate-limit, and heartbeat values when configuration
loads.

## Optional Discord

Choose **No** for companion-only use. Fresh installs default to off. Review the choice on
existing homes, where a configured bot may already be enabled. If you opt in, provide a Discord bot
token with Message Content intent enabled and your 17–20 digit Discord user ID.
The wizard requires that owner ID and stores it in `config.json`. Tars accepts messages only from
the preconfigured owner; if a migrated configuration has no owner ID, every Discord message is
ignored until you rerun `tars setup` or set `DISCORD_OWNER_ID`. No direct or guild message can claim
ownership. An explicit `channels.discord.enabled: false` keeps the channel disabled even when a
token is configured.

See [Discord](/getting-started/discord) for bot permissions and interaction behavior.

## Identity and dashboard

Choose the host display name and maintenance interval. The companion has its own name, tone and
reply length in Settings. Names do not change permissions or activate the microphone.

The dashboard is optional and disabled by default. Enabling it creates a strong password unless an
existing password already meets the current policy. It binds to `127.0.0.1` by default and refuses to
start with a missing, known-default, or shorter-than-16-character password.

Keep it on loopback. This administrative dashboard is **not** the companion. Do not point your
companion proxy at it.

## Extensions

Setup refreshes the bundled extensions and audits enabled custom MCP policies. If an older custom
extension lacks an explicit environment allowlist, setup opens the guided migration. Review every
suggested variable name; suggestions come from extension source and are not automatically trusted.

You can repeat the read-only check at any time:

```bash
tars extensions audit
```

## Start and verify

For browser or phone access, follow [private HTTPS and pairing](/getting-started/companion)
before starting. That guide covers `tars companion setup`, startup, proxy setup and approval.
For a daemon without the companion, skip the listener setup and run `tars start`. Then check:

```bash
tars status
tars logs
```

`status` confirms the PM2 process and session metrics. Use logs to inspect channel, extension,
heartbeat, or cron startup.
