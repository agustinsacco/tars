import { z } from 'zod';

const BooleanLikeSchema = z
    .preprocess(
        (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
        z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    )
    .transform((value) => value === true || value === 'true' || value === '1');

/**
 * Default directive handed to the agent when heartbeat agent invocation is enabled.
 * Deliberately scoped: make progress on already-authorized work, keep the task
 * list current, and avoid consequential or unauthorized actions.
 */
export const DEFAULT_HEARTBEAT_AGENT_PROMPT =
    'Autonomous heartbeat check: Review my scheduled tasks, notes, and objectives for work I have already authorized. Make concrete progress where it is safe to do so, keep the task list accurate, and record anything notable or blocked as a note. Work silently by default — use the send_notification tool ONLY when something is genuinely important or needs my attention; if nothing warrants it, do not message me. Never take consequential or unauthorized actions such as purchases, trades, or deployments.';

const HttpUrlSchema = z
    .string()
    .url()
    .refine(
        (value) => {
            const protocol = new URL(value).protocol;
            return protocol === 'http:' || protocol === 'https:';
        },
        { message: 'URL must use HTTP or HTTPS' }
    );

export const ChannelConfigSchema = z
    .object({
        enabled: z.boolean().default(false),
        token: z.string().min(1).optional(),
        ownerId: z.string().min(1).optional()
    })
    .passthrough();

/**
 * `provider/model-id` reference into the pi model registry. The model id may
 * itself contain slashes (for example `openrouter/anthropic/claude-sonnet-4`).
 */
export const ModelReferenceSchema = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/\S+$/, 'Model reference must be "provider/model-id"');

export const ConfigFileSchema = z.record(z.string(), z.unknown());

