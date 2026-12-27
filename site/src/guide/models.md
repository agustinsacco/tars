---
title: Models
heading: Choose a model
description: Sign in to a provider with a subscription or a key, run a local model, and set how hard it thinks.
group: Know
order: 10
---

TARS works with the model you already use. You can change it at any time without losing your conversation or memory.

```sh
tars model
```

The command asks for a provider, helps you sign in, and shows the models that your account offers. Then restart TARS:

```sh
tars restart
```

## Sign in

| You have                   | Choose                                         |
| -------------------------- | ---------------------------------------------- |
| A ChatGPT Plus or Pro plan | `openai-codex`, then sign in in your browser   |
| A Claude Pro or Max plan   | `anthropic`, then sign in in your browser      |
| GitHub Copilot             | `github-copilot`, then sign in in your browser |
| An API key                 | Your provider, then paste the key              |
| Your own server            | `local`, then enter its address                |

Your provider decides which plans may be used this way and what it costs. Check its terms.

```sh
tars auth status
```

```sh
tars auth login anthropic
```

```sh
tars auth logout anthropic
```

Sign-ins stay on your machine, in a file that only you can read.

## Run a local model

Any server with an OpenAI-compatible API works, for example Ollama, llama.cpp, vLLM or LM Studio. If all your models are local, what you say to TARS doesn't go to a model provider.

1. Start your server and note its address, for example `http://127.0.0.1:11434/v1` for Ollama.
2. Run `tars model` and choose **local**. TARS lists the models it finds there.
3. Enter the real context size of the model. A number that is too high makes requests fail.

Choose a model that is good at calling tools, with at least 32,000 tokens of context. TARS depends on tools for almost everything.

If your model can read pictures, set `piSupportsImages` to `true` in `config.json`.

## Set how hard it thinks

```sh
tars model --provider openai-codex --model <id> --thinking medium
```

More thinking gives better answers to hard questions and slower ones to easy questions. `medium` is a good start.

## Use a second model for background work

Scheduled work, Pulse and the check for new facts can use another model, for example a cheaper one. Write it as `provider/model` in `config.json`, for a provider you're signed in to:

```json
{
    "models": {
        "background": "google/gemini-2.5-flash",
        "summarizer": "google/gemini-2.5-flash"
    }
}
```

TARS limits itself to 14 requests a minute with a remote provider. Change `maxRPM` if your plan allows more. A model on your own network has no limit.
