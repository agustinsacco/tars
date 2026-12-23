import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useConnection } from './api';
import { playbackEvents } from './realtime';
import './Diagnostics.css';

interface EventRow {
    id: string;
    at: number;
    source: string;
    event: string;
    ms: number | null;
    tool: string | null;
    turnId: string | null;
    rating: number | null;
    count: number | null;
    seq: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedTokens: number | null;
    firstTextMs: number | null;
    toolCalls: number | null;
    mode: string | null;
}

function detail(row: EventRow) {
    const parts = [row.mode, row.tool];
    if (row.seq != null) parts.push(`Frame ${row.seq}`);
    if (row.count != null)
        parts.push(row.event === 'queued' ? `${row.count} waiting` : `Count ${row.count}`);
    if (row.rating != null) parts.push(`${row.rating}/5`);
    if (row.firstTextMs != null) parts.push(`First text ${row.firstTextMs} ms`);
    if (row.inputTokens != null) {
        parts.push(`${row.inputTokens} in`, `${row.outputTokens} out`, `${row.toolCalls} tools`);
        if (row.cachedTokens != null && row.inputTokens > 0)
            parts.push(
                `${row.cachedTokens} cached (${((row.cachedTokens / row.inputTokens) * 100).toFixed(1)}%)`
            );
    }
    return parts.filter(Boolean).join(' · ');
}

export function Diagnostics() {
    const { api, deviceId } = useConnection();
    const [trace, setTrace] = useState('');
    const [filter, setFilter] = useState('');
    const [report, setReport] = useState('');
    const [notice, setNotice] = useState('');
    const query = useQuery({
        queryKey: ['diagnostics', deviceId, trace],
        queryFn: ({ signal }) =>
            api.request<{ events: EventRow[] }>(
                'diagnostics',
                trace ? 'POST' : 'GET',
                trace ? { trace } : undefined,
                signal
            ),
        retry: false,
        gcTime: 0
    });
    const events = query.data?.events ?? [];
    const rows = events.filter((row) =>
        [row.source, row.event, row.id, row.turnId, row.tool, row.mode]
            .join(' ')
            .toLowerCase()
            .includes(filter.trim().toLowerCase())
    );
    const frames = events
        .flatMap((row) => (row.event === 'frame' && row.ms != null ? [row.ms] : []))
        .sort((a, b) => a - b);
    function select(id: string) {
        setReport('');
        setTrace(id);
        setFilter('');
        setNotice('');
    }
    function prepareReport() {
        // Share aggregate timing, not IDs, timestamps, device identity, or user content.
        const summary: Record<string, object> = {};
        for (const stage of [
            'capture',
            'stream_ready',
            'frame',
            'roundtrip',
            'jitter',
            'playback',
            'transcription',
            'reply',
            'speech',
            'usage',
            'overrun',
            'audio_backlog',
            'audio_recovered',
            'capture_gap',
            'ack_gap',
            ...playbackEvents,
            'playback_end',
            'mic_ready',
            'overlap',
            'speech_to_ready',
            'echo_skipped',
            'interruption',
            'drop',
            'disconnect',
            'failure',
            'timeout'
        ]) {
            const group = rows.filter((r) => r.event === stage);
            if (!group.length) continue;
            const ms = group.flatMap((r) => (r.ms != null ? [r.ms] : [])).sort((a, b) => a - b);
            summary[stage] = {
                events: group.length,
                maxCount: group.some((r) => r.count != null)
                    ? Math.max(...group.map((r) => r.count ?? 0))
                    : undefined,
                medianMs: ms[Math.floor(ms.length / 2)],
                p95Ms: ms[Math.ceil(ms.length * 0.95) - 1],
                maxMs: ms.at(-1)
            };
        }
        setReport(
            JSON.stringify({ format: 'TARS timing v1', sample: rows.length, summary }, null, 2)
        );
    }
    async function rate(rating: number) {
        try {
            await api.request('diagnostics', 'POST', { id: trace, event: 'quality', rating });
            setNotice('Rating recorded.');
            void query.refetch();
        } catch {
            setNotice('Rating not recorded.');
        }
    }
    return (
        <div className="traceLog stack">
            <p className="sub">
                This device only. No prompts, audio or private turns. Newest first. Core milestones
                show time since admission. Frame time excludes the network.
            </p>
            <div className="traceToolbar">
                <button
                    className="soft"
                    disabled={query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    {query.isFetching ? 'Refreshing…' : 'Refresh'}
                </button>
                <button className="soft" disabled={!rows.length} onClick={prepareReport}>
                    Create timing report
                </button>
                {trace && (
                    <button className="soft" onClick={() => select('')}>
                        All traces
                    </button>
                )}
            </div>
            {report && (
                <div className="stack">
                    <p className="sub">
                        Timing summary of the selected rows at creation. No audio, text, account or
                        trace identifiers. Select to copy.
                    </p>
                    <textarea
                        aria-label="Timing report"
                        readOnly
                        rows={8}
                        value={report}
                        onFocus={(e) => e.target.select()}
                    />
                    <button className="soft" onClick={() => setReport('')}>
                        Close report
                    </button>
                </div>
            )}
            {trace && <code>{trace}</code>}
            <input
                type="search"
                aria-label="Filter diagnostic events"
                placeholder="Filter by ID, stage or tool"
                value={filter}
                onChange={(e) => {
                    setFilter(e.target.value);
                    setReport('');
                }}
            />
            {query.isError ? (
                <p role="alert">Could not load diagnostics.</p>
            ) : (
                query.isSuccess && (
                    <>
                        <div className="eyebrow">
                            {rows.length} of {events.length} recent events
                        </div>
                        {!!frames.length && (
                            <div className="traceSummary">
                                <strong>{frames[Math.ceil(frames.length * 0.95) - 1]} ms</strong>{' '}
                                p95 · {frames.filter((ms) => ms > 133).length} over budget /{' '}
                                {frames.length} sampled frames
                            </div>
                        )}
                        {trace &&
                            trace.length === 36 &&
                            events.some(
                                (e) => e.id === trace && (e.event === 'done' || e.event === 'start')
                            ) && (
                                <div>
                                    <div className="sub">
                                        Rate this response or session · 1 poor, 5 excellent
                                    </div>
                                    <div className="traceToolbar">
                                        {[1, 2, 3, 4, 5].map((n) => (
                                            <button
                                                className="soft"
                                                key={n}
                                                aria-label={`Rate ${n} of 5`}
                                                onClick={() => void rate(n)}
                                            >
                                                {n}
                                            </button>
                                        ))}
                                    </div>
                                    <p role="status">{notice}</p>
                                </div>
                            )}
                        <div className="cell">
                            {rows.map((row, i) => (
                                <div className="traceRow" key={`${row.at}:${i}`}>
                                    <div className="traceTitle">
                                        <strong>
                                            {row.source} · {row.event.replaceAll('_', ' ')}
                                        </strong>
                                        {row.ms != null && <span>{row.ms} ms</span>}
                                    </div>
                                    {detail(row) && <div className="sub">{detail(row)}</div>}
                                    <div className="traceStamp">
                                        <time dateTime={new Date(row.at).toISOString()}>
                                            {new Date(row.at).toLocaleString()}
                                        </time>
                                        <button
                                            onClick={() => select(row.id)}
                                            aria-label={`Trace ${row.id}`}
                                        >
                                            {row.id.slice(0, 8)} ↗
                                        </button>
                                        {row.turnId && (
                                            <button onClick={() => select(row.turnId!)}>
                                                Core {row.turnId.slice(0, 8)} ↗
                                            </button>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </>
                )
            )}
        </div>
    );
}