/**
 * Reasoning effort requested from the chat model. Mirrors pi's agent thinking
 * levels; `off` sends no reasoning parameter and is the historical behaviour.
 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const ThinkingLevelSchema = z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
    z.enum(THINKING_LEVELS)
);

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const RuntimeConfigSchema = z.object({
    assistantName: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .default('Tars')
        .describe('What it is called, until you choose a name in the app'),
    instanceName: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
        .default('tars-supervisor')
        .describe('Name of the process. Two copies need two names'),
    instanceRole: z.string().trim().min(1).max(200).default('General purpose'),
    geminiModel: z.string().trim().min(1).default('auto'),
    piProvider: z.string().trim().min(1).default('google').describe('Model provider'),
    piModel: z.string().trim().min(1).default('gemini-2.5-flash').describe('Model'),
    piBaseUrl: z
        .union([z.literal(''), HttpUrlSchema])
        .default('')
        .describe('Address of your own model server'),
    piApi: z
        .preprocess(
            (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
            z.union([
                z.literal(''),
                z.enum(['openai-completions', 'anthropic-messages', 'google-generative-ai'])
            ])
        )
        .default('')
        .describe(
            'How your own server talks: openai-completions, anthropic-messages or google-generative-ai'
        ),
    // Declares image input for custom inference endpoints. Only valid when the
    // endpoint truly accepts multimodal payloads; Pi silently drops image
    // blocks for models that do not advertise `input: ['image']`.
    piSupportsImages: BooleanLikeSchema.default(false).describe('Your own model can read pictures'),
    // Reasoning effort for the chat model. Ignored by models that do not
    // advertise reasoning support; `off` keeps the legacy no-reasoning request.
    piThinkingLevel: ThinkingLevelSchema.default('off').describe(
        'off, minimal, low, medium, high, xhigh or max'
    ),
    models: z
        .object({
            background: ModelReferenceSchema.optional().describe(
                'Model for scheduled work and Pulse'
            ),
            summarizer: ModelReferenceSchema.optional().describe(
                'Model that shortens long conversations'
            )
        })
        .default({}),
    inferenceBackend: z
        .preprocess(
            (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
            z.enum(['tars', 'pi', 'gemini', 'llamacpp'])
        )
        .default('tars')
        .transform((value): 'tars' | 'llamacpp' => {
            return value === 'llamacpp' ? 'llamacpp' : 'tars';
        }),
    localInferenceUrl: HttpUrlSchema.default('http://localhost:8080'),
    statusUpdates: z
        .object({
            tars: BooleanLikeSchema.default(true),
            llamacpp: BooleanLikeSchema.default(true)
        })
        .default({ tars: true, llamacpp: true }),
    heartbeatIntervalSec: z.coerce
        .number()
        .int()
        .min(1)
        .max(86_400)
        .default(300)
        .describe('Seconds between housekeeping rounds'),
    heartbeatRunAgent: BooleanLikeSchema.default(true),
    heartbeatAgentPrompt: z
        .string()
        .trim()
        .min(1)
        .max(8_000)
        .default(DEFAULT_HEARTBEAT_AGENT_PROMPT),
    pulse: z
        .object({
            enabled: BooleanLikeSchema.default(true).describe('Check the list in HEARTBEAT.md'),
            floorSec: z.coerce
                .number()
                .int()
                .min(60)
                .max(86_400)
                .default(300)
                .describe('Shortest wait between checks, in seconds'),
            ceilingSec: z.coerce
                .number()
                .int()
                .min(60)
                .max(86_400)
                .default(3_600)
                .describe('Longest wait while nothing changes, in seconds'),
            activeHoursStart: z.coerce
                .number()
                .int()
                .min(0)
                .max(23)
                .default(7)
                .describe('First hour of the day for checks'),
            activeHoursEnd: z.coerce
                .number()
                .int()
                .min(0)
                .max(23)
                .default(23)
                .describe('Hour when checks stop'),
            maxWakesPerDay: z.coerce
                .number()
                .int()
                .min(1)
                .max(1_000)
                .default(60)
                .describe('Most checks in one day')
        })
        .default({
            enabled: true,
            floorSec: 300,
            ceilingSec: 3_600,
            activeHoursStart: 7,
            activeHoursEnd: 23,
            maxWakesPerDay: 60
        }),
    initiative: z
        .object({
            mode: z
                .enum(['off', 'observe', 'propose', 'safe-auto', 'delegated'])
                .default('observe')
                .describe(
                    'Self-check of this host. off, observe (only record), propose (tell you) or safe-auto (also make safe repairs)'
                ),
            intervalSec: z.coerce
                .number()
                .int()
                .min(60)
                .max(86_400)
                .default(900)
                .describe('Seconds between self-checks'),
            maxNotificationsPerDay: z.coerce
                .number()
                .int()
                .min(0)
                .max(50)
                .default(3)
                .describe('Most self-check alerts in one day'),
            quietHoursStart: z.coerce
                .number()
                .int()
                .min(0)
                .max(23)
                .default(22)
                .describe('Hour when self-check alerts pause'),
            quietHoursEnd: z.coerce
                .number()
                .int()
                .min(0)
                .max(23)
                .default(8)
                .describe('Hour when they start again'),
            repeatAfterHours: z.coerce
                .number()
                .int()
                .min(1)
                .max(720)
                .default(24)
                .describe('Hours before the same finding is reported again')
        })
        .default({
            mode: 'observe',
            intervalSec: 900,
            maxNotificationsPerDay: 3,
            quietHoursStart: 22,
            quietHoursEnd: 8,
            repeatAfterHours: 24
        }),
    contextWindowTokens: z.coerce
        .number()
        .int()
        .min(1)
        .max(10_000_000)
        .default(128_000)
        .describe('Context size of your model, in tokens'),
    compressionThreshold: z.coerce
        .number()
        .min(0.1)
        .max(0.9)
        .default(0.6)
        .describe('How full the context gets before older messages are shortened'),
    preflightCompressionThreshold: z.coerce
        .number()
        .min(0.2)
        .max(0.98)
        .default(0.75)
        .describe('The same, checked before a request'),
    /** Unset: a safe default for remote providers and no limit for a model on this network. */
    maxRPM: z.coerce
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe(
            'Most model requests in one minute. If unset: 14 for a provider, no limit on your own network'
        ),
    maxTPM: z.coerce
        .number()
        .int()
        .min(1)
        .max(100_000_000)
        .optional()
        .describe(
            'Most model tokens in one minute. If unset: 900,000 for a provider, no limit on your own network'
        ),
    channels: z.record(z.string(), ChannelConfigSchema).default({}),
    primaryChannel: z
        .string()
        .trim()
        .min(1)
        .default('discord')
        .describe(
            'With discord, alerts also go to your Discord. Any other word keeps them in the app'
        ),
    discordToken: z.string().default(''),
    discordOwnerId: z
        .string()
        .trim()
        .min(1)
        .nullable()
        .default(null)
        .describe('Your Discord user ID. TARS answers only you')
});

export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;
