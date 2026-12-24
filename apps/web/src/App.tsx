import { useEffect, useState } from 'react';
import { mobile, useConnection, useSnapshot, type Item } from './api';
import { Brand, Icon, IconButton, Loading, Row, Sheet, Tile } from './ui';
import {
    Browser,
    Devices,
    Preferences,
    SettingsView,
    Updates,
    Sound,
    Speech,
    sections,
    type Section
} from './Settings';
import { Calendar } from './Calendar';
import { localZone, wallTime } from './dates';
import { Inbox, Memories, Review, isOpen } from './Review';
import { useSpeechTiming } from './speech-timing';
import { Talk } from './Talk';
import { Diagnostics } from './Diagnostics';
import { useRealtimeCore } from './RealtimeLab';
import { VoiceStudio } from './VoiceStudio';
import { LiveSetup } from './RealtimeProfile';
import { LiveIntelligence } from './LiveIntelligence';
import { readWorkspace, speakingSpeeds, writeWorkspace } from './workspace';
import { useConversation } from './conversation';
import type { AudioPrefs, Mode } from './voice';

const tabs = {
    talk: 'Chat',
    plan: 'Calendar',
    inbox: 'Inbox',
    settings: 'Settings'
};
type Tab = keyof typeof tabs;
function preferences(): AudioPrefs {
    try {
        const data = mobile
            ? (window.__TARS_WORKSPACE__?.audio ?? {})
            : JSON.parse(localStorage.getItem('tars.audio') || '{}');
        return {
            speed: speakingSpeeds.includes(data.speed) ? data.speed : '1.0×',
            haptic: data.haptic !== false,
            barge: data.barge !== false,
            sensitivity:
                data.sensitivity === 'Quick' || data.sensitivity === 'Gentle'
                    ? data.sensitivity
                    : 'Balanced'
        };
    } catch {
        return { speed: '1.0×', haptic: true, barge: true };
    }
}
export function App({ reconnect }: { reconnect: () => void }) {
    const { online, host, deviceId, trusted } = useConnection();
    const [workspace] = useState(() => readWorkspace(deviceId, trusted));
    const settings = useSnapshot('settings', 60000),
        inbox = useSnapshot('inbox', 15000),
        calendar = useSnapshot('calendar', 30000);
    const [prefs, setPrefs] = useState(preferences),
        [tab, setTab] = useState<Tab>('talk'),
        [day, setDay] = useState<string>();
    const [privateMode, setPrivate] = useState(false),
        [showChat, setShowChat] = useState(true),
        [panel, setPanel] = useState<Section | Item>();
    const [hideRail, setHideRail] = useState(false),
        [hideAttention, setHideAttention] = useState(false);
    const core = useRealtimeCore(!privateMode);
    const chat = useConversation(privateMode, prefs, () => setShowChat(true), workspace);
    useEffect(() => {
        if (privateMode) return;
        writeWorkspace(
            {
                draft: chat.draft,
                chat: showChat,
                pending: chat.id ?? undefined,
                audio:
                    mobile &&
                    (!prefs.haptic ||
                        !prefs.barge ||
                        prefs.speed !== '1.0×' ||
                        (prefs.sensitivity && prefs.sensitivity !== 'Balanced'))
                        ? prefs
                        : undefined
            },
            deviceId,
            trusted
        );
    }, [chat.draft, chat.id, showChat, deviceId, trusted, privateMode, prefs]);
    const timing = useSpeechTiming(chat.stage, privateMode, chat.id);
    const working = chat.live.turns.find((turn) => turn.state === 'running');
    const activity = useSnapshot('activity', 3000, panel === 'activity' && !privateMode);
    const name = settings.data?.name || 'Tars',
        zone = settings.data?.zone || localZone;
    const items = inbox.data?.items.filter(isOpen),
        first = items?.[0];
    const next = [
        ...(calendar.data?.tasks || [])
            .filter((task) => task.enabled)
            .map((task) => ({ title: task.title, time: Date.parse(task.nextRun) })),
        ...(calendar.data?.events || [])
            .filter((event) => !event.allDay)
            .map((event) => ({ title: event.title, time: Date.parse(event.start) }))
    ]
        .filter((entry) => entry.time >= Date.now())
        .sort((a, b) => a.time - b.time)[0];
    const nextTime = next && wallTime(new Date(next.time), zone);
    const summary = first
        ? `${items!.length} ${items!.length === 1 ? 'item needs' : 'items need'} your attention.`
        : next
          ? `Up next: ${next.title}.`
          : `I’m ${name}. What’s on your mind?`;
    const close = () => setPanel(undefined);
    function open(section: Section | Item) {
        chat.stopMedia();
        setPanel(section);
    }
    function go(target: Tab, date?: string) {
        chat.stopMedia();
        close();
        setDay(date);
        setTab(target);
        setShowChat(true);
    }
    function begin(mode: Mode, file?: File) {
        go('talk');
        void chat.voice.begin(mode, file);
    }
    function changePrefs(value: AudioPrefs) {
        setPrefs(value);
        if (mobile) return;
        try {
            localStorage.setItem('tars.audio', JSON.stringify(value));
        } catch {
            /* Memory only when persistence is blocked. */
        }
    }
    useEffect(() => {
        function keys(e: KeyboardEvent) {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                open('commands');
            }
            if (e.key === 'Escape' && !panel && !e.defaultPrevented) {
                if (chat.stage) chat.stopMedia();
                else setShowChat(true);
            }
        }
        window.addEventListener('keydown', keys);
        return () => window.removeEventListener('keydown', keys);
    });
    const navigation = (
        <nav className="nav" aria-label="Main">
            {(Object.keys(tabs) as Tab[]).map((t) => (
                <button
                    key={t}
                    className={tab === t ? 'on' : ''}
                    aria-current={tab === t ? 'page' : undefined}
                    onClick={() => go(t)}
                >
                    <Icon name={t} />
                    {tabs[t]}
                    {t === 'inbox' && !!items?.length && (
                        <span className="badge">{items.length}</span>
                    )}
                </button>
            ))}
        </nav>
    );
    const peek =
        first || next ? (
            <button
                className="card peek"
                onClick={() => (first ? open(first) : go('plan', nextTime?.slice(0, 10)))}
            >
                <Tile name={first ? 'inbox' : 'plan'} signal />
                <span className="grow truncate">
                    <span className="eyebrow">
                        {first
                            ? first.kind === 'approval'
                                ? 'Needs your OK'
                                : 'Inbox'
                            : `Up next · ${nextTime?.replace('T', ' ')}`}
                    </span>
                    <h3 className="truncate">{first?.title || next?.title}</h3>
                </span>
                <Icon name="go" />
            </button>
        ) : null;
    function content(section: Section) {
        switch (section) {
            case 'actions':
                return (
                    <div className="cell">
                        <Row
                            icon="mic"
                            title="Dictate a message"
                            detail="Review before sending"
                            disabled={!online || !!chat.id}
                            onClick={() => begin('dictation')}
                        />
                        <Row
                            icon="plan"
                            title="Calendar"
                            detail="Add a reminder or routine"
                            onClick={() => go('plan')}
                        />
                        <Row
                            icon="memory"
                            title="Memory"
                            detail="Review & edit"
                            onClick={() => open('memory')}
                        />
                        <Row
                            icon="shield"
                            title={sections.privacy}
                            detail={privateMode ? 'Private' : 'Personal'}
                            onClick={() => open('privacy')}
                        />
                    </div>
                );
            case 'commands':
                return (
                    <div className="cell">
                        {(Object.keys(tabs) as Tab[]).map((t) => (
                            <Row key={t} icon={t} title={tabs[t]} onClick={() => go(t)} />
                        ))}
                        {!privateMode && (
                            <Row
                                icon="wave"
                                title={sections.intelligence}
                                onClick={() => open('intelligence')}
                            />
                        )}
                        {(['memory', 'host', 'browser', 'privacy', 'sound', 'models'] as const).map(
                            (k) => (
                                <Row
                                    key={k}
                                    icon="go"
                                    title={sections[k]}
                                    onClick={() => open(k)}
                                />
                            )
                        )}
                    </div>
                );
            case 'pair':
                return (
                    <>
                        <p>
                            Open the private address on your new device. Use a fresh single-use
                            invite from your host.
                        </p>
                        <div className="tui">$ tars pair</div>
                        <div className="card tint stack">
                            <b>{host.host}</b>
                            <span className="mono">{location.host}</span>
                            <span className="mono">{host.fingerprint}</span>
                        </div>
                        <p>
                            Compare the fingerprint and approve only the matching request in the
                            terminal.
                        </p>
                        <button className="solid" onClick={() => open('host')}>
                            Review paired devices
                        </button>
                    </>
                );
            case 'updates':
                return <Updates />;
            case 'advanced':
                return (
                    <div className="cell">
                        <Row
                            icon="star"
                            title={sections.models}
                            detail={settings.data?.model}
                            onClick={() => open('models')}
                        />
                        <Row
                            icon="host"
                            title="Speech services"
                            detail="Recognition, installation and fallback voice"
                            onClick={() => open('speech')}
                        />
                        <Row
                            icon="mic"
                            title="Classic fallback"
                            detail="Tap or hold to talk directly to Core"
                            disabled={!!chat.id || !online}
                            onClick={() => {
                                go('talk');
                                setShowChat(false);
                            }}
                        />
                    </div>
                );
            case 'sound':
                return (
                    <Sound
                        prefs={prefs}
                        change={changePrefs}
                        begin={begin}
                        busy={!!chat.id}
                        open={open}
                        privateMode={privateMode}
                    />
                );
            case 'speech':
                return <Speech />;
            case 'studio':
                return <VoiceStudio />;
            case 'memory':
                return <Memories />;
            case 'browser':
                return <Browser />;
            case 'host':
                return <Devices pair={() => open('pair')} />;
            case 'privacy':
                return (
                    <>
                        <div className="cell">
                            <Row
                                icon="moon"
                                title="Private conversation"
                                detail="Private turns · No saved transcript here"
                                checked={privateMode}
                                disabled={!!chat.id}
                                onClick={() => {
                                    chat.switchScope();
                                    if (!core.pending) core.clear();
                                    setPrivate(!privateMode);
                                    go('talk');
                                }}
                            />
                        </div>
                        <p>
                            Personal text drafts stay on this device. Leaving private mode clears
                            private messages and drafts. Attachments are not saved. Provider
                            retention policies are separate.
                        </p>
                        {chat.id && (
                            <p>Wait for this turn to finish or cancel it before switching.</p>
                        )}
                    </>
                );
            case 'compute':
            case 'live':
                return privateMode ? null : (
                    <LiveSetup
                        screen={section === 'compute' ? 'compute' : 'listening'}
                        open={open}
                    />
                );
            case 'intelligence':
                return privateMode ? null : <LiveIntelligence open={open} />;
            case 'diagnostics':
                return privateMode ? null : <Diagnostics />;
            case 'activity':
                return (
                    <>
                        <div className="eyebrow">Current turn</div>
                        <pre className="tui">
                            {chat.id
                                ? chat.status.data?.activity || chat.state
                                : !privateMode && core.pending
                                  ? core.activity
                                  : working
                                    ? working.activity || 'Working…'
                                    : 'No active turn.'}
                        </pre>
                        <div className="cell">
                            <Row
                                icon="talk"
                                title="Conversation"
                                detail="Review the transcript"
                                onClick={() => {
                                    go('talk');
                                    setShowChat(true);
                                }}
                            />
                            <Row
                                icon="inbox"
                                title="Inbox"
                                detail="Review decisions"
                                onClick={() => go('inbox')}
                            />
                        </div>
                        {!privateMode && (
                            <>
                                <div className="cell">
                                    <Row
                                        icon="pulse"
                                        title="Diagnostics"
                                        detail="Core and Companion traces · This device"
                                        onClick={() => open('diagnostics')}
                                    />
                                </div>
                                {timing && (
                                    <>
                                        <div className="eyebrow label">
                                            Last voice reply · This device
                                        </div>
                                        <div className="cell">
                                            <Row
                                                icon="wave"
                                                title={`${(timing.total / 1000).toFixed(2)} s from sending audio to playback`}
                                                detail={`Transcription ${Math.round(timing.recognition)} ms · Reply ${Math.round(timing.reply)} ms · Speech startup ${Math.round(timing.playback)} ms`}
                                            />
                                        </div>
                                        <p className="sub">
                                            Includes network time. Excludes the pause before sending
                                            and speaker output delay.
                                        </p>
                                    </>
                                )}
                                {chat.metrics && (
                                    <>
                                        <div className="eyebrow label">
                                            Last Core response · {chat.metrics.mode}
                                        </div>
                                        <div className="cell">
                                            <Row
                                                icon="pulse"
                                                title={`${(chat.metrics.elapsedMs / 1000).toFixed(2)} s in Core · ${chat.metrics.toolCalls} tool calls`}
                                                detail={
                                                    chat.metrics.firstTextMs !== undefined
                                                        ? `First text in ${(chat.metrics.firstTextMs / 1000).toFixed(2)} s`
                                                        : 'No streaming timing'
                                                }
                                            />
                                            <Row
                                                icon="terminal"
                                                title={`${chat.metrics.inputTokens.toLocaleString()} input · ${chat.metrics.outputTokens.toLocaleString()} output tokens`}
                                                detail={
                                                    chat.metrics.inputTokens &&
                                                    chat.metrics.cachedTokens !== undefined
                                                        ? `${Math.round((100 * chat.metrics.cachedTokens) / chat.metrics.inputTokens)}% of input reported cached`
                                                        : 'Cache data unavailable'
                                                }
                                            />
                                        </div>
                                    </>
                                )}
                                <div className="eyebrow label">Background work</div>
                                <Loading query={activity} />
                                {activity.data && !activity.data.available && (
                                    <p className="sub">Worker status unavailable.</p>
                                )}
                                {activity.data?.available && !activity.data.workers.length && (
                                    <p className="sub">No background runs reported.</p>
                                )}
                                {activity.data?.workers.map((worker) => (
                                    <Row
                                        key={worker.id}
                                        icon="pulse"
                                        title={worker.name}
                                        signal={
                                            worker.state === 'running' ||
                                            worker.state === 'awaiting_direction'
                                        }
                                        detail={
                                            worker.state.replaceAll('_', ' ') +
                                            ' · ' +
                                            new Date(worker.updatedAt).toLocaleString()
                                        }
                                    />
                                ))}
                            </>
                        )}
                        <Loading query={inbox} />
                        {inbox.data?.items.map((i) => (
                            <details key={i.id}>
                                <summary>
                                    {i.title} · {i.state}
                                </summary>
                                <pre className="tui">
                                    {i.at}
                                    {'\n'}
                                    {i.detail}
                                </pre>
                            </details>
                        ))}
                    </>
                );
            default:
                return (
                    <>
                        <Loading query={settings} />
                        {settings.data && (
                            <Preferences settings={settings.data} section={section} close={close} />
                        )}
                    </>
                );
        }
    }
    return (
        <div
            className={[
                'device',
                mobile && 'nativeFrame',
                'companion',
                hideRail && 'hideRail',
                hideAttention && 'hideAttention'
            ]
                .filter(Boolean)
                .join(' ')}
        >
            <aside className="sidebar">
                <Brand />
                {navigation}
                <Row
                    icon="memory"
                    title="Memory"
                    detail="Review & edit"
                    onClick={() => open('memory')}
                />
                <Row
                    icon="browser"
                    title="Browser"
                    detail="Owner handoff"
                    onClick={() => open('browser')}
                />
                <Row
                    icon="terminal"
                    title="Activity"
                    detail="Host records"
                    onClick={() => open('activity')}
                />
                <div className="grow" />
                <button className="soft" onClick={() => open('pair')}>
                    Pair a device
                </button>
            </aside>
            <main className="screen" data-tab={tab}>
                <header className="between appbar">
                    <div className="flex companionHeader">
                        <button
                            className="icon railToggle"
                            onClick={() => setHideRail(!hideRail)}
                            aria-label="Navigation"
                            title={hideRail ? 'Show navigation' : 'Hide navigation'}
                            aria-expanded={!hideRail}
                        >
                            <Icon name="panel" />
                        </button>
                        <Brand />
                    </div>
                    <div className="flex">
                        <button
                            className="icon attentionToggle"
                            onClick={() => setHideAttention(!hideAttention)}
                            aria-label="Attention panel"
                            title={hideAttention ? 'Show attention' : 'Hide attention'}
                            aria-expanded={!hideAttention}
                        >
                            <Icon name="panelRight" />
                        </button>
                        <button className="pill" onClick={() => open('host')}>
                            <i className={`dot ${online ? '' : 'off'}`} />
                            <span className="truncate">{online ? host.host : 'Offline'}</span>
                        </button>
                        <IconButton
                            name={privateMode ? 'moon' : 'shield'}
                            label="Privacy and scope"
                            className={privateMode ? 'signal' : ''}
                            onClick={() => open('privacy')}
                        />
                    </div>
                </header>
                {!online && (
                    <button className="notice" onClick={reconnect}>
                        Offline · Drafts stay here. Tap to reconnect.
                    </button>
                )}
                {privateMode && tab === 'talk' && (
                    <button className="notice" onClick={() => open('privacy')}>
                        Private conversation · Tap to exit
                    </button>
                )}
                {tab === 'talk' ? (
                    <Talk
                        key={privateMode ? 'private' : 'personal'}
                        chat={chat}
                        core={core}
                        panelOpen={!!panel}
                        openChat={() => setShowChat(true)}
                        showChat={showChat}
                        name={name}
                        privateMode={privateMode}
                        actions={() => open('actions')}
                        sound={() => open('sound')}
                        setup={() => open('compute')}
                        update={() => open('updates')}
                        summary={summary}
                        peek={peek}
                    />
                ) : tab === 'plan' ? (
                    <Calendar zone={zone} initialDay={day} pulse={() => open('pulse')} />
                ) : tab === 'inbox' ? (
                    <Inbox
                        review={open}
                        pulse={() => open('pulse')}
                        activity={() => open('activity')}
                    />
                ) : (
                    <SettingsView open={open} privateMode={privateMode} />
                )}
                {!chat.stage && <div className="phone">{navigation}</div>}
            </main>
            <aside className="aside stack">
                <div className="eyebrow">Attention</div>
                <h2>
                    {items
                        ? items.length
                            ? `${items.length} to review`
                            : 'All caught up'
                        : 'Inbox'}
                </h2>
                <Loading query={inbox} />
                {items?.slice(0, 2).map((item) => (
                    <Row
                        key={item.id}
                        icon="inbox"
                        title={item.title}
                        detail={item.state.replace(/[-_]/g, ' ')}
                        signal
                        onClick={() => open(item)}
                    />
                ))}
                <div className="eyebrow label">Up next</div>
                {(chat.id || working) && (
                    <Row
                        icon="pulse"
                        title="Conversation"
                        detail={(chat.id && chat.state) || working?.activity || 'Working…'}
                        signal
                        onClick={() => {
                            go('talk');
                            setShowChat(true);
                        }}
                    />
                )}
                <Loading query={calendar} />
                {calendar.data && (
                    <Row
                        icon="clock"
                        title={next?.title || 'Calendar'}
                        detail={nextTime?.replace('T', ' · ') || 'Nothing scheduled'}
                        onClick={() => go('plan', nextTime?.slice(0, 10))}
                    />
                )}
                <div className="eyebrow label">Your assistant</div>
                <Row
                    icon="star"
                    title="Voice"
                    detail="Voice, speed & listening"
                    onClick={() => open('sound')}
                />
                <Row
                    icon="link"
                    title="Connections"
                    detail="Account status"
                    onClick={() => open('accounts')}
                />
                <Row
                    icon="host"
                    title="Host health"
                    detail={online ? host.host : 'Offline'}
                    onClick={() => open('host')}
                />
            </aside>
            {panel && (
                <Sheet
                    key={typeof panel === 'string' ? panel : panel.id}
                    close={close}
                    title={typeof panel === 'string' ? sections[panel] : panel.title}
                >
                    {(panel === 'studio' ||
                        panel === 'speech' ||
                        panel === 'live' ||
                        panel === 'compute') && (
                        <button className="chip" onClick={() => open('sound')}>
                            <Icon name="back" /> {sections.sound}
                        </button>
                    )}
                    {typeof panel === 'string' ? (
                        content(panel)
                    ) : (
                        <Review item={panel} close={close} />
                    )}
                </Sheet>
            )}
        </div>
    );
}
