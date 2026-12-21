import { useCallback, useRef } from 'react';
import { useConnection } from './api';
import type { Conversation } from './conversation';
import { preview } from './api';
import './preview.css';
import { LiveConsent, RealtimeTalk, useRealtimeTalk, type RealtimeCore } from './RealtimeLab';
import { Mark } from './Mark';
import { Icon, IconButton, Problem } from './ui';
import { Timeline } from './Timeline';
import { Composer } from './Composer';
import './Talk.css';

function VoiceScreen({ chat, sound }: { chat: Conversation; sound: () => void }) {
    const { voice, stage, cancel, state, status } = chat;
    const { phase, text, mode } = stage!;
    const test = mode === 'mic test' || mode === 'local clip';
    const title = {
        opening: 'Opening audio',
        listening: 'Listening',
        transcribing: 'Transcribing',
        checking:
            status.data?.activity || (state === 'running' ? 'TARS Core' : state || 'Checking'),
        preparing: 'Preparing speech',
        speaking: 'Speaking',
        reply: 'Reply',
        muted: 'Microphone off',
        error: 'Voice unavailable'
    }[phase];
    const action = test
        ? 'Stop test'
        : phase === 'listening'
          ? 'Finish speaking'
          : phase === 'checking'
            ? 'Cancel work'
            : phase === 'speaking' || phase === 'preparing'
              ? 'Interrupt'
              : phase === 'reply'
                ? 'Talk again'
                : phase === 'muted' || phase === 'error'
                  ? 'Try again'
                  : 'Stop';
    function tap() {
        if (phase === 'checking' && (chat.sending || cancel.isPending)) return;
        if (test) voice.end();
        else if (phase === 'listening') void voice.finish();
        else if (phase === 'checking') cancel.mutate();
        else if (phase === 'speaking' || phase === 'preparing') voice.interrupt();
        else if (phase === 'reply' || phase === 'muted' || phase === 'error')
            void voice.begin(mode);
        else voice.end();
    }
    const input = stage!.mic;
    return (
        <>
            <div className="voiceTitle">
                <span>
                    {mode === 'dialogue'
                        ? stage?.continuous
                            ? 'Classic · Hands-free'
                            : 'Classic · One turn'
                        : mode}
                </span>
                <button className="signal" onClick={() => voice.end()}>
                    Back to Talk ↗
                </button>
            </div>
            <section className="hero voicehero">
                <div className="eyebrow" role="status">
                    {input ? 'Mic on' : 'Mic off'} · {title}
                </div>
                <Mark stage={stage} tap={tap} label={action} />
                <div className="caption">
                    <h2>{phase === 'speaking' || phase === 'reply' ? text : title}</h2>
                    {phase !== 'speaking' && phase !== 'reply' && (
                        <p>
                            {text ||
                                (phase === 'listening'
                                    ? test
                                        ? 'Local only · 30 second limit'
                                        : mode === 'dictation'
                                          ? 'Edit before sending · 30 seconds'
                                          : stage?.continuous
                                            ? 'Pause to send. I’ll listen again after each reply.'
                                            : 'Release to send · 30 second limit'
                                    : '')}
                        </p>
                    )}
                </div>
                {phase === 'checking' && (
                    <>
                        <Problem error={status.error} retry={status.refetch} />
                        <Problem error={cancel.error} />
                    </>
                )}
                <button
                    className="chip"
                    onClick={tap}
                    disabled={phase === 'checking' && (chat.sending || cancel.isPending)}
                >
                    {action}
                </button>
            </section>
            <div className="voicebar mid">
                <IconButton
                    name={input ? 'mic' : 'mute'}
                    label={input ? 'Mute microphone' : 'Microphone off'}
                    disabled={!input}
                    className="fill"
                    onClick={() => voice.mute()}
                />
                <IconButton
                    name="x"
                    label="End voice"
                    className="danger"
                    onClick={() => voice.end()}
                />
                <IconButton
                    name="settings"
                    label="Audio and haptics"
                    className="fill"
                    onClick={() => {
                        voice.end();
                        sound();
                    }}
                />
            </div>
        </>
    );
}

