import { useEffect, useId, useState } from 'react';
import type { ToolCard } from './api';
import './ToolActivity.css';

// Render only names and outcomes this app knows, even if a host sends something else.
const LABELS: Record<ToolCard['name'], string> = {
    memory: 'Memory',
    calendar: 'Calendar',
    mail: 'Mail headers',
    workers: 'Workers',
    skills: 'Skills'
};
const SUMMARIES = new Set([
    'Found results',
    'Nothing found',
    'Partial results',
    'Reminders only',
    'No connected source',
    'Not authorized',
    'Unavailable'
]);
const STATES: Record<ToolCard['state'], string> = {
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Stopped'
};
const MAX_CARDS = 12;

function duration(ms: number): string {
    if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
    return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

function Glyph({ state }: { state: ToolCard['state'] }) {
    const path =
        state === 'done'
            ? 'M5 12.5 10 17 19 7'
            : state === 'failed'
              ? 'M12 6v8m0 4v.01'
              : state === 'cancelled'
                ? 'M7 12h10'
                : 'M12 3a9 9 0 1 1-9 9';
    return (
        <svg
            className={`toolGlyph tool-${state}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d={path} />
        </svg>
    );
}

/**
 * Inline, expandable tool cards for one assistant turn. Shows only fixed labels, state,
 * elapsed time and a fixed outcome; never arguments, results or errors.
 */
export function ToolActivity({ tools }: { tools?: readonly ToolCard[] }) {
    const cards = (tools ?? [])
        .filter((tool) => Object.hasOwn(LABELS, tool.name) && Object.hasOwn(STATES, tool.state))
        .slice(0, MAX_CARDS);
    const running = cards.some((tool) => tool.state === 'running');
    const [choice, setChoice] = useState<boolean | null>(null);
    const [, tick] = useState(0);
    // Running durations continue from when this snapshot arrived.
    const [received, setReceived] = useState(() => ({ tools, at: performance.now() }));
    if (received.tools !== tools) setReceived({ tools, at: performance.now() });
    const list = useId();
    useEffect(() => {
        if (!running) return;
        const timer = setInterval(() => tick((value) => value + 1), 500);
        return () => clearInterval(timer);
    }, [running]);
    if (!cards.length) return null;
    const since = performance.now() - received.at;
    const elapsed = (tool: ToolCard) => tool.elapsedMs + (tool.state === 'running' ? since : 0);
    const open = choice ?? running;
    const current = [...cards].reverse().find((tool) => tool.state === 'running');
    const names = [...new Set(cards.map((tool) => LABELS[tool.name]))].join(', ');
    const failed = cards.some((tool) => tool.state === 'failed');
    const overall: ToolCard['state'] = running ? 'running' : failed ? 'failed' : 'done';
    const total = cards.reduce((sum, tool) => sum + elapsed(tool), 0);
    const title = current
        ? `Checking ${LABELS[current.name].toLowerCase()}…`
        : `Used ${cards.length} ${cards.length === 1 ? 'tool' : 'tools'}`;
    return (
        <div className="toolActivity" data-state={overall}>
            <button
                type="button"
                className="toolHeader flex"
                aria-expanded={open}
                aria-controls={list}
                aria-label={`${title}${current ? '' : `: ${names}`}, ${duration(total)}`}
                onClick={() => setChoice(!open)}
            >
                <Glyph state={overall} />
                <span className="toolTitle">{title}</span>
                {!current && <span className="toolNames truncate">{names}</span>}
                <span className="grow" />
                <span className="toolTime">{duration(total)}</span>
                <svg className="toolChevron" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="m8 10 4 4 4-4" />
                </svg>
            </button>
            <ul id={list} className="toolCards" hidden={!open}>
                {cards.map((tool, index) => (
                    <li key={index} className="toolCard flex" data-state={tool.state}>
                        <Glyph state={tool.state} />
                        <span className="toolLabel truncate">{LABELS[tool.name]}</span>{' '}
                        <span className="toolState">
                            {tool.summary && SUMMARIES.has(tool.summary)
                                ? `${STATES[tool.state]} · ${tool.summary}`
                                : STATES[tool.state]}
                        </span>{' '}
                        <span className="grow" />
                        <span className="toolTime">{duration(elapsed(tool))}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
}
