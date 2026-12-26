import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import logo from './mark.webp';
import { resource, useConnection, type Message } from './api';
import { SettledApprovals } from './Approvals';
import { ChatIcon } from './ChatIcon';
import type { Conversation } from './conversation';
import { CopyButton, Markdown } from './Markdown';
import { ReplyDetails, type WithProvenance } from './ReplyDetails';
import { SavedNotes } from './SavedNotes';
import { ToolActivity } from './ToolActivity';
import { isOpen, type Approval, type LiveTurn } from './turnFeed';
import { IconButton, Loading, Problem } from './ui';

interface TimelineProps {
    chat: Conversation;
    privateMode: boolean;
    name: string;
    quote: (text: string) => void;
}
interface Page {
    messages: Message[];
    more: boolean;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const calendar = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/** Shown for turns that were not typed in the app, and for alerts that TARS sent on its own. */
const SURFACES: Record<string, string> = {
    discord: 'Discord',
    voice: 'Voice',
    relay: 'Relay',
    terminal: 'Terminal',
    schedule: 'Alert',
    pulse: 'Alert'
};
const ENDINGS = {
    failed: 'TARS could not complete this turn.',
    cancelled: 'Stopped before a reply.'
};

const Entry = memo(function Entry({
    message,
    name,
    quote,
    privateMode,
    approvals
}: Pick<TimelineProps, 'name' | 'quote' | 'privateMode'> & {
    message: Message & WithProvenance;
    approvals?: Approval[];
}) {
    const mine = message.role === 'user';
    const relayed = mine && message.origin === 'relay';
    const surface = message.origin && SURFACES[message.origin];
    const at = new Date(message.at);
    return (
        <article className={`chatEntry ${mine ? 'chatMine' : ''} ${relayed ? 'chatRelayed' : ''}`}>
            <header className="flex">
                {!mine && <img alt="" src={logo} />}
                <b className="truncate">
                    {relayed ? message.from || 'Another agent' : mine ? 'You' : name}
                </b>
                {surface && <span className="chatSurface">{surface}</span>}
                <time dateTime={message.at} title={at.toLocaleString()}>
                    {clock.format(at)}
                </time>
                <span className="grow" />
                <CopyButton text={() => message.text} />
                <button
                    className="icon"
                    type="button"
                    aria-label="Quote message"
                    title="Quote message"
                    onClick={() => quote(message.text)}
                >
                    <ChatIcon name="quote" />
                </button>
            </header>
            {!mine && <ToolActivity tools={message.tools} />}
            {mine ? (
                <div className="chatText">{message.text}</div>
            ) : (
                <Markdown text={message.text} />
            )}
            {message.role === 'assistant' && !privateMode && !message.files?.length && (
                <ReplyDetails provenance={message.provenance} />
            )}
            {!mine && <SettledApprovals approvals={approvals} />}
            {!mine && <SavedNotes notes={message.saved} />}
            {!!message.files?.length && (
                <div className="chatFiles flex wrap">
                    {message.files.map((file, index) => (
                        <span className="chatFile flex" key={index} title={file.name}>
                            <ChatIcon name={file.mime.startsWith('image/') ? 'photo' : 'file'} />
                            <span className="truncate">{file.name}</span>
                        </span>
                    ))}
                </div>
            )}
        </article>
    );
});

/** What the assistant is doing for one turn, whichever surface sent it. */
function Working({ turn, name, mine }: { turn: LiveTurn; name: string; mine: boolean }) {
    const { api, online } = useConnection();
    const cancel = useMutation({
        mutationFn: () => api.request(`${resource('turns', turn.id)}/cancel`, 'POST', {})
    });
    const { state, activity, thinking, partial, steps } = turn;
    const surface = SURFACES[turn.origin];
    const doing = state === 'queued' ? 'Waiting its turn…' : activity || 'Working…';
    // The tool list already names the call that is running.
    const using = steps.some((step) => step.state === 'running');
    // The composer already shows progress for a message sent from here.
    if (mine && !thinking && !partial && !steps.length) return null;
    return (
        <article className="chatEntry chatLive" aria-busy="true">
            <header className="flex">
                <img alt="" src={logo} />
                <b className="truncate">{name}</b>
                <span className="dot" />
                {!mine && surface && <span className="chatSurface">{surface}</span>}
                <span className="grow" />
                {!mine && (
                    <button
                        type="button"
                        className="chip chatStop"
                        disabled={!online || cancel.isPending || cancel.isSuccess}
                        onClick={() => cancel.mutate()}
                    >
                        {cancel.isPending || cancel.isSuccess ? 'Stopping…' : 'Stop'}
                    </button>
                )}
            </header>
            <ToolActivity tools={steps} />
            {partial ? (
                <Markdown text={partial} />
            ) : (
                (!mine || thinking) &&
                !using && (
                    <div className="chatActivity" role={mine ? undefined : 'status'}>
                        {doing}
                    </div>
                )
            )}
            <Problem error={cancel.error} />
        </article>
    );
}

/** The app's own turn, from its status, when the live view doesn't have it. */
function ownTurn(chat: Conversation): LiveTurn | undefined {
    const turn = chat.status.data;
    if (!chat.id || turn?.id !== chat.id || turn.state !== 'running') return;
    if (chat.live.turns.some(({ id }) => id === turn.id)) return;
    return {
        ...turn,
        seq: 0,
        origin: 'app',
        at: '',
        steps: (turn.tools ?? []).map((tool, index) => ({ ...tool, id: String(index) }))
    };
}

function Feed({ chat, privateMode, name, quote, query }: TimelineProps & { query: string }) {
    const { api, online } = useConnection();
    const saved = privateMode ? undefined : chat.history.data?.messages;
    const first = saved?.[0]?.id;
    const pages = useInfiniteQuery({
        queryKey: ['timeline', privateMode, query],
        enabled: !privateMode && online && !!query,
        initialPageParam: query ? undefined : first,
        queryFn: async ({ pageParam: before, signal }) => {
            const page = await api.request<Page>(
                'history',
                'POST',
                { before, query: query || undefined },
                signal
            );
            // Preserve the seam with the rolling GET window when new messages push out its oldest rows.
            if (!query && before === first && saved)
                return { ...page, messages: [...page.messages, ...saved] };
            return page;
        },
        getNextPageParam: (last) => (last.more ? last.messages[0]?.id : undefined),
        retry: false,
        staleTime: Infinity,
        gcTime: 0
    });
    const messages = new Map<string, Message>();
    for (const page of (pages.data?.pages ?? []).slice().reverse()) {
        for (const message of page.messages) messages.set(message.id, message);
    }
    if (!query) for (const message of chat.messages) messages.set(message.id, message);
    const canPage =
        !privateMode &&
        (pages.data ? pages.hasNextPage : !query && first && chat.history.data?.more !== false);
    const own = ownTurn(chat);
    const turns = privateMode ? [] : chat.live.turns;
    // History can report the end of a turn just before the live view does.
    const ended = ({ id }: LiveTurn) =>
        messages.has(`${id}.assistant`) || !!messages.get(`${id}.user`)?.outcome;
    const working = query
        ? []
        : [...turns, ...(own ? [own] : [])].filter((turn) => isOpen(turn) && !ended(turn));
    const approvals = new Map(
        turns.flatMap(({ id, approvals: list }) => (list ? [[`${id}.assistant`, list]] : []))
    );
    const list = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const pinned = useRef(true);
    const anchor = useRef<{ row: HTMLElement; top: number } | null>(null);
    const [away, setAway] = useState(false);
    function latest() {
        pinned.current = true;
        setAway(false);
        list.current!.scrollTop = list.current!.scrollHeight;
    }
    function onScroll() {
        const el = list.current!;
        pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        setAway(!pinned.current);
    }
    // Measure in the scroll container, independent of animated ancestors and offset parents.
    function rowTop(row: HTMLElement) {
        return row.getBoundingClientRect().top - list.current!.getBoundingClientRect().top;
    }
    function older() {
        const row = content.current!.querySelector('article');
        if (row) anchor.current = { row, top: rowTop(row) };
        void pages.fetchNextPage();
    }
    useLayoutEffect(() => {
        if (!anchor.current || pages.isFetching) return;
        const { row, top } = anchor.current;
        anchor.current = null;
        list.current!.scrollTop += rowTop(row) - top;
        onScroll();
    }, [pages.data, pages.isFetching, pages.error]);
    useLayoutEffect(() => {
        const observer = new ResizeObserver(() => {
            if (pinned.current && !anchor.current) latest();
        });
        observer.observe(list.current!);
        observer.observe(content.current!);
        return () => observer.disconnect();
    }, []);
    useLayoutEffect(() => {
        if (chat.id) latest();
    }, [chat.id]);
    useLayoutEffect(() => {
        if (pinned.current && !anchor.current) latest();
    }, [messages.size, chat.live.turns, chat.status.data]);

    let day = '';
    const today = calendar.format(new Date());
    return (
        <div className="chatFeed">
            <div
                ref={list}
                className="chatScroll"
                role="region"
                tabIndex={0}
                aria-label={query ? 'Search results' : 'Conversation'}
                onScroll={onScroll}
            >
                <div className="chatContent" ref={content}>
                    {!privateMode && !query && <Loading query={chat.history} />}
                    {query && !online && <div className="ghost">Reconnect to search messages.</div>}
                    {canPage && !pages.error && (
                        <button
                            type="button"
                            className="chip chatOlder"
                            onClick={older}
                            disabled={pages.isFetching || !online}
                        >
                            {pages.isFetching
                                ? 'Loading…'
                                : query
                                  ? 'Load older matches'
                                  : 'Load older messages'}
                        </button>
                    )}
                    {query && online && pages.isPending && (
                        <p className="sub" role="status">
                            Searching…
                        </p>
                    )}
                    {pages.error && (
                        <Problem error={pages.error} retry={canPage ? older : pages.refetch} />
                    )}
                    {query && pages.isSuccess && !messages.size && (
                        <div className="ghost" role="status">
                            No matching messages.
                        </div>
                    )}
                    {!query &&
                        !messages.size &&
                        !working.length &&
                        !chat.id &&
                        (privateMode || chat.history.isSuccess) && (
                            <div className="chatEmpty">
                                <div className="signalMark" aria-hidden="true">
                                    <img alt="" src={logo} />
                                </div>
                                <h2>{privateMode ? 'Private chat' : 'What’s on your mind?'}</h2>
                                <p className="sub">
                                    {privateMode
                                        ? 'Private messages aren’t saved here.'
                                        : `Send a message or talk to ${name}.`}
                                </p>
                            </div>
                        )}
                    {Array.from(messages.values(), (message) => {
                        const date = calendar.format(new Date(message.at));
                        const separate = day !== date;
                        day = date;
                        return (
                            <Fragment key={message.id}>
                                {separate && (
                                    <div className="chatDay eyebrow">
                                        {date === today ? 'Today' : date}
                                    </div>
                                )}
                                <Entry
                                    message={message}
                                    name={name}
                                    quote={quote}
                                    privateMode={privateMode}
                                    approvals={approvals.get(message.id)}
                                />
                                {message.outcome && (
                                    <article className="chatEntry chatEnded">
                                        <ToolActivity tools={message.tools} />
                                        <p className="sub">{ENDINGS[message.outcome]}</p>
                                        <SavedNotes notes={message.saved} />
                                    </article>
                                )}
                            </Fragment>
                        );
                    })}
                    {working.map((turn) => (
                        <Working key={turn.id} turn={turn} name={name} mine={turn.id === chat.id} />
                    ))}
                </div>
            </div>
            {away && (
                <button className="chip chatLatest" onClick={latest}>
                    <ChatIcon name="latest" />
                    Jump to latest
                </button>
            )}
        </div>
    );
}

export function Timeline(props: TimelineProps) {
    const [search, setSearch] = useState<string | null>(null);
    const [query, setQuery] = useState('');
    const trigger = useRef<HTMLButtonElement>(null);
    function close() {
        setSearch(null);
        setQuery('');
        requestAnimationFrame(() => trigger.current?.focus());
    }
    useEffect(() => {
        const timer = setTimeout(() => setQuery(search?.trim() || ''), 260);
        return () => clearTimeout(timer);
    }, [search]);
    useEffect(() => {
        if (props.chat.id) {
            setSearch(null);
            setQuery('');
        }
    }, [props.chat.id]);
    return (
        <section
            className="chatTimeline"
            onKeyDown={(event) => {
                if (search !== null && event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                }
            }}
        >
            <div className="chatHeading flex">
                {search === null ? (
                    <>
                        <span className="eyebrow grow">
                            {props.privateMode ? 'Private conversation' : 'Conversation'}
                        </span>
                        {!props.privateMode && (
                            <button
                                ref={trigger}
                                className="icon"
                                title="Search messages"
                                aria-label="Search messages"
                                onClick={() => setSearch('')}
                            >
                                <ChatIcon name="search" />
                            </button>
                        )}
                    </>
                ) : (
                    <>
                        <ChatIcon name="search" />
                        <input
                            autoFocus
                            type="search"
                            className="grow"
                            aria-label="Search messages"
                            placeholder="Search messages…"
                            value={search}
                            maxLength={200}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(e) => setSearch(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing)
                                    setQuery(search.trim());
                            }}
                        />
                        <IconButton name="x" label="Close search" onClick={close} />
                    </>
                )}
            </div>
            <Feed {...props} key={query} query={query} />
        </section>
    );
}
