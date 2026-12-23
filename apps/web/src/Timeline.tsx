import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import logo from './mark.webp';
import { useConnection, type Message } from './api';
import { ChatIcon } from './ChatIcon';
import type { Conversation } from './conversation';
import { CopyButton, Markdown } from './Markdown';
import { ReplyDetails, type WithProvenance } from './ReplyDetails';
import { ToolActivity } from './ToolActivity';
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

const Entry = memo(function Entry({
    message,
    name,
    quote,
    privateMode
}: Pick<TimelineProps, 'name' | 'quote' | 'privateMode'> & { message: Message & WithProvenance }) {
    const mine = message.role === 'user';
    const at = new Date(message.at);
    return (
        <article className={`chatEntry ${mine ? 'chatMine' : ''}`}>
            <header className="flex">
                {!mine && <img alt="" src={logo} />}
                <b className="truncate">{mine ? 'You' : name}</b>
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
    const running = !query && chat.id && chat.status.data?.id === chat.id ? chat.status.data : null;
    const live = running?.state === 'running' ? running.partial : undefined;
    const tools = running?.state === 'running' ? running.tools : undefined;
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
    }, [messages.size, live, tools?.length]);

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
                                />
                            </Fragment>
                        );
                    })}
                    {(live || !!tools?.length) && (
                        <article className="chatEntry chatLive" aria-busy="true">
                            <header className="flex">
                                <img alt="" src={logo} />
                                <b>{name}</b>
                                <span className="dot" />
                            </header>
                            <ToolActivity tools={tools} />
                            {live && <Markdown text={live} />}
                        </article>
                    )}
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
