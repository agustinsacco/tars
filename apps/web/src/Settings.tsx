import { useRef, useState } from 'react';
import {
    mobile,
    preview,
    native,
    useConnection,
    useSnapshot,
    useWrite,
    type Device,
    type Settings
} from './api';
import { PersonalityControls } from './Personality';
import { InstallButton } from './Install';
import { Loading, Problem, Row, Select } from './ui';
import { useRealtimeStatus } from './RealtimeLab';
import { useCoreVoice } from './VoiceStudio';
import { VoiceManager } from './VoiceManager';
import { AccountManager } from './AccountManager';
import type { AudioPrefs, Mode } from './voice';
import { speakingSpeeds, temporarySpeed } from './workspace';
import './Settings.css';

export const sections = {
    updates: 'Updates',
    advanced: 'Advanced',
    persona: preview ? 'Assistant' : 'How I respond',
    sound: preview ? 'Voice' : 'Voice & touch',
    live: preview ? 'Listening & recognition' : 'Live voice',
    compute: 'Voice infrastructure',
    intelligence: preview ? 'Intelligence' : 'Live intelligence',
    studio: preview ? 'Voice Studio' : 'Core voice',
    speech: 'Speech service',
    pulse: preview ? 'Automations' : 'Pulse & delivery',
    models: 'Models & plans',
    memory: 'Memory',
    privacy: 'Privacy & context',
    accounts: preview ? 'Tools & connections' : 'Accounts & tools',
    browser: 'Browser & computer',
    host: 'Host & devices',
    activity: 'Activity',
    diagnostics: 'Diagnostics',
    actions: 'Ask or direct',
    commands: 'Go to',
    pair: 'Pair a device'
};
export type Section = keyof typeof sections;

export function Updates() {
    const { host } = useConnection();
    return (
        <>
            <div className="card stack">
                <div className="eyebrow">{host.host}</div>
                <h3>Web app &amp; server</h3>
                {import.meta.env.VITE_PREVIEW_VERSION && (
                    <small>Web app · TARS {import.meta.env.VITE_PREVIEW_VERSION}</small>
                )}
                <p>
                    Update TARS on your host, then reload this page. Finish any active conversations
                    or tasks before updating.
                </p>
                {!mobile && (
                    <a
                        className="chip"
                        href="https://github.com/agustinsacco/tars/releases/latest"
                        target="_blank"
                        rel="noreferrer"
                    >
                        Latest release &amp; notes ↗
                    </a>
                )}
            </div>
            <div className="card stack">
                <h3>Android app</h3>
                {window.__TARS_UPDATES__ ? (
                    <button className="soft" onClick={() => native({ type: 'updates' })}>
                        Check for Android updates
                    </button>
                ) : mobile ? (
                    <p>Update checks require the signed Android app.</p>
                ) : (
                    <>
                        <p>
                            On your phone, download tars.apk from the latest release and choose
                            Update, not Uninstall.
                        </p>
                        <a
                            className="chip"
                            href="https://github.com/agustinsacco/tars/releases?q=android-&amp;expanded=true"
                            target="_blank"
                            rel="noreferrer"
                        >
                            Android downloads ↗
                        </a>
                    </>
                )}
            </div>
        </>
    );
}

