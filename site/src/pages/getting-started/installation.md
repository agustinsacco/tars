---
layout: ../../layouts/DocLayout.astro
title: Installation
description: Install the host, check companion support and choose how to connect.
section: Get Started
---

## Requirements

- Node.js 22.19 or newer and npm 10.9 or newer, under a dedicated, unprivileged user.
- An eligible [model provider](/cli/models) or compatible local endpoint for conversation.
- For phone and web: a private HTTPS origin you control. For speech: a Linux host with a separate
  [local voice service](/getting-started/voice) and model files. Text works without speech.

The host uses PM2. No Docker, Android build tools or Discord token are required. If you're already
running Tars, **[back up and review migration](/getting-started/migration)** before upgrading.

## Install from npm

```bash
npm install -g @saccolabs/tars
tars --version
tars companion --help
```

These guides describe the companion-capable source tree. The published npm version may differ.
Check that the help lists `setup`, `pair`, `status`, `revoke`, `disable` and `migrate`. If it
doesn't, use a reviewed source revision containing the companion or wait for a compatible package.

## Build from source

From the root of a trusted [Tars checkout](https://github.com/agustinsacco/tars) containing
`apps/web` and `src/companion`, build the host, bundled extensions and private web app together:

```bash
npm ci
npm run ci:extensions
npm ci --prefix apps/web
npm run build
npm pack --ignore-scripts
```

Install the local tarball with `npm install -g ./FILENAME.tgz`, replacing `FILENAME.tgz` with the
exact file printed by `npm pack`. Verify `tars --version` and `tars companion --help` again. This
build includes the web bundle under `dist/web`. The public documentation site is **not** the app.
The Android APK and speech model weights are separate.

## Set up a new home

```bash
tars setup
tars extensions audit
```

The [wizard](/getting-started/setup) creates `~/.tars/` by default, helps you choose a model and
asks whether to enable Discord. Leave Discord and the dashboard off unless you need them. Resolve
any extension policy issues before starting. Protect `.env`, `auth.json` and the entire home.

1. [Configure private HTTPS and pair a browser](/getting-started/companion). This step includes
   `tars companion setup`, [migrate memory](/getting-started/migration), then run `tars start`. Test a typed message first.
2. [Pair the Android preview](/getting-started/android) if you want the native launcher.
3. [Add speech](/getting-started/voice) and test with a non-sensitive phrase.

For a local text-only trial instead, run `tars chat --no-discord` **while the daemon is stopped**.
Exit with Ctrl+C before starting the supervisor. This mode does not run the gateway or scheduler.

## Updates

For an npm installation, `tars update` stages and preflights an available package update and
restarts processes that were active. Review the target version before replacing a source build.
If a custom extension policy blocks preflight, review `tars extensions migrate` and retry.
`tars refresh` rebuilds the dashboard and built-in extensions, not a missing companion bundle.
