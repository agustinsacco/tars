import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, preview, useConnection } from './api';
import { IconButton, Row, Tile } from './ui';
import './RealtimeProfile.css';

export interface LiveSetupView {
    model?: {
        id: string;
        quantization: string;
        runtime: string;
        build: string;
        nativeTools: boolean;
        thinking: boolean;
        maxContext: number;
        minimumMiB: number;
    };
    installed: boolean;
    backends?: ('cpu' | 'vulkan')[];
    enabled: boolean;
    running: boolean;
    ready: boolean;
    supported: boolean;
    backend: 'cpu' | 'vulkan';
    availableMiB: number;
    freeMiB: number;
    language: 'auto' | 'en' | 'es';
    pauseMs: number;
    stage: 'idle' | 'downloading' | 'starting' | 'stopping' | 'failed';
    received: number;
    total: number;
    problem?: string;
}

type Action =
    | { action: 'install'; consent: true; backend: LiveSetupView['backend'] }
    | { action: 'enable'; backend: LiveSetupView['backend'] }
    | { action: 'stop' | 'start' | 'disable' | 'restart' }
    | { action: 'configure'; language: LiveSetupView['language']; pauseMs: number };

const devices = { cpu: 'CPU', vulkan: 'AMD GPU · Vulkan' };
const pauses = [
    ['Quick', 590],
    ['Default', 820],
    ['Patient', 1200]
] as const;
const key = ['realtime/setup'];
const busy = (view?: LiveSetupView) =>
    !!view && ['downloading', 'starting', 'stopping'].includes(view.stage);
