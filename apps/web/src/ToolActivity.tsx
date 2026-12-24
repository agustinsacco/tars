import { useEffect, useId, useState } from 'react';
import type { ToolCard } from './api';
import './ToolActivity.css';

const STATES: Record<ToolCard['state'], string> = {
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Stopped'
};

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

const Chevron = () => (
    <svg className="toolChevron" viewBox="0 0 24 24" aria-hidden="true">
        <path d="m8 10 4 4 4-4" />
    </svg>
);

function Step({ tool, elapsed }: { tool: ToolCard; elapsed: number }) {
    const plain = tool.state === 'done' && !tool.summary;
    const state =
        tool.state === 'done' && tool.summary
            ? tool.summary
            : [STATES[tool.state], tool.summary].filter(Boolean).join(' · ');
    const row = (
        <>
            <Glyph state={tool.state} />
            <span className="toolLabel">{tool.label}</span>
            <span className="toolDetail truncate grow">{tool.detail}</span>
            <span className={plain ? 'toolState toolPlain' : 'toolState'}>{state}</span>
            <span className="toolTime">{duration(elapsed)}</span>
        </>
    );
    return (
        <li data-state={tool.state}>
            {tool.detail || tool.preview ? (
                <details className="toolStep">
                    <summary className="toolCard flex">
                        {row}
                        <Chevron />
                    </summary>
                    <div className="toolMore" dir="auto">
                        {tool.detail && <code>{tool.detail}</code>}
                        {tool.preview && <samp>{tool.preview}</samp>}
                    </div>
                </details>
            ) : (
                <div className="toolCard flex">{row}</div>
            )}
        </li>
    );
}

/**
 * Every tool call of one turn, in order. Open while the turn works, then folded to one line. Text
 * comes from the host already redacted and is only ever rendered as text.
 */
export function ToolActivity({ tools }: { tools?: readonly ToolCard[] }) {
    const cards = (tools ?? []).filter((tool) => tool.label && Object.hasOwn(STATES, tool.state));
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
    const names = [...new Set(cards.map((tool) => tool.label))].join(', ');
    const failed = cards.some((tool) => tool.state === 'failed');
    const overall: ToolCard['state'] = running ? 'running' : failed ? 'failed' : 'done';
    const total = cards.reduce((sum, tool) => sum + elapsed(tool), 0);
    const title = current
        ? `Using ${current.label}…`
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
                <span className="toolTitle truncate">{title}</span>
                {!current && <span className="toolNames truncate">{names}</span>}
                <span className="grow" />
                {current && cards.length > 1 && (
                    <span className="toolTime">{cards.length} tools</span>
                )}
                <span className="toolTime">{duration(total)}</span>
                <Chevron />
            </button>
            <ul id={list} className="toolCards" hidden={!open}>
                {cards.map((tool, index) => (
                    <Step key={index} tool={tool} elapsed={elapsed(tool)} />
                ))}
            </ul>
        </div>
    );
}
