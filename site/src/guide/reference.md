---
title: Reference
heading: Every command and setting
description: All TARS commands and settings, the files it uses, and one picture of how it works.
group: Know
order: 13
---

These lists come from the TARS source code.

## Commands

<!-- commands -->

<table class="commands">
<thead><tr><th scope="col">Command</th><th scope="col">What it does</th></tr></thead>
<tbody>
<tr><th scope="row"><code>tars setup</code></th><td data-title="What it does">Choose a model and set the basics, step by step</td></tr>
<tr><th scope="row"><code>tars start</code></th><td data-title="What it does">Start TARS in the background<small><code>--name &lt;name&gt;</code> Name of the process</small><small><code>--role &lt;role&gt;</code> Short note about what this copy is for</small></td></tr>
<tr><th scope="row"><code>tars stop</code></th><td data-title="What it does">Stop TARS</td></tr>
<tr><th scope="row"><code>tars pair</code></th><td data-title="What it does">Pair a phone or a browser. The same as companion pair</td></tr>
<tr><th scope="row"><code>tars companion migrate</code></th><td data-title="What it does">Show what an old memory import would do. Prints only counts<small><code>--apply</code> Import it. The old files stay as they are</small></td></tr>
<tr><th scope="row"><code>tars companion import-history</code></th><td data-title="What it does">Show what importing an old chat session would do. Prints only counts<small><code>--apply</code> Import it into the conversation that your devices show</small><small><code>--acknowledge-private-history</code> Agree that your paired devices will show those old chats</small></td></tr>
<tr><th scope="row"><code>tars companion setup</code></th><td data-title="What it does">Set your private HTTPS address<small><code>--url &lt;origin&gt;</code> The address, for example https://studio.example.ts.net</small><small><code>--port &lt;number&gt;</code> Local port. 7820 if you name none</small></td></tr>
<tr><th scope="row"><code>tars companion pair</code></th><td data-title="What it does">Show a code for a new device, then approve it</td></tr>
<tr><th scope="row"><code>tars companion logs</code></th><td data-title="What it does">Show recent events and timings, without any messages<small><code>--trace &lt;id&gt;</code> Only one session or turn</small><small><code>--limit &lt;count&gt;</code> Number of rows, 1 to 50000</small></td></tr>
<tr><th scope="row"><code>tars companion status</code></th><td data-title="What it does">Show the address and the paired devices</td></tr>
<tr><th scope="row"><code>tars companion revoke &lt;id&gt;</code></th><td data-title="What it does">End access for one device</td></tr>
<tr><th scope="row"><code>tars companion disable</code></th><td data-title="What it does">Turn the address off at the next restart</td></tr>
<tr><th scope="row"><code>tars voice [args...]</code></th><td data-title="What it does">Install and manage local speech</td></tr>
<tr><th scope="row"><code>tars connect [args...]</code></th><td data-title="What it does">Connect Google or Microsoft to read your calendar and mail headers</td></tr>
<tr><th scope="row"><code>tars chat</code></th><td data-title="What it does">Talk to TARS in this terminal<small><code>--no-discord</code> Leave Discord off while you chat</small></td></tr>
<tr><th scope="row"><code>tars relay [args...]</code></th><td data-title="What it does">Send TARS a task or a note from another agent (prints one JSON line)</td></tr>
<tr><th scope="row"><code>tars restart</code></th><td data-title="What it does">Restart TARS without an update</td></tr>
<tr><th scope="row"><code>tars update</code></th><td data-title="What it does">Install the newest version, and restart TARS if it runs</td></tr>
<tr><th scope="row"><code>tars refresh</code></th><td data-title="What it does">Set up the included extensions and dashboard again<small><code>--dashboard-only</code> Only the dashboard</small><small><code>--extensions-only</code> Only the extensions</small></td></tr>
<tr><th scope="row"><code>tars extensions &lt;action&gt;</code></th><td data-title="What it does">Check which variables your extensions may read, or fix old entries<small><code>action</code> audit or migrate</small></td></tr>
<tr><th scope="row"><code>tars doctor</code></th><td data-title="What it does">Check the files, extensions, schedule and logs of this machine. Changes nothing<small><code>--json</code> Print JSON</small><small><code>--capabilities</code> List every tool, and what typing, voice and scheduled work may do with it</small></td></tr>
<tr><th scope="row"><code>tars repair &lt;action&gt; [repairIds...]</code></th><td data-title="What it does">Show or apply the safe repairs that doctor knows<small><code>action</code> plan or apply</small><small><code>repairIds</code> Repairs to apply; all of them if you name none</small><small><code>--json</code> Print JSON</small><small><code>--yes</code> Apply without asking</small></td></tr>
<tr><th scope="row"><code>tars status</code></th><td data-title="What it does">Show whether TARS runs, and how much context it uses</td></tr>
<tr><th scope="row"><code>tars quota</code></th><td data-title="What it does">Show how much of your model limits is used</td></tr>
<tr><th scope="row"><code>tars export</code></th><td data-title="What it does">Save memory, schedule, skills and extensions to one file, without sign-ins or the chat history of the app<small><code>-o, --output &lt;path&gt;</code> Where to write the file</small><small><code>--include-secrets</code> Add sign-ins and secrets. Keep that file safe</small></td></tr>
<tr><th scope="row"><code>tars import &lt;path&gt;</code></th><td data-title="What it does">Restore an exported file<small><code>path</code> The exported .tar.gz file</small></td></tr>
<tr><th scope="row"><code>tars logs</code></th><td data-title="What it does">Follow the logs</td></tr>
<tr><th scope="row"><code>tars discord</code></th><td data-title="What it does">Show how to create and invite your Discord bot</td></tr>
<tr><th scope="row"><code>tars model</code></th><td data-title="What it does">Sign in to a provider and choose the model and its thinking level<small><code>--provider &lt;id&gt;</code> Provider, for example anthropic or local</small><small><code>--model &lt;id&gt;</code> Model. Needs --provider</small><small><code>--thinking &lt;level&gt;</code> off, minimal, low, medium, high, xhigh or max</small></td></tr>
<tr><th scope="row"><code>tars auth &lt;action&gt; [provider]</code></th><td data-title="What it does">Sign in to a model provider, sign out, or list sign-ins<small><code>action</code> login, logout or status</small><small><code>provider</code> Provider, for example anthropic or github-copilot</small><small><code>--api-key</code> Use an API key instead of signing in</small></td></tr>
<tr><th scope="row"><code>tars secret &lt;action&gt; [key] [value]</code></th><td data-title="What it does">Store keys for extensions<small><code>action</code> set, list or remove</small><small><code>key</code> Name of the secret</small><small><code>value</code> Avoid this: it stays in your shell history. Leave it out to be asked</small></td></tr>
<tr><th scope="row"><code>tars memory &lt;action&gt; [query...]</code></th><td data-title="What it does">Search older facts and notes, or index them again<small><code>action</code> search or sync</small><small><code>query</code> What to look for</small></td></tr>
<tr><th scope="row"><code>tars uninstall</code></th><td data-title="What it does">Remove TARS and all its data. Asks first</td></tr>
</tbody>
</table>

