---
layout: ../../layouts/DocLayout.astro
title: Engine
description: The Pi SDK adapter for model messages, tools, events, and history.
section: Architecture
---

`TarsEngine` is part of the harness, the only code that uses the Pi Agent SDK. It initializes the configured provider,
loads the active history and system instructions, exposes authorized MCP tools, and streams typed
events for text, status, tool calls, tool results, images, errors, and usage.

## Request flow

1. A surface submits a message and its validated attachments. The host sets who it is from.
2. The supervisor gives the turn its place in the owner lane.
3. The session manager performs token-aware preflight compression when required.
4. The engine sends the request to the configured provider. Each tool call passes the
   [permission table](/capabilities/security) before it runs.
5. Redacted progress goes to the turn log, which every surface follows.
6. History and session usage are saved atomically before the lock releases.

## Model selection

The engine can use supported cloud providers or an OpenAI-compatible base URL. Provider and model
configuration is validated before startup. A custom endpoint is responsible for correctly
implementing the expected protocol and context limits.

Tool output remains untrusted model input. Extension enablement and OS policy—not the model—define
which capabilities are available.
