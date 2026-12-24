import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { type Agent, type AgentMessage, type AgentOptions } from '@earendil-works/pi-agent-core';
import { type Api, type Model } from '@earendil-works/pi-ai';
import {
    finalAssistantText,
    isToolCallAuthorized,
    RunCancelledError,
    TarsEngine
} from '../../harness/tars-engine.js';
import { type Config as TarsConfig } from '../../config/config.js';
import { type ModelSource } from '../../harness/model-manager.js';
import { WorkspaceStore } from '../../memory/workspace-store.js';

const stubModel: Model<Api> = {
    id: 'stub-model',
    name: 'stub-model',
    api: 'openai-completions',
    provider: 'stub',
    baseUrl: 'https://stub.invalid/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32000
};

const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

function assistant(
    content: Array<Record<string, unknown>>,
    stopReason = 'stop',
    errorMessage?: string
): AgentMessage {
    return {
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: 'stub',
        model: 'stub-model',
        usage,
        stopReason,
        ...(errorMessage && { errorMessage }),
        timestamp: 1
    } as unknown as AgentMessage;
}

const SESSION_ID = '66666666-6666-4666-8666-666666666666';
const temporaryDirectories: string[] = [];

type PromptBehavior = (agent: StubAgent, text: string) => Promise<void>;

interface StubAgent {
    state: { messages: AgentMessage[]; errorMessage?: string };
    aborted: boolean;
    abortController: AbortController;
}

function createEngine(
    behavior: PromptBehavior,
    modelSource: Partial<ModelSource> = {},
    limits: { maxRPM?: number; maxTPM?: number } = { maxRPM: 100, maxTPM: 900000 }
): { engine: TarsEngine; options: AgentOptions[]; homeDir: string } {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-engine-cancel-'));
    temporaryDirectories.push(homeDir);
    const config = {
        homeDir,
        systemPromptPath: path.join(homeDir, 'system.md'),
        piProvider: 'stub',
        piModel: 'stub-model',
        contextWindowTokens: 128000,
        preflightCompressionThreshold: 0.75,
        compressionThreshold: 0.6,
        ...limits
    } as TarsConfig;
    fs.writeFileSync(config.systemPromptPath, 'BASE PROMPT');
    const options: AgentOptions[] = [];
    const agentFactory = (agentOptions: AgentOptions): Agent => {
        options.push(agentOptions);
        const stub: StubAgent = {
            state: { messages: [...(agentOptions.initialState?.messages ?? [])] },
            aborted: false,
            abortController: new AbortController()
        };
        return {
            state: stub.state,
            subscribe: () => () => undefined,
            abort: () => {
                stub.aborted = true;
                stub.abortController.abort();
            },
            prompt: async (text: string) => {
                stub.state.messages.push({ role: 'user', content: text, timestamp: 1 });
                await behavior(stub, text);
            }
        } as unknown as Agent;
    };
    const source: ModelSource = {
        getModel: async () => stubModel,
        stream: async () => {
            throw new Error('stream is not expected');
        },
        ...modelSource
    };
    const engine = new TarsEngine(config, agentFactory, source);
    Reflect.set(engine, 'initialized', true);
    return { engine, options, homeDir };
}

function readHistory(homeDir: string, sessionId = SESSION_ID): AgentMessage[] {
    return JSON.parse(
        fs.readFileSync(path.join(homeDir, 'chats', `${sessionId}.json`), 'utf-8')
    ) as AgentMessage[];
}

function writeHistory(homeDir: string, history: unknown[]): void {
    fs.mkdirSync(path.join(homeDir, 'chats'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'chats', `${SESSION_ID}.json`), JSON.stringify(history));
}

const compactableHistory = (): unknown[] => [
    { role: 'user', content: 'first', timestamp: 1 },
    assistant([{ type: 'text', text: 'one' }]),
    { role: 'user', content: 'second', timestamp: 2 },
    assistant([{ type: 'text', text: 'two' }]),
    { role: 'user', content: 'third', timestamp: 3 },
    assistant([{ type: 'text', text: 'three' }])
];

afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of temporaryDirectories.splice(0)) {
        fs.rmSync(directory, { force: true, recursive: true });
    }
});