<!-- /commands -->

`tars voice`, `tars connect` and `tars relay` have their own words:

<!-- words -->

```text
tars voice status
tars voice setup [--yes]
tars voice start | stop | restart | test
tars voice realtime status | start | stop | restart | disable
tars voice realtime install --yes [cpu|vulkan]
tars voice realtime enable --yes [cpu|vulkan]
tars voice realtime configure <auto|en|es> <480-1500>
tars voice studio status | test
tars voice studio install <model> --yes
tars voice studio load <model>
tars voice studio use <model> [speaker or description] [seed]
tars voice intelligence status
tars voice intelligence preset <Fast|Balanced|Thoughtful>
tars voice intelligence test <scenario>
tars voice intelligence config <revision>   (settings JSON on standard input)
tars voice intelligence restore <revision>

tars connect status
tars connect setup <google|microsoft>
tars connect register <google|microsoft>
tars connect oauth <google|microsoft> <calendar|mail|both> <primary-email>
tars connect grants <google|microsoft> <calendar|mail|both|none>
tars connect google <calendar|mail|both> <account-email>
tars connect microsoft <calendar|mail|both> <account-email> <public-client-id>
tars connect check <google|microsoft>
tars connect disconnect <google|microsoft>

tars relay hello | send | status | replies | wait | context | history | cancel
```

<!-- /words -->

## Settings

Settings live in `~/.tars/config.json`. Restart TARS after a change. An environment variable wins over the file.

```json
{
    "assistantName": "TARS",
    "pulse": { "maxWakesPerDay": 24, "activeHoursStart": 8 }
}
```

