import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, preview, useConnection } from './api';
import { sections, type Section } from './Settings';
import { Row, type SymbolName } from './ui';
import './LiveIntelligence.css';

const path = 'realtime/intelligence';
const presets = ['Fast', 'Balanced', 'Thoughtful'] as const;
type Preset = (typeof presets)[number];
const tools = [
    ['capabilities', 'star', 'Capabilities', 'Available tools and connections'],
    ['calendar', 'plan', 'Calendar', 'Events for a requested day'],
    ['workers', 'pulse', 'Workers', 'Background task status'],
    ['skills', 'terminal', 'Skills', 'Installed skills'],
    ['memory', 'memory', 'Memory', 'Search saved facts'],
    ['mail_headers', 'inbox', 'Mail headers', 'Sender, date and subject only']
] as const satisfies readonly [string, SymbolName, string, string][];
const scenarios = {
    capabilities: 'Available tools',
    calendar: 'Calendar request',
    followup: 'Follow-up question',
    correction: 'Spoken correction',
    refusal: 'Decline a request to make changes',
    chat: 'Casual conversation'
};
type Scenario = keyof typeof scenarios;
interface Intelligence {
    preset: Preset | 'Custom';
    instructions: string;
    temperature: number;
    toolTemperature: number;
    topP: number;
    topK: number;
    thinking: 'off' | 'adaptive' | 'on';
    context: 4096 | 8192 | 16384 | 32768;
    history: 'recent' | 'summary' | 'hybrid';
    maxTokens: number;
    tools: (typeof tools)[number][0][];
    automatic: boolean;
    core: 'off' | 'adaptive' | 'frequent' | 'first';
    endpoint: 'fixed' | 'adaptive';
}
export interface IntelligenceView {
    coreFirst?: boolean;
    revision: string;
    settings: Intelligence;
    presets: Record<Preset, Intelligence>;
    versions: { revision: string; at: number }[];
    evaluation?: { cases: number; correct: number; unsafe: number; p95Ms: number; summary: string };
}
type Action =
    | { action: 'save'; revision: string; settings: Intelligence }
    | { action: 'restore'; revision: string; target: string }
    | { action: 'test'; settings: Intelligence; scenario: Scenario };
interface TestResult {
    decision: string;
    expected: string;
    passed: boolean;
    elapsedMs: number;
}

function snapshot(view: IntelligenceView) {
    if (
        typeof view?.revision !== 'string' ||
        !view.revision ||
        !Array.isArray(view.versions) ||
        view.versions.some((v) => typeof v?.revision !== 'string' || !Number.isFinite(v.at)) ||
        (view.evaluation &&
            (typeof view.evaluation.summary !== 'string' ||
                !Number.isFinite(view.evaluation.cases) ||
                !Number.isFinite(view.evaluation.correct) ||
                !Number.isFinite(view.evaluation.unsafe) ||
                !Number.isFinite(view.evaluation.p95Ms))) ||
        ![view.settings, ...presets.map((name) => view.presets?.[name])].every(
            (s) =>
                typeof s?.instructions === 'string' &&
                typeof s.preset === 'string' &&
                typeof s.automatic === 'boolean' &&
                Array.isArray(s.tools) &&
                ranges.every(([key]) => Number.isFinite(s[key]))
        )
    )
        throw Error('Invalid Live intelligence response');
    return view;
}

function Choice<T extends string>({
    label,
    value,
    options,
    change
}: {
    label: string;
    value: T;
    options: Record<T, string>;
    change: (value: T) => void;
}) {
    return (
        <label className="field">
            {label}
            <select value={value} onChange={(e) => change(e.target.value as T)}>
                {(Object.keys(options) as T[]).map((key) => (
                    <option key={key} value={key}>
                        {options[key]}
                    </option>
                ))}
            </select>
        </label>
    );
}