describe('isToolCallAuthorized', () => {
    it('allows everything without an allowlist and checks routed extension calls by final name', () => {
        expect(isToolCallAuthorized(undefined, 'bash', {})).toBe(true);
        expect(isToolCallAuthorized(['web_fetch'], 'web_fetch', {})).toBe(true);
        expect(isToolCallAuthorized(['web_fetch'], 'bash', {})).toBe(false);
        expect(
            isToolCallAuthorized(['invoke_extension_tool'], 'invoke_extension_tool', {
                name: 'shopify_delete_order'
            })
        ).toBe(false);
        expect(
            isToolCallAuthorized(['invoke_extension_tool', 'weather'], 'invoke_extension_tool', {
                name: 'weather'
            })
        ).toBe(true);
    });
});

describe('finalAssistantText', () => {
    it('returns only the final assistant message, not tool-call preambles', () => {
        const messages = [
            { role: 'user', content: 'go', timestamp: 1 } as AgentMessage,
            assistant([
                { type: 'text', text: 'Let me check. ' },
                { type: 'toolCall', id: 'c1', name: 'x', arguments: {} }
            ]),
            assistant([{ type: 'text', text: '{"status":"ok"}' }])
        ];
        expect(finalAssistantText(messages)).toBe('{"status":"ok"}');
        expect(finalAssistantText([...messages, assistant([], 'aborted')])).toBe('');
    });
});

describe('TarsEngine cancellation', () => {
    it('aborts a running turn, records committed tool results with a no-replay note and rejects', async () => {
        // ARRANGE: a tool completes, then the run waits until it is aborted
        let markRunning: () => void = () => undefined;
        const running = new Promise<void>((resolve) => {
            markRunning = resolve;
        });
        const { engine, homeDir } = createEngine(async (agent) => {
            agent.state.messages.push(
                assistant([{ type: 'toolCall', id: 'c1', name: 'web_fetch', arguments: {} }]),
                {
                    role: 'toolResult',
                    toolCallId: 'c1',
                    toolName: 'web_fetch',
                    content: [{ type: 'text', text: 'page' }],
                    isError: false,
                    timestamp: 1
                }
            );
            const aborted = new Promise<void>((resolve) =>
                agent.abortController.signal.addEventListener('abort', () => resolve())
            );
            markRunning();
            await aborted;
            agent.state.messages.push(assistant([{ type: 'text', text: 'partial' }], 'aborted'));
            agent.state.errorMessage = 'Request was aborted';
        });
        const controller = new AbortController();
        const onEvent = vi.fn();

        // ACT
        const turn = engine.run('book it', onEvent, SESSION_ID, undefined, undefined, {
            signal: controller.signal
        });
        await running;
        controller.abort();

        // ASSERT
        await expect(turn).rejects.toBeInstanceOf(RunCancelledError);
        expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'done' }));
        const history = readHistory(homeDir);
        expect(history.map((message) => message.role)).toEqual([
            'user',
            'assistant',
            'toolResult',
            'assistant',
            'assistant'
        ]);
        expect(finalAssistantText(history)).toContain('cancelled by the owner');
    });

    it('does not start the prompt when cancelled during setup', async () => {
        // ARRANGE: abort while the model is being resolved
        const controller = new AbortController();
        const behavior = vi.fn(async () => undefined);
        const { engine } = createEngine(behavior, {
            getModel: async () => {
                controller.abort();
                return stubModel;
            }
        });

        // ACT / ASSERT
        await expect(
            engine.run('hi', vi.fn(), SESSION_ID, undefined, undefined, {
                signal: controller.signal
            })
        ).rejects.toBeInstanceOf(RunCancelledError);
        expect(behavior).not.toHaveBeenCalled();
    });

    it('rejects an already-aborted run before touching history', async () => {
        const behavior = vi.fn(async () => undefined);
        const { engine, options } = createEngine(behavior);
        const controller = new AbortController();
        controller.abort();

        await expect(
            engine.run('hi', vi.fn(), SESSION_ID, undefined, undefined, {
                signal: controller.signal
            })
        ).rejects.toBeInstanceOf(RunCancelledError);
        expect(options).toHaveLength(0);
    });

    it('keeps an ephemeral cancelled run out of history', async () => {
        const controller = new AbortController();
        const { engine, homeDir } = createEngine(async (agent) => {
            controller.abort();
            agent.state.errorMessage = 'Request was aborted';
        });

        await expect(
            engine.run('hi', vi.fn(), SESSION_ID, undefined, undefined, {
                ephemeral: true,
                signal: controller.signal
            })
        ).rejects.toBeInstanceOf(RunCancelledError);
        expect(fs.existsSync(path.join(homeDir, 'chats'))).toBe(false);
    });

    it('records a failed turn only when a tool already ran', async () => {
        // ARRANGE
        const failWithoutTools = createEngine(async (agent) => {
            agent.state.errorMessage = 'provider failed';
        });
        const failAfterTool = createEngine(async (agent) => {
            agent.state.messages.push(
                assistant([{ type: 'toolCall', id: 'c1', name: 'web_fetch', arguments: {} }]),
                {
                    role: 'toolResult',
                    toolCallId: 'c1',
                    toolName: 'web_fetch',
                    content: [{ type: 'text', text: 'page' }],
                    isError: false,
                    timestamp: 1
                }
            );
            agent.state.errorMessage = 'provider failed';
        });

        // ACT
        await expect(failWithoutTools.engine.run('a', vi.fn(), SESSION_ID)).rejects.toThrow(
            'provider failed'
        );
        await expect(failAfterTool.engine.run('b', vi.fn(), SESSION_ID)).rejects.toThrow(
            'provider failed'
        );

        // ASSERT
        expect(fs.existsSync(path.join(failWithoutTools.homeDir, 'chats'))).toBe(false);
        expect(finalAssistantText(readHistory(failAfterTool.homeDir))).toContain(
            'failed before it finished'
        );
    });

    it('resolves with the final assistant text', async () => {
        const { engine } = createEngine(async (agent) => {
            agent.state.messages.push(
                assistant([
                    { type: 'text', text: 'thinking aloud' },
                    { type: 'toolCall', id: 'c1', name: 'x', arguments: {} }
                ]),
                {
                    role: 'toolResult',
                    toolCallId: 'c1',
                    toolName: 'x',
                    content: [{ type: 'text', text: 'r' }],
                    isError: false,
                    timestamp: 1
                },
                assistant([{ type: 'text', text: 'final answer' }])
            );
        });

        await expect(engine.runSync('q', SESSION_ID, { ephemeral: true })).resolves.toBe(
            'final answer'
        );
    });
});

