import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError, native, useConnection } from './api';
import { playStudioPreview } from './stream';
import { Icon, IconButton, Loading, Problem, Row, Tile } from './ui';
import './VoiceStudio.css';

export interface StudioProfile {
    engine: string;
    speaker: string;
    instructions: string;
    seed: number;
}
interface Model {
    id: string;
    label: string;
    runtime: string;
    description: string;
    controls: ('speaker' | 'instructions' | 'seed')[];
    speakers: string[];
}
interface StudioStatus {
    catalog: Model[];
    profile: StudioProfile;
    streaming: boolean;
    runtime: {
        supported: boolean;
        canUnload?: boolean;
        installed: string[];
        active: string | null;
        busy: boolean;
        message: string;
        failed: boolean;
        availableMiB: number;
    };
    lastTest?: { firstMs: number; totalMs: number; audioMs: number };
}
const queryKey = ['studio'];
const maxSeed = 2147483647;

function usePreview(online: boolean) {
    const { api } = useConnection();
    const current = useRef<AbortController | null>(null);
    const [playing, setPlaying] = useState(false);
    const [error, setError] = useState<Error | null>(null);
    function stop() {
        current.current?.abort();
    }
    useEffect(() => {
        if (!online) {
            stop();
            setError(null);
        }
        const hide = () => {
            if (document.hidden) stop();
        };
        document.addEventListener('visibilitychange', hide);
        window.addEventListener('pagehide', stop);
        window.addEventListener('offline', stop);
        window.addEventListener('tars:interrupt', stop);
        return () => {
            document.removeEventListener('visibilitychange', hide);
            window.removeEventListener('pagehide', stop);
            window.removeEventListener('offline', stop);
            window.removeEventListener('tars:interrupt', stop);
            stop();
        };
    }, [online]);
    async function play(profile: StudioProfile, text: string) {
        if (current.current || !online || !navigator.onLine) return;
        const controller = new AbortController();
        current.current = controller;
        function release() {
            if (current.current !== controller) return;
            current.current = null;
            native({ type: 'audio', active: false });
            setPlaying(false);
        }
        controller.signal.addEventListener('abort', release, { once: true });
        setError(null);
        setPlaying(true);
        native({ type: 'audio', active: true });
        try {
            await playStudioPreview(api, profile, text, controller.signal);
        } catch (e) {
            if (!controller.signal.aborted)
                setError(e instanceof Error ? e : Error('Preview unavailable.'));
        } finally {
            release();
        }
    }
    return { play, stop, playing, error };
}

export function VoiceStudio() {
    const { api, online } = useConnection();
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) =>
            api.request<StudioStatus>('studio/status', 'GET', undefined, signal),
        enabled: online,
        refetchInterval: (q) => (q.state.data?.runtime?.busy ? 2000 : 30000)
    });
    const status = query.data;
    const unavailable = query.error instanceof ApiError && query.error.status === 404;
    return (
        <>
            <div className="eyebrow label">Voice Studio · All devices</div>
            {unavailable || (status && !status.catalog?.length) ? (
                <p className="sub">
                    Voice Studio isn’t available on this host. Use Local speech for Piper.
                </p>
            ) : (
                <>
                    {!online ? (
                        <p className="sub">Reconnect to manage voices.</p>
                    ) : (
                        <Loading query={query} />
                    )}
                    {status?.catalog?.length && (
                        <StudioPanel
                            status={status}
                            refresh={() => void query.refetch()}
                            refreshing={query.isFetching}
                            connected={online && !query.error}
                        />
                    )}
                </>
            )}
        </>
    );
}

