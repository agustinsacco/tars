import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError, native, preview as conversationUI, useConnection } from './api';
import { ChatIcon } from './ChatIcon';
import { playStudioPreview } from './stream';
import { descriptionLimit, relay, StudioDesign } from './StudioDesign';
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
const designs = [
    {
        name: 'Harbor',
        tone: 'Warm · measured',
        instructions:
            'A warm, low voice. Speak at a measured pace with gentle pauses between ideas.',
        seed: 42
    },
    relay,
    {
        name: 'Spark',
        tone: 'Bright · brisk',
        instructions:
            'Bright and conversational, with a quick rhythm and a light lift at the end of each phrase.',
        seed: 318
    },
    {
        name: 'Atlas',
        tone: 'Deep · precise',
        instructions:
            'A deep, resonant narrator. Give each word crisp articulation and keep the tempo even.',
        seed: 760
    },
    {
        name: 'Willow',
        tone: 'Soft · unhurried',
        instructions:
            'Soft and airy, like a quiet conversation. Slow down at commas and let sentences settle.',
        seed: 1053
    }
];
const speakerTones = new Map([
    ['ryan', 'Dynamic · clear'],
    ['aiden', 'Bright · relaxed'],
    ['serena', 'Warm · gentle'],
    ['vivian', 'Clear · lively'],
    ['uncle_fu', 'Mellow · rich'],
    ['dylan', 'Youthful · crisp'],
    ['eric', 'Lively · bright'],
    ['ono_anna', 'Light · playful'],
    ['sohee', 'Warm · open']
]);