<!-- settings -->

<table class="settings">
<thead><tr><th scope="col">Setting</th><th scope="col">What it does</th></tr></thead>
<tbody>
<tr><th scope="row"><code>assistantName</code><small><code>ASSISTANT_NAME</code></small></th><td data-title="What it does">What it is called, until you choose a name in the app<small>Default: <code>Tars</code></small></td></tr>
<tr><th scope="row"><code>instanceName</code><small><code>TARS_INSTANCE_NAME</code></small></th><td data-title="What it does">Name of the process. Two copies need two names<small>Default: <code>tars-supervisor</code></small></td></tr>
<tr><th scope="row"><code>piProvider</code><small><code>PI_PROVIDER</code></small></th><td data-title="What it does">Model provider<small>Default: <code>google</code></small></td></tr>
<tr><th scope="row"><code>piModel</code><small><code>PI_MODEL</code></small></th><td data-title="What it does">Model<small>Default: <code>gemini-2.5-flash</code></small></td></tr>
<tr><th scope="row"><code>piBaseUrl</code><small><code>PI_BASE_URL</code></small></th><td data-title="What it does">Address of your own model server</td></tr>
<tr><th scope="row"><code>piApi</code><small><code>PI_API</code></small></th><td data-title="What it does">How your own server talks: openai-completions, anthropic-messages or google-generative-ai</td></tr>
<tr><th scope="row"><code>piSupportsImages</code><small><code>PI_SUPPORTS_IMAGES</code></small></th><td data-title="What it does">Your own model can read pictures<small>Default: <code>false</code></small></td></tr>
<tr><th scope="row"><code>piThinkingLevel</code><small><code>PI_THINKING_LEVEL</code></small></th><td data-title="What it does">off, minimal, low, medium, high, xhigh or max<small>Default: <code>off</code></small></td></tr>
<tr><th scope="row"><code>models.background</code><small><code>TARS_BACKGROUND_MODEL</code></small></th><td data-title="What it does">Model for scheduled work and Pulse</td></tr>
<tr><th scope="row"><code>models.summarizer</code><small><code>TARS_SUMMARIZER_MODEL</code></small></th><td data-title="What it does">Model that shortens long conversations</td></tr>
<tr><th scope="row"><code>heartbeatIntervalSec</code><small><code>HEARTBEAT_INTERVAL_SEC</code></small></th><td data-title="What it does">Seconds between housekeeping rounds<small>Default: <code>300</code></small></td></tr>
<tr><th scope="row"><code>pulse.enabled</code><small><code>TARS_PULSE_ENABLED</code></small></th><td data-title="What it does">Check the list in HEARTBEAT.md<small>Default: <code>true</code></small></td></tr>
<tr><th scope="row"><code>pulse.floorSec</code><small><code>TARS_PULSE_FLOOR_SEC</code></small></th><td data-title="What it does">Shortest wait between checks, in seconds<small>Default: <code>300</code></small></td></tr>
<tr><th scope="row"><code>pulse.ceilingSec</code><small><code>TARS_PULSE_CEILING_SEC</code></small></th><td data-title="What it does">Longest wait while nothing changes, in seconds<small>Default: <code>3600</code></small></td></tr>
<tr><th scope="row"><code>pulse.activeHoursStart</code><small><code>TARS_PULSE_ACTIVE_START</code></small></th><td data-title="What it does">First hour of the day for checks<small>Default: <code>7</code></small></td></tr>
<tr><th scope="row"><code>pulse.activeHoursEnd</code><small><code>TARS_PULSE_ACTIVE_END</code></small></th><td data-title="What it does">Hour when checks stop<small>Default: <code>23</code></small></td></tr>
<tr><th scope="row"><code>pulse.maxWakesPerDay</code><small><code>TARS_PULSE_MAX_WAKES</code></small></th><td data-title="What it does">Most checks in one day<small>Default: <code>60</code></small></td></tr>
<tr><th scope="row"><code>initiative.mode</code><small><code>TARS_INITIATIVE_MODE</code></small></th><td data-title="What it does">Self-check of this host. off, observe (only record), propose (tell you) or safe-auto (also make safe repairs)<small>Default: <code>observe</code></small></td></tr>
<tr><th scope="row"><code>initiative.intervalSec</code><small><code>TARS_INITIATIVE_INTERVAL_SEC</code></small></th><td data-title="What it does">Seconds between self-checks<small>Default: <code>900</code></small></td></tr>
<tr><th scope="row"><code>initiative.maxNotificationsPerDay</code><small><code>TARS_INITIATIVE_MAX_NOTIFICATIONS</code></small></th><td data-title="What it does">Most self-check alerts in one day<small>Default: <code>3</code></small></td></tr>
<tr><th scope="row"><code>initiative.quietHoursStart</code><small><code>TARS_INITIATIVE_QUIET_START</code></small></th><td data-title="What it does">Hour when self-check alerts pause<small>Default: <code>22</code></small></td></tr>
<tr><th scope="row"><code>initiative.quietHoursEnd</code><small><code>TARS_INITIATIVE_QUIET_END</code></small></th><td data-title="What it does">Hour when they start again<small>Default: <code>8</code></small></td></tr>
<tr><th scope="row"><code>initiative.repeatAfterHours</code><small><code>TARS_INITIATIVE_REPEAT_HOURS</code></small></th><td data-title="What it does">Hours before the same finding is reported again<small>Default: <code>24</code></small></td></tr>
<tr><th scope="row"><code>contextWindowTokens</code><small><code>CONTEXT_WINDOW_TOKENS</code></small></th><td data-title="What it does">Context size of your model, in tokens<small>Default: <code>128000</code></small></td></tr>
<tr><th scope="row"><code>compressionThreshold</code><small><code>COMPRESSION_THRESHOLD</code></small></th><td data-title="What it does">How full the context gets before older messages are shortened<small>Default: <code>0.6</code></small></td></tr>
<tr><th scope="row"><code>preflightCompressionThreshold</code><small><code>PREFLIGHT_COMPRESSION_THRESHOLD</code></small></th><td data-title="What it does">The same, checked before a request<small>Default: <code>0.75</code></small></td></tr>
<tr><th scope="row"><code>maxRPM</code><small><code>TARS_MAX_RPM</code></small></th><td data-title="What it does">Most model requests in one minute. If unset: 14 for a provider, no limit on your own network</td></tr>
<tr><th scope="row"><code>maxTPM</code><small><code>TARS_MAX_TPM</code></small></th><td data-title="What it does">Most model tokens in one minute. If unset: 900,000 for a provider, no limit on your own network</td></tr>
<tr><th scope="row"><code>primaryChannel</code></th><td data-title="What it does">With discord, alerts also go to your Discord. Any other word keeps them in the app<small>Default: <code>discord</code></small></td></tr>
<tr><th scope="row"><code>discordOwnerId</code><small><code>DISCORD_OWNER_ID</code></small></th><td data-title="What it does">Your Discord user ID. TARS answers only you</td></tr>
</tbody>
</table>

