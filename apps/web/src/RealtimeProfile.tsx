import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { preview, useConnection } from './api';
import { IconButton, Row, Tile } from './ui';
import './RealtimeProfile.css';

export interface LiveSetupView {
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

export function LiveSetup({ studio }: { studio: () => void }) {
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

    if (!online) return <p>Reconnect to manage Live on your host.</p>;
    if (setup.isPending) return <p role="status">Checking your host…</p>;
    if (
        setup.error ||
        !view ||
        typeof view.supported !== 'boolean' ||
        (view.supported &&
            (!['cpu', 'vulkan'].includes(view.backend) ||
                !['auto', 'en', 'es'].includes(view.language) ||
                !['idle', 'downloading', 'starting', 'stopping', 'failed'].includes(view.stage) ||
                !Number.isInteger(view.pauseMs) ||
                view.pauseMs < 480 ||
                view.pauseMs > 1500))
    )
        return (
            <>
                <p role="alert">
                    Live setup is unavailable. Check for a host update or use Classic.
                </p>
                <button className="soft" onClick={() => void setup.refetch()}>
                    Check again
                </button>
            </>
        );
    const backend = backendChoice ?? view.backend;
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
                        <h3>{status(view)}</h3>
                        <p className="sub">
                            {gib(view.availableMiB)} memory · {gib(view.freeMiB)} disk free
                        </p>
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
                        Use Classic on this host. Live needs a supported Linux host with local model
                        support.
                    </p>
                ) : (
                    (write.error || view.problem || view.stage === 'failed') && (
                        <p className="notice" role="alert">
                            {guidance(view.problem)}
                        </p>
                    )
                )}
            </div>
            {view.supported && (
                <>
                    <div className="eyebrow">Local processing · All devices</div>
                    <label className="field">
                        Compute device
                        <select
                            disabled={locked}
                            value={backend}
                            onChange={(e) => {
                                setBackend(e.target.value as LiveSetupView['backend']);
                                setConsent(false);
                            }}
                        >
                            <option value="cpu">CPU</option>
                            <option value="vulkan">AMD GPU · Vulkan</option>
                        </select>
                    </label>
                    {!(view.backends?.includes(backend) ?? view.installed) ? (
                        <>
                            <p>
                                {view.installed
                                    ? 'Download the additional llama.cpp runtime from GitHub. Your existing models will be reused.'
                                    : 'Download about 5 GiB to your host: Gemma 4 E4B from Hugging Face, llama.cpp and Nemotron 3.5 ASR from GitHub, and runtime packages from PyPI.'}
                            </p>
                            <p className="sub">
                                Recognition and local replies run on your host. Setup enables the
                                service at login. Your microphone stays off until you start Live in
                                Talk.
                            </p>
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
                        <>
                            {(!view.enabled || backend !== view.backend) && (
                                <button
                                    className="solid"
                                    disabled={locked}
                                    onClick={() => write.mutate({ action: 'enable', backend })}
                                >
                                    {view.enabled
                                        ? 'Apply device & restart'
                                        : 'Enable & start Live'}
                                </button>
                            )}
                            {view.enabled && (
                                <>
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
                                                    onClick={() =>
                                                        write.mutate({ action: 'restart' })
                                                    }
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
                                    <small>
                                        Stopping or restarting interrupts Live sessions. Disable to
                                        prevent automatic startup at login. Downloads stay on your
                                        host.
                                    </small>
                                </>
                            )}
                            <div className="card stack">
                                <div className="eyebrow">Next Live session</div>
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
                                        Pause before sending <b className="mono">{pauseMs} ms</b>
                                    </span>
                                    <input
                                        type="range"
                                        min={480}
                                        max={1500}
                                        step={1}
                                        value={pauseMs}
                                        disabled={locked}
                                        onChange={(e) => setPause(e.target.valueAsNumber)}
                                    />
                                </label>
                                <small>Use a longer pause for corrections. Default: 820 ms.</small>
                                <button
                                    className="soft"
                                    disabled={locked || !changed}
                                    onClick={() =>
                                        write.mutate({ action: 'configure', language, pauseMs })
                                    }
                                >
                                    Save recognition
                                </button>
                            </div>
                        </>
                    )}
                </>
            )}
            <div className="cell">
                <Row
                    icon="mic"
                    title="Voice Studio"
                    detail={
                        preview
                            ? 'Choose the voice for spoken replies'
                            : 'Choose the voice shared by Live and Classic'
                    }
                    onClick={studio}
                />
            </div>
        </section>
    );
}
