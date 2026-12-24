import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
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
    const { api, deviceId, online } = useConnection();
    const [trace, setTrace] = useState('');
    const [filter, setFilter] = useState('');
    const [report, setReport] = useState('');
    const query = useQuery({
        queryKey: ['diagnostics', deviceId, trace],
        queryFn: ({ signal }) =>
            api.request<{ events: EventRow[] }>(
                'diagnostics',
                trace ? 'POST' : 'GET',
                trace ? { trace } : undefined,
                signal
            ),
        enabled: online,
        retry: false,
        gcTime: 0
    });
    const rating = useMutation({
        mutationFn: (value: number) =>
            api.request('diagnostics', 'POST', { id: trace, event: 'quality', rating: value }),
        onSuccess: () => void query.refetch()
    });
    const events = query.data?.events ?? [];
    const rows = events.filter((row) =>
        [row.source, row.event, row.id, row.turnId, row.tool, row.mode]
            .join(' ')
            .toLowerCase()
            .includes(filter.trim().toLowerCase())
    );
    const frames = rows
        .flatMap((row) => (row.event === 'frame' && row.ms != null ? [row.ms] : []))
        .sort((a, b) => a - b);
    function select(id: string) {
        setReport('');
        setTrace(id);
        setFilter('');
        rating.reset();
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
            'voice_client',
            'voice_check',
            'voice_busy',
            'voice_engine',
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
    return (
        <div className="traceLog stack">
            <p className="sub">
                Recent activity on this device, newest first. No prompts, audio or private
                conversations. Select an ID to review one response or session. Core times start when
                the host accepts your request.
            </p>
            <div className="traceToolbar">
                <button
                    className="soft"
                    disabled={!online || query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    {query.isFetching ? 'Refreshing…' : 'Refresh'}
                </button>
                <button
                    className="soft"
                    disabled={!online || !rows.length || query.isError}
                    onClick={prepareReport}
                >
                    Create timing report
                </button>
                {trace && (
                    <button className="soft" onClick={() => select('')}>
                        All traces
                    </button>
                )}
            </div>
            {report && (
                <div className="stack field">
                    <p className="sub">
                        This summary includes only the filtered events at creation. No audio, text,
                        account or trace identifiers. Select to copy.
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
            <label className="field">
                Filter diagnostic events
                <input
                    type="search"
                    placeholder="Filter by ID, stage or tool"
                    value={filter}
                    onChange={(e) => {
                        setFilter(e.target.value);
                        setReport('');
                    }}
                />
            </label>
            {!online ? (
                <p role="status">Reconnect to load diagnostics.</p>
            ) : query.isPending ? (
                <p role="status">Loading recent events…</p>
            ) : query.isError ? (
                <p className="notice" role="alert">
                    Could not load diagnostics. Check your connection and refresh.
                </p>
            ) : (
                <>
                    <div role="status" className={rows.length ? 'eyebrow' : 'ghost'}>
                        {!events.length
                            ? 'No recent events on this device.'
                            : !rows.length
                              ? 'No matching events. Try another filter.'
                              : `${rows.length} of ${events.length} recent events`}
                    </div>
                    {!!frames.length && (
                        <div className="traceSummary">
                            95% of {frames.length} audio frames took{' '}
                            <strong>{frames[Math.ceil(frames.length * 0.95) - 1]} ms</strong> or
                            less, excluding network time. {frames.filter((ms) => ms > 133).length}{' '}
                            exceeded 133 ms.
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
                                            disabled={rating.isPending}
                                            onClick={() => rating.mutate(n)}
                                        >
                                            {n}
                                        </button>
                                    ))}
                                </div>
                                {rating.isPending && <p role="status">Saving rating…</p>}
                                {rating.isSuccess && <p role="status">Rating recorded.</p>}
                                {rating.isError && (
                                    <p role="alert">Couldn’t save your rating. Try again.</p>
                                )}
                            </div>
                        )}
                    {!!rows.length && (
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
                    )}
                </>
            )}
        </div>
    );
}