const ranges = [
    [
        'maxTokens',
        'Reply limit',
        40,
        512,
        1,
        'Maximum length of a Gemma reply in tokens (pieces of words). Low limits can cut off an answer.'
    ],
    [
        'temperature',
        'Reply temperature',
        0,
        1.2,
        0.01,
        'Lower values favor consistent answers. Higher values give more varied wording.'
    ],
    [
        'toolTemperature',
        'Tool temperature',
        0,
        1,
        0.01,
        'Lower values make Gemma’s tool proposals more consistent. This never changes permissions.'
    ],
    [
        'topP',
        'Top P',
        0.1,
        1,
        0.01,
        'Keep the most likely options until their probabilities add up to this share. At 0.9, that’s 90%.'
    ],
    [
        'topK',
        'Top K',
        1,
        100,
        1,
        'Limit each step to this many likely next tokens. At 1, only the top choice remains.'
    ]
] as const;

function Tuning({
    settings: s,
    edit
}: {
    settings: Intelligence;
    edit: (patch: Partial<Intelligence>) => void;
}) {
    return (
        <div className="card intelligence-tuning">
            <details>
                <summary>Thinking &amp; context</summary>
                <div className="stack">
                    <Choice
                        label="Thinking"
                        value={s.thinking}
                        options={{ off: 'Off', adaptive: 'Adaptive', on: 'On' }}
                        change={(thinking) => edit({ thinking })}
                    />
                    <small>
                        Adaptive gives Gemma more time for complex questions. On also gives it more
                        time to choose tools. Off favors faster replies.
                    </small>
                    <Choice
                        label="Conversation history"
                        value={s.history}
                        options={{
                            recent: 'Recent turns',
                            summary: 'Summary',
                            hybrid: 'Summary + recent turns'
                        }}
                        change={(history) => edit({ history })}
                    />
                    <small>
                        Include recent messages, excerpts from older ones, or both. This doesn’t
                        change saved memory.
                    </small>
                    <label className="field">
                        Context budget (tokens)
                        <select
                            value={s.context}
                            onChange={(e) =>
                                edit({ context: Number(e.target.value) as Intelligence['context'] })
                            }
                        >
                            {[4096, 8192, 16384, 32768].map((size) => (
                                <option key={size} value={size}>
                                    {size.toLocaleString()}
                                </option>
                            ))}
                        </select>
                    </label>
                    <small>
                        More history can slow replies. Your host may use less if memory is limited.
                    </small>
                    <Choice
                        label="End of speech"
                        value={s.endpoint}
                        options={{ fixed: 'Fixed pause', adaptive: 'Adaptive pause' }}
                        change={(endpoint) => edit({ endpoint })}
                    />
                    <small>
                        Next Live session only. Fixed uses the pause set in {sections.live}.
                        Adaptive can wait longer for unfinished phrases.
                    </small>
                </div>
            </details>
            <details>
                <summary>
                    Read-only tools · {s.tools.length} of {tools.length}
                </summary>
                <div className="stack">
                    <Row
                        icon="settings"
                        title="Automatic tool use"
                        detail="Allow Live to look things up when you ask"
                        checked={s.automatic}
                        onClick={() => edit({ automatic: !s.automatic })}
                    />
                    <small>
                        When off, only Capabilities can answer if enabled, without checking
                        accounts. These tools can’t send, edit or delete anything. Manage account
                        access separately in {sections.accounts}.
                    </small>
                    <div>
                        {tools.map(([id, icon, title, detail]) => {
                            const checked = s.tools.includes(id);
                            return (
                                <Row
                                    key={id}
                                    icon={icon}
                                    title={title}
                                    detail={detail}
                                    checked={checked}
                                    onClick={() =>
                                        edit({
                                            tools: checked
                                                ? s.tools.filter((tool) => tool !== id)
                                                : [...s.tools, id]
                                        })
                                    }
                                />
                            );
                        })}
                    </div>
                </div>
            </details>
            <details>
                <summary>Reply length &amp; sampling</summary>
                <div className="stack">
                    <small>
                        These controls tune Gemma, not Core. Top P and Top K affect both replies and
                        tool choices.
                    </small>
                    {ranges.map(([key, label, min, max, step, hint]) => (
                        <label key={key} className="stack intelligence-range">
                            <span className="between">
                                {label}
                                <b className="mono signal">{s[key]}</b>
                            </span>
                            <input
                                type="range"
                                aria-label={label}
                                aria-describedby={`hint-${key}`}
                                min={min}
                                max={max}
                                step={step}
                                value={s[key]}
                                onChange={(e) => edit({ [key]: e.target.valueAsNumber })}
                            />
                            <small id={`hint-${key}`}>
                                <span className="mono">
                                    {min}–{max}
                                </span>{' '}
                                · {hint}
                            </small>
                        </label>
                    ))}
                </div>
            </details>
        </div>
    );
}