<!-- /settings -->

Name, humor, reply length, quiet mode and voice are in the app under **Settings**.

## Secrets

Keys for extensions, and the Discord token, live in `~/.tars/.env`. Only you can read that file. This command asks for the value and hides what you type:

```sh
tars secret set EXAMPLE_API_KEY
```

```sh
tars secret list
```

`list` shows only the names.

## Files

Everything is in `~/.tars`, or in the folder that `TARS_HOME` names.

| Path          | What it holds                                      |
| ------------- | -------------------------------------------------- |
| `config.json` | Settings                                           |
| `.env`        | Secrets                                            |
| `auth.json`   | Model sign-ins                                     |
| `system.md`   | Instructions for TARS                              |
| `workspace/`  | Its character, and the checklist for Pulse         |
| `skills/`     | Skills                                             |
| `extensions/` | Extensions, and the list of allowed ones           |
| `data/`       | Memory, schedule, conversations and paired devices |
| `chats/`      | The model's working session                        |
| `voice/`      | Speech models and your saved voice                 |
| `logs/`       | Logs                                               |

## How it works

```text
App   Browser   Voice   Discord   Terminal   Agents
                      │
                 one harness
        permissions, approvals, live sync
                      │
        ┌─────────────┼─────────────┐
      model        memory        tools
                            skills, extensions

  schedule and Pulse use the same harness, in their own lane
```

Every way in goes through one program. It decides what each request may do, so TARS has the same tools and memory everywhere. Your requests run one at a time, and background work lets you go first.

Developers can read the [architecture](https://github.com/agustinsacco/tars/blob/main/docs/ARCHITECTURE.md) and [contributing guide](https://github.com/agustinsacco/tars/blob/main/CONTRIBUTING.md).
