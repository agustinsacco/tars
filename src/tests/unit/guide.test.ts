// The guide on tars.saccolabs.com must match the program.
// To write its tables again after a change: UPDATE_GUIDE=1 npx vitest run src/tests/unit/guide.test.ts
import fs from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { RELAY_OPS } from '../../cli/commands/relay.js';
import { program } from '../../cli/program.js';
import { RuntimeConfigSchema } from '../../config/schema.js';
import { usage as connectUsage } from '../../connectors/cli.js';
import { POLICY, type Authority, type Effect } from '../../harness/policy.js';
import { usage as voiceUsage } from '../../voice/management.js';

const root = path.resolve(import.meta.dirname, '../../..');
const guide = path.join(root, 'site/src/guide');
const pages = fs.readdirSync(guide).filter((name) => name.endsWith('.md'));
const read = (name: string) => fs.readFileSync(path.join(guide, name), 'utf8');

const html = (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const code = (text: string) => `<code>${html(text)}</code>`;
/** On a phone the rows stack, so every cell names its column. */
function table(name: string, columns: string[], rows: string[][]): string {
    return [
        `<table class="${name}">`,
        `<thead><tr>${columns.map((column) => `<th scope="col">${column}</th>`).join('')}</tr></thead>`,
        '<tbody>',
        ...rows.map(
            ([first, ...cells]) =>
                `<tr><th scope="row">${first}</th>${cells
                    .map((cell, i) => `<td data-title="${columns[i + 1]}">${cell}</td>`)
                    .join('')}</tr>`
        ),
        '</tbody>',
        '</table>'
    ].join('\n');
}

const EFFECTS: [Effect, string][] = [
    ['read', 'Look up'],
    ['workspace', 'Files and tasks'],
    ['memory', 'Memory'],
    ['remote', 'Other services'],
    ['shell', 'Shell']
];
const PEOPLE: Record<Authority, string> = {
    owner: 'You type<small>app, Discord, terminal</small>',
    spoken: 'You speak',
    automation: 'Scheduled work',
    guest: 'Private chat'
};
function permissions(): string {
    const words = { run: 'yes', confirm: 'asks first', deny: 'no' };
    return table(
        'permissions',
        ['', ...EFFECTS.map(([, label]) => label)],
        (Object.keys(PEOPLE) as Authority[]).map((who) => [
            PEOPLE[who],
            ...EFFECTS.map(([effect]) =>
                // The memory tools of a spoken turn only add a suggestion to Inbox.
                who === 'spoken' && effect === 'memory' && POLICY[who][effect] === 'run'
                    ? 'suggests'
                    : words[POLICY[who][effect]]
            )
        ])
    );
}

function everyCommand(parent: Command, prefix: string): [string, Command][] {
    return parent.commands.flatMap((command): [string, Command][] => {
        const name = `${prefix} ${command.name()}`;
        return command.commands.length ? everyCommand(command, name) : [[name, command]];
    });
}
const commandList = everyCommand(program, 'tars');
function commands(): string {
    return table(
        'commands',
        ['Command', 'What it does'],
        commandList.map(([name, command]) => {
            const words = command.registeredArguments.map((argument) => {
                const label = argument.name() + (argument.variadic ? '...' : '');
                return argument.required ? `<${label}>` : `[${label}]`;
            });
            const notes = [
                ...command.registeredArguments
                    .filter((argument) => argument.description)
                    .map((argument) => [argument.name(), argument.description]),
                ...command.options.map((option) => [option.flags, option.description])
            ].map(([flag, text]) => `<small>${code(flag)} ${html(text)}</small>`);
            return [code([name, ...words].join(' ')), html(command.description()) + notes.join('')];
        })
    );
}
const words = () =>
    [
        '```text',
        voiceUsage.replaceAll('\n  ', '\n'),
        '',
        connectUsage.replaceAll('\n  ', '\n'),
        '',
        `tars relay ${RELAY_OPS.join(' | ')}`,
        '```'
    ].join('\n');

/** Older or internal settings that nobody should need. */
const HIDDEN = [
    'instanceRole',
    'geminiModel',
    'inferenceBackend',
    'localInferenceUrl',
    'statusUpdates.tars',
    'statusUpdates.llamacpp',
    'heartbeatRunAgent',
    'heartbeatAgentPrompt',
    'channels',
    'discordToken'
];
function settingList(): { name: string; about?: string; value: unknown }[] {
    const defaults: Record<string, unknown> = RuntimeConfigSchema.parse({});
    const inner = (schema: unknown): Record<string, z.ZodType> | undefined => {
        if (schema instanceof z.ZodDefault) return inner(schema.unwrap());
        return schema instanceof z.ZodObject ? schema.shape : undefined;
    };
    return Object.entries(RuntimeConfigSchema.shape).flatMap(([name, schema]) => {
        const nested = inner(schema);
        if (!nested) return [{ name, about: schema.description, value: defaults[name] }];
        const values = defaults[name] as Record<string, unknown>;
        return Object.entries(nested).map(([key, child]) => ({
            name: `${name}.${key}`,
            about: child.description,
            value: values[key]
        }));
    });
}
function settings(): string {
    const source = fs.readFileSync(path.join(root, 'src/config/config.ts'), 'utf8');
    const variables = new Map(
        [
            ...source.matchAll(
                /(\w+):\s*(?:getNonEmptyEnvironmentValue\()?process\.env\.([A-Z_]+)/gu
            )
        ].map(([, key, variable]) => [key, variable])
    );
    return table(
        'settings',
        ['Setting', 'What it does'],
        settingList()
            .filter(({ name }) => !HIDDEN.includes(name))
            .map(({ name, about, value }) => {
                const variable = variables.get(name.split('.').at(-1)!);
                const unset = value === undefined || value === '' || value === null;
                return [
                    code(name) + (variable ? `<small>${code(variable)}</small>` : ''),
                    html(about ?? '') +
                        (unset ? '' : `<small>Default: ${code(String(value))}</small>`)
                ];
            })
    );
}

const PARTS: [page: string, name: string, make: () => string][] = [
    ['privacy.md', 'permissions', permissions],
    ['reference.md', 'commands', commands],
    ['reference.md', 'words', words],
    ['reference.md', 'settings', settings]
];
it.each(PARTS)('%s shows the current %s', (page, name, make) => {
    const text = read(page);
    const [start, end] = [`<!-- ${name} -->\n`, `<!-- /${name} -->`];
    const [from, to] = [text.indexOf(start) + start.length, text.indexOf(end)];
    expect(from).toBeGreaterThan(start.length);
    expect(to).toBeGreaterThanOrEqual(from);
    const wanted = `\n${make()}\n\n`;
    if (process.env.UPDATE_GUIDE)
        fs.writeFileSync(path.join(guide, page), text.slice(0, from) + wanted + text.slice(to));
    else expect(text.slice(from, to)).toBe(wanted);
});

it('explains every setting that is not on the hidden list', () => {
    const list = settingList();
    expect(HIDDEN.filter((name) => !list.some((setting) => setting.name === name))).toEqual([]);
    expect(
        list.filter(({ name, about }) => !about !== HIDDEN.includes(name)).map(({ name }) => name)
    ).toEqual([]);
});

/** Splits a line like the shell does. Only quotes and spaces matter here. */
const split = (line: string) =>
    [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map(([, a, b, c]) => a ?? b ?? c);
/** Why the CLI would refuse this line. Never runs it. */
function refused(line: string): string | undefined {
    const args = split(line);
    let command: Command = program;
    while (command.commands.length && args[0] && !args[0].startsWith('-')) {
        const next = command.commands.find((child) => child.name() === args[0]);
        if (!next) return `there is no "${args[0]}"`;
        command = next;
        args.shift();
    }
    const own: Record<string, () => boolean> = {
        voice: () => args.every((word) => voiceUsage.split(/[\s|<>[\]]+/u).includes(word)),
        connect: () => new RegExp(`tars connect ${args[0]}\\b`, 'u').test(connectUsage),
        relay: () => RELAY_OPS.some((op) => op === args[0])
    };
    if (Object.hasOwn(own, command.name()))
        return !args.length || own[command.name()]()
            ? undefined
            : `unknown words: ${args.join(' ')}`;
    const { operands, unknown } = parse(command, args);
    if (unknown.length) return `unknown option ${unknown[0]}`;
    const required = command.registeredArguments.filter((argument) => argument.required).length;
    const variadic = command.registeredArguments.some((argument) => argument.variadic);
    if (operands.length < required) return 'something is missing';
    if (!variadic && operands.length > command.registeredArguments.length) return 'too many words';
    return undefined;
}
function parse(command: Command, args: string[]) {
    const operands: string[] = [];
    const unknown: string[] = [];
    const rest = [...args];
    while (rest.length) {
        const word = rest.shift()!;
        if (!word.startsWith('-')) {
            operands.push(word);
            continue;
        }
        const [flag, inline] = word.split('=', 2);
        const option = command.options.find((item) => item.long === flag || item.short === flag);
        if (!option) unknown.push(flag);
        else if (option.required && inline === undefined) rest.shift();
    }
    return { operands, unknown };
}

it('documents only commands and options that exist', () => {
    const problems: string[] = [];
    let seen = 0;
    for (const page of pages) {
        const text = read(page);
        const lines = [
            ...[...text.matchAll(/```sh\n([\s\S]*?)```/gu)].flatMap(([, block]) =>
                block.split('\n')
            ),
            ...[...text.matchAll(/`(tars [^`]+)`/gu)].map(([, line]) => line)
        ];
        for (const line of lines) {
            const [, tars] = /(?:^|\s)tars((?:\s|$).*)$/u.exec(line.split(/["|)]/u)[0]) ?? [];
            if (tars === undefined || /^(?:mkdir|tar|npm|cat)\b/u.test(line)) continue;
            seen++;
            const why = refused(tars);
            if (why) problems.push(`${page}: ${line} (${why})`);
        }
    }
    expect(problems).toEqual([]);
    expect(seen).toBeGreaterThan(30);
});

it('names only screens and buttons that the app shows', () => {
    const source = [
        'apps/web/src',
        'apps/mobile/src',
        'apps/mobile/modules/tars-companion/android/src/main/java/com/saccolabs/tars'
    ]
        .flatMap((folder) =>
            fs
                .readdirSync(path.join(root, folder))
                .filter((name) => /\.(?:tsx?|kt)$/u.test(name))
                .map((name) => fs.readFileSync(path.join(root, folder, name), 'utf8'))
        )
        .join('\n')
        .replaceAll('&amp;', '&');
    const missing = pages.flatMap((page) =>
        [...read(page).matchAll(/\*\*(Settings → [^*]+)\*\*/gu)].flatMap(([, trail]) =>
            trail
                .split(' → ')
                .filter((label) => !source.includes(label))
                .map((label) => `${page}: ${trail}: ${label}`)
        )
    );
    expect(missing).toEqual([]);
});