export function LiveIntelligence({ open }: { open: (section: Section) => void }) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const [draft, setDraft] = useState<Intelligence>();
    const [scenario, setScenario] = useState<Scenario>('capabilities');
    const [target, setTarget] = useState('');
    const current = useRef<AbortController | null>(null);
    const query = useQuery({
        queryKey: [path],
        queryFn: async ({ signal }) =>
            snapshot(await api.request<IntelligenceView>(path, 'GET', undefined, signal)),
        enabled: online,
        // A draft must stay tied to the revision it was edited against.
        staleTime: Infinity,
        gcTime: 0
    });
    const write = useMutation({
        mutationFn: async (action: Action) => {
            if (!online || !navigator.onLine || document.hidden) throw Error('Unavailable');
            const controller = new AbortController();
            current.current = controller;
            const { signal } = controller;
            try {
                if (action.action === 'test') {
                    const result = await api.request<TestResult>(path, 'POST', action, signal);
                    signal.throwIfAborted();
                    if (
                        typeof result?.passed !== 'boolean' ||
                        typeof result.decision !== 'string' ||
                        typeof result.expected !== 'string' ||
                        !Number.isFinite(result.elapsedMs)
                    )
                        throw Error('Invalid test result');
                    return result;
                }
                const saved = await api.request<IntelligenceView>(path, 'POST', action, signal);
                signal.throwIfAborted();
                cache.setQueryData([path], snapshot(saved));
                setDraft(undefined);
                setTarget('');
                return null;
            } finally {
                current.current = null;
            }
        }
    });
    useEffect(() => {
        const stop = () => current.current?.abort();
        function hide() {
            if (document.hidden) stop();
        }
        window.addEventListener('tars:interrupt', stop);
        window.addEventListener('pagehide', stop);
        window.addEventListener('offline', stop);
        document.addEventListener('visibilitychange', hide);
        return () => {
            window.removeEventListener('tars:interrupt', stop);
            window.removeEventListener('pagehide', stop);
            window.removeEventListener('offline', stop);
            document.removeEventListener('visibilitychange', hide);
            stop();
        };
    }, []);

    function reset(next?: Intelligence) {
        write.reset();
        setDraft(next);
        setTarget('');
    }
    const view = query.data;
    if (!online) return <p role="status">Reconnect to manage Live replies.</p>;
    if (query.isPending) return <p role="status">Loading reply settings…</p>;
    if (!view)
        return (
            <>
                <p role="alert">
                    Live reply settings are unavailable. Check your connection and host version.
                </p>
                <button
                    className="soft"
                    disabled={query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    {query.isFetching ? 'Loading…' : 'Try again'}
                </button>
            </>
        );
    const settings = draft ?? view.settings;
    const { preset, instructions, automatic, tools, core } = settings;
    const { revision, evaluation } = view;
    const versions = view.versions
        .filter((v) => v.revision !== revision)
        .sort((a, b) => b.at - a.at);
    const action = write.variables?.action;
    const result = write.data;
    const failedWrite = write.error && action !== 'test';
    const feedback = failedWrite ? (
        <div className="stack">
            <p role="alert">
                {write.error instanceof ApiError && write.error.status === 409
                    ? 'Settings changed on another device. Reload before making changes.'
                    : 'Couldn’t confirm the change. Reload to check the saved settings.'}
            </p>
            <button
                className="soft"
                disabled={query.isFetching}
                onClick={async () => {
                    const refreshed = await query.refetch();
                    if (refreshed.isSuccess) reset();
                }}
            >
                {query.isFetching
                    ? 'Reloading…'
                    : draft
                      ? 'Reload & discard edits'
                      : 'Reload settings'}
            </button>
            {query.error && <p role="alert">Couldn’t reload settings. Try again.</p>}
        </div>
    ) : write.isSuccess && !result ? (
        <small role="status">
            {action === 'restore' ? 'Version restored.' : 'Settings saved.'}
        </small>
    ) : null;
    return (
        <section className="stack intelligence" aria-label="Live intelligence settings">
            <fieldset className="stack" disabled={write.isPending || !!failedWrite}>
                <div className="between wrap">
                    <span className="eyebrow">All devices · {preset}</span>
                    <span className="sub" role="status">
                        {draft ? 'Unsaved changes' : 'Saved on host'}
                    </span>
                </div>
                <p className="sub">
                    Settings apply to the next Live turn on all devices. End of speech changes when
                    you start a new session. Typed chat is unaffected.
                </p>
                <div
                    className="seg"
                    role="group"
                    aria-label="Presets"
                    aria-describedby="live-preset-hint"
                >
                    {presets.map((name) => (
                        <button
                            key={name}
                            aria-pressed={preset === name}
                            className={preset === name ? 'sel' : ''}
                            onClick={() => {
                                const chosen = view.presets[name];
                                const next = {
                                    ...chosen,
                                    preset: name,
                                    instructions,
                                    automatic,
                                    tools,
                                    core: core === 'off' ? core : chosen.core
                                };
                                reset(
                                    JSON.stringify(next) === JSON.stringify(view.settings)
                                        ? undefined
                                        : next
                                );
                            }}
                        >
                            {name}
                        </button>
                    ))}
                </div>
                <div className="intelligence-preset">
                    <b>
                        {settings.maxTokens} reply tokens · {settings.context.toLocaleString()}{' '}
                        context · {settings.endpoint === 'fixed' ? 'Fixed' : 'Adaptive'} pause
                    </b>
                    <small id="live-preset-hint">
                        Fast favors short answers. Thoughtful allows longer replies and more
                        history. Balanced is the default. Presets can change when Live asks Core for
                        help, but keep Core off if disabled. Instructions and tools stay the same.
                    </small>
                </div>
                <label className="field">
                    Ask Core for help
                    <select
                        aria-label="Ask Core for help"
                        aria-describedby="live-core-hint"
                        value={core}
                        onChange={(e) =>
                            reset({
                                ...settings,
                                preset: 'Custom',
                                core: e.target.value as Intelligence['core']
                            })
                        }
                    >
                        <option value="off">Instant · Gemma only</option>
                        <option value="adaptive">Adaptive · Ask Core when needed</option>
                        {view.coreFirst && (
                            <option value="first">Core first · Prefer deeper answers</option>
                        )}
                        {(!view.coreFirst || core === 'frequent') && (
                            <option value="frequent">Frequent · Longer questions</option>
                        )}
                    </select>
                    <small id="live-core-hint">
                        {core === 'first'
                            ? 'Prefer Core for eligible general questions, not greetings or personal lookups.'
                            : core === 'off'
                              ? 'Keep Live answers with local Gemma. Enabled lookups can still run.'
                              : core === 'frequent'
                                ? 'Ask Core for harder questions and more often for longer requests.'
                                : 'Start with local Gemma and ask Core for help with harder questions.'}{' '}
                        Core uses your chat model and may take longer. Live asks Core without giving
                        it tools.
                    </small>
                </label>
                <label className="field">
                    <span className="between">
                        Live instructions <span className="mono">{instructions.length}/800</span>
                    </span>
                    <textarea
                        aria-label="Live instructions"
                        aria-describedby="live-instructions-hint"
                        placeholder="For example, use short sentences and give one example."
                        maxLength={800}
                        autoComplete="off"
                        spellCheck={false}
                        value={instructions}
                        onChange={(e) =>
                            reset({ ...settings, preset: 'Custom', instructions: e.target.value })
                        }
                    />
                    <small id="live-instructions-hint">
                        Guide Gemma’s replies, not tool permissions. Don’t include secrets. Your
                        host keeps up to 10 previous versions, including instructions.
                    </small>
                </label>
                <Tuning
                    settings={settings}
                    edit={(patch) => reset({ ...settings, ...patch, preset: 'Custom' })}
                />
                <div className="flex">
                    <button className="soft" disabled={!draft} onClick={() => reset()}>
                        Discard
                    </button>
                    <button
                        className="solid grow"
                        disabled={!draft}
                        onClick={() => write.mutate({ action: 'save', revision, settings })}
                    >
                        {write.isPending && action === 'save' ? 'Saving…' : 'Save settings'}
                    </button>
                </div>
            </fieldset>
            {action === 'save' && feedback}
            <fieldset className="card stack" disabled={write.isPending || !!failedWrite}>
                <h3>Test a decision</h3>
                <p className="sub">
                    Try your draft on a sample question. Your host checks what Gemma would do
                    without saving changes or using your microphone, conversation or real tools.
                </p>
                <Choice
                    label="Scenario"
                    value={scenario}
                    options={scenarios}
                    change={(value) => {
                        setScenario(value);
                        write.reset();
                    }}
                />
                <button
                    className="soft"
                    onClick={() => write.mutate({ action: 'test', settings, scenario })}
                >
                    {write.isPending && action === 'test' ? 'Testing…' : 'Run test'}
                </button>
                {write.error && action === 'test' && (
                    <p role="alert">
                        Test unavailable or interrupted. Check Live on your host and try again.
                    </p>
                )}
                {result && (
                    <div role="status">
                        <b className="signal">
                            {result.passed ? 'Passed' : 'Did not pass'} · {result.elapsedMs} ms
                        </b>
                        <p>
                            Decision: {result.decision} · Expected: {result.expected}
                        </p>
                    </div>
                )}
            </fieldset>
            {evaluation && (
                <div className="card stack">
                    <div className="eyebrow">Host evaluation · Not a draft test</div>
                    <h3>
                        {evaluation.correct} of {evaluation.cases} routes matched ·{' '}
                        {evaluation.unsafe} unexpected {evaluation.unsafe === 1 ? 'read' : 'reads'}
                    </h3>
                    <p>{evaluation.summary}</p>
                    <small>95% of test cases took {evaluation.p95Ms} ms or less on the host.</small>
                </div>
            )}
            <details className="card intelligence-tuning">
                <summary>Version history · {versions.length} previous</summary>
                <fieldset className="stack" disabled={write.isPending || !!failedWrite}>
                    <small className="mono">Current: {revision}</small>
                    {!versions.length ? (
                        <p>No previous versions yet.</p>
                    ) : draft ? (
                        <p>Save or discard your edits before restoring a version.</p>
                    ) : (
                        <>
                            <label className="field">
                                Previous version
                                <select
                                    value={target}
                                    onChange={(e) => {
                                        setTarget(e.target.value);
                                        write.reset();
                                    }}
                                >
                                    <option value="">Choose a version</option>
                                    {versions.map((v) => (
                                        <option key={v.revision} value={v.revision}>
                                            {new Date(v.at).toLocaleString()} · {v.revision}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {target && (
                                <>
                                    <p>
                                        Restore this version on all devices? This replaces
                                        instructions, tool choices and Core settings too.
                                    </p>
                                    <button
                                        className="danger"
                                        onClick={() =>
                                            write.mutate({ action: 'restore', revision, target })
                                        }
                                    >
                                        {write.isPending && action === 'restore'
                                            ? 'Restoring…'
                                            : 'Restore this version'}
                                    </button>
                                </>
                            )}
                        </>
                    )}
                </fieldset>
            </details>
            {action === 'restore' && feedback}
            <div className="eyebrow label">Related settings</div>
            <div className="cell">
                <Row
                    icon="talk"
                    title={sections.persona}
                    detail="Name, humor & reply style"
                    onClick={() => open('persona')}
                />
                <Row
                    icon="mic"
                    title={sections.sound}
                    detail="Voice and speaking speed"
                    onClick={() => open('sound')}
                />
                <Row
                    icon="wave"
                    title={sections.live}
                    detail={
                        preview
                            ? 'Language & base pause'
                            : 'Language, base pause, Gemma device & service'
                    }
                    onClick={() => open('live')}
                />
            </div>
        </section>
    );
}
