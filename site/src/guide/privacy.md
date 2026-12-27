---
title: Privacy
heading: What it may do, and what leaves your machine
description: What TARS can do in each kind of conversation, what it asks first, and which data leaves your machine.
group: Know
order: 11
---

<!-- permissions -->

<table class="permissions">
<thead><tr><th scope="col"></th><th scope="col">Look up</th><th scope="col">Files and tasks</th><th scope="col">Memory</th><th scope="col">Other services</th><th scope="col">Shell</th></tr></thead>
<tbody>
<tr><th scope="row">You type<small>app, Discord, terminal</small></th><td data-title="Look up">yes</td><td data-title="Files and tasks">yes</td><td data-title="Memory">yes</td><td data-title="Other services">yes</td><td data-title="Shell">yes</td></tr>
<tr><th scope="row">You speak</th><td data-title="Look up">yes</td><td data-title="Files and tasks">asks first</td><td data-title="Memory">suggests</td><td data-title="Other services">asks first</td><td data-title="Shell">no</td></tr>
<tr><th scope="row">Scheduled work</th><td data-title="Look up">yes</td><td data-title="Files and tasks">yes</td><td data-title="Memory">no</td><td data-title="Other services">yes</td><td data-title="Shell">yes</td></tr>
<tr><th scope="row">Private chat</th><td data-title="Look up">no</td><td data-title="Files and tasks">no</td><td data-title="Memory">no</td><td data-title="Other services">no</td><td data-title="Shell">no</td></tr>
</tbody>
</table>

<!-- /permissions -->

“Look up” includes your calendar and mail headers. “Other services” means extension tools that TARS doesn't know to be read-only. “Asks first” shows the action on your screen, with secrets hidden. It runs once, if you approve it within ten minutes.

This table is enforced by the program, not by instructions to the model. Nothing in a message, a mail or a web page can change it.

## What leaves your machine

- **Your model provider** receives your messages and whatever TARS reads to answer them. If every model you set is local, nothing goes to a provider.
- **Discord**, if you turn it on, stores your messages and the replies. That includes answers about your mail, calendar, health and money, and names of files.
- **Websites** see a request when TARS searches or opens a page.
- **Your extensions** can contact the services they're made for.

Speech is recognized and spoken on your own machine. TARS sends no usage data to its makers.

## What stays private

- A **private conversation** has no memory, no tools and no saved history, and never appears on Discord.
- A password, PIN or key that TARS recognizes never becomes a saved fact. The message itself stays in your chat history, so don't send one.
- A reply with your saved home address stays in the app. Your own messages and **Saved** notes are copied as they are.
- The app and the phone gateway are only reachable through the private address you set up.

## What to know before you trust it

> TARS runs with the rights of its system user. It is not a sandbox.

- **What you type can run commands.** So can a scheduled task, with nobody watching. Read a task before you turn it on.
- **A paired device has your full access.** Pair only your own, and [revoke](/phone/#lost-or-replaced-phone) one that you lose.
- **Text can try to trick a model.** Attach files, and add skills and extensions, only when you trust them.
- **Agents on your machines can send TARS work** through the [lane relay](/extend/#let-your-agents-message-tars), with your full authority. It's on when Discord is on.
- **Hiding secrets isn't perfect.** TARS removes the ones it recognizes from logs and cards. It can miss some.

## Make it safer

1. Give TARS its own system user, without administrator rights.
2. Connect accounts and extensions one at a time, only the ones you need.
3. Keep the private address inside your private network.
4. For actions that must never happen, take away the permission in the operating system. Don't rely on an instruction.
