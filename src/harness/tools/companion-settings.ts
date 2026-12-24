import { type AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';
import { traitKeys, type Trait } from '../../companion/personality.js';

const trait = () => Type.Optional(Type.Integer({ minimum: 0, maximum: 100 }));
const Params = Type.Object(
    {
        action: Type.Union([Type.Literal('get'), Type.Literal('set')]),
        personality: Type.Optional(
            Type.Object(
                Object.fromEntries(traitKeys.map((key) => [key, trait()])) as Record<
                    Trait,
                    ReturnType<typeof trait>
                >,
                { additionalProperties: false, description: 'Levels from 0 to 100.' }
            )
        ),
        quiet: Type.Optional(
            Type.Boolean({
                description: 'Quiet mode for notifications. Reminders still reach Inbox.'
            })
        )
    },
    { additionalProperties: false }
);

export interface SettingsPort {
    read(): unknown;
    write(change: { personality?: Record<string, number>; quiet?: boolean }): unknown;
}

/** Personality, reply length and quiet mode. The same values apply on every surface. */
export function companionSettingsTool(port: SettingsPort): AgentTool<typeof Params> {
    return {
        name: 'companion_settings',
        label: 'Settings',
        description:
            'Read or change how TARS talks to the owner (personality levels, reply length through ' +
            'verbosity) and quiet mode. Change only what the owner asked for. It applies everywhere ' +
            'from the next message.',
        parameters: Params,
        execute: async (_id, { action, ...change }: Static<typeof Params>) => {
            if (action === 'set' && !change.personality && change.quiet === undefined)
                throw new Error('Nothing to change.');
            const value = action === 'get' ? port.read() : port.write(change);
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
        }
    };
}