describe('TarsEngine tool authorization and provider requests', () => {
    it('fences tools at the final operation and after cancellation', async () => {
        // ARRANGE
        const controller = new AbortController();
        const { engine, options } = createEngine(async () => undefined);
        Reflect.set(engine, 'allTools', [
            { name: 'web_fetch', description: '', parameters: {} },
            { name: 'invoke_extension_tool', description: '', parameters: {} },
            { name: 'bash', description: '', parameters: {} }
        ]);
        await engine.run('q', vi.fn(), SESSION_ID, undefined, undefined, {
            ephemeral: true,
            allowedToolNames: ['web_fetch', 'invoke_extension_tool'],
            signal: controller.signal
        });
        const agentOptions = options[0];
        const beforeToolCall = agentOptions.beforeToolCall!;
        const call = (name: string, args: unknown = {}) =>
            beforeToolCall({ toolCall: { name }, args } as never);

        // ACT / ASSERT
        expect(agentOptions.initialState?.tools?.map((tool) => tool.name)).toEqual([
            'web_fetch',
            'invoke_extension_tool'
        ]);
        await expect(call('web_fetch')).resolves.toBeUndefined();
        await expect(call('bash')).resolves.toMatchObject({ block: true });
        await expect(
            call('invoke_extension_tool', { name: 'shopify_delete_order' })
        ).resolves.toMatchObject({ block: true });
        controller.abort();
        await expect(call('web_fetch')).resolves.toMatchObject({
            block: true,
            terminate: true
        });
    });

    it('applies the local rate limit to every provider request with the request signal', async () => {
        // ARRANGE
        const stream = vi.fn(async () => ({}) as never);
        const { engine, options } = createEngine(async () => undefined, { stream });
        const acquire = vi.fn(async () => undefined);
        Reflect.set(engine, 'rateLimiter', { acquire });
        await engine.run('q', vi.fn(), SESSION_ID, undefined, undefined, { ephemeral: true });
        const streamFn = options[0].streamFn!;
        const signal = new AbortController().signal;
        const context = {
            systemPrompt: 'x'.repeat(380),
            messages: [{ role: 'user' as const, content: 'hello', timestamp: 1 }]
        };

        // ACT
        await streamFn(stubModel, context, { signal });
        await streamFn(stubModel, context, { signal });

        // ASSERT
        expect(acquire).toHaveBeenCalledTimes(2);
        expect(acquire).toHaveBeenCalledWith(expect.any(Number), expect.any(Function), signal);
        expect(stream).toHaveBeenCalledTimes(2);
    });

    it('sets no request limit on a local model unless the owner chose one', async () => {
        const { engine, options } = createEngine(async () => undefined, {
            stream: vi.fn(async () => ({}) as never)
        });
        const acquire = vi.fn(async () => undefined);
        Reflect.set(engine, 'rateLimiter', { acquire });
        Reflect.set(engine, 'localRateLimiter', { acquire: async () => undefined });
        await engine.run('q', vi.fn(), SESSION_ID, undefined, undefined, { ephemeral: true });
        const send = async (baseUrl: string) => {
            acquire.mockClear();
            await options[0].streamFn!({ ...stubModel, baseUrl }, { messages: [] }, {});
            return acquire.mock.calls.length;
        };
        for (const host of [
            '127.0.0.1:8086',
            'localhost',
            '192.168.1.9',
            '100.99.1.2',
            '[::1]:80',
            '[::ffff:127.0.0.1]'
        ])
            expect(await send(`http://${host}/v1`), host).toBe(0);
        for (const host of [
            'api.example.com',
            '8.8.8.8',
            '100.128.0.1',
            '10.example.com',
            '127.0.0.1.example.com'
        ])
            expect(await send(`https://${host}/v1`), host).toBe(1);

        const waits = (limits: { maxRPM?: number; maxTPM?: number }, tokens: number) => {
            const local = Reflect.get(
                createEngine(async () => undefined, {}, limits).engine,
                'localRateLimiter'
            );
            for (let i = 0; i < 50; i++) local.recordRequest(tokens);
            return local.checkWaitTime(tokens) > 0;
        };
        expect(waits({}, 1_000_000)).toBe(false);
        expect(waits({ maxRPM: 30 }, 1)).toBe(true);
        // One limit does not bring back a default for the other.
        expect(waits({ maxTPM: 1_000 }, 1)).toBe(false);
        expect(waits({ maxTPM: 1_000 }, 100)).toBe(true);
    });

    it('omits recalled workspace context and every tool from an isolated run', async () => {
        // ARRANGE
        const { engine, options, homeDir } = createEngine(async () => undefined);
        const store = new WorkspaceStore(homeDir);
        await store.ensure();
        await store.applyOperations('memory', [{ action: 'add', text: 'Secret recall fact.' }]);
        Reflect.set(engine, 'allTools', [{ name: 'bash', description: '', parameters: {} }]);

        // ACT
        await engine.run('q', vi.fn(), SESSION_ID, undefined, undefined, {
            ephemeral: true,
            recallWorkspace: false,
            extraSystemInstruction: 'Be brief.',
            allowedToolNames: []
        });
        await engine.run('q', vi.fn(), SESSION_ID, undefined, undefined, { ephemeral: true });

        // ASSERT
        const privatePrompt = options[0].initialState?.systemPrompt ?? '';
        expect(privatePrompt).toBe('BASE PROMPT\n\nBe brief.');
        expect(options[0].initialState?.tools?.map((tool) => tool.name)).toEqual([]);
        expect(options[1].initialState?.systemPrompt).toContain('Secret recall fact.');
        expect(options[1].initialState?.tools?.map((tool) => tool.name)).toEqual(['bash']);
    });
});