function StudioPanel({
    status,
    refresh,
    refreshing,
    connected
}: {
    status: StudioStatus;
    refresh: () => void;
    refreshing: boolean;
    connected: boolean;
}) {
    const { api } = useConnection();
    const cache = useQueryClient();
    const { catalog, runtime, profile, streaming, lastTest } = status;
    const [selected, setSelected] = useState(profile.engine);
    const model = catalog.find((item) => item.id === selected) ?? catalog[0];
    const { id, controls, speakers } = model;
    const piper = id === 'piper';
    const loaded = runtime.active === id;
    const installed = runtime.installed.includes(id);
    const name = (engine: string) => catalog.find((m) => m.id === engine)?.label ?? engine;
    const preview = usePreview(connected && loaded && runtime.supported && !runtime.busy);
    const [approved, setApproved] = useState<Model>();
    const consent = approved === model;
    const [text, setText] = useState('Good morning. It’s a quiet day on the coast.');
    const [draft, setDraft] = useState<StudioProfile>();
    const voice =
        draft?.engine === id
            ? draft
            : profile.engine === id
              ? profile
              : {
                    engine: id,
                    speaker: controls.includes('speaker') ? (speakers[0] ?? '') : 'ryan',
                    instructions: '',
                    seed: 42
                };
    const payload = {
        profile: voice,
        test: {},
        install: { engine: id, consent: true },
        load: { engine: id }
    };
    const change = useMutation({
        onMutate: () => cache.cancelQueries({ queryKey }),
        mutationFn: (action: keyof typeof payload) => {
            if (!connected || !navigator.onLine) throw Error('Reconnect before making changes.');
            if (action === 'install' && !consent) throw Error('Approve the download first.');
            return api.request<StudioStatus>(`studio/${action}`, 'POST', payload[action]);
        },
        onSuccess: (next, action) => {
            cache.setQueryData(queryKey, next);
            if (action === 'profile') setDraft(undefined);
        },
        onSettled: () => setApproved(undefined)
    });
    const busy = !connected || change.isPending || runtime.busy || preview.playing;
    const validSeed = Number.isInteger(voice.seed) && voice.seed >= 1 && voice.seed <= maxSeed;
    const valid =
        validSeed &&
        (!controls.includes('instructions') || !!voice.instructions.trim()) &&
        (!controls.includes('speaker') || speakers.includes(voice.speaker));
    const dirty =
        voice.engine !== profile.engine ||
        voice.speaker !== profile.speaker ||
        voice.seed !== profile.seed ||
        voice.instructions !== profile.instructions;
    const pending = change.isPending ? change.variables : undefined;
    const save = (
        <button
            type="button"
            className="solid"
            disabled={busy || !valid || !dirty}
            onClick={() => change.mutate('profile')}
        >
            {pending === 'profile' ? 'Saving…' : !dirty ? 'Voice saved' : 'Save voice'}
        </button>
    );
    return (
        <section className="voice-studio stack card" aria-label="Voice Studio">
            <div className="flex">
                <Tile name="wave" signal />
                <div className="grow" role="status">
                    <h3>Saved voice · {name(profile.engine)}</h3>
                    <p className="sub">
                        {streaming
                            ? 'Streaming from this host'
                            : profile.engine === 'piper'
                              ? 'Managed in Local speech'
                              : 'Piper fallback · Saved voice not streaming'}
                    </p>
                </div>
                <IconButton
                    name="refresh"
                    label="Refresh studio status"
                    disabled={!connected || refreshing || change.isPending}
                    onClick={refresh}
                />
            </div>
            <label className="field">
                <span className="between wrap">
                    Voice model <span className="mono">{model.runtime}</span>
                </span>
                <select
                    aria-label="Voice model"
                    value={id}
                    onChange={(e) => {
                        setSelected(e.target.value);
                        setDraft(undefined);
                        setApproved(undefined);
                        change.reset();
                    }}
                    disabled={change.isPending || preview.playing}
                >
                    {[...new Set(catalog.map((m) => m.runtime))].map((runtimeName) => (
                        <optgroup label={runtimeName} key={runtimeName}>
                            {catalog
                                .filter((m) => m.runtime === runtimeName)
                                .map((m) => (
                                    <option value={m.id} key={m.id}>
                                        {m.label}
                                    </option>
                                ))}
                        </optgroup>
                    ))}
                </select>
                <small>{model.description}</small>
            </label>
            {runtime.message && (
                <div
                    className={runtime.failed ? 'notice' : 'sub'}
                    role={runtime.failed ? 'alert' : 'status'}
                >
                    {runtime.message}
                </div>
            )}
            {piper ? (
                <>
                    {(runtime.active || runtime.canUnload) && (
                        <button
                            type="button"
                            className="soft"
                            disabled={busy}
                            onClick={() => change.mutate('load')}
                        >
                            {pending === 'load'
                                ? 'Unloading…'
                                : runtime.active
                                  ? `Unload ${name(runtime.active)}`
                                  : 'Unload GPU voice'}
                        </button>
                    )}
                    {dirty && save}
                </>
            ) : !runtime.supported ? (
                <p className="sub">
                    This host doesn’t support this runtime. Select Piper to use Local speech.
                </p>
            ) : !installed && !loaded ? (
                <>
                    <Row
                        icon="shield"
                        title="Allow local download"
                        detail={`Download ${model.label} and ${model.runtime} to your host. This may take several GB. Speech is processed locally.`}
                        checked={consent}
                        disabled={busy}
                        onClick={() => setApproved(consent ? undefined : model)}
                    />
                    <button
                        type="button"
                        className="solid"
                        disabled={busy || !consent}
                        onClick={() => change.mutate('install')}
                    >
                        {pending === 'install' ? 'Starting download…' : 'Install model'}
                    </button>
                </>
            ) : !loaded ? (
                <>
                    <p className="sub">
                        Loading replaces the current model without changing your saved voice.
                        Replies fall back to Piper when the saved model isn’t loaded.
                    </p>
                    <button
                        type="button"
                        className="solid"
                        disabled={busy}
                        onClick={() => change.mutate('load')}
                    >
                        {pending === 'load' ? 'Loading…' : 'Load model'}
                    </button>
                </>
            ) : (
                <>
                    <VoiceFields
                        model={model}
                        voice={voice}
                        setDraft={setDraft}
                        disabled={busy}
                        validSeed={validSeed}
                    />
                    <label className="field">
                        Preview text
                        <textarea
                            maxLength={240}
                            rows={2}
                            disabled={busy}
                            value={text}
                            onChange={(e) => setText(e.target.value)}
                        />
                    </label>
                    <div className="studio-actions">
                        {preview.playing ? (
                            <button type="button" className="soft" onClick={preview.stop}>
                                <Icon name="stop" />
                                Stop preview
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="soft"
                                disabled={busy || !valid || !text.trim()}
                                onClick={() => void preview.play(voice, text.trim())}
                            >
                                <Icon name="wave" />
                                Preview
                            </button>
                        )}
                        {save}
                    </div>
                    <Problem error={preview.error} />
                </>
            )}
            <Problem error={change.error} />
            <div className="studio-runtime between">
                <div className="grow">
                    <b>
                        {runtime.active
                            ? `Loaded · ${name(runtime.active)}`
                            : 'No studio model loaded'}
                    </b>
                    <p className="sub">
                        {runtime.availableMiB.toLocaleString('en-US')} MiB RAM available
                    </p>
                </div>
                {loaded && runtime.supported && (
                    <button
                        type="button"
                        className="chip"
                        disabled={busy}
                        onClick={() => change.mutate('test')}
                    >
                        <Icon name="pulse" />
                        {pending === 'test' ? 'Testing…' : 'Test speed'}
                    </button>
                )}
            </div>
            {lastTest && (
                <div role="status" className="studio-metrics">
                    <span className="eyebrow">Last speed test</span>
                    <span className="sub">
                        First audio<b>{lastTest.firstMs} ms</b>
                    </span>
                    <span className="sub">
                        Total time<b>{lastTest.totalMs} ms</b>
                    </span>
                    <span className="sub">
                        Audio length<b>{lastTest.audioMs} ms</b>
                    </span>
                </div>
            )}
        </section>
    );
}