export function SettingsView({
    open,
    privateMode
}: {
    open: (s: Section) => void;
    privateMode: boolean;
}) {
    const { host, online } = useConnection(),
        query = useSnapshot('settings'),
        settings = query.data;
    return (
        <div className="scroll stack settings-index">
            <h1>Settings</h1>
            {online ? (
                <Loading query={query} />
            ) : (
                <p role="status">Offline. Reconnect to update settings on your host.</p>
            )}
            {preview && <h2 className="eyebrow label">Conversation</h2>}
            <div className="cell">
                <Row
                    icon="wave"
                    title={preview ? sections.persona : settings?.name || 'Assistant'}
                    detail={
                        preview
                            ? `${settings?.name || 'TARS'} · Name, personality & reply style`
                            : settings && `${settings.tone} humor · ${settings.detail} replies`
                    }
                    signal
                    onClick={() => open('persona')}
                />
                <Row
                    icon="mic"
                    title={sections.sound}
                    detail={
                        preview
                            ? privateMode
                                ? 'Voice Studio & playback'
                                : 'Voice Studio, listening & playback'
                            : privateMode
                              ? 'Classic voice & device controls'
                              : 'Voice identity, device & diagnostics'
                    }
                    onClick={() => open('sound')}
                />
                {preview && !privateMode && (
                    <Row
                        icon="star"
                        title={sections.intelligence}
                        detail="How Live answers and what it can look up"
                        onClick={() => open('intelligence')}
                    />
                )}
            </div>
            <h2 className="eyebrow label">{preview ? 'Personalization' : 'Intelligence'}</h2>
            <div className="cell">
                <Row
                    icon="pulse"
                    title={sections.pulse}
                    detail={
                        settings &&
                        `${settings.quiet ? 'Quiet mode' : 'Quiet mode off'} · ${settings.zone}`
                    }
                    onClick={() => open('pulse')}
                />
                {!preview && !privateMode && (
                    <Row
                        icon="wave"
                        title={sections.intelligence}
                        detail="Presets, instructions & read-only tools"
                        onClick={() => open('intelligence')}
                    />
                )}
                {!preview && (
                    <Row
                        icon="star"
                        title={sections.models}
                        detail={settings?.model || 'Check model availability'}
                        onClick={() => open('models')}
                    />
                )}
                <Row
                    icon="memory"
                    title="Memory"
                    detail="Review and correct saved facts"
                    onClick={() => open('memory')}
                />
                <Row
                    icon="shield"
                    title={sections.privacy}
                    detail={privateMode ? 'Private session' : 'Personal session'}
                    onClick={() => open('privacy')}
                />
            </div>
            <h2 className="eyebrow label">Connections</h2>
            <div className="cell">
                <Row
                    icon="link"
                    title={sections.accounts}
                    detail="Calendar and email access"
                    onClick={() => open('accounts')}
                />
                <Row
                    icon="browser"
                    title={sections.browser}
                    detail="Dedicated browser session"
                    onClick={() => open('browser')}
                />
                <Row
                    icon="host"
                    title={`${host.host} & devices`}
                    detail={online ? 'Connected' : 'Disconnected'}
                    onClick={() => open('host')}
                />
            </div>
            <h2 className="eyebrow label">System</h2>
            <div className="cell">
                <Row
                    icon="terminal"
                    title="Activity"
                    detail="Conversation and inbox records"
                    onClick={() => open('activity')}
                />
                {preview && (
                    <>
                        <Row
                            icon="refresh"
                            title={sections.updates}
                            detail="Web, Android & server releases"
                            onClick={() => open('updates')}
                        />
                        {!privateMode && (
                            <Row
                                icon="pulse"
                                title={sections.diagnostics}
                                detail="Voice timing, activity & feedback"
                                onClick={() => open('diagnostics')}
                            />
                        )}
                        <Row
                            icon="settings"
                            title={sections.advanced}
                            detail="Models, speech services & Classic voice"
                            onClick={() => open('advanced')}
                        />
                    </>
                )}
            </div>
            {!preview && window.__TARS_UPDATES__ && (
                <button className="soft" onClick={() => native({ type: 'updates' })}>
                    Check for Android updates
                </button>
            )}
            <InstallButton />
            <button className="soft" onClick={() => open('pair')}>
                Pair a device
            </button>
        </div>
    );
}
export function Preferences({
    settings,
    section,
    close
}: {
    settings: Settings;
    section: 'models' | 'accounts' | 'persona' | 'pulse';
    close: () => void;
}) {
    const { online } = useConnection(),
        save = useWrite('settings', close);
    const [name, setName] = useState(settings.name),
        [tone, setTone] = useState(settings.tone),
        [personality, setPersonality] = useState(settings.personality),
        [detail, setDetail] = useState(settings.detail),
        [quiet, setQuiet] = useState(settings.quiet);
    if (section === 'models')
        return (
            <>
                <div className="cell">
                    <Row
                        icon="star"
                        title="Conversation model"
                        detail={settings.model || 'Not reported'}
                    />
                </div>
                <p>
                    The model and provider are managed on the host. Check your plan there before
                    switching.
                </p>
            </>
        );
    if (section === 'accounts') return <AccountManager />;
    const validName = name.trim().length <= 48 && /^[\p{L}\p{M}\p{N} .’'-]+$/u.test(name.trim());
    const patch =
        section === 'persona'
            ? {
                  name: name.trim(),
                  ...(personality
                      ? {
                            personality,
                            tone: !personality.humor ? 'Off' : tone === 'Off' ? 'Dry' : tone
                        }
                      : { tone, detail })
              }
            : { quiet };
    return (
        <form
            className="stack"
            aria-busy={save.isPending}
            onSubmit={(e) => {
                e.preventDefault();
                if (!online || save.isPending || (section === 'persona' && !validName)) return;
                save.mutate({ method: 'PATCH', body: patch });
            }}
        >
            <div className="eyebrow">Applies to all devices</div>
            {section === 'persona' ? (
                <>
                    <label className="field">
                        Assistant name
                        <input
                            required
                            maxLength={48}
                            aria-invalid={!validName}
                            aria-describedby={!validName ? 'assistant-name-error' : undefined}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                        />
                        {!validName && (
                            <small id="assistant-name-error" role="alert">
                                Use letters, numbers, spaces, periods, apostrophes or hyphens.
                            </small>
                        )}
                    </label>
                    {personality ? (
                        <>
                            <PersonalityControls values={personality} change={setPersonality} />
                            {!!personality.humor && (
                                <Select
                                    label="Humor style"
                                    options={['Dry', 'Playful']}
                                    value={tone === 'Off' ? 'Dry' : tone}
                                    onChange={setTone}
                                />
                            )}
                        </>
                    ) : (
                        <>
                            <Select
                                label="Humor"
                                options={['Off', 'Dry', 'Playful']}
                                value={tone}
                                onChange={setTone}
                            />
                            <Select
                                label="Answer length"
                                options={['Short', 'Balanced', 'Detailed']}
                                value={detail}
                                onChange={setDetail}
                            />
                            <p>Style changes don’t change permissions.</p>
                        </>
                    )}
                </>
            ) : (
                <>
                    <div className="cell">
                        <Row
                            icon="moon"
                            title="Quiet mode"
                            detail={`Host time · ${settings.zone}`}
                            checked={quiet}
                            onClick={() => setQuiet(!quiet)}
                        />
                    </div>
                    <p>Delivery rules are applied by the host. Check your inbox for updates.</p>
                </>
            )}
            {!online && <p role="status">Reconnect to save your changes.</p>}
            <Problem error={save.error} />
            <button
                className="solid"
                disabled={!online || save.isPending || (section === 'persona' && !validName)}
            >
                {save.isPending ? 'Saving…' : 'Save settings'}
            </button>
        </form>
    );
}
export function Sound({
    prefs,
    change,
    begin,
    busy,
    open,
    privateMode
}: {
    prefs: AudioPrefs;
    change: (prefs: AudioPrefs) => void;
    begin: (mode: Mode, file?: File) => void;
    busy: boolean;
    open: (section: Section) => void;
    privateMode: boolean;
}) {
    const { online } = useConnection(),
        file = useRef<HTMLInputElement>(null);
    const { language, ready, reason } = useRealtimeStatus(!privateMode);
    const coreVoice = useCoreVoice();
    return (
        <>
            <div className="eyebrow">Saved on host · All devices</div>
            <div className="cell">
                <Row
                    icon="mic"
                    title={sections.studio}
                    detail={`${coreVoice ? `${coreVoice} · ` : ''}${preview ? 'Choose or design a voice' : privateMode ? 'Classic replies' : 'Live & Classic replies'}`}
                    onClick={() => open('studio')}
                />
                {!privateMode && (
                    <Row
                        icon="wave"
                        title={sections.live}
                        signal={ready}
                        detail={`${ready ? `Ready · ${language}` : reason} · ${preview ? 'Language & pause before sending' : 'Language, pause, Gemma & service'}`}
                        onClick={() => open('live')}
                    />
                )}
                {!privateMode && (
                    <Row
                        icon="star"
                        title={sections.intelligence}
                        detail="Reply style, instructions & read-only tools"
                        onClick={() => open('intelligence')}
                    />
                )}
            </div>
            {preview && !privateMode && (
                <div className="cell">
                    <Row
                        icon="host"
                        title={sections.compute}
                        detail={
                            ready ? 'Manage Live, downloads & services' : 'Set up Live on your host'
                        }
                        onClick={() => open('compute')}
                    />
                </div>
            )}
            <div className="eyebrow label">This device · Playback</div>
            <small>Saved automatically. Changes apply next time you start audio.</small>
            <div className="cell">
                {!preview && (
                    <Row
                        icon="wave"
                        title="Try Classic"
                        detail="Hands-free · Pausing sends speech to Core"
                        signal
                        disabled={busy || !online}
                        onClick={() => begin('dialogue')}
                    />
                )}
                <Row
                    icon="talk"
                    title="Interrupt by speaking"
                    detail="Speak over a reply to interrupt it. This doesn’t cancel work in progress."
                    checked={prefs.barge}
                    onClick={() => change({ ...prefs, barge: !prefs.barge })}
                />
                {mobile && (
                    <Row
                        icon="pulse"
                        title="Haptic cues"
                        detail="Vibrate for audio cues on supported Android devices"
                        checked={prefs.haptic}
                        onClick={() => change({ ...prefs, haptic: !prefs.haptic })}
                    />
                )}
            </div>
            {!privateMode && prefs.barge && (
                <>
                    <Select
                        label={preview ? 'Interruption sensitivity' : 'Live interruption'}
                        options={['Gentle', 'Balanced', 'Quick']}
                        value={prefs.sensitivity ?? 'Balanced'}
                        onChange={(sensitivity) =>
                            change({
                                ...prefs,
                                sensitivity: sensitivity as AudioPrefs['sensitivity']
                            })
                        }
                    />
                    <small>
                        Gentle (160 ms) ignores brief noises. Balanced (100 ms) is the default.
                        Quick (60 ms) reacts sooner. For lookups, wait until the reply ends.
                    </small>
                </>
            )}
            <Select
                label="Speaking speed"
                options={speakingSpeeds}
                value={prefs.speed}
                onChange={(speed) => change({ ...prefs, speed })}
            />
            <small>
                Adjust playback (0.75×–1.5×). This won’t change how long TARS waits for you to
                finish speaking.
            </small>
            {temporarySpeed(prefs.speed) && (
                <small>This speed is temporary. Update the Android app to save it.</small>
            )}
            <div className="eyebrow label">Audio checks · Local only</div>
            <div className="cell">
                <Row
                    icon="mic"
                    title="Test mic"
                    detail="Check the input level · Up to 30 seconds · No upload"
                    disabled={!online}
                    onClick={() => begin('mic test')}
                />
                <Row
                    icon="wave"
                    title="Local clip"
                    detail="Play a file at normal speed · Up to 45 seconds · 10 MB"
                    disabled={!online}
                    onClick={() => file.current?.click()}
                />
            </div>
            <input
                ref={file}
                hidden
                type="file"
                accept="audio/*"
                onChange={(e) => {
                    const clip = e.target.files?.[0];
                    e.target.value = '';
                    if (clip) begin('local clip', clip);
                }}
            />
            {!preview && (
                <>
                    <div className="eyebrow label">Host controls</div>
                    <div className="cell">
                        <Row
                            icon="host"
                            title={sections.speech}
                            detail="Dictation & Classic recognition, setup and service controls"
                            onClick={() => open('speech')}
                        />
                        {!privateMode && (
                            <Row
                                icon="pulse"
                                title={sections.diagnostics}
                                detail="Timings and ratings · No audio or words"
                                onClick={() => open('diagnostics')}
                            />
                        )}
                    </div>
                </>
            )}
            <p>
                Voice conversations and dictation send audio to your host. Leaving{' '}
                {preview ? 'Chat' : 'Talk'} stops capture. Wake detection is off.
            </p>
        </>
    );
}
export function Speech() {
    const { online } = useConnection();
    const settings = useSnapshot('settings'),
        recognition = useWrite('settings');
    const languages = { auto: 'Detect automatically', en: 'English', es: 'Spanish' };
    return (
        <>
            {online && <VoiceManager />}
            <div className="eyebrow">Dictation &amp; Classic · All devices</div>
            {online ? (
                <Loading query={settings} />
            ) : (
                <p role="status">Reconnect to manage speech services and language.</p>
            )}
            <fieldset
                disabled={!online || !settings.data || recognition.isPending}
                className="recognition"
            >
                <Select
                    label="Spoken language"
                    value={languages[settings.data?.recognition ?? 'auto']}
                    options={Object.values(languages)}
                    onChange={(value) =>
                        recognition.mutate({
                            method: 'PATCH',
                            body: {
                                recognition: Object.keys(languages).find(
                                    (k) => languages[k as keyof typeof languages] === value
                                )
                            }
                        })
                    }
                />
                <p className="sub">
                    Choose one language for faster Whisper transcription, or use automatic detection
                    if you switch languages. Qwen ASR detects the language automatically. Live has
                    its own recognition settings.
                </p>
                {recognition.isPending && <small role="status">Saving language…</small>}
                <Problem error={recognition.error} />
            </fieldset>
        </>
    );
}
export function Devices({ pair }: { pair: () => void }) {
    const { online, host, logout, deviceId, trusted } = useConnection(),
        devices = useSnapshot('devices');
    const [selected, setSelected] = useState<Device>(),
        [forget, setForget] = useState(false);
    const revoke = useWrite('devices', () => {
        if (selected?.current || selected?.id === deviceId) logout();
        else setSelected(undefined);
    });
    if (forget)
        return (
            <>
                <p>
                    {trusted
                        ? online
                            ? 'Sign out and revoke this trusted browser on the host?'
                            : 'Forget this browser locally? You must also revoke it on the host because you are offline.'
                        : 'Remove access from this session? The device will remain in the host’s list until revoked.'}
                </p>
                <button className="danger" onClick={logout}>
                    Forget this session
                </button>
                <button className="soft" onClick={() => setForget(false)}>
                    Cancel
                </button>
            </>
        );
    if (selected)
        return (
            <>
                <div className="card stack">
                    <h3>{selected.name}</h3>
                    <span className="mono">{selected.id}</span>
                </div>
                <p>This will revoke access for this device, including any current session.</p>
                <Problem error={revoke.error} />
                <button
                    className="danger"
                    disabled={!online || revoke.isPending}
                    onClick={() => revoke.mutate({ method: 'DELETE', id: selected.id })}
                >
                    Revoke device
                </button>
                <button className="soft" onClick={() => setSelected(undefined)}>
                    Cancel
                </button>
            </>
        );
    return (
        <>
            <div className="card stack">
                <div className="between">
                    <b>{host.host}</b>
                    <span className="signal">{online ? 'Connected' : 'Offline'}</span>
                </div>
                <span className="mono">
                    {location.host} · Protocol v{host.version}
                </span>
                <small>{host.fingerprint}</small>
            </div>
            {online ? (
                <Loading query={devices} />
            ) : (
                <p role="status">Reconnect to manage devices.</p>
            )}
            <div className="cell">
                <Row
                    icon="plus"
                    title="Pair a device"
                    detail="Approve on your host"
                    onClick={pair}
                />
                {devices.data?.devices.map((d) => (
                    <Row
                        key={d.id}
                        icon="shield"
                        title={d.name}
                        detail={`${d.current || deviceId === d.id ? 'This session · ' : ''}${d.id}`}
                        onClick={() => setSelected(d)}
                    />
                ))}
            </div>
            <button
                className="soft"
                disabled={!online || devices.isFetching}
                onClick={() => void devices.refetch()}
            >
                {devices.isFetching ? 'Refreshing…' : 'Refresh devices'}
            </button>
            <button className="danger" onClick={() => setForget(true)}>
                Sign out
            </button>
        </>
    );
}
export function Browser() {
    const { online } = useConnection(),
        browser = useSnapshot('browser', 5000),
        write = useWrite('browser');
    const [url, setUrl] = useState('');
    const state = browser.data?.state?.toLowerCase(),
        busy = !online || write.isPending;
    const stopped = state && ['stopped', 'idle', 'closed', 'inactive'].includes(state);
    const paused = state === 'paused';
    return (
        <>
            {online ? (
                <Loading query={browser} />
            ) : (
                <p role="status">Reconnect to manage the browser.</p>
            )}
            {browser.data && (
                <>
                    <div className="card stack">
                        <span className="eyebrow">{browser.data.state}</span>
                        <h3>{browser.data.title}</h3>
                        <span className="mono">{browser.data.url}</span>
                    </div>
                    <p>
                        Use a dedicated host browser. Sign in directly on the host while paused,
                        never through chat.
                    </p>
                    {stopped ? (
                        <form
                            className="stack"
                            onSubmit={(e) => {
                                e.preventDefault();
                                write.mutate({ body: { action: 'start', url } });
                            }}
                        >
                            <label className="field">
                                Permitted site
                                <input
                                    required
                                    type="url"
                                    pattern="https://.+"
                                    placeholder="https://"
                                    value={url}
                                    onChange={(e) => setUrl(e.target.value)}
                                />
                            </label>
                            <button className="solid" disabled={busy}>
                                Start browser
                            </button>
                        </form>
                    ) : state === 'unavailable' || state === 'disabled' ? (
                        <div className="ghost" role="status">
                            The browser is unavailable. Check that it’s enabled on your host.
                        </div>
                    ) : (
                        <>
                            <button
                                className="solid"
                                disabled={busy}
                                onClick={() =>
                                    write.mutate({ body: { action: paused ? 'resume' : 'pause' } })
                                }
                            >
                                {paused ? 'Resume' : 'Pause for handoff'}
                            </button>
                            <button
                                className="danger"
                                disabled={busy}
                                onClick={() => write.mutate({ body: { action: 'stop' } })}
                            >
                                Stop browser session
                            </button>
                        </>
                    )}
                </>
            )}
            <Problem error={write.error} />
        </>
    );
}
