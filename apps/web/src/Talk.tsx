import { useEffect, useRef } from 'react';
import { useConnection } from './api';
import type { Conversation } from './conversation';
import { Mark } from './Mark';
import { IconButton, Loading, Problem } from './ui';

function VoiceScreen({ chat, sound }: { chat: Conversation; sound: () => void }) {
    const { voice, stage, cancel, state, status } = chat;
    const { phase, text, mode } = stage!;
    const test = mode === 'mic test' || mode === 'local clip';
    const title = {
        opening: 'Opening audio',
        listening: 'Listening',
        transcribing: 'Transcribing',
        checking: state || 'Checking',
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
    const input = phase === 'listening' || (phase === 'speaking' && voice.prefs.barge && !test);
    return (
        <>
            <div className="voiceTitle">
                <span>{mode}</span>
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
                                          : 'Pause to send · 30 second limit'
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
    privateMode,
    actions,
    sound,
    peek,
    summary
}: {
    chat: Conversation;
    name: string;
    showChat: boolean;
    privateMode: boolean;
    actions: () => void;
    sound: () => void;
    peek: React.ReactNode;
    summary: string;
}) {
    const { online } = useConnection();
    const { voice, draft, setDraft, messages, stage, sending, id } = chat;
    const list = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (list.current) list.current.scrollTop = list.current.scrollHeight;
    }, [showChat, messages.length, id, stage]);
    const hour = new Date().getHours();
    const start = () => {
        if (online && !id) void voice.begin();
    };
    function hold() {
        if (!online || id) return;
        start();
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
    return (
        <>
            {showChat ? (
                <div className="scroll stack" ref={list}>
                    <div className="eyebrow">
                        {privateMode ? 'Private' : 'Personal'} / Conversation
                    </div>
                    {!privateMode && <Loading query={chat.history} />}
                    {!messages.length && !id && <div className="ghost">No messages here yet.</div>}
                    {messages.map((m) => (
                        <div
                            key={`${m.role}:${m.id}`}
                            className={`msg ${m.role === 'user' ? 'mine' : ''}`}
                            title={new Date(m.at).toLocaleString()}
                        >
                            {m.text}
                        </div>
                    ))}
                </div>
            ) : (
                <section className="hero">
                    <Mark
                        tap={start}
                        hold={hold}
                        label="Start voice conversation"
                        offline={!online}
                    />
                    <div className="eyebrow">
                        {online ? (id ? 'Turn in progress' : 'Tap to talk') : 'Voice unavailable'}
                    </div>
                    <h2>
                        Good <em>{hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}.</em>
                    </h2>
                    <p>{privateMode ? 'Private conversation' : summary}</p>
                </section>
            )}
            <div className="dock stack">
                {!showChat && !privateMode && !id && peek}
                <Problem error={chat.error} />
                {id && (
                    <>
                        <div className="between">
                            <span className="eyebrow signal" role="status">
                                {chat.state}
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
                <form
                    className="compose"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void chat.send(draft);
                    }}
                >
                    <IconButton name="plus" label="Quick actions" onClick={actions} />
                    <input
                        aria-label={`Message ${name}`}
                        placeholder={`Ask ${name}…`}
                        value={draft}
                        autoComplete="off"
                        onChange={(e) => setDraft(e.target.value)}
                    />
                    {draft.trim() ? (
                        <IconButton
                            type="submit"
                            name="send"
                            label="Send message"
                            className="primary"
                            disabled={!!id || !online}
                        />
                    ) : (
                        <IconButton
                            name="mic"
                            label="Talk"
                            className="primary"
                            onClick={start}
                            disabled={!!id || !online}
                        />
                    )}
                </form>
            </div>
        </>
    );
}