function VoiceFields({
    model,
    voice,
    setDraft,
    disabled,
    validSeed
}: {
    model: Model;
    voice: StudioProfile;
    setDraft: (value: StudioProfile) => void;
    disabled: boolean;
    validSeed: boolean;
}) {
    const { controls, speakers } = model;
    return (
        <>
            {controls.includes('speaker') && (
                <label className="field">
                    Speaker
                    <select
                        value={voice.speaker}
                        disabled={disabled}
                        onChange={(e) => setDraft({ ...voice, speaker: e.target.value })}
                    >
                        {speakers.map((speaker) => (
                            <option key={speaker}>{speaker}</option>
                        ))}
                    </select>
                </label>
            )}
            {controls.includes('instructions') && (
                <label className="field">
                    Voice description
                    <textarea
                        aria-label="Voice description"
                        required
                        maxLength={500}
                        disabled={disabled}
                        value={voice.instructions}
                        placeholder="Warm and steady, with a low pitch and short pauses."
                        onChange={(e) => setDraft({ ...voice, instructions: e.target.value })}
                    />
                    <span className="between">
                        <small>Describe speech delivery, not task commands.</small>
                        <span className="mono studio-count">{voice.instructions.length}/500</span>
                    </span>
                </label>
            )}
            {controls.includes('seed') && (
                <>
                    <div className="studio-seed flex">
                        <label className="field grow">
                            Seed
                            <input
                                type="number"
                                inputMode="numeric"
                                min={1}
                                max={maxSeed}
                                aria-invalid={!validSeed}
                                disabled={disabled}
                                value={Number.isNaN(voice.seed) ? '' : voice.seed}
                                onChange={(e) =>
                                    setDraft({ ...voice, seed: e.target.valueAsNumber })
                                }
                            />
                        </label>
                        <button
                            type="button"
                            className="soft"
                            disabled={disabled}
                            onClick={() =>
                                setDraft({
                                    ...voice,
                                    seed: Math.floor(Math.random() * maxSeed) + 1
                                })
                            }
                        >
                            <Icon name="refresh" /> New seed
                        </button>
                    </div>
                    <small>
                        {validSeed
                            ? 'Try a new seed for a variation. Saving keeps the settings, not an exact voice clone.'
                            : 'Enter a whole number from 1 to 2147483647.'}
                    </small>
                </>
            )}
        </>
    );
}