export function Talk({
    chat,
    name,
    showChat,
    openHome,
    core,
    panelOpen,
    classic,
    setClassic,
    openChat,
    privateMode,
    actions,
    sound,
    setup,
    peek,
    summary
}: {
    chat: Conversation;
    name: string;
    showChat: boolean;
    openHome: () => void;
    core: RealtimeCore;
    panelOpen: boolean;
    classic: boolean;
    setClassic: (value: boolean) => void;
    openChat: () => void;
    privateMode: boolean;
    actions: () => void;
    sound: () => void;
    setup: () => void;
    peek: React.ReactNode;
    summary: string;
}) {
    const { online } = useConnection();
    const { voice, setDraft, stage, sending, id } = chat;
    const field = useRef<HTMLTextAreaElement>(null);
    const quote = useCallback(
        (text: string) => {
            const block = text.replace(/^/gm, '> ');
            setDraft((value) => `${value ? `${value}\n\n` : ''}${block}\n\n`);
            field.current?.focus();
        },
        [setDraft]
    );
    const scope = privateMode ? 'private' : 'personal';
    const hour = new Date().getHours();
    const realtime = useRealtimeTalk(
        !privateMode,
        panelOpen || (!preview && showChat) || !!stage || !!id,
        core,
        voice.prefs
    );
    const { ready, reason, language, retry } = realtime.status;
    const liveAction = useRef<HTMLButtonElement>(null);
    const realtimeSelected = ready && !classic;
    const start = () => {
        if (!online || id) return;
        if (preview && !privateMode) {
            if (core.uncertain || core.pending) realtime.setShow(true);
            else if (ready) realtime.start();
            else setup();
            return;
        }
        // The chat mic returns to the mode and its consent notice before streaming.
        if (showChat && ready) openHome();
        else if (realtimeSelected) liveAction.current?.focus();
        else void voice.begin();
    };
    function hold() {
        if (!online || id) return;
        void voice.begin('dialogue', undefined, false);
        function release() {
            window.removeEventListener('pointerup', release);
            window.removeEventListener('pointercancel', release);
            if (voice.active?.phase === 'opening') voice.end();
            else void voice.finish();
        }
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
    }
    if (stage) return <VoiceScreen chat={chat} sound={sound} />;
    if (!privateMode && realtime.show && !id)
        return (
            <RealtimeTalk
                talk={realtime}
                classic={() => {
                    setClassic(true);
                    openHome();
                }}
            />
        );
    return (
        <>
            {showChat ? (
                <Timeline
                    key={scope}
                    chat={chat}
                    name={name}
                    privateMode={privateMode}
                    quote={quote}
                />
            ) : (
                <section className="hero talkHome">
                    {ready && !id && (
                        <div className="seg talkModes" role="group" aria-label="Talk mode">
                            <button
                                className={realtimeSelected ? 'sel' : ''}
                                aria-pressed={realtimeSelected}
                                onClick={() => setClassic(false)}
                            >
                                <Icon name="wave" /> LIVE
                            </button>
                            <button
                                className={classic ? 'sel' : ''}
                                aria-pressed={classic}
                                onClick={() => setClassic(true)}
                            >
                                <Icon name="mic" /> Classic
                            </button>
                        </div>
                    )}
                    <Mark
                        key={realtimeSelected ? 'live' : 'classic'}
                        tap={start}
                        hold={realtimeSelected ? undefined : hold}
                        label={
                            realtimeSelected
                                ? 'Review Live voice consent'
                                : 'Start voice conversation'
                        }
                        offline={!online || !!id}
                    />
                    {realtimeSelected && !id ? (
                        <>
                            <div className="eyebrow">Live · Personal</div>
                            <h2>
                                Talk to <em>{name}.</em>
                            </h2>
                            <LiveConsent />
                            <button
                                ref={liveAction}
                                className="solid talkStart"
                                aria-describedby="live-consent"
                                onClick={
                                    core.uncertain ? () => realtime.setShow(true) : realtime.start
                                }
                            >
                                <Icon name="mic" />{' '}
                                {core.uncertain ? 'Check turn status' : 'Start live audio'}
                            </button>
                            <button className="talkIdentity" onClick={setup}>
                                <Icon name="settings" /> {language} · Live settings
                            </button>
                        </>
                    ) : (
                        <>
                            <div className="eyebrow">
                                {online
                                    ? id
                                        ? 'Turn in progress'
                                        : 'Tap to talk'
                                    : 'Voice unavailable'}
                            </div>
                            <h2>
                                Good{' '}
                                <em>
                                    {hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}.
                                </em>
                            </h2>
                            <p>{privateMode ? 'Private conversation' : summary}</p>
                            {online && !id && (
                                <>
                                    {!ready && !privateMode && (
                                        <div className="talkFallback">
                                            <span>Classic · {reason}</span>
                                            {realtime.status.setup && (
                                                <button className="signal" onClick={setup}>
                                                    Set up Live
                                                </button>
                                            )}
                                            {retry && (
                                                <IconButton
                                                    name="refresh"
                                                    label="Check Live availability"
                                                    onClick={() => void retry()}
                                                />
                                            )}
                                        </div>
                                    )}
                                    <div className="talkHint">
                                        Tap for hands-free · Hold for one turn
                                    </div>
                                    <small>Speech goes directly to Core</small>
                                </>
                            )}
                        </>
                    )}
                    <button type="button" className="chip chatShortcut" onClick={openChat}>
                        <Icon name="talk" /> Conversation <Icon name="go" />
                    </button>
                </section>
            )}
            <div className="dock stack chatDock">
                {!privateMode &&
                    !id &&
                    core.receipts.length > 0 &&
                    (!preview || core.pending || core.uncertain) && (
                        <button
                            className="chip"
                            onClick={() => {
                                openHome();
                                realtime.setShow(true);
                            }}
                        >
                            <Icon name="shield" />{' '}
                            {core.pending ? 'Check live work' : 'Last live request'}{' '}
                            <Icon name="go" />
                        </button>
                    )}
                {!showChat && !privateMode && !id && !core.receipts.length && peek}
                <Problem error={chat.error} />
                {id && (
                    <>
                        <div className="between">
                            <span className="chatActivity flex" role="status">
                                <span className="dot" />
                                {chat.status.data?.activity || chat.state}
                            </span>
                            <button
                                className="chip"
                                onClick={() => chat.cancel.mutate()}
                                disabled={sending || !online || chat.cancel.isPending}
                            >
                                Cancel work
                            </button>
                        </div>
                        <Problem error={chat.status.error} retry={chat.status.refetch} />
                        <Problem error={chat.cancel.error} />
                    </>
                )}
                {preview && !privateMode && !id && !chat.attachments.length && (
                    <div id="voiceNotice" className="voiceNotice">
                        {ready ? (
                            <>
                                <Icon name="wave" />{' '}
                                <span>
                                    Mic streams to your host. Pauses save turns and can run
                                    authorized reads. Replies play aloud.
                                </span>
                            </>
                        ) : (
                            <>
                                <span>{reason}</span>{' '}
                                <button className="signal" onClick={setup}>
                                    Voice settings
                                </button>
                                {retry && (
                                    <IconButton
                                        name="refresh"
                                        label="Retry voice"
                                        onClick={() => void retry()}
                                    />
                                )}
                            </>
                        )}
                    </div>
                )}
                <Composer
                    key={scope}
                    chat={chat}
                    name={name}
                    privateMode={privateMode}
                    actions={actions}
                    start={start}
                    field={field}
                />
            </div>
        </>
    );
}