describe('TarsEngine compaction', () => {
    function streamOf(events: unknown[], onCall?: (options: unknown) => void) {
        return vi.fn(async (_model: unknown, _context: unknown, options?: unknown) => {
            onCall?.(options);
            return (async function* () {
                for (const event of events) yield event;
            })();
        }) as unknown as ModelSource['stream'];
    }

    it.each([
        [
            'an error event',
            [
                { type: 'text_delta', delta: 'half' },
                { type: 'error', reason: 'error' }
            ]
        ],
        ['a stream without completion', [{ type: 'text_delta', delta: 'half' }]],
        [
            'a length cut-off',
            [
                { type: 'text_delta', delta: 'half' },
                { type: 'done', reason: 'length' }
            ]
        ]
    ])('keeps the original history after %s', async (_label, events) => {
        // ARRANGE
        const { engine, homeDir } = createEngine(async () => undefined, {
            stream: streamOf(events)
        });
        Reflect.set(engine, 'flushMemoryBeforeCompression', vi.fn());
        writeHistory(homeDir, compactableHistory());
        const before = fs.readFileSync(path.join(homeDir, 'chats', `${SESSION_ID}.json`), 'utf-8');

        // ACT
        const compressed = await engine.compressSession(true, SESSION_ID);

        // ASSERT
        expect(compressed).toBe(false);
        expect(fs.readFileSync(path.join(homeDir, 'chats', `${SESSION_ID}.json`), 'utf-8')).toBe(
            before
        );
    });

    it('labels the summary as Tars-generated and passes an abortable signal to the summarizer', async () => {
        // ARRANGE
        let summarySignal: AbortSignal | undefined;
        const { engine, homeDir } = createEngine(async () => undefined, {
            stream: streamOf(
                [
                    { type: 'text_delta', delta: 'summary' },
                    { type: 'done', reason: 'stop' }
                ],
                (options) => {
                    summarySignal = (options as { signal?: AbortSignal }).signal;
                }
            )
        });
        Reflect.set(engine, 'flushMemoryBeforeCompression', vi.fn());
        writeHistory(homeDir, compactableHistory());
        const controller = new AbortController();

        // ACT
        const compressed = await engine.compressSession(true, SESSION_ID, controller.signal);

        // ASSERT
        expect(compressed).toBe(true);
        expect(summarySignal).toBeInstanceOf(AbortSignal);
        const first = readHistory(homeDir)[0];
        expect(first.role === 'user' && first.content).toContain('not a message from the owner');
        expect(first.role === 'user' && first.content).toContain('<state_snapshot>');
    });

    it('does not save a summary when the run is cancelled during summarization', async () => {
        // ARRANGE
        const controller = new AbortController();
        const { engine, homeDir } = createEngine(async () => undefined, {
            stream: vi.fn(async () =>
                (async function* () {
                    yield { type: 'text_delta', delta: 'summary' };
                    controller.abort();
                    yield { type: 'done', reason: 'stop' };
                })()
            ) as unknown as ModelSource['stream']
        });
        Reflect.set(engine, 'flushMemoryBeforeCompression', vi.fn());
        writeHistory(homeDir, compactableHistory());

        // ACT / ASSERT
        await expect(engine.compressSession(true, SESSION_ID, controller.signal)).resolves.toBe(
            false
        );
        expect(readHistory(homeDir)).toHaveLength(6);
    });

    it('runs one compactor per session and shares its result', async () => {
        // ARRANGE
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const stream = vi.fn(async () =>
            (async function* () {
                await gate;
                yield { type: 'text_delta', delta: 'summary' };
                yield { type: 'done', reason: 'stop' };
            })()
        ) as unknown as ModelSource['stream'];
        const { engine, homeDir } = createEngine(async () => undefined, { stream });
        Reflect.set(engine, 'flushMemoryBeforeCompression', vi.fn());
        writeHistory(homeDir, compactableHistory());

        // ACT
        const first = engine.compressSession(true, SESSION_ID);
        const second = engine.compressSession(true, SESSION_ID);
        release();

        // ASSERT
        await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
        expect(stream).toHaveBeenCalledTimes(1);
    });

    it('scopes the pre-compaction flush to the memory tool and propagates cancellation', async () => {
        // ARRANGE
        const { engine } = createEngine(async () => undefined);
        const runSync = vi.spyOn(engine, 'runSync').mockResolvedValue('');
        const controller = new AbortController();
        const flush = Reflect.get(engine, 'flushMemoryBeforeCompression') as (
            messages: AgentMessage[],
            signal?: AbortSignal
        ) => Promise<void>;

        // ACT
        await flush.call(
            engine,
            [{ role: 'user', content: 'I live in Lisbon', timestamp: 1 }],
            controller.signal
        );
        controller.abort();

        // ASSERT
        const options = runSync.mock.calls[0][2];
        expect(options?.allowedToolNames).toEqual(['memory']);
        expect(options?.signal?.aborted).toBe(true);
    });
});