function speakerName(speaker: string) {
    if (speaker === 'local') return 'Local reference';
    return speaker.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function designFor(voice: StudioProfile) {
    if (voice.engine === 'design')
        return designs.find((d) => d.instructions === voice.instructions);
}

function voiceName(model: Model, voice: StudioProfile) {
    const design = designFor(voice);
    if (design) return design.name;
    if (model.controls.includes('speaker')) return speakerName(voice.speaker);
    return model.controls.includes('instructions') ? 'Custom design' : model.label;
}

function presets(model: Model) {
    const base = { engine: model.id, speaker: 'ryan', instructions: '', seed: 42 };
    if (
        model.id === 'design' &&
        model.controls.includes('instructions') &&
        !model.controls.includes('speaker')
    )
        return designs.map(({ name, tone, instructions, seed }) => ({
            name,
            tone,
            profile: { ...base, instructions, seed }
        }));
    if (model.controls.includes('speaker') && !model.controls.includes('instructions'))
        return model.speakers.map((speaker) => ({
            name: speakerName(speaker),
            tone: (model.id === 'custom' && speakerTones.get(speaker)) || 'Preset speaker',
            profile: { ...base, speaker }
        }));
    return [];
}

function sameVoice(a: StudioProfile, b: StudioProfile) {
    return (
        a.engine === b.engine &&
        a.speaker === b.speaker &&
        a.seed === b.seed &&
        a.instructions === b.instructions
    );
}

function validSeed(seed: number) {
    return Number.isInteger(seed) && seed >= 1 && seed <= maxSeed;
}

function validVoice(model: Model, voice: StudioProfile) {
    return (
        validSeed(voice.seed) &&
        (!model.controls.includes('speaker') || model.speakers.includes(voice.speaker)) &&
        (!model.controls.includes('instructions') ||
            (typeof voice.instructions === 'string' &&
                voice.instructions.length <= descriptionLimit &&
                !voice.instructions.includes('\0') &&
                !!voice.instructions.trim()))
    );
}

// Only share controls used by this model. Never copy the preview text or host metadata.
function recipe(model: Model, voice: StudioProfile) {
    return JSON.stringify({
        engine: model.id,
        ...(model.controls.includes('speaker') && { speaker: voice.speaker }),
        ...(model.controls.includes('instructions') && { instructions: voice.instructions.trim() }),
        seed: voice.seed
    });
}

function readRecipe(model: Model, text: string): StudioProfile | undefined {
    try {
        const data = JSON.parse(text);
        if (data?.engine !== model.id) return;
        const allowed = ['engine', 'seed', ...model.controls];
        if (Object.keys(data).some((key) => !allowed.includes(key))) return;
        const voice: StudioProfile = {
            engine: model.id,
            speaker: model.controls.includes('speaker') ? data.speaker : 'ryan',
            instructions: model.controls.includes('instructions') ? data.instructions : '',
            seed: data.seed
        };
        if (validVoice(model, voice)) return { ...voice, instructions: voice.instructions.trim() };
    } catch {
        return;
    }
}

function usePreview(online: boolean) {
    const { api } = useConnection();
    const current = useRef<AbortController | null>(null);
    const [source, setSource] = useState<string>();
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
    async function play(profile: StudioProfile, text: string, source = 'draft') {
        if (current.current || !online || !navigator.onLine) return;
        const controller = new AbortController();
        current.current = controller;
        function release() {
            if (current.current !== controller) return;
            current.current = null;
            native({ type: 'audio', active: false });
            setSource(undefined);
        }
        controller.signal.addEventListener('abort', release, { once: true });
        setError(null);
        setSource(source);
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
    return { play, stop, playing: !!source, source, error };
}

function useStudioStatus() {
    const { api, online } = useConnection();
    return useQuery({
        queryKey,
        queryFn: ({ signal }) =>
            api.request<StudioStatus>('studio/status', 'GET', undefined, signal),
        enabled: online,
        refetchInterval: (q) => (q.state.data?.runtime?.busy ? 2000 : 30000)
    });
}

export function useCoreVoice() {
    const { data, error } = useStudioStatus();
    const model = data?.catalog?.find((item) => item.id === data.profile.engine);
    if (!data || !model || error) return undefined;
    if (data.streaming) return voiceName(model, data.profile);
    return model.id === 'piper' ? model.label : 'Piper fallback';
}

export function VoiceStudio() {
    const { online } = useConnection();
    const query = useStudioStatus();
    const status = query.data;
    const unavailable = query.error instanceof ApiError && query.error.status === 404;
    return (
        <>
            <div className="eyebrow label">Spoken replies · All devices</div>
            {unavailable || (status && !status.catalog?.length) ? (
                <p className="notice" role="status">
                    Voice Studio isn’t available on this host. Manage the Piper voice in{' '}
                    {conversationUI
                        ? 'Settings → Advanced → Speech services'
                        : 'Voice & touch → Speech service'}
                    .
                </p>
            ) : (
                <>
                    {!online ? (
                        <p className="sub" role="status">
                            Reconnect to manage voices.
                        </p>
                    ) : query.isPending ? (
                        <p className="sub" role="status">
                            Checking available voices…
                        </p>
                    ) : (
                        <Loading query={query} />
                    )}
                    {!!status?.catalog?.length && (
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
    const choices = presets(model);
    const savedModel = catalog.find((item) => item.id === profile.engine);
    const piper = id === 'piper';
    const directions = id === 'design' && controls.includes('instructions');
    const libraryHeading = useRef<HTMLHeadingElement>(null);
    const directionsHeading = useRef<HTMLHeadingElement>(null);
    const loaded = runtime.active === id;
    const installed = runtime.installed.includes(id);
    const canPreview = !piper && runtime.supported && loaded;
    const name = (engine: string) => catalog.find((m) => m.id === engine)?.label ?? engine;
    const preview = usePreview(connected && canPreview && !runtime.busy);
    const [approved, setApproved] = useState<Model>();
    const consent = approved === model;
    const [text, setText] = useState('Good morning. It’s a quiet day on the coast.');
    const [draft, setDraft] = useState<StudioProfile>();
    const [editingDescription, setEditingDescription] = useState(false);
    const voice =
        draft?.engine === id
            ? draft
            : profile.engine === id
              ? profile
              : (choices[0]?.profile ?? {
                    engine: id,
                    speaker: controls.includes('speaker') ? (speakers[0] ?? '') : 'ryan',
                    instructions: '',
                    seed: 42
                });
    const design = designFor(voice);
    const hidden = !!voice.instructions && !design && !(draft === voice && editingDescription);
    function editDescription(instructions: string) {
        setEditingDescription(true);
        setDraft({ ...voice, instructions });
    }
    function recall(next?: StudioProfile) {
        setEditingDescription(false);
        setDraft(next);
    }
    function selectModel(engine: string) {
        setSelected(engine);
        recall();
        setApproved(undefined);
        change.reset();
    }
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
            if (action === 'profile') recall();
        },
        onSettled: () => setApproved(undefined)
    });
    const busy = !connected || change.isPending || runtime.busy || preview.playing;
    const valid = validVoice(model, voice);
    const dirty = !sameVoice(voice, profile);
    const pending = change.isPending ? change.variables : undefined;
    const library = !piper && runtime.supported && choices.length > 0 && (
        <VoiceLibrary
            heading={libraryHeading}
            choices={choices}
            voice={voice}
            loaded={loaded}
            busy={busy}
            preview={preview}
            text={text}
            recall={(preset, action) => {
                recall(preset);
                if (action === 'select') directionsHeading.current?.focus();
            }}
        />
    );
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
                    {savedModel && profile.engine !== 'piper' && (
                        <div className="studio-identity">
                            {streaming && <span className="dot" />} {streaming && 'Active · '}
                            {voiceName(savedModel, profile)}
                            {savedModel.controls.includes('seed') && (
                                <span className="mono">Seed {profile.seed}</span>
                            )}
                        </div>
                    )}
                    <p className="sub">
                        {streaming
                            ? 'Streaming from this host'
                            : profile.engine === 'piper'
                              ? 'Managed in Speech service'
                              : 'Piper fallback · Your saved voice isn’t active'}
                    </p>
                </div>
                <IconButton
                    name="refresh"
                    label="Refresh studio status"
                    disabled={!connected || refreshing || change.isPending}
                    onClick={refresh}
                />
            </div>
            {dirty && (
                <button
                    type="button"
                    className="chip"
                    disabled={busy}
                    onClick={() => selectModel(profile.engine)}
                >
                    <Icon name="back" /> Return to saved voice
                </button>
            )}
            <label className="field">
                <span className="between wrap">
                    Voice model <span className="mono">{model.runtime}</span>
                </span>
                <select
                    aria-label="Voice model"
                    aria-describedby="studio-model-hint"
                    value={id}
                    onChange={(e) => selectModel(e.target.value)}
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
                <small id="studio-model-hint">{model.description}</small>
            </label>
            {piper &&
                runtime.supported &&
                catalog.map((item) => {
                    if (item.id !== 'custom' && item.id !== 'design' && item.id !== 'base')
                        return null;
                    const voices = presets(item);
                    if (!voices.length) return null;
                    return (
                        <Row
                            key={item.id}
                            icon={item.id === 'design' ? 'edit' : 'mic'}
                            title={item.label}
                            detail={
                                item.id === 'base'
                                    ? 'Use a recording on the host'
                                    : `${voices.length} ${item.id === 'design' ? 'starting points' : 'speakers'} · ${voices
                                          .slice(0, 3)
                                          .map((v) => v.name)
                                          .join(', ')}…`
                            }
                            disabled={busy}
                            onClick={() => selectModel(item.id)}
                        />
                    );
                })}
            {runtime.busy && !runtime.message && (
                <p role="status" className="sub">
                    Your host is preparing the voice model…
                </p>
            )}
            {runtime.message && (
                <div
                    className={runtime.failed ? 'notice' : 'sub'}
                    role={runtime.failed ? 'alert' : 'status'}
                >
                    {runtime.message}
                </div>
            )}
            {!directions && library}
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
                    This host doesn’t support this runtime. Choose Piper for spoken replies.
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
                        Load the model to listen or save.{' '}
                        {runtime.active && `This replaces ${name(runtime.active)}. `}
                        Your saved voice won’t change. If its model isn’t loaded, you’ll hear Piper
                        instead.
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
            ) : null}
            {!piper && runtime.supported && (loaded || directions) && (
                <>
                    <div className="studio-selection between wrap">
                        <div>
                            {directions && (
                                <h3 ref={directionsHeading} tabIndex={-1}>
                                    Voice directions
                                </h3>
                            )}
                            <div role="status">
                                <span className="eyebrow">{dirty ? 'Draft' : 'Saved'}</span>{' '}
                                <b>{voiceName(model, voice)}</b>
                            </div>
                        </div>
                        {directions && library && (
                            <button
                                className="chip"
                                type="button"
                                onClick={() => libraryHeading.current?.focus()}
                            >
                                Voice library ↓
                            </button>
                        )}
                    </div>
                    {directions && !hidden && (
                        <StudioDesign
                            instructions={voice.instructions}
                            edit={editDescription}
                            disabled={busy}
                        />
                    )}
                    {controls.includes('instructions') && !design && !!voice.instructions && (
                        <>
                            {hidden && (
                                <small>
                                    Private description. Show it to{' '}
                                    {directions
                                        ? 'adjust tone, pace, accent and more'
                                        : 'edit the text'}{' '}
                                    or copy the recipe.
                                </small>
                            )}
                            <button
                                type="button"
                                className="soft"
                                disabled={busy && hidden}
                                aria-expanded={!hidden}
                                onClick={() => {
                                    if (hidden) setDraft(voice);
                                    setEditingDescription(hidden);
                                }}
                            >
                                {hidden ? 'Show description' : 'Hide description'}
                            </button>
                        </>
                    )}
                    <VoiceFields
                        model={model}
                        voice={voice}
                        setDraft={setDraft}
                        editDescription={editDescription}
                        disabled={busy}
                        hidden={hidden}
                    />
                </>
            )}
            {canPreview && (
                <>
                    <label className="field">
                        <span className="between">
                            Preview text <span className="mono">{text.length}/240</span>
                        </span>
                        <textarea
                            aria-label="Preview text"
                            aria-describedby="studio-preview-hint"
                            aria-invalid={!text.trim()}
                            maxLength={240}
                            autoComplete="off"
                            rows={2}
                            disabled={busy}
                            value={text}
                            onChange={(e) => setText(e.target.value)}
                        />
                        <small id="studio-preview-hint">
                            {!text.trim() ? (
                                'Enter a phrase to listen.'
                            ) : (
                                <>
                                    {directions && 'An accent won’t translate your text. '}
                                    Preview plays here. Saving changes replies on all devices.
                                </>
                            )}
                        </small>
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
                    <details className="studio-recipe" key={id}>
                        <summary>Voice recipe · Copy or paste</summary>
                        <div className="stack">
                            <RecipeTransfer
                                model={model}
                                voice={voice}
                                recall={recall}
                                hidden={hidden}
                                disabled={busy}
                                valid={valid}
                            />
                        </div>
                    </details>
                </>
            )}
            {directions && library}
            {canPreview && (
                <StudioComparison
                    key={`compare-${id}`}
                    model={model}
                    voice={voice}
                    text={text.trim()}
                    busy={busy}
                    preview={preview}
                    recall={recall}
                />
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

const letters = ['A', 'B', 'C', 'D', 'E'];
interface Variation {
    letter: string;
    label: string;
    profile: StudioProfile;
}

function StudioComparison({
    model,
    voice,
    text,
    busy,
    preview,
    recall
}: {
    model: Model;
    voice: StudioProfile;
    text: string;
    busy: boolean;
    preview: ReturnType<typeof usePreview>;
    recall: (voice: StudioProfile) => void;
}) {
    const [variations, setVariations] = useState<Variation[]>([]);
    const [phrase, setPhrase] = useState('');
    const next = letters.find((letter) => !variations.some((v) => v.letter === letter));
    const included = variations.find((v) => sameVoice(v.profile, voice));
    function add() {
        if (!next) return;
        if (!variations.length) setPhrase(text);
        setVariations([
            ...variations,
            { letter: next, label: voiceName(model, voice), profile: voice }
        ]);
    }
    return (
        <section className="studio-compare stack" aria-label="Compare voices">
            <div className="between">
                <h3>Compare voices</h3>
                <span className="mono" role="status">
                    {variations.length}/{letters.length}
                </span>
            </div>
            <p className="sub">
                Compare up to five drafts using the same phrase. Replay generates new audio. Save
                your favorite before switching models or leaving, which clears this list.
            </p>
            {!!variations.length && phrase !== text && (
                <div className="stack">
                    <p className="sub">Still comparing with “{phrase}”</p>
                    <button
                        type="button"
                        className="chip"
                        disabled={busy || !text}
                        onClick={() => setPhrase(text)}
                    >
                        Use current preview text for all
                    </button>
                </div>
            )}
            <button
                type="button"
                className="soft"
                disabled={
                    busy ||
                    !next ||
                    !!included ||
                    !validVoice(model, voice) ||
                    (!variations.length && !text)
                }
                onClick={add}
            >
                {included
                    ? `Draft is ${included.letter}`
                    : next
                      ? `Add draft as ${next}`
                      : 'Remove a variation to add another'}
            </button>
            {variations.map((variation) => {
                const { letter, label, profile } = variation;
                const playing = preview.source === letter;
                const available = validVoice(model, profile);
                return (
                    <div className="studio-variation" key={letter}>
                        <div className="flex">
                            <b className="mono">{letter}</b>
                            <label className="field grow">
                                <input
                                    aria-label={`Label for ${letter}`}
                                    autoComplete="off"
                                    spellCheck={false}
                                    maxLength={32}
                                    value={label}
                                    placeholder={voiceName(model, profile)}
                                    disabled={busy}
                                    onChange={(event) =>
                                        setVariations(
                                            variations.map((v) =>
                                                v === variation
                                                    ? { ...v, label: event.target.value }
                                                    : v
                                            )
                                        )
                                    }
                                />
                            </label>
                            <IconButton
                                name="x"
                                label={`Remove ${letter}`}
                                disabled={busy}
                                onClick={() =>
                                    setVariations(variations.filter((v) => v !== variation))
                                }
                            />
                        </div>
                        {model.controls.includes('seed') && (
                            <small className="mono">Seed {profile.seed}</small>
                        )}
                        <div className="studio-actions">
                            <button
                                type="button"
                                className="chip"
                                disabled={!playing && (busy || !available)}
                                onClick={() =>
                                    playing
                                        ? preview.stop()
                                        : void preview.play(profile, phrase, letter)
                                }
                            >
                                <Icon name={playing ? 'stop' : 'wave'} />
                                {playing ? 'Stop' : 'Replay'} {letter}
                            </button>
                            <button
                                type="button"
                                className="chip"
                                aria-pressed={included === variation}
                                disabled={busy || !available}
                                onClick={() => recall(profile)}
                            >
                                <Icon name="star" /> Use {letter} as draft
                            </button>
                        </div>
                    </div>
                );
            })}
        </section>
    );
}

function VoiceLibrary({
    heading,
    choices,
    voice,
    loaded,
    busy,
    preview,
    text,
    recall
}: {
    heading: React.RefObject<HTMLHeadingElement | null>;
    choices: ReturnType<typeof presets>;
    voice: StudioProfile;
    loaded: boolean;
    busy: boolean;
    preview: ReturnType<typeof usePreview>;
    text: string;
    recall: (voice: StudioProfile, action: 'select' | 'listen') => void;
}) {
    return (
        <>
            <div>
                <h3 ref={heading} tabIndex={-1}>
                    Voice library
                </h3>
                <p className="sub">
                    {loaded
                        ? 'Choosing or listening replaces your draft, not your saved voice.'
                        : 'Pick a voice, then load the model to listen.'}
                </p>
            </div>
            <div className="studio-library">
                {choices.map(({ name, tone, profile: preset }) => {
                    const selected = sameVoice(preset, voice);
                    const playing = selected && preview.source === 'draft';
                    return (
                        <div className="studio-choice" key={name}>
                            <button
                                type="button"
                                aria-pressed={selected}
                                disabled={busy}
                                onClick={() => recall(preset, 'select')}
                            >
                                <span className="between">
                                    <b>{name}</b>
                                    {selected && <Icon name="ok" />}
                                </span>
                                <small>{tone}</small>
                            </button>
                            {loaded && (
                                <button
                                    type="button"
                                    className="studio-listen"
                                    aria-label={playing ? `Stop ${name}` : `Listen to ${name}`}
                                    disabled={!playing && (busy || !text.trim())}
                                    onClick={() => {
                                        if (playing) return preview.stop();
                                        recall(preset, 'listen');
                                        void preview.play(preset, text.trim());
                                    }}
                                >
                                    <Icon name={playing ? 'stop' : 'wave'} />
                                    {playing ? 'Stop' : 'Listen'}
                                </button>
                            )}
                        </div>
                    );
                })}
            </div>
        </>
    );
}

function VoiceFields({
    model,
    voice,
    setDraft,
    editDescription,
    disabled,
    hidden
}: {
    model: Model;
    voice: StudioProfile;
    setDraft: (value: StudioProfile) => void;
    editDescription: (instructions: string) => void;
    disabled: boolean;
    hidden: boolean;
}) {
    const { controls, speakers } = model;
    return (
        <>
            {controls.includes('speaker') && (
                <label className="field">
                    Speaker
                    <select
                        aria-label="Speaker"
                        value={voice.speaker}
                        disabled={disabled}
                        onChange={(e) => setDraft({ ...voice, speaker: e.target.value })}
                    >
                        {speakers.map((speaker) => (
                            <option value={speaker} key={speaker}>
                                {speakerName(speaker)}
                            </option>
                        ))}
                    </select>
                    <small>
                        {model.id === 'base'
                            ? 'Uses the private reference recording on this host.'
                            : 'Choose a built-in voice for this model.'}
                    </small>
                </label>
            )}
            {controls.includes('instructions') && !hidden && (
                <label className="field">
                    <span className="between">
                        Voice description
                        <span className="mono studio-count">
                            {voice.instructions.length}/{descriptionLimit}
                        </span>
                    </span>
                    <textarea
                        aria-label="Voice description"
                        aria-describedby="studio-description-hint"
                        aria-invalid={!voice.instructions.trim()}
                        rows={4}
                        autoComplete="off"
                        spellCheck={false}
                        required
                        maxLength={descriptionLimit}
                        disabled={disabled}
                        value={voice.instructions}
                        placeholder="Warm and steady, with a low pitch and short pauses."
                        onChange={(e) => editDescription(e.target.value)}
                    />
                    <small id="studio-description-hint">
                        {voice.instructions.trim()
                            ? 'Describe how to speak, not what to say. Omit private details.'
                            : 'Add a description to preview or save this voice.'}
                        {model.id === 'design' &&
                            ` Choices that exceed ${descriptionLimit} characters are disabled.`}
                    </small>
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
                                aria-invalid={!validSeed(voice.seed)}
                                aria-describedby="studio-seed-hint"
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
                    <small id="studio-seed-hint">
                        {validSeed(voice.seed)
                            ? 'Try a new seed for a different variation. Audio can vary even with the same seed.'
                            : `Enter a whole number from 1 to ${maxSeed}.`}
                    </small>
                </>
            )}
        </>
    );
}

function RecipeTransfer({
    model,
    voice,
    recall,
    hidden,
    disabled,
    valid
}: {
    model: Model;
    voice: StudioProfile;
    recall: (voice: StudioProfile) => void;
    hidden: boolean;
    disabled: boolean;
    valid: boolean;
}) {
    const [input, setInput] = useState('');
    const [invalid, setInvalid] = useState(false);
    const [feedback, setFeedback] = useState('');
    const text = !hidden && valid ? recipe(model, voice) : '';
    useEffect(() => setFeedback(''), [text]);
    async function copy() {
        try {
            await navigator.clipboard.writeText(text);
            setFeedback('Recipe copied');
        } catch {
            setFeedback('Copy unavailable. Select the recipe above to copy manually.');
        }
    }
    return (
        <>
            {hidden ? (
                <small>Show the description before copying it to your clipboard.</small>
            ) : (
                text && (
                    <>
                        <code className="studio-code">{text}</code>
                        {model.controls.includes('instructions') && (
                            <small>
                                Copying includes the full description. Keep your recipe private.
                            </small>
                        )}
                        <button type="button" className="soft" onClick={copy} disabled={disabled}>
                            <ChatIcon name="copy" /> Copy recipe
                        </button>
                        {feedback && (
                            <span className="sub" role="status">
                                {feedback}
                            </span>
                        )}
                    </>
                )
            )}
            <label className="field">
                Paste recipe for {model.label}
                <textarea
                    rows={2}
                    autoComplete="off"
                    spellCheck={false}
                    value={input}
                    maxLength={4096}
                    disabled={disabled}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? 'studio-recipe-error' : undefined}
                    onChange={(e) => {
                        setInput(e.target.value);
                        setInvalid(false);
                    }}
                />
            </label>
            {invalid && (
                <small role="alert" id="studio-recipe-error">
                    Check the model, voice settings and seed. Use a recipe copied from this model.
                </small>
            )}
            <button
                type="button"
                className="soft"
                disabled={disabled || !input.trim()}
                onClick={() => {
                    const next = readRecipe(model, input);
                    if (!next) return setInvalid(true);
                    recall(next);
                    setInput('');
                    setInvalid(false);
                }}
            >
                Use as draft
            </button>
        </>
    );
}