const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GiB`;

function status(view: LiveSetupView) {
    if (!view.supported) return 'Host not supported';
    if (view.stage === 'downloading') return 'Downloading & verifying';
    if (view.stage === 'starting') return 'Starting Live';
    if (view.stage === 'stopping') return 'Stopping Live';
    if (view.stage === 'failed') return 'Setup needs attention';
    if (view.ready) return 'Ready to talk';
    if (!view.installed) return 'Set up on your host';
    if (!view.enabled) return 'Installed · Disabled';
    return view.running ? 'Running · Not ready' : 'Installed · Stopped';
}

function guidance(problem?: string) {
    switch (problem) {
        case 'interrupted':
            return 'Download interrupted. Retry to reuse verified files.';
        case 'disk':
            return 'Free disk space on your host, then try again.';
        case 'memory':
            return 'Close other applications on your host to free memory.';
        case 'vulkan':
            return 'GPU unavailable. Choose CPU and try again.';
        case 'busy':
            return 'End the active Live session and refresh.';
        default:
            return 'Check host resources and connectivity. Try CPU if GPU startup fails.';
    }
}

export function LiveSetup({
    screen,
    open
}: {
    screen: 'listening' | 'compute' | 'both';
    open: (section: 'studio' | 'compute' | 'speech' | 'live') => void;
}) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const [backendChoice, setBackend] = useState<LiveSetupView['backend']>();
    const [languageChoice, setLanguage] = useState<LiveSetupView['language']>();
    const [pauseChoice, setPause] = useState<number>();
    const [consent, setConsent] = useState(false);
    const setup = useQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
            api.request<LiveSetupView>('realtime/setup', 'GET', undefined, signal),
        enabled: online,
        retry: false,
        gcTime: 0,
        refetchInterval: ({ state }) => (!state.error && busy(state.data) ? 1500 : false)
    });
    const view = setup.data;
    const write = useMutation({
        networkMode: 'always',
        retry: false,
        mutationFn: async (action: Action) => {
            await cache.cancelQueries({ queryKey: key });
            if (!online || !navigator.onLine) throw Error('Offline');
            return api.request<LiveSetupView>('realtime/setup', 'POST', action);
        },
        onSuccess: (snapshot, action) => {
            cache.setQueryData(key, snapshot);
            if (action.action === 'configure') {
                setLanguage(undefined);
                setPause(undefined);
            }
            if ('backend' in action)
                setBackend((current) => (current === action.backend ? undefined : current));
        },
        onError: () => void cache.invalidateQueries({ queryKey: key })
    });
    useEffect(() => {
        if (view) void cache.invalidateQueries({ queryKey: ['realtime/status'] });
    }, [view?.stage, view?.ready, view?.language, view?.pauseMs, cache]);

    if (!online) return <p role="status">Reconnect to manage Live on your host.</p>;
    if (setup.isPending) return <p role="status">Checking your host…</p>;
    if (
        setup.error ||
        !view ||
        typeof view.supported !== 'boolean' ||
        (view.supported &&
            (!['cpu', 'vulkan'].includes(view.backend) ||
                (view.backends !== undefined &&
                    (!Array.isArray(view.backends) ||
                        view.backends.some((name) => !['cpu', 'vulkan'].includes(name)))) ||
                !['auto', 'en', 'es'].includes(view.language) ||
                !['idle', 'downloading', 'starting', 'stopping', 'failed'].includes(view.stage) ||
                !Number.isInteger(view.pauseMs) ||
                view.pauseMs < 480 ||
                view.pauseMs > 1500))
    )
        return (
            <>
                <p role="alert">
                    Live setup is unavailable. Check for a host update or use Classic
                    {preview ? ' in Settings → Advanced' : ''}.
                </p>
                <button
                    className="soft"
                    disabled={setup.isFetching}
                    onClick={() => void setup.refetch()}
                >
                    {setup.isFetching ? 'Checking…' : 'Check again'}
                </button>
            </>
        );
    const backend = backendChoice ?? view.backend;
    // Older hosts report installation without an inventory of individual runtimes.
    const installed = view.supported && (view.backends?.includes(backend) ?? view.installed);
    const language = languageChoice ?? view.language;
    const pauseMs = pauseChoice ?? view.pauseMs;
    const locked = write.isPending || busy(view);
    const changed = language !== view.language || pauseMs !== view.pauseMs;
    const progress =
        view.total > 0 ? Math.min(100, Math.floor((100 * view.received) / view.total)) : undefined;
    return (
        <section className="stack live-setup" aria-label="Live setup">
            <div className="card stack">
                <div className="flex">
                    <Tile name="wave" signal={view.ready} />
                    <div className="grow" role="status">
                        <h3>
                            {write.isPending && write.variables.action !== 'configure'
                                ? 'Updating Live…'
                                : status(view)}
                        </h3>
                        {view.supported && (
                            <p className="sub">
                                {view.installed &&
                                    screen !== 'listening' &&
                                    `Gemma: ${devices[view.backend]} · `}
                                {view.enabled ? 'Starts at login' : 'Auto-start off'}
                            </p>
                        )}
                    </div>
                    <IconButton
                        label="Refresh Live status"
                        name="refresh"
                        disabled={write.isPending || setup.isFetching}
                        onClick={() => {
                            write.reset();
                            void setup.refetch();
                        }}
                    />
                </div>
                {view.supported && screen !== 'listening' && (
                    <small>
                        Host · {gib(view.availableMiB)} RAM available · {gib(view.freeMiB)} disk
                        free. Live needs 10 GiB of available RAM at startup.
                    </small>
                )}
                {busy(view) && (
                    <>
                        <progress
                            aria-label="Setup progress"
                            max={100}
                            value={view.stage === 'downloading' ? progress : undefined}
                        />
                        <small>
                            {view.stage === 'downloading' &&
                                progress !== undefined &&
                                `${progress}% · `}
                            You can leave this screen. Setup continues on your host.
                        </small>
                    </>
                )}
                {!view.supported ? (
                    <p>
                        Use Classic{preview ? ' in Settings → Advanced' : ''} on this host. Live
                        requires Linux x86-64, Python 3.12, Bubblewrap and a systemd user service.
                    </p>
                ) : (
                    ((write.error && write.variables.action !== 'configure') ||
                        view.problem ||
                        view.stage === 'failed') && (
                        <p className="notice" role="alert">
                            {write.error instanceof ApiError && write.error.status === 409
                                ? 'Wait for setup to finish or end active Live audio, then refresh.'
                                : guidance(view.problem)}
                        </p>
                    )
                )}
            </div>
            {screen === 'listening' && (
                <div className="cell">
                    <Row
                        icon="host"
                        title="Voice infrastructure"
                        detail={
                            view.ready
                                ? 'Manage Live, downloads & services'
                                : 'Check requirements and set up Live'
                        }
                        onClick={() => open('compute')}
                    />
                </div>
            )}
            {view.supported && screen !== 'compute' && (
                <div className="card stack">
                    <div className="eyebrow">Next Live session · All devices</div>
                    <h3>How Live listens</h3>
                    <p className="sub">
                        Choose the language you speak, or use automatic detection if you switch
                        languages.
                    </p>
                    <label className="field">
                        Recognition language
                        <select
                            disabled={locked}
                            value={language}
                            onChange={(e) =>
                                setLanguage(e.target.value as LiveSetupView['language'])
                            }
                        >
                            <option value="auto">Detect automatically</option>
                            <option value="en">English</option>
                            <option value="es">Spanish</option>
                        </select>
                    </label>
                    <label className="stack live-pause">
                        <span className="between">
                            Pause before sending <b className="mono signal">{pauseMs} ms</b>
                        </span>
                        <input
                            type="range"
                            aria-label="Pause before sending"
                            aria-valuetext={`${pauseMs} milliseconds`}
                            aria-describedby="live-pause-hint"
                            min={480}
                            max={1500}
                            step={1}
                            value={pauseMs}
                            disabled={locked}
                            onChange={(e) => setPause(e.target.valueAsNumber)}
                        />
                    </label>
                    <div className="seg" role="group" aria-label="Pause presets">
                        {pauses.map(([label, ms]) => (
                            <button
                                key={ms}
                                className={pauseMs === ms ? 'sel' : ''}
                                aria-pressed={pauseMs === ms}
                                disabled={locked}
                                onClick={() => setPause(ms)}
                            >
                                {label}
                                <span className="mono">{ms} ms</span>
                            </button>
                        ))}
                    </div>
                    <small id="live-pause-hint">
                        Live waits for this much silence before replying. Choose Patient if it cuts
                        you off. Adaptive pause can wait longer for unfinished sentences. See{' '}
                        {preview ? 'Intelligence' : 'Live intelligence'}.
                    </small>
                    <div className="flex">
                        {changed && (
                            <button
                                className="soft"
                                disabled={locked}
                                onClick={() => {
                                    setLanguage(undefined);
                                    setPause(undefined);
                                }}
                            >
                                Discard
                            </button>
                        )}
                        <button
                            className="solid grow"
                            disabled={locked || !changed}
                            onClick={() => write.mutate({ action: 'configure', language, pauseMs })}
                        >
                            {write.isPending && write.variables.action === 'configure'
                                ? 'Saving…'
                                : 'Save recognition'}
                        </button>
                    </div>
                    {write.error && write.variables.action === 'configure' && (
                        <small role="alert">
                            Couldn’t confirm recognition settings. Refresh to check what was saved.
                        </small>
                    )}
                    {!changed && write.isSuccess && write.variables.action === 'configure' && (
                        <small role="status">
                            Saved for the next Live session. No restart needed.
                        </small>
                    )}
                </div>
            )}
            {view.supported && screen !== 'listening' && (
                <>
                    <div className="card stack">
                        <div className="eyebrow">Host · All devices</div>
                        <h3>Local replies</h3>
                        {view.model && (
                            <details className="modelProfile">
                                <summary>Model profile · {view.model.quantization}</summary>
                                <dl>
                                    <dt>Model</dt>
                                    <dd>{view.model.id}</dd>
                                    <dt>Runtime</dt>
                                    <dd>
                                        {view.model.runtime} · {view.model.build}
                                    </dd>
                                    <dt>Native tools</dt>
                                    <dd>{view.model.nativeTools ? 'Supported' : 'Unavailable'}</dd>
                                    <dt>Thinking</dt>
                                    <dd>{view.model.thinking ? 'Supported' : 'Unavailable'}</dd>
                                    <dt>Max context</dt>
                                    <dd>{view.model.maxContext.toLocaleString()} tokens</dd>
                                    <dt>Startup RAM</dt>
                                    <dd>{gib(view.model.minimumMiB)}</dd>
                                </dl>
                                <small>
                                    The host can limit conversation history to fit available memory.
                                    Set reply length and tool access in Intelligence.
                                </small>
                            </details>
                        )}
                        <p className="sub">
                            Gemma answers Live questions on your host. Choose CPU if you’re unsure
                            or use a compatible AMD graphics card for faster replies.
                        </p>
                        <label className="field">
                            Gemma compute device
                            <select
                                disabled={locked}
                                value={backend}
                                onChange={(e) => {
                                    setBackend(e.target.value as LiveSetupView['backend']);
                                    setConsent(false);
                                }}
                            >
                                <option value="cpu">{devices.cpu}</option>
                                <option value="vulkan">{devices.vulkan}</option>
                            </select>
                        </label>
                        {!!view.backends?.length && (
                            <small>
                                Installed runtimes:{' '}
                                {view.backends.map((name) => devices[name]).join(', ')}.
                            </small>
                        )}
                        <details className="modelProfile">
                            <summary>How the voice services work</summary>
                            <p className="sub">
                                Gemma 4 E4B runs through llama.cpp. The AMD option requires Mesa
                                RADV. Your host checks compatibility when you install or start Live.
                            </p>
                            <p className="sub">
                                Nemotron 3.5 transcribes speech on the host CPU. Speech output is
                                separate, including optional Gufo on ROCm. Core uses its own model
                                and provider.
                            </p>
                        </details>
                        {(!view.enabled || backend !== view.backend || !installed) && (
                            <small>
                                End Live audio first. Applying this choice starts or restarts Live
                                and enables it at login.
                            </small>
                        )}
                        {!installed ? (
                            <>
                                <p>
                                    {view.installed || view.backends?.length
                                        ? 'Download the additional llama.cpp runtime from GitHub. Your existing models will be reused. Allow 1 GiB of free disk space.'
                                        : 'Download about 5 GiB to your host: Gemma 4 E4B from Hugging Face, llama.cpp and Nemotron 3.5 ASR from GitHub, and runtime packages from PyPI. Allow 8 GiB of free disk space.'}
                                </p>
                                <small>
                                    Your microphone stays off until you start a conversation.
                                </small>
                                <label className="live-consent">
                                    <input
                                        type="checkbox"
                                        disabled={locked}
                                        checked={consent}
                                        onChange={(e) => setConsent(e.target.checked)}
                                    />
                                    I agree to download and enable Live on this host.
                                </label>
                                <button
                                    className="solid"
                                    disabled={locked || !consent}
                                    onClick={() => {
                                        setConsent(false);
                                        write.mutate({ action: 'install', consent: true, backend });
                                    }}
                                >
                                    Download &amp; enable Live
                                </button>
                            </>
                        ) : (
                            (!view.enabled || backend !== view.backend) && (
                                <button
                                    className="solid"
                                    disabled={locked}
                                    onClick={() => write.mutate({ action: 'enable', backend })}
                                >
                                    {view.enabled
                                        ? 'Apply device & restart'
                                        : 'Enable & start Live'}
                                </button>
                            )
                        )}
                    </div>
                    {view.enabled && (
                        <div className="card stack">
                            <h3>Live service · {devices[view.backend]}</h3>
                            <small>
                                End Live audio on all devices first. Stop is temporary. Restart
                                reloads the models. Disable stops Live and turns off automatic
                                startup without removing downloads.
                            </small>
                            <div className="live-actions">
                                {view.running ? (
                                    <>
                                        <button
                                            className="soft"
                                            disabled={locked}
                                            onClick={() => write.mutate({ action: 'stop' })}
                                        >
                                            Stop service
                                        </button>
                                        <button
                                            className="soft"
                                            disabled={locked}
                                            onClick={() => write.mutate({ action: 'restart' })}
                                        >
                                            Restart service
                                        </button>
                                    </>
                                ) : (
                                    <button
                                        className="soft"
                                        disabled={locked}
                                        onClick={() => write.mutate({ action: 'start' })}
                                    >
                                        Start service
                                    </button>
                                )}
                                <button
                                    className="soft"
                                    disabled={locked}
                                    onClick={() => write.mutate({ action: 'disable' })}
                                >
                                    Disable Live
                                </button>
                            </div>
                        </div>
                    )}
                </>
            )}
            <div className="cell">
                {screen === 'compute' && (
                    <>
                        <Row
                            icon="wave"
                            title="Listening & recognition"
                            detail="Language and pause before replying"
                            onClick={() => open('live')}
                        />
                        <Row
                            icon="host"
                            title="Speech service"
                            detail="Dictation, Classic recognition & Piper fallback"
                            onClick={() => open('speech')}
                        />
                    </>
                )}
                <Row
                    icon="mic"
                    title="Voice Studio"
                    detail={
                        preview
                            ? 'Choose the voice for spoken replies'
                            : 'Choose the voice shared by Live and Classic'
                    }
                    onClick={() => open('studio')}
                />
            </div>
        </section>
    );
}
